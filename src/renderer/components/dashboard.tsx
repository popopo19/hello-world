import { useEffect, useRef, useState } from 'react';
import type { AgentWhere, AppState } from '../../shared/api';
import type { AgentInstance, AgentTemplate, FolderPick, Project } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';
import { STATUS } from '../labels';
import { Activity } from './activity';
import { AgentIdentityTab } from './agent-identity';
import { AgentUsageBar } from './agent-usage';
import { Calls } from './calls';
import { Doc } from './doc';
import { Icon } from './icons';
import { YoloSwitch } from './yolo';
import { MemoryTab } from './memory';
import { ProjectFiles } from './project-files';
import { FolderField, MoveAgent, TeamPane, TeamsView, treeOrder, useOrgTeams } from './org-teams';
import { ReorderRow, ReorderStatus, useReorder } from './reorder';
import { Todos } from './todos';

const VIEWS = { teams: 'Teams', calls: 'Calls', todo: 'Tasks', files: 'Files', doc: 'Project' } as const;
const VIEW_ICONS = { teams: 'teams', calls: 'calls', todo: 'todo', files: 'files', doc: 'doc' } as const;
type View = keyof typeof VIEWS;
const isView = (s?: string): s is View => s !== undefined && s in VIEWS;

export function Dashboard({ project, state, focus, openLibrary, yolo }: { project: Project; state: AppState; focus?: string; openLibrary: () => void; yolo: boolean }) {
  const agents = state.agents.filter((a) => a.projectId === project.id);
  const reorder = useReorder(project.id, agents);
  const [selected, setSelected] = useState<View | string | undefined>(focus); // or an agent id
  const [adding, setAdding] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AgentInstance | null>(null);
  const orgTeams = useOrgTeams(project.id);
  const teams = orgTeams ?? [];
  const teamSel = selected?.startsWith('team:') ? teams.find((t) => `team:${t.id}` === selected) : undefined;
  const teamName = (a: AgentInstance) => (a.teamId ? teams.find((t) => t.id === a.teamId)?.name : 'No team');
  const agent = isView(selected) || selected?.startsWith('team:') ? undefined : agents.find((a) => a.id === selected) ?? agents[0];
  const row = (a: AgentInstance) => (
    <ReorderRow key={a.id} r={reorder} agent={a}>
      <button className="item" aria-current={a.id === agent?.id} onClick={() => setSelected(a.id)}
        aria-haspopup="menu" aria-expanded={menuFor === a.id}              onKeyDown={(e) => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); setMenuFor(a.id); } }}
        onContextMenu={(e) => { e.preventDefault(); setMenuFor(a.id); }}>
        <span className="row"><b className="clip">{a.name}</b><Status agent={a} /></span>
        <small className="clip">{a.templateConfig.name}{teamName(a) ? ` · ${teamName(a)}` : ''}</small>
      </button>
      <AgentMenu agent={a} open={menuFor === a.id} setOpen={(o) => setMenuFor(o ? a.id : null)} onDelete={() => { setMenuFor(null); setRemoving(a); }} />
    </ReorderRow>
  );
  const noTeams = orgTeams !== null && orgTeams.length === 0;
  return (
    <main className="split">
      <section className="list">
        <h1 className="clip">{project.name}</h1>
        <small className="clip" title={project.repoPath}>{project.repoPath}</small>
        <YoloSwitch project={project} on={yolo} />
        <div className="agents-head"><div className="side-head">Agents</div>
          <button className="nav" aria-current={selected === 'teams' || !!selected?.startsWith('team:')} onClick={() => setSelected('teams')}><span className="lab"><Icon name="teams" />Teams</span></button></div>
        {reorder.items.map(row)}
        <ReorderStatus r={reorder} />
        {removing && <RemoveAgent agent={removing} onClose={() => setRemoving(null)} />}
        <button className="nav quiet" onClick={() => setAdding(true)}>+ Add agent/s</button>
        <div className="side-head">Project</div>
        {(Object.keys(VIEWS) as View[]).filter((v) => v !== 'teams').map((v) => <button key={v} className="nav" aria-current={selected === v} onClick={() => setSelected(v)}><span className="lab"><Icon name={VIEW_ICONS[v]} />{VIEWS[v]}</span></button>)}
      </section>
      {selected === 'teams' || (noTeams && !agent && !isView(selected)) ? <TeamsView project={project} state={state} teams={teams} onOpen={(id) => setSelected(`team:${id}`)} />
        : teamSel ? <TeamPane key={teamSel.id} team={teamSel} teams={teams} project={project} state={state} onSelectAgent={setSelected} onGone={() => setSelected('teams')} />
        : selected === 'calls' ? <Calls project={project} /> : selected === 'todo' ? <Todos project={project} /> : selected === 'files' ? <ProjectFiles project={project} /> : selected === 'doc' ? <Doc project={project} /> : agent ? <AgentPane key={agent.id} agent={agent} project={project} state={state} /> : (
        <section className="pane empty">
          <h2>No agents yet</h2>
          <p>Add one from your library, or a whole starter pack at once. Each gets its own copy of the code on its own branch.</p>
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

/** One dialog for both: a single agent from the library, or a whole starter pack. */
function AddDialog(props: AddProps) {
  const [tab, setTab] = useState<'agent' | 'team'>('agent');
  return (
    <Dialog title="Add agent/s" onClose={props.onClose}>
      <div className="tabs" role="tablist">
        {(['agent', 'team'] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={t === tab} onClick={() => setTab(t)}>{t === 'agent' ? 'Agents' : 'Starter pack'}</button>
        ))}
      </div>
      {tab === 'agent' ? <AddAgent {...props} /> : <AddTeam {...props} />}
    </Dialog>
  );
}

/** Where the new agent(s) work: one of the project's teams, or floating with their own folder. `where` is null until it is complete. */
function usePlace(projectId: string) {
  const teams = useOrgTeams(projectId);
  const [choice, setChoice] = useState<string | null>(null); // team id, '' = floating, null = the first team
  const [pick, setPick] = useState<FolderPick | null>(null);
  const list = treeOrder(teams ?? []);
  // A chosen team that was deleted meanwhile is no longer valid: fall back to the first team.
  const valid = choice === '' || (choice !== null && list.some((x) => x.team.id === choice));
  const sel = valid ? choice! : list[0]?.team.id ?? '';
  const floating = sel === '';
  const repo = pick?.kind === 'repo' ? pick.repo : null;
  const where: AgentWhere | null = teams === null ? null : floating ? (repo ? { teamId: null, repoPath: repo.path } : null) : { teamId: sel };
  const field = (
    <>
      <label className="field"><span>Team</span>
        <select aria-label="Team" value={sel} onChange={(e) => setChoice(e.target.value)}>
          {list.map(({ team, depth }) => <option key={team.id} value={team.id}>{'  '.repeat(depth)}{team.name}</option>)}
          <option value="">Floating (no team, its own folder)</option>
        </select>
      </label>
      {list.length === 0 && teams !== null && <small className="hint">This project has no teams yet. Create a team, or give the agent its own folder.</small>}
      {floating && <FolderField pick={pick} onPick={setPick} label="The agent's own folder" />}
      {floating && <small className="hint">A floating agent needs its own git folder, not shared with a team or another agent.</small>}
    </>
  );
  return { where, field };
}

function AddAgent(props: AddProps) {
  const { templates } = props.state;
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [name, setName] = useState(templates[0]?.name ?? '');
  const { busy, act } = useAction();
  const place = usePlace(props.project.id);
  return (
    <>
      {templates.length === 0 ? <>
        <p>Your library is empty. Create an agent there first.</p>
        <div className="actions"><button onClick={props.onClose}>Cancel</button><button className="primary" onClick={props.openLibrary}>Open agent library</button></div>
      </> : (
        <form onSubmit={(e) => { e.preventDefault(); void act(async () => props.onAdded(await api.addAgent(props.project.id, templateId, name, place.where ?? undefined))); }}>
          <label className="field"><span>Agent</span>
            <select value={templateId} onChange={(e) => { setTemplateId(e.target.value); setName(templates.find((t) => t.id === e.target.value)!.name); }}>
              {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <label className="field"><span>Name in this project</span><input required value={name} onChange={(e) => setName(e.target.value)} /></label>
          {place.field}
          <div className="actions"><button type="button" onClick={props.onClose}>Cancel</button><button className="primary" disabled={busy || !name.trim() || !place.where}>Add agent</button></div>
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
  const place = usePlace(props.project.id);
  const taken =new Set(props.state.agents.filter((a) => a.projectId === props.project.id).map((a) => a.name.toLowerCase()));
  const names = (there: boolean) => (team?.members ?? []).filter((m) => taken.has(m.name.toLowerCase()) === there).map((m) => m.name).join(', ');
  const fresh = names(false);
  const already = names(true);
  return (
    <>
      {!team ? <>
        <p>You have no starter packs yet. Create one in the agent library first.</p>
        <div className="actions"><button onClick={props.onClose}>Cancel</button><button className="primary" onClick={props.openLibrary}>Open agent library</button></div>
      </> : (
        <form onSubmit={(e) => { e.preventDefault(); void act(async () => props.onAdded((await api.addTeam(props.project.id, team.id, place.where ?? undefined))[0]!)); }}>
          <label className="field"><span>Starter pack</span>
            <select value={team.id} onChange={(e) => setTeamId(e.target.value)}>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <p className="hint">{fresh ? `Adds ${fresh}.` : team.members.length ? 'This project already has every agent in this starter pack.' : 'This starter pack has no agents.'}
            {fresh && already && ` Already in this project: ${already}.`}</p>
          {place.field}
          <div className="actions"><button type="button" onClick={props.onClose}>Cancel</button><button className="primary" disabled={busy || !fresh || !place.where}>Add starter pack</button></div>
        </form>
      )}
    </>
  );
}

function AgentPane({ agent, project, state }: { agent: AgentInstance; project: Project; state: AppState }) {
  const [tab, setTab] = useState<'activity' | 'changes' | 'memory' | 'identity'>('activity');
  const template = agent.templateConfig;
  const teams = useOrgTeams(project.id) ?? [];
  const [moving, setMoving] = useState(false);
  return (
    <section className="pane agent">
      <header>
        <div className="agent-head">
          <div className="row"><h2 className="clip">{agent.name}</h2><Status agent={agent} /></div>
          <AgentUsageBar agentId={agent.id} status={agent.status} />
        </div>
        <div className="row"><small className="clip"><code>{agent.branch}</code>{`, ${template.name}, ${template.model}`}{agent.teamId ? `, team ${teams.find((t) => t.id === agent.teamId)?.name ?? ''}` : ', floating'}</small>
          <button disabled={agent.status !== 'idle'} title={agent.status === 'idle' ? undefined : 'Stop this agent before moving it'} onClick={() => setMoving(true)}>Move agent…</button></div>
        {moving && <MoveAgent agent={agent} teams={teams} onClose={() => setMoving(false)} />}
        <div className="tabs" role="tablist">
          {(['activity', 'changes', 'memory', 'identity'] as const).map((t) => (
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
      {tab === 'identity' && <AgentIdentityTab agentId={agent.id} status={agent.status} footer={<RemoveSection agent={agent} />} />}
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

/** Shown at the end of the Identity tab: the one thing the old Permissions tab held that is not a setting. */
function RemoveSection({ agent }: { agent: AgentInstance }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <section aria-label="Remove from project">
      <h3>Remove from project</h3>
      <p className="hint">Deletes this agent's working copy. Its branch is kept.</p>
      <button type="button" className="danger" disabled={agent.status !== 'idle'} onClick={() => setConfirming(true)}>Remove agent…</button>
      {confirming && <RemoveAgent agent={agent} onClose={() => setConfirming(false)} />}
    </section>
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
