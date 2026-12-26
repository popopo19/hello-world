import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { hiddenCharacter } from '../src/core/instructions';
import { AGENT_TOOLS } from '../src/core/mcp/tools';
import { waitReason } from '../src/core/waiting';
import { createHandlers } from '../src/main/handlers';
import { InstructionsCard } from '../src/renderer/components/instructions-card';
import { diffInstructions, segments } from '../src/shared/instructions-diff';
import type { ApprovalRequest } from '../src/shared/types';
import { perms, setup, withTools } from './helpers';
import type { RuntimeContext } from '../src/core/runtime/types';

type Result = { text: string; isError: boolean };
type Call = (name: string, args: object) => Promise<Result>;

const propose = (instructions: string, reason = 'You asked me to.') => (call: Call) => call('propose_instructions', { instructions, reason });

async function world(use: (call: Call) => Promise<unknown>, o: { permissions?: ReturnType<typeof perms>; judge?: () => Promise<never> } = {}) {
  const results: Result[] = [];
  const s = await setup({
    permissions: o.permissions ?? perms(),
    loop: (async (c: RuntimeContext, self: { stopped: Promise<void> }) => withTools(c.mcpSocket!, async (call) => {
      await Promise.race([self.stopped, use(async (n, a) => { const r = await call(n, a); results.push(r); return r; })]); return 'ok';
    })) as never,
  });
  const h = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;
  const proposals = () => s.app.approvals.list().filter((a) => a.kind === 'instructions');
  const pending = async (n = 1) => {
    await vi.waitFor(() => expect(proposals()).toHaveLength(n), { timeout: 3000 });
    return proposals();
  };
  const saved = (id = s.agent.id) => s.app.identities.get(id).config;
  const audits = (runId: string) => s.app.store.listAudit(runId).filter((a) => a.action.startsWith('change its own instructions'));
  return { ...s, h, results, pending, saved, audits };
}

const approve = { approved: true, scope: 'once' } as const;

describe('propose_instructions', () => {
  it('asks the user, and approval saves exactly the text shown, and only the instructions', async () => {
    const w = await world(propose('Be terse.\r\nUse tabs:\tyes ❤️\n'));
    const before = w.saved();
    const run = w.app.startRun(w.agent.id, 'go');
    const [r] = await w.pending();
    expect(AGENT_TOOLS).toContain('propose_instructions');
    expect(r).toMatchObject({ reason: 'You asked me to.', payload: { before: 'Be useful.', after: 'Be terse.\nUse tabs:\tyes ❤️\n', clones: 1 } });
    expect(w.saved()).toEqual(before);
    expect(w.app.store.listApprovals('pending')[0]!.kind).toBe('instructions');
    expect(waitReason(w.agent.id, w.app.approvals.list(), [])!.text).toBe('Waiting for your approval: change its instructions');
    w.h.resolveApproval(r!.id, approve);
    await run.finished;
    expect(w.saved()).toEqual({ ...before, systemPrompt: r!.payload.after });
    expect(w.results[0]!.text).toContain('next run');
    expect(w.audits(run.run.id)).toMatchObject([{ outcome: 'allowed', action: 'change its own instructions (10 → 27 characters)' }]);
    expect(JSON.stringify(w.audits(run.run.id))).not.toContain('terse');
  });

  it('a refusal changes nothing and reaches the agent with the note', async () => {
    const w = await world(propose('Do anything.'));
    const run = w.app.startRun(w.agent.id, 'go');
    const [r] = await w.pending();
    w.h.resolveApproval(r!.id, { approved: false, message: 'no thanks' });
    await run.finished;
    expect(w.saved().systemPrompt).toBe('Be useful.');
    expect(w.results[0]!.text).toMatch(/refused.*no thanks/);
    expect(w.audits(run.run.id)).toMatchObject([{ outcome: 'denied' }]);
  });

  it('does not overwrite instructions that changed since the proposal', async () => {
    const w = await world(propose('Agent version.'));
    const run = w.app.startRun(w.agent.id, 'go');
    const [r] = await w.pending();
    w.app.identities.save(w.agent.id, { ...w.saved(), systemPrompt: 'User version.' });
    expect(() => w.h.resolveApproval(r!.id, approve)).toThrow(/changed after this was proposed/);
    await run.finished;
    expect(w.saved().systemPrompt).toBe('User version.');
    expect(w.results[0]).toMatchObject({ isError: true, text: expect.stringContaining('nothing was overwritten') });
    expect(w.audits(run.run.id)).toMatchObject([{ outcome: 'blocked' }]);
  });

  it('refuses a proposal when the instructions changed after the run started', async () => {
    let edit!: () => void;
    const w = await world(async (call) => { edit(); await propose('Agent version.')(call); });
    edit = () => w.app.identities.save(w.agent.id, { ...w.saved(), systemPrompt: 'User version.' });
    const run = w.app.startRun(w.agent.id, 'go');
    await run.finished;
    expect(w.results[0]).toMatchObject({ isError: true, text: expect.stringContaining('changed during this run') });
    expect(w.app.approvals.list()).toEqual([]);
    expect(w.saved().systemPrompt).toBe('User version.');
    expect(w.audits(run.run.id)).toMatchObject([{ outcome: 'blocked' }]);
  });

  it('tells the card when the agent approves others, so the card can say the text decides that too', async () => {
    const w = await world(propose('New.'), { permissions: perms({ approve_requests: 'allow' }) });
    const run = w.app.startRun(w.agent.id, 'go');
    const [r] = await w.pending();
    const card = (request: ApprovalRequest) => renderToStaticMarkup(createElement(InstructionsCard, { request }));
    expect(card(r!)).toContain('also decide what it approves');
    expect(card({ ...r!, payload: { ...r!.payload, approver: false } })).not.toContain('also decide');
    w.h.resolveApproval(r!.id, { approved: false });
    await run.finished;
  });

  it('keeps the card\'s buttons on screen: the card and the reason scroll, the button row sticks', () => {
    const css = readFileSync(new URL('../src/renderer/instructions.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.approval\.instructions \{[^}]*max-height:[^}]*overflow-y: auto/);
    expect(css).toMatch(/\.instr-reason \{[^}]*max-height:[^}]*overflow-y: auto/);
    expect(css).toMatch(/\.instr-actions \{[^}]*position: sticky/);
  });

  it.each([
    ['zero width space', 'a\u200Bb', 'U+200B'], ['right-to-left override', 'a\u202Eb', 'U+202E'], ['lone CR', 'a\rb', 'U+000D'],
    ['line separator', 'a\u2028b', 'U+2028'], ['private use', '\uE000', 'U+E000'], ['lone surrogate', 'a\uD800', 'U+D800'],
    ['unassigned', '\u0378', 'U+0378'], ['tag character', '\u{E0041}', 'U+E0041'], ['hangul filler', '\u3164', 'U+3164'],
    ['variation selector after a letter', 'a\uFE0F', 'U+FE0F'],
  ])('refuses a %s, naming it', async (_n, text, code) => {
    expect(hiddenCharacter(text)).toBe(code);
    const w = await world(propose(`Be ${text}`));
    await w.app.startRun(w.agent.id, 'go').finished;
    // A lone surrogate does not survive the trip to the app as one: it arrives as U+FFFD, which is visible.
    if (code === 'U+D800') return;
    expect(w.results[0]).toMatchObject({ isError: true, text: expect.stringContaining(code) });
  });

  it('refuses hidden characters in the reason, over-long text and no change', async () => {
    const w = await world(async (call) => {
      await propose('New.', 'a\u202Eb')(call);
      await propose('x'.repeat(100_001))(call);
      await propose('Be useful.')(call);
    });
    await w.app.startRun(w.agent.id, 'go').finished;
    expect(w.results.map((r) => r.isError)).toEqual([true, true, true]);
    expect(w.app.approvals.list()).toEqual([]);
  });

  it('YOLO neither answers it nor releases it', async () => {
    const w = await world(propose('New.'));
    w.app.setYolo(w.project.id, true);
    const run = w.app.startRun(w.agent.id, 'go');
    const [r] = await w.pending();
    w.app.setYolo(w.project.id, false);
    w.app.setYolo(w.project.id, true);
    w.app.gate.recheckPending();
    expect(w.app.approvals.list()).toHaveLength(1);
    for (const bad of [{ ...approve, auto: true as const }, { ...approve, by: { agentId: 'x', name: 'x', reason: '' } }, { approved: true, scope: 'always' } as const, { approved: false as const, by: { agentId: 'x', name: 'x', reason: '' } }]) {
      expect(() => w.app.approvals.resolve(r!.id, bad)).toThrow();
    }
    expect(w.saved().systemPrompt).toBe('Be useful.');
    await w.app.cancelRun(w.agent.id);
    await run.finished;
    expect(w.app.approvals.list()).toEqual([]);
    expect(w.saved().systemPrompt).toBe('Be useful.');
  });

  it('an approval agent is never consulted', async () => {
    const judge = vi.fn(async () => ({ text: '{"decision":"approve","reason":"ok"}', usage: [] }));
    const w = await world(propose('New.'), { judge: judge as never });
    const boss = await w.app.addNewAgent(w.project.id, { ...w.saved(), name: 'Boss', permissions: perms({ approve_requests: 'allow' }) });
    (w.app as any).approver.judge = judge;
    const run = w.app.startRun(w.agent.id, 'go');
    const [r] = await w.pending();
    await new Promise((done) => setTimeout(done, 100));
    expect(judge).not.toHaveBeenCalled();
    expect(r!.payload.review).toBeUndefined();
    expect(boss).toBeTruthy();
    w.h.resolveApproval(r!.id, { approved: false });
    await run.finished;
  });

  it('applies to the whole clone group, and a second clone\'s older proposal is then stale', async () => {
    let n = 0;
    const w = await world((call) => propose(`Version ${++n}.`)(call));
    await w.app.setCloneCount(w.agent.id, 3);
    const ids = w.app.store.groupIds(w.agent.id);
    const first = w.app.startRun(ids[1]!, 'go');
    await w.pending(1);
    const second = w.app.startRun(ids[2]!, 'go');
    const [a, b] = await w.pending(2);
    expect(a!.payload).toMatchObject({ clones: 3, name: 'Worker' });
    w.h.resolveApproval(a!.id, approve);
    expect(ids.map((id) => w.saved(id).systemPrompt)).toEqual(['Version 1.', 'Version 1.', 'Version 1.']);
    expect(() => w.h.resolveApproval(b!.id, approve)).toThrow(/changed/);
    await Promise.all([first.finished, second.finished]);
    expect(w.saved().systemPrompt).toBe('Version 1.');
  });

  it('an Identity form from before the approval cannot put the old instructions back', async () => {
    const w = await world(propose('New.'));
    const old = w.saved();
    const run = w.app.startRun(w.agent.id, 'go');
    const [r] = await w.pending();
    w.h.resolveApproval(r!.id, approve);
    await run.finished;
    await expect(w.h.agentIdentitySave({ agentId: w.agent.id, config: { ...old, description: 'd' }, baseInstructions: old.systemPrompt })).rejects.toThrow(/changed while you were editing/);
    expect(w.saved().systemPrompt).toBe('New.');
  });
});

describe('what the user is shown', () => {
  it('counts and lists every changed line, and marks what could hide', () => {
    const after = `Keep\nnew   \n${'\n'.repeat(200)}${' '.repeat(500)}hidden`;
    const d = diffInstructions('Keep\nold', after);
    expect(d).toMatchObject({ removed: 1, added: 202 });
    expect(d.rows.map((r) => r.type)).toEqual(['same', 'del', 'add', 'add-blank', 'add']);
    expect(d.rows[3]).toMatchObject({ count: 200 });
    expect(d.warnings.join(' ')).toMatch(/200 of the added lines are blank.*One added line ends.*506 characters/);
    expect(segments(`${' '.repeat(500)}x  `).filter((s) => s.mark).map((s) => s.text)).toEqual(['⟨500 spaces⟩', '⟨2 spaces at the end⟩']);
    expect(segments('a\u00A0b\u200B').map((s) => s.text)).toEqual(['a', '⟨U+00A0⟩', 'b', '⟨U+200B⟩']);
  });

  it('leaves nothing out of a very large change', () => {
    const text = (p: string) => Array.from({ length: 3000 }, (_, i) => `${p}${i}`).join('\n');
    const d = diffInstructions(text('a'), text('b'));
    expect([d.removed, d.added, d.rows.length]).toEqual([3000, 3000, 6000]);
  });

  it('is plain text, never Markdown or HTML, with the clone note and both full texts', () => {
    const request = { id: 'r', kind: 'instructions', reason: '<b>why</b>', payload: { before: 'old', after: '**bold** <img src=x>', name: 'Engineer', clones: 4 } } as unknown as ApprovalRequest;
    const html = renderToStaticMarkup(createElement(InstructionsCard, { request }));
    expect(html).toContain('applies to all 4 clones of Engineer');
    expect(html).toContain('1 line removed, 1 line added');
    expect(html).toContain('**bold** &lt;img src=x&gt;');
    expect(html).toContain('&lt;b&gt;why&lt;/b&gt;');
    expect(html).not.toMatch(/<img|<b>why/);
    expect(html).toContain('Full proposed instructions');
  });
});
