import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentInstance, ApprovalDecision, ApprovalRequest, Run, RuntimeEvent, StoredEvent } from '../../shared/types';
import { api, onEvent } from '../client';
import { useAction } from '../hooks';
import { AVAILABLE, RUN } from '../labels';

export function Activity({ agent, approvals, visible }: { agent: AgentInstance; approvals: ApprovalRequest[]; visible: boolean }) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [events, setEvents] = useState<Record<string, StoredEvent[]>>({});
  const { busy, act } = useAction();
  const running = agent.status === 'running' || agent.status === 'waiting-for-approval';

  useEffect(() => {
    let live = true;
    const fetched = new Set<string>();
    // Live events can arrive before or after a fetch that includes them: merge by id.
    const merge = (runId: string, more: StoredEvent[]) => setEvents((all) => {
      const byId = new Map([...(all[runId] ?? []), ...more].map((e) => [e.id, e]));
      return { ...all, [runId]: [...byId.values()].sort((a, b) => a.id - b.id) };
    });
    const load = async () => {
      const list = await api.listRuns(agent.id).catch(() => null);
      if (!live || !list) return;
      setRuns(list);
      for (const r of list) {
        if (fetched.has(r.id)) continue;
        fetched.add(r.id);
        void api.runEvents(r.id).then((e) => { if (live) merge(r.id, e); }, () => fetched.delete(r.id));
      }
    };
    const stop = onEvent((e) => {
      if (e.type === 'changed') void load();
      else if (fetched.has(e.runId)) merge(e.runId, [e.stored]);
    });
    void load();
    return () => { live = false; stop(); };
  }, [agent.id]);

  // Follow the output, unless the user has scrolled up to read.
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (visible && following.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [runs, events, approvals.length, visible]);

  return (
    <>
      <div className="scroll transcript" ref={scroller} onScroll={(e) => {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      }}>
        {runs?.length === 0 && <p className="hint center">Give {agent.name} a task to get started.</p>}
        {runs?.map((r) => <RunView key={r.id} agent={agent} run={r} events={events[r.id] ?? []} />)}
        {running && !approvals.length && <p className="working" role="status">Working</p>}
      </div>
      {approvals.map((a) => <ApprovalCard key={a.id} request={a} agent={agent} />)}
      <Composer agent={agent} running={running} last={runs?.at(-1)} busy={busy}
        onStop={() => act(() => api.cancelRun(agent.id))}
        onSend={async (text, resume) => {
          let sent = false;
          await act(async () => { await api.startRun(agent.id, text, resume); sent = true; following.current = true; });
          return sent;
        }} />
    </>
  );
}

function Composer(props: {
  agent: AgentInstance; running: boolean; last?: Run; busy: boolean;
  onStop: () => void; onSend: (text: string, resumeRunId?: string) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [fresh, setFresh] = useState(false);
  const canResume = !!props.last?.sessionId;
  const send = async () => {
    if (!text.trim() || props.running || props.busy) return;
    if (await props.onSend(text, canResume && !fresh ? props.last!.id : undefined)) { setText(''); setFresh(false); }
  };
  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <textarea rows={3} aria-label={`Task for ${props.agent.name}`} value={text} onChange={(e) => setText(e.target.value)}
        placeholder={canResume && !fresh ? `Reply to ${props.agent.name}` : `Give ${props.agent.name} a task`}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
      <div className="row">
        {canResume ? <label className="check"><input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} /> Start fresh, without the earlier conversation</label> : <span />}
        {props.running
          ? <button type="button" className="danger" disabled={props.busy} onClick={props.onStop}>Stop</button>
          : <button className="primary" disabled={props.busy || !text.trim()}>Send</button>}
      </div>
    </form>
  );
}

function ApprovalCard({ request, agent }: { request: ApprovalRequest; agent: AgentInstance }) {
  const [note, setNote] = useState('');
  const { busy, act } = useAction();
  const answer = (d: ApprovalDecision) => act(() => api.resolveApproval(request.id, d));
  const action = request.payload.action as { kind: string } | undefined;
  const missing = (request.payload.missing as string[] | undefined) ?? [];
  const names = missing.map((m) => AVAILABLE.find((a) => a.id === m)?.label ?? m).map((s) => s.toLowerCase());
  return (
    <section className="approval" aria-label="Permission request">
      <b>{agent.name} is asking to {names.join(' and ') || 'continue'}</b>
      <pre>{shorten(request.summary, agent)}</pre>
      {request.reason && <p>Why: {request.reason}</p>}
      <div className="row">
        <input aria-label="Note if you deny" placeholder="Note if you deny (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        <button disabled={busy} onClick={() => answer({ approved: false, message: note.trim() || undefined })}>Deny</button>
        <button disabled={busy} title={action?.kind === 'command' ? 'This exact command, for this agent' : 'For this agent'}
          onClick={() => answer({ approved: true, scope: 'always' })}>Always allow</button>
        <button className="primary" disabled={busy} onClick={() => answer({ approved: true, scope: 'once' })}>Allow once</button>
      </div>
    </section>
  );
}

function RunView({ agent, run, events }: { agent: AgentInstance; run: Run; events: StoredEvent[] }) {
  const results = new Map(events.flatMap(({ event: e }) => (e.type === 'tool_result' ? [[e.id, e] as const] : [])));
  return (
    <article className="run">
      <div className="task">{run.input}</div>
      {events.map(({ id, event }) =>
        event.type === 'text' ? <div key={id} className="say">{event.text}</div>
        : event.type === 'tool_use' ? <Tool key={id} agent={agent} use={event} result={results.get(event.id)} /> : null)}
      {run.status !== 'running' && (
        <div className="outcome" data-status={run.status}>
          {RUN[run.status]}{run.endedAt && ` in ${duration(run.endedAt - run.startedAt)}`}
          {run.status === 'failed' && run.error && <pre className="output">{run.error}</pre>}
        </div>
      )}
    </article>
  );
}

type Use = Extract<RuntimeEvent, { type: 'tool_use' }>;
type Result = Extract<RuntimeEvent, { type: 'tool_result' }>;

function Tool({ agent, use, result }: { agent: AgentInstance; use: Use; result?: Result }) {
  const input = (use.input ?? {}) as Record<string, unknown>;
  const name = use.tool.replace(/^mcp__friendship__/, '').replaceAll('_', ' ');
  const main = [input.command, input.file_path, input.pattern, input.message, input.path].find((v) => typeof v === 'string') as string | undefined;
  return (
    <details className="tool" data-error={result?.isError || undefined}>
      <summary><span className="tool-name">{name}</span> <code>{main && shorten(main.split('\n')[0]!, agent)}</code>{!result && <span className="dots">…</span>}</summary>
      <pre className="output">{Object.entries(input).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')}</pre>
      {result && <pre className="output">{result.output || '(no output)'}</pre>}
    </details>
  );
}

/** Paths in the agent's own worktree read better without it. Paths elsewhere stay whole. */
const shorten = (text: string, agent: AgentInstance) => text.replaceAll(agent.worktreePath + '/', '');

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
