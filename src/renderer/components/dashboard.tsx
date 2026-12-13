import { useEffect, useRef, useState } from 'react';
import type { AppState } from '../../shared/api';
import type { AgentInstance, AgentTemplate, Project } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction, useOnce } from '../hooks';
import { STATUS } from '../labels';
import { Activity } from './activity';
import { AgentIdentityTab } from './agent-identity';
import { Calls } from './calls';
import { Doc } from './doc';
import { Icon } from './icons';
import { YoloSwitch } from './yolo';
import { loadSetup } from './library';
import { MemoryTab } from './memory';
import { PermissionEditor } from './permissions';
import { ProjectFiles } from './project-files';
import { ReadAccess } from './read-access';
import { ReorderRow, ReorderStatus, useReorder } from './reorder';
import { warnings } from './runtime';
import { Todos } from './todos';

const VIEWS = { calls: 'Calls', todo: 'To-do', files: 'Files', doc: 'Project doc' } as const;
const VIEW_ICONS = { calls: 'calls', todo: 'todo', files: 'files', doc: 'doc' } as const;
type View = keyof typeof VIEWS;
const isView = (s?: string): s is View => s !== undefined && s in VIEWS;

export function Dashboard({ project, state, focus, openLibrary, yolo }: { project: Project; state: AppState; focus?: string; openLibrary: () => void; yolo: boolean }) {
  const agents = state.agents.filter((a) => a.projectId === project.id);
  const reorder = useReorder(project.id, agents);
  const [selected, setSelected] = useState<View | string | undefined>(focus); // or an agent id
  const [adding, setAdding] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AgentInstance | null>(null);
  const agent = isView(selected) ? undefined : agents.find((a) => a.id === selected) ?? agents[0];
  return (
    <main className="split">
      <section className="list">
        <h1 className="clip">{project.name}</h1>
        <small className="clip" title={project.repoPath}>{project.repoPath}</small>
        <YoloSwitch project={project} on={yolo} />
        <div className="side-head">Agents</div>
        {reorder.items.map((a) => (
          <ReorderRow key={a.id} r={reorder} agent={a}>
            <button className="item" aria-current={a.id === agent?.id} onClick={() => setSelected(a.id)}
              aria-haspopup="menu" aria-expanded={menuFor === a.id}              onKeyDown={(e) => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); setMenuFor(a.id); } }}
              onContextMenu={(e) => { e.preventDefault(); setMenuFor(a.id); }}>
              <span className="row"><b className="clip">{a.name}</b><Status agent={a} /></span>
              <small className="clip">{a.templateConfig.name}</small>
            </button>
            <AgentMenu agent={a} open={menuFor === a.id} setOpen={(o) => setMenuFor(o ? a.id : null)} onDelete={() => { setMenuFor(null); setRemoving(a); }} />
          </ReorderRow>
        ))}
        <ReorderStatus r={reorder} />
        {removing && <RemoveAgent agent={removing} onClose={() => setRemoving(null)} />}
        <button className="nav quiet" onClick={() => setAdding(true)}>+ Add agent/s</button>
        <div className="side-head">Project</div>
        {(Object.keys(VIEWS) as View[]).map((v) => <button key={v} className="nav" aria-current={selected === v} onClick={() => setSelected(v)}><span className="lab"><Icon name={VIEW_ICONS[v]} />{VIEWS[v]}</span></button>)}
      </section>
      {selected === 'calls' ? <Calls project={project} /> : selected === 'todo' ? <Todos project={project} /> : selected === 'files' ? <ProjectFiles project={project} /> : selected === 'doc' ? <Doc project={project} /> : agent ? <AgentPane key={agent.id} agent={agent} project={project} state={state} /> : (
        <section className="pane empty">
          <h2>No agents yet</h2>
          <p>Add one from your library, or a whole team at once. Each gets its own copy of the code on its own branch.</p>
          <div className="actions">
            <button className="primary" onClick={() => setAdding(true)}>Add agent/s</button>
          </div>
        </section>
      )}
      {adding && <AddDialog project={project} state={state} openLibrary={openLibrary} onClose={() => setAdding(false)}
        onAdded={(a) => { setSelected(a.id); setAdding(false); }} />}
    </main>
  );
}

/** The row menu with one item, Delete. Opened by right-click, or the ContextMenu key / Shift+F10 on the focused row. Escape or a click elsewhere closes it. */
function AgentMenu({ agent, open, setOpen, onDelete }: { agent: AgentInstance; open: boolean; setOpen: (o: boolean) => void; onDelete: () => void }) {
  const wrap = useRef<HTMLDivElement>(null);
  const idle = agent.status === 'idle';
  const backToRow = () => wrap.current?.parentElement?.querySelector<HTMLElement>('.item')?.focus();
  useEffect(() => {
    if (!open) return;
    wrap.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
    const away = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  return (
    <div className="agent-menu" ref={wrap} onKeyDown={(e) => { if (open && e.key === 'Escape') { e.stopPropagation(); setOpen(false); backToRow(); } }}>
      {open && (
        <div role="menu" aria-label={`${agent.name} actions`} className="menu-pop">
          <button role="menuitem" type="button" className="danger" aria-disabled={!idle}
            onClick={() => { if (idle) onDelete(); }}>Delete</button>
          {!idle && <small>Stop this agent before deleting it.</small>}
        </div>
      )}
    </div>
  );
}

function Status({ agent }: { agent: AgentInstance }) {
  return <span className="status" data-status={agent.status}>{STATUS[agent.status]}</span>;
}

interface AddProps { project: Project; state: AppState; openLibrary: () => void; onClose: () => void; onAdded: (a: AgentInstance) => void }

/** One dialog for both: a single agent from the library, or a whole team. */
function AddDialog(props: AddProps) {
  const [tab, setTab] = useState<'agent' | 'team'>('agent');
  return (
    <Dialog title="Add agent/s" onClose={props.onClose}>
      <div className="tabs" role="tablist">
        {(['agent', 'team'] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={t === tab} onClick={() => setTab(t)}>{t === 'agent' ? 'Agents' : 'Team'}</button>
        ))}
      </div>
      {tab === 'agent' ? <AddAgent {...props} /> : <AddTeam {...props} />}
    </Dialog>
  );
}

function AddAgent(props: AddProps) {
  const { templates } = props.state;
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [name, setName] = useState(templates[0]?.name ?? '');
  const { busy, act } = useAction();
  return (
    <>
      {templates.length === 0 ? <>
        <p>Your library is empty. Create an agent there first.</p>
        <div className="actions"><button onClick={props.onClose}>Cancel</button><button className="primary" onClick={props.openLibrary}>Open agent library</button></div>
      </> : (
        <form onSubmit={(e) => { e.preventDefault(); void act(async () => props.onAdded(await api.addAgent(props.project.id, templateId, name))); }}>
          <label className="field"><span>Agent</span>
            <select value={templateId} onChange={(e) => { setTemplateId(e.target.value); setName(templates.find((t) => t.id === e.target.value)!.name); }}>
              {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <label className="field"><span>Name in this project</span><input required value={name} onChange={(e) => setName(e.target.value)} /></label>
          <div className="actions"><button type="button" onClick={props.onClose}>Cancel</button><button className="primary" disabled={busy || !name.trim()}>Add agent</button></div>
        </form>
      )}
    </>
  );
}

function AddTeam(props: AddProps) {
  const { teams } = props.state;
  const [teamId, setTeamId] = useState(teams[0]?.id ?? '');
  const team = teams.find((t) => t.id === teamId) ?? teams[0];
  const { busy, act } = useAction();
  const taken = new Set(props.state.agents.filter((a) => a.projectId === props.project.id).map((a) => a.name.toLowerCase()));
  const names = (there: boolean) => (team?.members ?? []).filter((m) => taken.has(m.name.toLowerCase()) === there).map((m) => m.name).join(', ');
  const fresh = names(false);
  const already = names(true);
  return (
    <>
      {!team ? <>
        <p>You have no teams yet. Create one in the agent library first.</p>
        <div className="actions"><button onClick={props.onClose}>Cancel</button><button className="primary" onClick={props.openLibrary}>Open agent library</button></div>
      </> : (
        <form onSubmit={(e) => { e.preventDefault(); void act(async () => props.onAdded((await api.addTeam(props.project.id, team.id))[0]!)); }}>
          <label className="field"><span>Team</span>
            <select value={team.id} onChange={(e) => setTeamId(e.target.value)}>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <p className="hint">{fresh ? `Adds ${fresh}.` : team.members.length ? 'This project already has every agent in this team.' : 'This team has no agents.'}
            {fresh && already && ` Already in this project: ${already}.`}</p>
          <div className="actions"><button type="button" onClick={props.onClose}>Cancel</button><button className="primary" disabled={busy || !fresh}>Add team</button></div>
        </form>
      )}
    </>
  );
}

function AgentPane({ agent, project, state }: { agent: AgentInstance; project: Project; state: AppState }) {
  const [tab, setTab] = useState<'activity' | 'changes' | 'memory' | 'permissions' | 'identity'>('activity');
  const template = agent.templateConfig;
  return (
    <section className="pane agent">
      <header>
        <div className="row"><h2 className="clip">{agent.name}</h2><Status agent={agent} /></div>
        <small className="clip"><code>{agent.branch}</code>{`, ${template.name}, ${template.model}`}</small>
        <div className="tabs" role="tablist">
          {(['activity', 'changes', 'memory', 'permissions', 'identity'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={t === tab} onClick={() => setTab(t)}><Icon name={t} />{t[0]!.toUpperCase() + t.slice(1)}</button>
          ))}
        </div>
      </header>
      {/* Stays mounted so a half-written task survives switching tabs. */}
      <div className="tab-body" hidden={tab !== 'activity'}>
        <Activity agent={agent} approvals={state.approvals.filter((a) => a.instanceId === agent.id)}
          overdue={state.overdue.filter((o) => o.instanceId === agent.id).map((o) => o.runId)} visible={tab === 'activity'} />
      </div>
      {tab === 'changes' && <Changes key={agent.status === 'idle' ? 'idle' : 'busy'} agent={agent} project={project} />}
      {tab === 'memory' && <MemoryTab agent={agent} />}
      {tab === 'permissions' && <AgentSettings agent={agent} />}
      {tab === 'identity' && <AgentIdentityTab agentId={agent.id} status={agent.status} />}
    </section>
  );
}

function Changes({ agent, project }: { agent: AgentInstance; project: Project }) {
  const [data, setData] = useState<{ diff: string; uncommitted: string } | null>(null);
  const { busy, act } = useAction();
  const [message, setMessage] = useState('');
  const [done, setDone] = useState('');
  const load = () => act(async () => setData(await api.branchChanges(agent.id)));
  const git = (fn: () => Promise<string>) => act(async () => {
    setDone('');
    setDone(await fn());
    setData(await api.branchChanges(agent.id));
  });
  const idle = agent.status === 'idle';
  useEffect(() => { void load(); }, []);
  if (!data) return <div className="scroll"><p className="hint">{busy ? 'Loading…' : ''}</p></div>;
  return (
    <div className="scroll">
      <div className="row"><h3>Not committed</h3><button onClick={load} disabled={busy}>Refresh</button></div>
      {data.uncommitted ? <>
        <pre className="output">{data.uncommitted}</pre>
        <form className="row" onSubmit={(e) => { e.preventDefault(); void git(async () => { const id = await api.commitAgent(agent.id, message); setMessage(''); return `Committed as ${id}.`; }); }}>
          <input aria-label="Commit message" placeholder="Commit message" value={message} onChange={(e) => setMessage(e.target.value)} />
          <button disabled={busy || !idle || !message.trim()}>Commit changes</button>
        </form>
      </> : <p className="hint">Nothing.</p>}
      <div className="row section"><h3>Committed, not yet in {project.defaultBranch}</h3>
        <span className="links">
          <button disabled={busy || !idle} title={`Replay this work on top of the latest ${project.defaultBranch}`}
            onClick={() => git(async () => { await api.rebaseAgent(agent.id); return `Up to date with ${project.defaultBranch}.`; })}>Update from {project.defaultBranch}</button>
          <button className="primary" disabled={busy || !data.diff}
            onClick={() => git(async () => `Merged into ${project.defaultBranch} as ${await api.mergeAgent(agent.id)}.`)}>Merge into {project.defaultBranch}</button>
        </span>
      </div>
      {done && <p className="hint" role="status">{done}</p>}
      {data.diff ? <pre className="output diff">{data.diff.split('\n').map((line, i) => <span key={i} data-line={lineKind(line)}>{line + '\n'}</span>)}</pre> : <p className="hint">Nothing.</p>}
    </div>
  );
}
const lineKind = (l: string) =>
  /^(diff |index |\+\+\+ |--- |new file|deleted file)/.test(l) ? 'meta' : l.startsWith('@@') ? 'hunk' : l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : undefined;

function AgentSettings({ agent }: { agent: AgentInstance }) {
  const template = agent.templateConfig;
  const base = agent.templatePermissions;
  const setup = useOnce(loadSetup);
  const [draft, setDraft] = useState(agent.overrides);
  // "Always allow" can change these from outside; reload unless there are edits to lose.
  const [saved, setSaved] = useState(agent.overrides);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const [loads, setLoads] = useState(0);
  if (!same(saved, agent.overrides)) {
    setSaved(agent.overrides);
    if (same(draft, saved)) { setDraft(agent.overrides); setLoads(loads + 1); }
  }
  const [confirming, setConfirming] = useState(false);
  const { busy, act } = useAction();
  const problems = setup ? warnings(setup.runtimes.find((r) => r.id === template.runtime), template.runtime, template.provider, { ...base.modes, ...draft.modes }, setup.view) : [];
  return (
    <div className="scroll narrow">
      <p className="hint">Exceptions for this agent only. They take effect immediately, even while it works.</p>
      {problems.length > 0 && <ul className="notes" aria-label="Warnings">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      <ReadAccess agent={agent} mode={{ ...base.modes, ...draft.modes }.read_extra ?? 'ask'} network={{ ...base.modes, ...draft.modes }.network ?? 'ask'} />
      <PermissionEditor key={loads} value={draft} base={base} onChange={setDraft} />
      <div className="actions">
        <button className="primary" disabled={busy || same(draft, agent.overrides)} onClick={() => act(() => api.setOverrides(agent.id, draft))}>Save permissions</button>
      </div>
      <h3>Remove from project</h3>
      <p className="hint">Deletes this agent's working copy. Its branch is kept.</p>
      <button className="danger" disabled={agent.status !== 'idle'} onClick={() => setConfirming(true)}>Remove agent…</button>
      {confirming && <RemoveAgent agent={agent} onClose={() => setConfirming(false)} />}
    </div>
  );
}

function RemoveAgent({ agent, onClose }: { agent: AgentInstance; onClose: () => void }) {
  const { busy, act } = useAction();
  const [uncommitted, setUncommitted] = useState<string | null>(null);
  useEffect(() => { void act(async () => setUncommitted((await api.branchChanges(agent.id)).uncommitted)); }, []);
  return (
    <Dialog title={`Remove ${agent.name}?`} onClose={onClose}>
      <p>This deletes {agent.name}'s working copy and takes it out of the project. Its branch <code>{agent.branch}</code> is kept.</p>
      {uncommitted && <><p className="warn">These uncommitted changes will be lost:</p><pre className="output">{uncommitted}</pre></>}
      <div className="actions">
        <button onClick={onClose}>Cancel</button>
        <button className="danger" disabled={busy || uncommitted === null}
          onClick={() => act(async () => { await api.deleteAgent(agent.id, uncommitted !== ''); onClose(); })}>
          {uncommitted ? 'Discard changes and remove' : 'Remove agent'}
        </button>
      </div>
    </Dialog>
  );
}
