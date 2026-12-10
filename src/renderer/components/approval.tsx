import { useState } from 'react';
import type { AppState } from '../../shared/api';
import type { AgentInstance, ApprovalDecision, ApprovalRequest } from '../../shared/types';
import { api } from '../client';
import { useAction } from '../hooks';
import { AVAILABLE, shorten } from '../labels';
import { Overdue } from './activity';

type Scope = Extract<ApprovalDecision, { approved: true }>['scope'];
interface Wording { title: string; deny: string; note: boolean; other?: [label: string, scope: Scope, hint?: string]; approve: string }

function wording(r: ApprovalRequest, agent?: AgentInstance): Wording {
  switch (r.kind) {
    case 'interrupt':
      return { title: r.summary, deny: 'Deny', note: true, other: ['Wait until free', 'queue'], approve: 'Interrupt now' };
    case 'communication':
      return { title: r.summary, deny: 'Stop conversation', note: true, other: ['Double its limit', 'always'], approve: 'Continue' };
    case 'budget':
      return { title: r.summary, deny: 'Stop', note: false, other: ['Double the budget', 'always'], approve: 'Continue without a limit' };
    default: {
      const missing = (r.payload.missing as string[] | undefined) ?? [];
      const names = missing.map((m) => (AVAILABLE.find((a) => a.id === m)?.label ?? m.replaceAll('_', ' ')).toLowerCase());
      const command = (r.payload.action as { kind: string } | undefined)?.kind === 'command';
      return {
        title: `${agent?.name ?? 'An agent'} is asking to ${names.join(' and ') || 'continue'}`, deny: 'Deny', note: true,
        other: ['Always allow', 'always', command ? 'This exact command, for this agent' : 'For this agent'], approve: 'Allow once',
      };
    }
  }
}

export function ApprovalCard({ request, agent }: { request: ApprovalRequest; agent?: AgentInstance }) {
  const [note, setNote] = useState('');
  const { busy, act } = useAction();
  const answer = (d: ApprovalDecision) => act(() => api.resolveApproval(request.id, d));
  const w = wording(request, agent);
  // For these the title is the summary, and what matters is the message being sent.
  const detail = request.kind === 'permission' || request.kind === 'merge' ? request.summary : request.payload.message as string | undefined;
  return (
    <section className="approval" aria-label="Request">
      <b>{w.title}</b>
      {detail && <pre>{shorten(detail, agent)}</pre>}
      {request.reason && <p>{request.kind === 'budget' ? 'Task' : 'Why'}: {request.reason}</p>}
      <div className="row">
        {w.note && <input aria-label="Note if you deny" placeholder="Note if you deny (optional)" value={note} onChange={(e) => setNote(e.target.value)} />}
        <button disabled={busy} onClick={() => answer({ approved: false, message: note.trim() || undefined })}>{w.deny}</button>
        {w.other && <button disabled={busy} title={w.other[2]} onClick={() => answer({ approved: true, scope: w.other![1] })}>{w.other[0]}</button>}
        <button className="primary" disabled={busy} onClick={() => answer({ approved: true, scope: 'once' })}>{w.approve}</button>
      </div>
    </section>
  );
}

/** Everything waiting on the user, in every project. */
export function Inbox({ state, open }: { state: AppState; open: (agent: AgentInstance) => void }) {
  return (
    <main className="page">
      <h1>Approvals</h1>
      {state.approvals.length + state.overdue.length === 0 && <p className="hint">Nothing needs you. Agents that need a decision wait here.</p>}
      {state.overdue.map((o) => {
        const agent = state.agents.find((a) => a.id === o.instanceId);
        return agent && (
          <div key={o.runId} className="request">
            <div className="row"><small>{state.projects.find((p) => p.id === agent.projectId)?.name}</small><button className="link" onClick={() => open(agent)}>Open {agent.name}</button></div>
            <Overdue agent={agent} runId={o.runId} />
          </div>
        );
      })}
      {[...state.approvals].sort((a, b) => a.createdAt - b.createdAt).map((r) => {
        const agent = state.agents.find((a) => a.id === r.instanceId);
        return (
          <div key={r.id} className="request">
            <div className="row">
              <small>{state.projects.find((p) => p.id === r.projectId)?.name}, {new Date(r.createdAt).toLocaleString()}</small>
              {agent && <button className="link" onClick={() => open(agent)}>Open {agent.name}</button>}
            </div>
            <ApprovalCard request={r} agent={agent} />
          </div>
        );
      })}
    </main>
  );
}
