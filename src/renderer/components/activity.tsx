import { type DragEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type AgentInstance, type ApprovalRequest, ATTACH_MAX_FILES, parseAttached, type ProjectFileInfo, REPORT_PREFIX, type Run, type RuntimeEvent, type StagedAttachment, type StoredEvent } from '../../shared/types';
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
        onSend={async (text, resume, minutes, attachmentIds) => {
          let sent = false;
          await act(async () => { await api.startRun(agent.id, text, resume, minutes, attachmentIds); sent = true; following.current = true; });
          return sent;
        }} />
    </>
  );
}

const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.ceil(n / 1024))} KB`);

function Composer(props: {
  agent: AgentInstance; running: boolean; last?: Run; busy: boolean;
  onStop: () => void; onSend: (text: string, resumeRunId?: string, minutes?: number, attachmentIds?: string[]) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [fresh, setFresh] = useState(false);
  const [minutes, setMinutes] = useState<number | null>(null);
  const [sent, setSent] = useState(0); // empties the minutes box
  const [files, setFiles] = useState<StagedAttachment[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [menu, setMenu] = useState<'closed' | 'source' | 'project'>('closed');
  const [projectFiles, setProjectFiles] = useState<ProjectFileInfo[]>([]);
  const [over, setOver] = useState(false);
  const canResume = !!props.last?.sessionId;
  const standalone = !!props.agent.folderKind || !props.agent.projectId; // a standalone agent's page passes no project
  const agentId = props.agent.id;
  const take = (r: { staged: StagedAttachment[]; errors: string[] }) => { setFiles((f) => [...f, ...r.staged]); setProblems(r.errors); };
  const attach = async (go: () => Promise<{ staged: StagedAttachment[]; errors: string[] }>) => {
    setMenu('closed');
    try { take(await go()); } catch (e) { setProblems([(e as Error).message]); }
  };
  const send = async () => {
    if (!text.trim() || props.running || props.busy) return;
    if (await props.onSend(text, canResume && !fresh ? props.last!.id : undefined, minutes ?? undefined, files.map((f) => f.id))) { setText(''); setFresh(false); setMinutes(null); setSent(sent + 1); setFiles([]); setProblems([]); }
  };
  const drop = (e: DragEvent<HTMLFormElement>) => {
    e.preventDefault();
    setOver(false);
    const paths = [...e.dataTransfer.files].map((f) => window.helloWorld.pathForFile?.(f) ?? '');
    if (paths.some((p) => !p)) setProblems(['That is not a file on this computer, so it cannot be attached.']);
    const real = paths.filter(Boolean);
    if (real.length) void attach(() => api.attachmentsDrop({ agentId, paths: real }));
  };
  return (
    <form className="composer" data-drop={over || undefined} onSubmit={(e) => { e.preventDefault(); void send(); }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setOver(true); } }} onDragLeave={() => setOver(false)} onDrop={drop}>
      {files.length > 0 && (
        <ul className="attached" aria-label="Attached files">
          {files.map((f) => (
            <li key={f.id} className="chip">
              <span>{f.name}</span> <span className="soft">{size(f.size)}</span>
              <button type="button" className="icon-btn" aria-label={`Remove ${f.name}`} title="Remove"
                onClick={() => { setFiles((all) => all.filter((x) => x.id !== f.id)); void api.attachmentsRemove({ agentId, id: f.id }).catch(() => {}); }}>×</button>
            </li>
          ))}
        </ul>
      )}
      {problems.map((p) => <p key={p} className="bad" role="alert">{p}</p>)}
      <textarea rows={2} aria-label={`Task for ${props.agent.name}`} value={text} onChange={(e) => setText(e.target.value)}
        placeholder={canResume && !fresh ? `Reply to ${props.agent.name}` : `Give ${props.agent.name} a task`}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
      {!props.running && (
        <div className="row attach-row">
          <span className="attach">
            <button type="button" disabled={props.busy || files.length >= ATTACH_MAX_FILES} aria-haspopup="menu" aria-expanded={menu !== 'closed'}
              onClick={() => { if (menu !== 'closed') setMenu('closed'); else if (standalone) void attach(() => api.attachmentsPick({ agentId })); else setMenu('source'); }}>
              Attach files
            </button>
            {menu === 'source' && (
              <span className="attach-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => void attach(() => api.attachmentsPick({ agentId }))}>From this computer…</button>
                <button type="button" role="menuitem" onClick={() => void api.projectFilesList(props.agent.projectId).then((r) => {
                  if (r.files.length) { setProjectFiles(r.files); setMenu('project'); } else { setMenu('closed'); setProblems(["This project's Files tab has no files yet."]); }
                }, (e: Error) => setProblems([e.message]))}>From the project's Files tab…</button>
              </span>
            )}
          </span>
          <span className="hint">Up to {ATTACH_MAX_FILES} files, 20 MB each. {props.agent.name} can read them for this message only.</span>
        </div>
      )}
      {menu === 'project' && (
        <ul className="attach-files" aria-label="Project files">
          {projectFiles.map((f) => (
            <li key={f.name}><button type="button" disabled={files.some((x) => x.name === f.name)} onClick={() => void attach(() => api.attachmentsFromProject({ agentId, names: [f.name] }))}>{f.name} <span className="soft">{size(f.size)}</span></button></li>
          ))}
        </ul>
      )}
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

/** How the core opens a call from an agent of the same project, or from one across a connection (see Calls.reach). */
const CALL_OPENING = /^(A (?:question|task) from .+), (?:another agent on this project \(not the user\)|an agent the user connected you with \(not the user\)\. Only text passes between you: neither can open the other's files or branches):\n/;

/** What the agent was told to do. Other agents' messages are long, and not the user's, so they start folded up. */
export function Task({ input }: { input: string }) {
  const attached = parseAttached(input);
  if (attached) {
    return (
      <div className="task">
        {attached.text}
        <ul className="attached" aria-label="Attached files">{attached.names.map((n) => <li key={n} className="chip">{n}</li>)}</ul>
      </div>
    );
  }
  const call = CALL_OPENING.exec(input);
  if (!input.startsWith(REPORT_PREFIX) && !call) return <div className="task">{input}</div>;
  const [first, ...rest] = input.split('\n');
  return (
    <details className="incoming">
      <summary>{call ? call[1] : first!.replace(REPORT_PREFIX, '')}</summary>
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
  const line = main?.split('\n')[0]; // the tooltip has it whole: the summary drops the worktree prefix and is cut by CSS
  return (
    <details className="tool" data-error={result?.isError || undefined}>
      <summary><span className="tool-name">{name}</span> <code title={line}>{line && shorten(line, agent)}</code>{!result && <span className="dots">…</span>}</summary>
      <pre className="output">{Object.entries(input).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')}</pre>
      {result && <pre className="output">{result.output || '(no output)'}</pre>}
    </details>
  );
}
