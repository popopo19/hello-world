import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type AgentInstance, type ApprovalRequest, REPORT_PREFIX, type Run, type RuntimeEvent, type StoredEvent } from '../../shared/types';
import { api, onEvent } from '../client';
import { NumberInput, useAction } from '../hooks';
import { duration, RUN, shorten } from '../labels';
import { ApprovalCard } from './approval';
import { Markdown } from './markdown';

export function Activity({ agent, approvals, overdue, visible }: { agent: AgentInstance; approvals: ApprovalRequest[]; overdue: string[]; visible: boolean }) {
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
      else if (e.type === 'run-event' && fetched.has(e.runId)) merge(e.runId, [e.stored]);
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
      {overdue.map((id) => <Overdue key={id} agent={agent} runId={id} />)}
      <Composer agent={agent} running={running} last={runs?.at(-1)} busy={busy}
        onStop={() => act(() => api.cancelRun(agent.id))}
        onSend={async (text, resume, minutes) => {
          let sent = false;
          await act(async () => { await api.startRun(agent.id, text, resume, minutes); sent = true; following.current = true; });
          return sent;
        }} />
    </>
  );
}

function Composer(props: {
  agent: AgentInstance; running: boolean; last?: Run; busy: boolean;
  onStop: () => void; onSend: (text: string, resumeRunId?: string, minutes?: number) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [fresh, setFresh] = useState(false);
  const [minutes, setMinutes] = useState<number | null>(null);
  const [sent, setSent] = useState(0); // empties the minutes box
  const canResume = !!props.last?.sessionId;
  const send = async () => {
    if (!text.trim() || props.running || props.busy) return;
    if (await props.onSend(text, canResume && !fresh ? props.last!.id : undefined, minutes ?? undefined)) { setText(''); setFresh(false); setMinutes(null); setSent(sent + 1); }
  };
  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <textarea rows={2} aria-label={`Task for ${props.agent.name}`} value={text} onChange={(e) => setText(e.target.value)}
        placeholder={canResume && !fresh ? `Reply to ${props.agent.name}` : `Give ${props.agent.name} a task`}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
      <div className="row">
        {canResume ? <label className="check"><input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} /> Start fresh, without the earlier conversation</label> : <span />}
        {props.running
          ? <button type="button" className="danger" disabled={props.busy} onClick={props.onStop}>Stop</button>
          : <span className="send">
              <NumberInput key={sent} aria-label="Expected minutes" title="You are told if it takes longer" placeholder="Expected minutes" value={minutes} onChange={setMinutes} />
              <button className="primary" disabled={props.busy || !text.trim()}>Send</button>
            </span>}
      </div>
    </form>
  );
}

export function Overdue({ agent, runId }: { agent: AgentInstance; runId: string }) {
  const { busy, act } = useAction();
  return (
    <section className="approval" aria-label="Taking longer than expected">
      <div className="row between">
        <b>{agent.name} is taking longer than expected</b>
        <span className="links">
          <button className="danger" disabled={busy} onClick={() => act(() => api.cancelRun(agent.id))}>Stop task</button>
          <button className="primary" disabled={busy} onClick={() => act(() => api.keepWaiting(runId))}>Keep waiting</button>
        </span>
      </div>
    </section>
  );
}

function RunView({ agent, run, events }: { agent: AgentInstance; run: Run; events: StoredEvent[] }) {
  const results = new Map(events.flatMap(({ event: e }) => (e.type === 'tool_result' ? [[e.id, e] as const] : [])));
  return (
    <article className="run">
      <Task input={run.input} />
      {blocks(events).map((b) => {
        if (b.text !== undefined) return <Markdown key={b.id} text={b.text} />;
        const tools = b.tools.map((use) => <Tool key={use.id} agent={agent} use={use} result={results.get(use.id)} />);
        return tools.length < 3 ? <div key={b.id} className="tools">{tools}</div> : (
          <details key={b.id} className="tools">
            <summary>{tools.length} steps, last: {toolName(b.tools.at(-1)!)}{b.tools.some((u) => !results.has(u.id)) && run.status === 'running' && '…'}
              {b.tools.some((u) => results.get(u.id)?.isError) && <span className="bad"> (some failed)</span>}</summary>
            {tools}
          </details>
        );
      })}
      {run.status !== 'running' && (
        <div className="outcome" data-status={run.status}>
          {RUN[run.status]}{run.endedAt && ` in ${duration(run.endedAt - run.startedAt)}`}
          {run.status === 'failed' && run.error && <pre className="output">{run.error}</pre>}
        </div>
      )}
    </article>
  );
}

/** What the agent was told to do. Other agents' messages are long, and not the user's, so they start folded up. */
function Task({ input }: { input: string }) {
  if (!input.startsWith(REPORT_PREFIX) && !/^A (question|task) from .+, another agent on this project \(not the user\):\n/.test(input)) return <div className="task">{input}</div>;
  const [first, ...rest] = input.split('\n');
  return (
    <details className="incoming">
      <summary>{first!.replace(REPORT_PREFIX, '').replace(', another agent on this project (not the user):', '')}</summary>
      <div className="output"><Markdown text={rest.join('\n').trim()} /></div>
    </details>
  );
}

type Block = { id: number; text: string } | { id: number; text?: undefined; tools: Use[] };

/** What the agent said, with the tools it used in between gathered together. */
function blocks(events: StoredEvent[]): Block[] {
  const out: Block[] = [];
  for (const { id, event } of events) {
    const last = out.at(-1);
    if (event.type === 'text') { if (event.text.trim()) out.push({ id, text: event.text }); }
    else if (event.type === 'tool_use') { if (last && last.text === undefined) last.tools.push(event); else out.push({ id, tools: [event] }); }
  }
  return out;
}

const toolName = (u: Use) => u.tool.replace(/^mcp__hello-world__/, '').replaceAll('_', ' ');

type Use = Extract<RuntimeEvent, { type: 'tool_use' }>;
type Result = Extract<RuntimeEvent, { type: 'tool_result' }>;

function Tool({ agent, use, result }: { agent: AgentInstance; use: Use; result?: Result }) {
  const input = (use.input ?? {}) as Record<string, unknown>;
  const name = toolName(use);
  const main = [input.command, input.file_path, input.pattern, input.message, input.path].find((v) => typeof v === 'string') as string | undefined;
  return (
    <details className="tool" data-error={result?.isError || undefined}>
      <summary><span className="tool-name">{name}</span> <code>{main && shorten(main.split('\n')[0]!, agent)}</code>{!result && <span className="dots">…</span>}</summary>
      <pre className="output">{Object.entries(input).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')}</pre>
      {result && <pre className="output">{result.output || '(no output)'}</pre>}
    </details>
  );
}
