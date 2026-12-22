import type { NamedCall, Project } from '../../shared/types';
import { api } from '../client';
import { useLive } from '../hooks';
import { CALL, count, duration, when } from '../labels';
import { Markdown } from './markdown';

export function Calls({ project }: { project: Project }) {
  const data = useLive(project.id, () => api.callTimeline(project.id));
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
              {data.pairs.map((p, i) => (
                // A pair carries no ids and names can repeat across teams, so the position is part of the key.
                <tr key={`${i}:${p.names.join()}`}className="pair-row"><td>{p.names.join(' and ')}</td><td>{count(p.messages)}</td><td>{count(p.tokens)}</td></tr>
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
        {when(call.createdAt)}
        {call.tokens > 0 && `, ${count(call.tokens)} tokens`}
        {parent && `, while working for ${parent.caller}`}
      </small>
      <Markdown text={call.message} />
      <p className="hint">Why: {call.reason}</p>
      {result && <details className="tool" data-error={call.error ? true : undefined}><summary><span className="tool-name">{call.error ? 'Error' : 'Reply'}</span> <code>{result.split('\n')[0]}</code></summary>{call.error ? <pre className="output">{result}</pre> : <div className="output"><Markdown text={result} /></div>}</details>}
    </article>
  );
}
