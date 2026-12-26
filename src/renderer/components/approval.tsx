import { useState } from 'react';
import type { AppState } from '../../shared/api';
import { labeller } from '../../shared/agent-label';
import { QUESTION_LIMITS, type ApprovalReview, type AgentInstance,type AgentQuestion, type ApprovalDecision, type ApprovalRequest, type QuestionAnswer, type StandaloneAgent } from '../../shared/types';
import { api } from '../client';
import { useAction } from '../hooks';
import { AVAILABLE, shorten } from '../labels';
import { Overdue } from './activity';
import { InstructionsCard } from './instructions-card';
import { NetworkReadWarning } from './read-access';
import { asInstance } from './standalone';

type Scope = Extract<ApprovalDecision, { approved: true }>['scope'];
interface Wording { title: string; deny: string; note: boolean; other?: [label: string, scope: Scope, hint?: string]; approve: string }

function wording(r: ApprovalRequest, agent?: AgentInstance): Wording {
  switch (r.kind) {
    case 'interrupt':
      return { title: r.summary, deny: 'Deny', note: true, other: ['Wait until free', 'queue'], approve: 'Interrupt now' };
    case 'communication':
      return { title: r.summary, deny: 'Stop conversation', note: true, other: ['Double its limit', 'always'], approve: 'Continue' };
    case 'budget':
      return { title: r.summary, deny: 'Stop', note: false, other: ['Raise the budget', 'always'], approve: 'Continue without a limit' };
    default: {
      const wants = accessWanted(r);
      if (wants) return { title: `${agent?.name ?? 'An agent'} is asking to ${wants.write ? 'read and change' : 'read'} something outside its own folder`, deny: 'Deny', note: true, approve: 'Allow' };
      const missing = (r.payload.missing as string[] | undefined) ?? [];
      const names = missing.map((m) => m === 'run_commands' ? 'run a command' : m === 'read_extra' ? 'read a folder or file you added for it' : (AVAILABLE.find((a) => a.id === m)?.label ?? m.replaceAll('_', ' ')).toLowerCase());
      return {
        title: `${agent?.name ?? 'An agent'} is asking to ${names.join(' and ') || 'continue'}`, deny: 'Deny', note: true,
        // A command has its own buttons. onceOnly (a call across a connection): nothing is remembered.
        other: newCommand(r) === null && !targetMerge(r) && !r.payload.onceOnly ?['Always allow', 'always', 'For this agent'] : undefined, approve: 'Allow once',
      };
    }
  }
}

/** A merge into a branch other than the default (the action carries a `target`): "Always allow" would grant every merge, so it is not offered. */
function targetMerge(r: ApprovalRequest): boolean {
  const target = (r.payload.action as { target?: string } | undefined)?.target;
  return typeof target === 'string' && target !== '';
}

/** What it wants, if this asks for access to a place outside the agent's own folder. */
function accessWanted(r: ApprovalRequest): { path: string; write: boolean } | null {
  const action = r.payload.action as { kind: string; path: string; write: boolean } | undefined;
  return action?.kind === 'access' ? action : null;
}

/** The command, if this asks to run one that is not on the agent's approved list. */
function newCommand(r: ApprovalRequest): string | null {
  const action = r.payload.action as { kind: string; command?: string } | undefined;
  return action?.kind === 'command' && (r.payload.missing as string[]).includes('run_commands') ? action.command!.trim() : null;
}

/** An agent's ask_user question(s). Everything it wrote is shown as plain text, never as Markdown or HTML. */
function QuestionCard({ request, agent }: { request: ApprovalRequest; agent?: AgentInstance }) {
  const questions = request.payload.questions as AgentQuestion[];
  const [picks, setPicks] = useState<(number | null)[]>(() => questions.map(() => null));
  const [others, setOthers] = useState<string[]>(() => questions.map(() => ''));
  const { busy, act } = useAction();
  const set = <T,>(list: T[], i: number, v: T) => list.map((x, j) => (j === i ? v : x));
  const answers: QuestionAnswer[] = questions.map((_, i) => (others[i]!.trim() ? { other: others[i]!.trim() } : picks[i] !== null ? { option: picks[i]! } : { skip: true }));
  const answered = answers.some((a) => !('skip' in a));
  return (
    <section className="approval question" aria-label="Question">
      <b>{agent?.name ?? 'An agent'} has {questions.length === 1 ? 'a question' : `${questions.length} questions`} for you</b>
      {questions.map((q, i) => (
        <fieldset key={i} className="ask" disabled={busy}>
          <legend>{questions.length > 1 && `${i + 1}. `}{q.question}</legend>
          <div className="row ask-options" role="group" aria-label={`Answers to: ${q.question}`}>
            {q.options.map((o, j) => (
              <button key={j} type="button" aria-pressed={picks[i] === j && !others[i]!.trim()} className={picks[i] === j && !others[i]!.trim() ? 'primary' : undefined}
                onClick={() => { setPicks(set(picks, i, picks[i] === j ? null : j)); setOthers(set(others, i, '')); }}>{o}</button>
            ))}
          </div>
          <input aria-label={`Other answer to: ${q.question}`} placeholder="Other: write your own answer" maxLength={QUESTION_LIMITS.otherChars} value={others[i]}
            onChange={(e) => { setOthers(set(others, i, e.target.value)); if (e.target.value) setPicks(set(picks, i, null)); }} />
        </fieldset>
      ))}
      <p className="hint">Questions you leave empty are sent as skipped. What the agent wrote is shown as plain text.</p>
      <div className="row">
        <button disabled={busy} onClick={() => act(() => api.answerQuestion(request.id, null))}>Decline to answer</button>
        <button className="primary" disabled={busy || !answered} onClick={() => act(() => api.answerQuestion(request.id, answers))}>Send answers</button>
      </div>
    </section>
  );
}

export function ApprovalCard({ request, agent }: { request: ApprovalRequest; agent?: AgentInstance }) {
  if (request.kind === 'instructions') return <InstructionsCard request={request} agent={agent} />;
  return request.kind === 'question' ? <QuestionCard request={request} agent={agent} /> : <RequestCard request={request} agent={agent} />;
}

function RequestCard({ request, agent }: { request: ApprovalRequest; agent?: AgentInstance }) {
  const [note, setNote] = useState('');
  const { busy, act } = useAction();
  const answer = (d: ApprovalDecision) => act(() => api.resolveApproval(request.id, d));
  const w = wording(request, agent);
  const command = newCommand(request);
  const programs = command === null ? null : request.payload.programs as string[] | null;
  const missing = (request.payload.missing as string[] | undefined) ?? [];
  const review = request.payload.review as ApprovalReview | undefined;
  // For these the title is the summary, and what matters is the message being sent.
  const detail = request.kind === 'permission' || request.kind === 'merge' ? request.summary : request.payload.message as string | undefined;
  return (
    <section className="approval" aria-label="Request">
      <b>{w.title}</b>
      {detail && <pre title={shorten(detail, agent) === detail ? undefined : detail}>{shorten(detail, agent)}</pre>}
      {agent && missing.includes('network') && <NetworkReadWarning agentId={agent.id} />}
      {request.reason && <p>{request.kind === 'budget' ? 'Task' : 'Why'}: {request.reason}</p>}
      {accessWanted(request) && <p className="hint">If you allow it, it is not asked again: it covers everything in that place, commands included, until you remove it in the agent's Identity tab. Secrets and git data stay hidden.</p>}
      {targetMerge(request) && <p className="hint">Always allow is not offered for merges into other branches; add the branch to the pre-approved list in the project's Project page (Branches section) instead.</p>}
      {programs && <p className="hint">Always allow means every use of {programs.map((p, i) => <span key={p}>{i > 0 && ', '}<code>{p}</code></span>)} by {agent?.name ?? 'this agent'} runs without asking, in its sandbox.{missing.includes('network') && ' Using the network still asks each time.'}</p>}
      {review && (
        <p className="review" role="status">
          {review.state === 'deciding' ? `${review.name} is looking at this. You can still decide now.` : `${review.name} passed this to you${review.note ? `: ${review.note}` : ''}`}
        </p>
      )}
      <div className="row">
        {w.note && <input aria-label="Note if you deny" placeholder="Note if you deny (optional)" value={note} onChange={(e) => setNote(e.target.value)} />}
        <button disabled={busy} onClick={() => answer({ approved: false, message: note.trim() || undefined })}>{w.deny}</button>
        {w.other && <button disabled={busy} title={w.other[2]} onClick={() => answer({ approved: true, scope: w.other![1] })}>{w.other[0]}</button>}
        {command !== null && <button disabled={busy} onClick={() => answer({ approved: true, scope: 'once' })}>Allow once</button>}
        <button className="primary" disabled={busy} onClick={() => answer({ approved: true, scope: command !== null ? 'always' : 'once' })}>
          {programs ? `Always allow ${programs.length > 3 ? 'these' : programs.join(', ')}` : command !== null ? 'Always allow this command' : w.approve}</button>
      </div>
    </section>
  );
}

/** Everything waiting on the user, in every project and from standalone agents (the dashboard's Approvals section). */
export function ApprovalList({ state, standalone, open, openStandalone }: { state: AppState; standalone: StandaloneAgent[]; open: (agent: AgentInstance) => void; openStandalone: (agent: StandaloneAgent) => void }) {
  /** Where an agent lives: its project, or "Standalone agent". open opens it. */
  const label = labeller(state);
  const where = (instanceId: string, projectId: string) => {
    const found = state.agents.find((a) => a.id === instanceId) ?? state.clones.find((a) => a.id === instanceId);
    // Projects and teams are mixed here, so the card gets the name that tells same-named agents apart. Actions use the id.
    const agent = found && { ...found, name: label(found.id, found.name) };
    if (agent) return { agent, place: state.projects.find((p) => p.id === (agent.projectId || projectId))?.name, go: () => open(agent) };
    const solo = standalone.find((a) => a.id === instanceId);
    if (solo) return { agent: asInstance(solo), place: 'Standalone agent', go: () => openStandalone(solo) };
    return { agent: undefined, place: state.projects.find((p) => p.id === projectId)?.name, go: undefined };
  };
  return (
    <>
      {state.overdue.map((o) => {
        const { agent, place, go } = where(o.instanceId, '');
        return agent && (
          <div key={o.runId} className="request">
            <div className="row"><small>{place}</small><button className="link" onClick={go}>Open {agent.name}</button></div>
            <Overdue agent={agent} runId={o.runId} />
          </div>
        );
      })}
      {[...state.approvals].sort((a, b) => a.createdAt - b.createdAt).map((r) => {
        const { agent, place, go } = where(r.instanceId, r.projectId);
        return (
          <div key={r.id} className="request">
            <div className="row">
              <small>{place}, {new Date(r.createdAt).toLocaleString()}</small>
              {agent && <button className="link" onClick={go}>Open {agent.name}</button>}
            </div>
            <ApprovalCard request={r} agent={agent} />
          </div>
        );
      })}
    </>
  );
}
