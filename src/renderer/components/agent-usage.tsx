import { useEffect, useState } from 'react';
import type { AgentUsage } from '../../shared/types';
import { api, onEvent } from '../client';
import { count, money } from '../labels';

/** Warn from this share of the budget, the same 80% as the dashboard's budget warning. */
const NEAR = 80;
const NA = 'n/a';
const usd = (n: number | null) => (n === null ? NA : money(n));
const tokens = (n: number | null) => (n === null ? NA : count(n));

/**
 * The agent page header's usage: spend, tokens and budget use, from the usage records the runtime reported ("n/a" where it
 * reported none). Reloads when the agent changes state and each time a usage record arrives, so it moves while the agent works.
 */
export function AgentUsageBar({ agentId, status }: { agentId: string; status: string }) {
  const [u, setU] = useState<AgentUsage | null>(null);
  useEffect(() => {
    let live = true;
    let newest = 0; // answers can arrive out of order
    const go = () => {
      const mine = ++newest;
      api.agentUsage(agentId).then((v) => { if (live && mine === newest) setU(v); }, () => { /* the agent may have just been removed */ });
    };
    go();
    const stop = onEvent((e) => { if (e.type === 'changed' || (e.type === 'run-event' && e.stored.event.type === 'usage')) go(); });
    return () => { live = false; stop(); };
  }, [agentId, status]);
  if (!u) return null;
  const when = u.run?.running ? 'This run' : 'Last run';
  const near = u.budgetPercent !== null && u.budgetPercent >= NEAR;
  return (
    <div className="usage-bar" role="group" aria-label="Agent usage">
      <span className="stat" data-stat="cost"><small>Cost</small> {u.run ? <>{when} {usd(u.run.costUsd)}, total {usd(u.total.costUsd)}</> : <>{usd(u.total.costUsd)}</>}</span>
      <span className="stat" data-stat="tokens"><small>Tokens</small> {u.run ? <>{when} {tokens(u.run.tokens)}, total {tokens(u.total.tokens)}</> : <>{tokens(u.total.tokens)}</>}</span>
      {u.budgetUsd !== null && (
        <span className="stat" data-stat="budget" data-near={near || undefined}>
          <small>Task budget</small> {u.budgetPercent === null ? NA : `${Math.round(u.budgetPercent)}%`} of {money(u.budgetUsd)}
        </span>
      )}
    </div>
  );
}
