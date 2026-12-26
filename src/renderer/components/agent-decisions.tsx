import type { AppState } from '../../shared/api';
import { labeller } from '../../shared/agent-label';
import type { StandaloneAgent } from '../../shared/types';
import { shorten } from '../labels';

/** Requests an approval agent answered for the user. Everything agents wrote is shown as plain text. Nothing when there are none. */
export function AgentDecisions({ state, standalone }: { state: AppState; standalone: StandaloneAgent[] }) {
  const decisions = state.agentDecisions;
  if (decisions.length === 0) return null;
  const label = labeller(state);
  return (
    <details className="decisions">
      <summary>Decided by agents ({decisions.length})</summary>
      <ul className="home-list" aria-label="Decided by agents">
        {decisions.map((d) => {
          const agent = state.agents.find((a) => a.id === d.instanceId) ?? state.clones.find((a) => a.id === d.instanceId);
          const name = agent ? label(agent.id, agent.name) : standalone.find((a) => a.id === d.instanceId)?.name ?? 'An agent';
          return (
            <li key={d.id}>
              <div className="row"><b className="clip">{name}</b><span className="verdict" data-approved={d.approved}>{d.approved ? 'Approved' : 'Denied'}</span></div>
              <code className="clip" title={d.summary}>{shorten(d.summary, agent)}</code>
              <p>{label(d.by.agentId, d.by.name)}: {d.by.reason}</p>
              <small>{new Date(d.at).toLocaleString()}</small>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
