import { useState } from 'react';
import type { AppState } from '../../shared/api';
import type { AgentInstance, ApprovalDecision, ApprovalRequest, StandaloneAgent } from '../../shared/types';
import { api } from '../client';
import { useAction } from '../hooks';
import { AVAILABLE, shorten } from '../labels';
import { Overdue } from './activity';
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
        // A command has its own buttons.
        other: newCommand(r) === null ? ['Always allow', 'always', 'For this agent'] : undefined, approve: 'Allow once',
      };
    }
  }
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

export function ApprovalCard({ request, agent }: { request: ApprovalRequest; agent?: AgentInstance }) {
  const [note, setNote] = useState('');
  const { busy, act } = useAction();
  const answer = (d: ApprovalDecision) => act(() => api.resolveApproval(request.id, d));
  const w = wording(request, agent);
  const command = newCommand(request);
  const programs = command === null ? null : request.payload.programs as string[] | null;
  const missing = (request.payload.missing as string[] | undefined) ?? [];
  // For these the title is the summary, and what matters is the message being sent.
  const detail = request.kind === 'permission' || request.kind === 'merge' ? request.summary : request.payload.message as string | undefined;
  return (
    <section className="approval" aria-label="Request">
      <b>{w.title}</b>
      {detail && <pre>{shorten(detail, agent)}</pre>}
      {agent && missing.includes('network') && <NetworkReadWarning agentId={agent.id} />}
      {request.reason && <p>{request.kind === 'budget' ? 'Task' : 'Why'}: {request.reason}</p>}
      {accessWanted(request) && <p className="hint">If you allow it, it is not asked again: it covers everything in that place, commands included, until you remove it in the agent's Permissions tab. Secrets and git data stay hidden.</p>}
      {programs && <p className="hint">Always allow means every use of {programs.map((p, i) => <span key={p}>{i > 0 && ', '}<code>{p}</code></span>)} by {agent?.name ?? 'this agent'} runs without asking, in its sandbox.{missing.includes('network') && ' Using the network still asks each time.'}</p>}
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
  const where = (instanceId: string, projectId: string) => {
    const agent = state.agents.find((a) => a.id === instanceId);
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
