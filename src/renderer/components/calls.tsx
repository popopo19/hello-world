import { useContext, useEffect, useState } from 'react';
import type { CallTimeline, NamedCall, Project } from '../../shared/types';
import { api, onEvent } from '../client';
import { ErrorContext } from '../hooks';
import { CALL, duration } from '../labels';

const count = (n: number) => n.toLocaleString();

export function Calls({ project }: { project: Project }) {
  const [data, setData] = useState<CallTimeline | null>(null);
  const report = useContext(ErrorContext);
  useEffect(() => {
    let live = true;
    let newest = 0; // answers can arrive out of order
    const load = () => {
      const mine = ++newest;
      api.callTimeline(project.id).then((d) => { if (live && mine === newest) setData(d); }, (e: Error) => { if (live) report(e.message); });
    };
    load();
    const stop = onEvent((e) => { if (e.type === 'changed') load(); });
    return () => { live = false; stop(); };
  }, [project.id, report]);

  if (!data) return <section className="pane" />;
  return (
    <section className="pane">
      <div className="scroll">
        <h2>Calls between agents</h2>
        {data.calls.length === 0 && <p className="hint">No calls yet. Agents can message each other once you allow it in their permissions.</p>}
        {data.agents.length > 0 && <>
          <h3>Last {data.windowMin} minutes</h3>
          <table>
            <thead><tr><th>Agent</th><th>Messages</th><th>Tokens</th></tr></thead>
            <tbody>
              {data.agents.map((a) => (
                <tr key={a.id}>
                  <td>{a.name}</td>
                  <td data-over={a.messages > a.maxMessages || undefined}>{count(a.messages)} of {count(a.maxMessages)}</td>
                  <td data-over={a.tokens > a.maxTokens || undefined}>{count(a.tokens)} of {count(a.maxTokens)}</td>
                </tr>
              ))}
              {data.pairs.map((p) => (
                <tr key={p.names.join()} className="pair-row"><td>{p.names.join(' and ')}</td><td>{count(p.messages)}</td><td>{count(p.tokens)}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="hint">An agent that goes over its limit waits for you. Letting it continue restarts its count.</p>
        </>}
        {data.calls.length > 0 && <h3>Timeline</h3>}
        {data.calls.map((c) => <CallView key={c.id} call={c} parent={data.calls.find((p) => p.id === c.parentCallId)} />)}
      </div>
    </section>
  );
}

function CallView({ call, parent }: { call: NamedCall; parent?: NamedCall }) {
  const result = call.reply ?? call.error;
  return (
    <article className="call">
      <div className="row">
        <b>{call.caller} {call.kind === 'ask' ? 'asked' : 'gave a task to'} {call.callee}</b>
        <span className="status" data-call={call.status}>{CALL[call.status]}{call.endedAt !== null && ` in ${duration(call.endedAt - call.createdAt)}`}</span>
      </div>
      <small>
        {new Date(call.createdAt).toLocaleString()}
        {call.tokens > 0 && `, ${count(call.tokens)} tokens`}
        {parent && `, while working for ${parent.caller}`}
      </small>
      <div className="say">{call.message}</div>
      <p className="hint">Why: {call.reason}</p>
      {result && <details className="tool" data-error={call.error ? true : undefined}><summary><span className="tool-name">{call.error ? 'Error' : 'Reply'}</span> <code>{result.split('\n')[0]}</code></summary><pre className="output">{result}</pre></details>}
    </article>
  );
}
