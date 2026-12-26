import type { ApprovalRequest, WaitReason } from '../shared/types';

/** An ask_agent call this agent is blocked on, from live memory (see Calls.asksOf). */
export interface AskWait { calleeName: string; queued: boolean; /** The called group has more than one agent. */ group: boolean }

const SHORT = 40;
const TEXT = 140;

/** Agent-written or user-set text, made safe to show: no control characters, newlines or markup characters, and cut short. */
export function plain(s: unknown, max: number): string {
  const t = String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/[<>`*[\]#|\\!"]/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
/** An agent's name cut to `max`, keeping a trailing " (Team)": that is what tells same-named agents apart. */
function agentName(s: unknown, max: number): string {
  const t = plain(s, 200);
  const team = / \([^()]*(\([^()]*\))?[^()]*\)$/.exec(t)?.[0] ?? '';
  if (t.length <= max || !team || team.length >= max - 4) return plain(t, max);
  return `${plain(t.slice(0, -team.length), max - team.length)}${team}`;
}
const reason = (cause: WaitReason['cause'], short: string, text: string): WaitReason => ({ cause, short: plain(short, SHORT), text: plain(text, TEXT) });

/** Capability names come from the app, but are still limited to plain words. */
function capabilities(r: ApprovalRequest): string[] {
  const missing = r.payload.missing;
  return Array.isArray(missing) ? missing.filter((m): m is string => typeof m === 'string' && /^[a-z_]{1,30}$/.test(m)).map((m) => m.replaceAll('_', ' ')) : [];
}

function approvalReason(r: ApprovalRequest): WaitReason {
  switch (r.kind) {
    case 'question': return reason('question', 'Your answer', 'Waiting for your answer');
    case 'instructions': return reason('approval', 'Approval: instructions', 'Waiting for your approval: change its instructions');
    case 'interrupt': {
      const callee = agentName(r.payload.callee, 50);
      return reason('interrupt', 'Approval: interrupt', callee ? `Waiting for your approval to interrupt ${callee}` : 'Waiting for your approval to interrupt another agent');
    }
    case 'budget': return reason('budget', 'Approval: budget', 'Waiting for your approval to go over the budget');
    case 'communication': return reason('communication', 'Approval: more talk', 'Waiting for your approval to keep talking to other agents');
    case 'merge': return reason('merge', 'Approval: merge', 'Waiting for your approval to merge');
    default: {
      const what = capabilities(r);
      if (what.includes('read extra')) return reason('access', 'Approval: folder access', 'Waiting for your approval to open a folder or file outside its own');
      return what.length ? reason('approval', `Approval: ${what[0]}`, `Waiting for your approval: ${what.join(', ')}`) : reason('approval', 'Approval', 'Waiting for your approval');
    }
  }
}

/**
 * Why this agent is waiting, from live in-memory state only (nothing is stored). Priority: question, then approvals (oldest first), then
 * waiting for another agent's reply, then queued. A request with no run (a background task) is not the agent waiting.
 */
export function waitReason(agentId: string, approvals: ApprovalRequest[], asks: AskWait[], status?: string): WaitReason | undefined {
  const mine = approvals.filter((a) => a.instanceId === agentId && a.runId !== null).sort((a, b) => a.createdAt - b.createdAt);
  const q = mine.find((a) => a.kind === 'question');
  if (q) return approvalReason(q);
  if (mine.length) return approvalReason(mine[0]!);
  const running = asks.find((a) => !a.queued);
  if (running) {
    const who = agentName(running.calleeName, 50) || 'another agent';
    return reason('call_reply', `Reply from ${agentName(who, SHORT - 'Reply from '.length)}`, `Waiting for ${who} to reply`);
  }
  const queued = asks.find((a) => a.queued);
  if (queued) return queued.group ? reason('queued', 'Queued: all clones busy', 'Queued: every clone of that agent is busy, so this waits for one') : reason('queued', 'Queued: agent busy', 'Queued: that agent is busy, so this waits until it is free');
  if (status === 'paused') return reason('paused', 'Paused', 'Paused: waiting for you to continue it');
  return undefined;
}

type Source = { approvals: { list(): ApprovalRequest[] }; calls: { asksOf(agentId: string): AskWait[] }; store?: { getInstance(id: string): { status: string } } };
export const waitingFor = (app: Source, agentId: string): WaitReason | undefined => {
  let status: string | undefined;
  try { status = app.store?.getInstance(agentId).status; } catch { /* agent gone */ }
  return waitReason(agentId, app.approvals.list(), app.calls.asksOf(agentId), status);
};
