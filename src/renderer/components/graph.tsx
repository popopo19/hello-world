import { AutoBadge } from './yolo';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, onEvent } from '../client';
import type { CheckpointInfo, RestorePreview } from '../../shared/types';
import { Dialog, ErrorContext, useAction } from '../hooks';
import { type ActivityGraph, graphAgents, type GraphNode, layoutGraph, type Placed, readsLabel, SIZE } from '../graph-layout';
import { Markdown } from './markdown';


/** Loads a graph, and again when the backend says it changed. */
function useGraph(method: 'getAgentGraph' | 'getProjectGraph', id: string): ActivityGraph | null {
  const report = useContext(ErrorContext);
  const [graph, setGraph] = useState<ActivityGraph | null>(null);
  useEffect(() => {
    let live = true;
    let newest = 0;
    const go = () => {
      const mine = ++newest;
      api[method](id).then((g) => { if (live && mine === newest) setGraph(g); }, (e: Error) => { if (live) report(e.message); });
    };
    go();
    const stop = onEvent((e) => {
      // 'changed' covers a run starting or stopping; 'graph:changed' says new actions were recorded.
      if (e.type === 'changed' || e.type === 'graph:changed') go();
    });
    return () => { live = false; stop(); };
  }, [method, id, report]);
  return graph;
}

export function AgentGraph({ agentId }: { agentId: string }) {
  const graph = useGraph('getAgentGraph', agentId);
  return <>
    <RecoveryBanner agentId={agentId} />
    <GraphView graph={graph} empty="Nothing recorded yet. Give this agent a task and its actions show up here." />
  </>;
}

/** Shown when an idle agent's last run ended badly and there is a checkpoint to go back to. */
function RecoveryBanner({ agentId }: { agentId: string }) {
  const [info, setInfo] = useState<{ cp: CheckpointInfo; ended: string; runId: string } | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    const show = (v: typeof info) => { setInfo(v); if (!v) setOpen(false); };
    const go = async () => {
      try {
        const [runs, cp] = await Promise.all([api.listRuns(agentId), api.getLastCheckpoint(agentId)]);
        const last = runs[runs.length - 1]; // oldest first
        const bad = last && (last.status === 'failed' || last.status === 'cancelled');
        // Already restored since that run ended: nothing left to offer. Worked out from stored times, so it survives leaving the tab.
        const restored = !!last && cp?.restoredAt != null && last.endedAt != null && cp.restoredAt >= last.endedAt;
        if (live) show(bad && cp && !restored ? { cp, ended: last.status, runId: last.id } : null);
      } catch { if (live) show(null); }
    };
    void go();
    const stop = onEvent((e) => { if (e.type === 'changed' || e.type === 'graph:changed') void go(); });
    return () => { live = false; stop(); };
  }, [agentId]);
  if (!info) return null;
  return (
    <div className="banner recovery" role="status">
      <span>The last run {info.ended === 'cancelled' ? 'was cancelled' : 'failed'}. Last checkpoint: <Markdown text={info.cp.groupLabel} /> at {new Date(info.cp.at).toLocaleTimeString()}</span>
      <button onClick={() => setOpen(true)}>Resume from here</button>
      {open && <RestoreDialog key={info.cp.checkpointId} agentId={agentId} checkpointId={info.cp.checkpointId} label={info.cp.groupLabel} title="Resume from here" onClose={() => setOpen(false)} />}
    </div>
  );
}

export function ProjectGraph({ projectId }: { projectId: string }) {
  const graph = useGraph('getProjectGraph', projectId);
  return (
    <section className="pane">
      <div className="scroll graph-page">
        <h2>Activity graph</h2>
        <GraphView graph={graph} filter empty="Nothing recorded yet. Give an agent a task and its actions show up here." />
      </div>
    </section>
  );
}

function toggle(set: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(set);
  if (!next.delete(id)) next.add(id);
  return next;
}

function GraphView({ graph, filter, empty }: { graph: ActivityGraph | null; filter?: boolean; empty: string }) {
  const [showDiscarded, setShowDiscarded] = useState(false);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set()); // agents switched off
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [readsShown, setReadsShown] = useState<ReadonlySet<string>>(new Set());
  const [restoring, setRestoring] = useState<GraphNode | null>(null);
  const agents = useMemo(() => (graph ? graphAgents(graph) : []), [graph]);
  const layout = useMemo(() => graph && layoutGraph(graph, {
    showDiscarded, expanded, readsShown,
    agents: hidden.size ? new Set(agents.filter((a) => !hidden.has(a.id)).map((a) => a.id)) : undefined,
  }), [graph, showDiscarded, expanded, readsShown, hidden, agents]);

  if (!graph || !layout) return <p className="hint">Loading…</p>;
  const nothing = !graph.nodes.some((n) => n.kind === 'group');
  return (
    <div className="graph">
      <div className="graph-tools">
        {filter && agents.length > 0 && (
          <fieldset className="graph-filter"><legend>Show agents</legend>
            {agents.map((a) => (
              <label key={a.id} className="check"><input type="checkbox" checked={!hidden.has(a.id)} onChange={() => setHidden(toggle(hidden, a.id))} /> {a.name}</label>
            ))}
          </fieldset>
        )}
        <label className="check"><input type="checkbox" checked={showDiscarded} onChange={(e) => setShowDiscarded(e.target.checked)} /> Show discarded history</label>
        <span className="graph-key hint"><i className="k-call" /> call <i className="k-task" /> task <i className="k-old" /> discarded</span>
      </div>
      {nothing && <p className="hint">{empty}</p>}
      <div className="graph-scroll">
        <div className="graph-canvas" style={{ width: layout.width, height: layout.height }}>
          <svg width={layout.width} height={layout.height} aria-hidden="true">
            <defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path className="arrowhead" d="M0 0 L8 4 L0 8 z" /></marker></defs>
            {layout.edges.map((e) => <path key={e.id} d={e.path} className="edge" data-kind={e.kind} data-discarded={e.discarded || undefined} markerEnd="url(#arrow)" />)}
          </svg>
          {layout.items.map((p) => (
            <Box key={p.key} p={p} open={p.node ? expanded.has(p.node.id) : false} reads={readsShown.has(p.groupId ?? '')}
              onOpen={(id) => setExpanded(toggle(expanded, id))} onReads={(id) => setReadsShown(toggle(readsShown, id))} onRestore={setRestoring} />
          ))}
        </div>
      </div>
      {restoring && <RestoreDialog agentId={restoring.agentId!} checkpointId={restoring.checkpointId!} label={restoring.label} onClose={() => setRestoring(null)} />}
    </div>
  );
}

function Box({ p, open, reads, onOpen, onReads, onRestore }: {
  p: Placed; open: boolean; reads: boolean; onOpen: (id: string) => void; onReads: (id: string) => void; onRestore: (n: GraphNode) => void;
}) {
  const style = { left: p.x, top: p.y, width: p.w, height: p.h };
  const n = p.node;
  if (p.type === 'reads') {
    return <div className="gbox reads" style={style}><button className="link" aria-expanded={reads} onClick={() => onReads(p.groupId!)}>{reads ? 'Hide' : 'Show'} {readsLabel(p.count!)}</button></div>;
  }
  if (!n) return null;
  if (p.type === 'group') {
    return (
      <div className="gbox group" style={{ ...style, minHeight: SIZE.group }} data-running={n.running || undefined} data-discarded={n.discarded || undefined} role="group" aria-label="Group of actions">
        <div className="ghead">
          <button className="link" aria-expanded={open} onClick={() => onOpen(n.id)}>{open ? '▾ Hide actions' : '▸ Show actions'}</button>
          {n.running && <span className="status" data-status="running">Running</span>}
          {n.discarded && <span className="hint">discarded</span>}
          {n.autoAllowed && <AutoBadge />}
          {n.checkpointId && !n.discarded && <button className="danger small" onClick={() => onRestore(n)}>Restore to here</button>}
        </div>
        <div className="glabel"><Markdown text={n.label} /></div>
      </div>
    );
  }
  return (
    <div className={`gbox ${p.type}`} style={style} data-event={n.eventKind} data-discarded={n.discarded || undefined}>
      {p.type === 'event' && n.eventKind && <span className="ekind">{n.eventKind}</span>}
      {n.autoAllowed && <AutoBadge />}
      <div className="glabel"><Markdown text={n.label} /></div>
    </div>
  );
}

function RestoreDialog({ agentId, checkpointId, label, title = 'Restore to here', onClose, onDone }: { agentId: string; checkpointId: string; label: string; title?: string; onClose: () => void; onDone?: () => void }) {
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [failed, setFailed] = useState('');
  const { busy, act } = useAction();
  const gone = useRef(false);
  useEffect(() => {
    setPreview(null); setFailed('');
    api.previewRestore(agentId, checkpointId).then((p) => { if (!gone.current) setPreview(p); }, (e: Error) => setFailed(e.message));
    return () => { gone.current = true; };
  }, [agentId, checkpointId]);

  const lost = preview && [
    [preview.groupsLost, 'later step', 'later steps', 'are removed from the graph'],
    [preview.filesChanged, 'file', 'files', 'are changed back to how they were then'],
    [preview.commitsLost, 'commit', 'commits', 'are removed from the agent’s branch'],
    [preview.handedTasks, 'task this agent already gave to another agent', 'tasks this agent already gave to other agents', 'keep running and are not stopped, but will no longer show in this graph'],
    [preview.callsInFlight, 'call still in progress', 'calls still in progress', 'are lost'],
  ] as const;
  return (
    <Dialog title={title} onClose={onClose}>
      {failed ? <p className="warn" role="alert">{failed}</p> : !preview ? <p className="hint">Checking what this would undo…</p> : <>
        <p>Rewinds this agent’s files and conversation to:</p>
        <div className="output"><Markdown text={label} /></div>
        <div className="output"><Markdown text={preview.description} /></div>
        <p className="warn"><b>This will change:</b></p>
        <ul className="lost">
          {lost!.filter(([n]) => n > 0).map(([n, one, many, what]) => <li key={one}>{n} {n === 1 ? one : many} {n === 1 ? what.replace(/^are /, 'is ').replace(/^keep running and are /, 'keeps running and is ') : what}</li>)}
          {lost!.every(([n]) => n === 0) && <li>Nothing else.</li>}
        </ul>
        {!preview.standalone && <p className="hint"><b>What stays:</b> commits already merged to main, board posts and project-doc edits, memories from the discarded runs, and ignored files are not rewound.</p>}
        {preview.includesUserFiles && <p className="warn" role="note">This folder is yours: restoring also removes or overwrites files you changed yourself since this checkpoint.</p>}
        {preview.agentRunning && <p className="warn">The agent is working right now. It will be stopped first.</p>}
      </>}
      <div className="actions">
        <button onClick={onClose}>Cancel</button>
        <button className="danger" disabled={busy || !preview}
          onClick={() => act(async () => {
            const fresh = await api.previewRestore(agentId, checkpointId);
            const seen = preview!;
            const same = (['groupsLost', 'filesChanged', 'commitsLost', 'handedTasks', 'callsInFlight', 'agentRunning'] as const).every((k) => fresh[k] === seen[k]);
            if (!same) { setPreview(fresh); return; } // things changed since the user looked: show the new numbers first
            await api.restoreCheckpoint({ agentId, checkpointId: checkpointId, confirm: true, ...(fresh.agentRunning ? { stopFirst: true } : {}) });
            onDone?.();
            onClose();
          })}>{preview?.agentRunning ? 'Stop agent and restore' : 'Restore'}</button>
      </div>
    </Dialog>
  );
}
