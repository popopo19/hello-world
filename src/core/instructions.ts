/**
 * propose_instructions: an agent proposes new instructions for itself (and its clone group). Nothing changes until the user
 * approves; YOLO and approval agents can never answer (see Approvals.resolve). What the user is shown is the exact string saved.
 * See DECISIONS.md, "Agents proposing their own instructions".
 */
import type { Approvals } from './approvals';
import { access, effectivePermissions, parseTemplate } from './permissions/capabilities';
import type { Store } from './store';
import { INSTRUCTION_LIMITS, type AgentInstance, type InstructionsProposal } from '../shared/types';

const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;

/** The first invisible or text-reordering character, as "U+XXXX"; null if there is none. Newline, tab and an emoji's U+FE0F are fine. */
export function hiddenCharacter(text: string): string | null {
  let before = '';
  for (const c of text) {
    if (c !== '\n' && c !== '\t' && HIDDEN.test(c) && !(c === '\uFE0F' && PICTOGRAPH.test(before))) {
      return `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
    }
    before = c;
  }
  return null;
}

type Result = { text: string; isError: boolean };
const fail = (text: string): Result => ({ text, isError: true });

export class InstructionProposals {
  private asked = new Map<string, number>(); // by run
  constructor(private store: Store, private approvals: Approvals) {}

  async propose(runId: string, instance: AgentInstance, raw: { instructions: string; reason: string }, signal: AbortSignal): Promise<Result> {
    const run = this.store.getRun(runId);
    if (run.status !== 'running' || signal.aborted) return fail('This run has ended.');

    const head = this.store.headIdOf(instance.id);
    const current = () => {
      const { id: _id, version: _v, ...config } = this.store.getTemplate(this.store.getInstance(head).templateId);
      return config;
    };
    const before = current().systemPrompt;
    // Normalised first, so the text shown is already the final string. This exact string is what gets saved.
    const after = parseTemplate({ ...current(), systemPrompt: raw.instructions.replace(/\r\n/g, '\n') }).systemPrompt;
    const reason = raw.reason.trim();

    const audit = (outcome: 'allowed' | 'denied' | 'blocked', detail: string) => this.store.audit({
      instanceId: instance.id, runId, action: `change its own instructions (${before.length} → ${after.length} characters)`, outcome, detail,
    });
    const refuse = (why: string) => { audit('blocked', why); return fail(`Blocked: ${why}`); };

    // The agent wrote its text from the instructions this run started with; saving it over a later edit would silently undo that edit.
    if (this.store.getTemplate(run.templateId, run.templateVersion).systemPrompt !== before) {
      return refuse('Your instructions were changed during this run (by the user, or by an approved proposal), so your text may undo that change. Propose again in your next run, which gets the current instructions.');
    }
    if (after.length > INSTRUCTION_LIMITS.chars) return refuse(`The instructions are longer than ${INSTRUCTION_LIMITS.chars} characters.`);
    if (!reason || reason.length > INSTRUCTION_LIMITS.reasonChars) return refuse(`Give a reason of at most ${INSTRUCTION_LIMITS.reasonChars} characters.`);
    for (const [what, text] of [['instructions', after], ['reason', reason]] as const) {
      const c = hiddenCharacter(text);
      if (c) return refuse(`The ${what} contain${what === 'reason' ? 's' : ''} the invisible or text-reordering character ${c}. Remove it and propose again.`);
    }
    if (after === before) return refuse('These are your instructions already.');
    if (this.approvals.list().some((a) => a.kind === 'instructions' && a.instanceId === instance.id)) return refuse('You already have a proposal waiting for the user.');
    const count = this.asked.get(runId) ?? 0;
    if (count >= INSTRUCTION_LIMITS.perRun) return refuse(`You have proposed new instructions ${INSTRUCTION_LIMITS.perRun} times in this run.`);
    this.asked.set(runId, count + 1);

    let stale = false;
    const apply = () => {
      const config = current();
      if (config.systemPrompt !== before) {
        stale = true;
        return 'Not saved: the instructions changed after this was proposed.';
      }
      this.store.setInstanceConfig(head, { ...config, systemPrompt: after });
      return null;
    };
    const self = this.store.getInstance(head);
    const approver = access(effectivePermissions(self.templatePermissions, self.overrides), 'approve_requests') === 'allow';
    const payload: InstructionsProposal = { before, after, name: self.name, clones: this.store.groupIds(head).length, approver };
    const decision = await this.approvals.request({
      kind: 'instructions', projectId: instance.projectId, instanceId: instance.id, runId,
      summary: 'change its instructions', reason, payload: { ...payload },
    }, signal, apply);

    if (stale) {
      audit('blocked', 'the instructions had changed since the proposal');
      return fail('Not saved: your instructions were changed after you proposed this, so nothing was overwritten. If the change is still wanted, propose it again based on the current instructions (you get them in your next run).');
    }
    if (!decision.approved) {
      const cancelled = decision.message === 'Cancelled.';
      audit('denied', cancelled ? 'cancelled' : 'refused by the user');
      if (cancelled) return fail('The proposal was cancelled because the run stopped.');
      return fail(`The user refused the change. Your instructions are unchanged.${decision.message ? ` The user's note: ${decision.message}` : ''}`);
    }
    audit('allowed', 'approved by the user');
    return { text: 'The user approved the change. It takes effect from your next run; this run keeps the old instructions.', isError: false };
  }
}
