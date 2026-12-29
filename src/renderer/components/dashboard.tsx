import { Fragment, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { groupCount, groupWords } from '../../shared/groups';
import { labeller, packNames } from '../../shared/agent-label';
import { CloneSettings } from './clones-field';
import type { AgentWhere, AppState } from '../../shared/api';
import type { AgentInstance, AgentTemplate, FolderPick, OrgTeam, Project, TemplateConfig } from '../../shared/types';
import { api } from '../client';
import { useRemembered } from '../view-memory';
import { Dialog, ErrorContext, useAction, useOnce } from '../hooks';
import { ConfigFields, useConfigFields } from './config-fields';
import { blank, loadSetup, type Setup } from './library';
import { columnText, shownAgent, shownStatus, statusTitle } from '../labels';
import { StatusLabel } from './status-label';
import { Activity } from './activity';
import { AgentIdentityTab } from './agent-identity';
import { AgentUsageBar } from './agent-usage';
import { Calls } from './calls';
import { Doc } from './doc';
import { Icon } from './icons';
import { YoloSwitch } from './yolo';
import { MemoryTab } from './memory';
import { ProjectFiles, type FileJump } from './project-files';
import { ProjectFileContext, shownFileName } from './markdown';
import { CloneMergeNotice } from './clone-merge';
import { CreateTeamForm, FolderField, MoveAgent, TeamDeletedNotice, TeamPane, TeamRow, treeOrder, useOrgTeams } from './org-teams';
import { ReorderRow, ReorderStatus, useReorder, type Reorder } from './reorder';
import { TerminalPanel } from './terminal';
import { Todos } from './todos';

const VIEWS = { calls: 'Calls', todo: 'Tasks', files: 'Files', doc: 'Project' } as const;
const VIEW_ICONS = { calls: 'calls', todo: 'todo', files: 'files', doc: 'doc' } as const;
type View = keyof typeof VIEWS;
const isView = (s?: string): s is View => s !== undefined && s in VIEWS;

export function Dashboard({ project, state, focus, openLibrary, yolo }: { project: Project; state: AppState; focus?: string; openLibrary: () => void; yolo: boolean }) {
  const agents = state.agents.filter((a) => a.projectId === project.id);
  const label = labeller(state);
  const reorder = useReorder(project.id, agents);
  const [selected, keepSelected] = useRemembered<View | string | undefined>(`selected:${project.id}`, undefined, focus); // or an agent id
  // The tab of the agent on screen. A jump to an agent starts at Activity (where approvals are), as does choosing another one.
  const [keptTab, setKeptTab] = useRemembered<{ agentId: string; tab: AgentTab } | null>(`tab:${project.id}`, null, focus ? { agentId: focus, tab: 'activity' } : undefined);
  const setSelected = (next: string) => { if (next !== selected) setKeptTab(null); keepSelected(next); };
  // A link to a project file, in any of this page's Markdown. Not remembered: it is used once.
  const [fileJump, setFileJump] = useState<FileJump | null>(null);
  const clicks = useRef(0);
  const report = useContext(ErrorContext);
  const openFile = useCallback((name: string) => {
    const n = ++clicks.current;
    api.projectFilesList(project.id).then(({ files }) => {
      if (n !== clicks.current) return;
      if (!files.some((f) => f.name === name)) { report(`There is no file named “${shownFileName(name)}” in this project. It may have been deleted or renamed.`); return; }
      report('');
      setKeptTab(null);
      keepSelected('files');
      setFileJump({ name, n });
    }, (e: Error) => report(e.message));
  }, [project.id, report]);
  const [adding, setAdding] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AgentInstance | null>(null);
  const [removingOne, setRemovingOne] = useState<{ id: string; name: string } | null>(null);
  const orgTeams = useOrgTeams(project.id);
  const teams = orgTeams ?? [];
  const teamSel = selected?.startsWith('team:') ? teams.find((t) => `team:${t.id}` === selected) : undefined;
  // A team selection whose team is gone (or never existed) counts as no selection.
  const sel = selected?.startsWith('team:') && orgTeams && !teamSel ? undefined : selected;
  const [terminal, setTerminal] = useRemembered(`terminal:${project.id}`, false);
  const terminalClicked = useRef(false); // a panel that is only being restored does not take the keyboard
  const [skipped, setSkipped] = useState<string[] | null>(null);
  const [hintTeam, setHintTeam] = useState<string | null>(null);
  useEffect(() => { if (hintTeam && selected !== `team:${hintTeam}`) setHintTeam(null); }, [selected]);
  const teamGone = (id: string, skip?: string[]) => { keepSelected((s) => (s === `team:${id}` ? undefined : s)); if (skip) setSkipped(skip); };
  const agent = isView(sel) || sel?.startsWith('team:') ? undefined : agents.find((a) => a.id === sel) ?? state.clones.find((a) => a.id === sel && a.projectId === project.id) ?? agents[0];
  // The agent shown by default counts as chosen, so reordering the list later does not change what is shown.
  // `selected`, not `sel`: a team just created is not in the list yet, and must stay selected.
  useEffect(() => { if (selected === undefined && agent) keepSelected(agent.id); }, [selected, agent?.id]);
  const [expanded, setExpanded] = useRemembered<Set<string>>(`expanded:${project.id}`, new Set());
  const [collapsed, setCollapsed] = useRemembered<Set<string>>(`collapsed:${project.id}`, new Set());
  // A jump to an agent opens the teams around it, so its row is on screen. Once, when the teams have loaded.
  const reveal = useRef(focus);
  useEffect(() => {
    if (!reveal.current || !orgTeams) return;
    const target = [...agents, ...state.clones].find((a) => a.id === reveal.current);
    reveal.current = undefined;
    setCollapsed((s) => {
      const n = new Set(s);
      for (let t = orgTeams.find((x) => x.id === target?.teamId); t; t = orgTeams.find((x) => x.id === t!.parentTeamId)) n.delete(t.id);
      return n;
    });
  }, [orgTeams]);
  const [movingAgent, setMovingAgent] = useState<AgentInstance | null>(null);
  const [addOpts, setAddOpts] = useState<{ tab?: AddTab; teamId?: string; parentId?: string }>({});
  // Reordering stays inside one group: a view of the shared order that only sees (and moves among) the group's agents.
  const groupOf = (items: AgentInstance[]): Reorder<AgentInstance> => {
    const ids = items.map((a) => a.id);
    return {
      ...reorder, items,
      move: (id, to) => { const target = ids[to]; if (target !== undefined) reorder.move(id, reorder.items.findIndex((a) => a.id === target), ids); },
      setOver: (o) => { if (!reorder.dragId || ids.includes(reorder.dragId)) reorder.setOver(o); },
      // A drop counts only when the drag started in this group and the pointer last hovered a row of it.
      drop: () => { if (reorder.dragId && ids.includes(reorder.dragId) && reorder.over && ids.includes(reorder.over.id)) reorder.drop(ids); else reorder.endDrag(); },
    };
  };
  const isGroup = (a: AgentInstance) => (a.cloneCount ?? 1) > 1;
  // A clone's list entry (CloneInfo) has no reason; the full agent does.
  const full = (c: { id: string; status: AgentInstance['status'] }): Pick<AgentInstance, 'status' | 'waiting'> =>
    state.agents.find((x) => x.id === c.id) ?? state.clones.find((x) => x.id === c.id) ?? c;
  const membersOf = (a: AgentInstance) => (a.clones ?? [a]).map(full);
  const row = (a: AgentInstance, group: Reorder<AgentInstance> = reorder) => (
    <Fragment key={a.id}>
    <ReorderRow r={group} agent={a}>
      <button className="item" aria-current={a.id === agent?.id || a.id === agent?.cloneOf}
        {...(isGroup(a) ? { 'aria-expanded': expanded.has(a.id), 'aria-controls': `clones-${a.id}` } : {})}
        onClick={() => { setSelected(a.id); if (isGroup(a)) setExpanded((s) => { const n = new Set(s); if (n.has(a.id)) n.delete(a.id); else n.add(a.id); return n; }); }}
        aria-haspopup="menu"
        onKeyDown={(e) => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); setMenuFor(a.id); } }}
        onContextMenu={(e) => { e.preventDefault(); setMenuFor(a.id); }}>
        <span className="row"><b className="clip agent-name">{a.name}{groupCount(a) && <span className="count"> {groupCount(a)}</span>}</b><Status agent={a} members={membersOf(a)} /></span>
      </button>
      <AgentMenu agent={a} open={menuFor === a.id} setOpen={(o) => setMenuFor(o ? a.id : null)} onDelete={() => { setMenuFor(null); setRemoving(a); }}
        onDeleteOne={() => { setMenuFor(null); setRemovingOne({ id: a.id, name: a.name }); }} onMove={() => { setMenuFor(null); setMovingAgent(a); }} />
    </ReorderRow>
    {isGroup(a) && expanded.has(a.id) && (
      <ul className="clone-list" id={`clones-${a.id}`} aria-label={`${a.name} clones`}>
        {(a.clones ?? []).map((c) => (
          <li key={c.id}><button className="item clone" aria-current={c.id === agent?.id} onClick={() => setSelected(c.id)}
            {...(c.id !== a.id ? { 'aria-haspopup': 'menu' as const,
              onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); setMenuFor(c.id); } },
              onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); setMenuFor(c.id); } } : {})}>
            <span className="row"><b className="clip agent-name">{c.index === 1 ? a.name : c.name}</b><StatusLabel status={shownStatus(full(c))} text={columnText(full(c))} title={statusTitle(full(c))} /></span>
          </button>
          {c.id !== a.id && <AgentMenu isClone agent={c} open={menuFor === c.id} setOpen={(o) => setMenuFor(o ? c.id : null)} onDelete={() => undefined}
            onDeleteOne={() => { setMenuFor(null); setRemovingOne({ id: c.id, name: c.name }); }} />}</li>
        ))}
      </ul>
    )}
    </Fragment>
  );
  const toggle = (id: string) => setCollapsed((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const group = (teamId: string | null, depth: number) => {
    const items = reorder.items.filter((a) => (a.teamId ?? null) === teamId);
    const g = groupOf(items);
    return items.map((a) => <div key={a.id} style={{ paddingLeft: depth * 14 }}>{row(a, g)}</div>);
  };
  const subtree = (parent: string | null, depth: number): React.ReactNode => teams.filter((t) => t.parentTeamId === parent).map((t) => (
    <div key={t.id}>
      <TeamRow team={t} teams={teams} depth={depth} expanded={!collapsed.has(t.id)} onToggle={() => toggle(t.id)} selected={selected === `team:${t.id}`}
        onSelect={() => setSelected(`team:${t.id}`)} onAddAgent={() => { setAddOpts({ teamId: t.id }); setAdding(true); }}
        onAddSub={() => { setAddOpts({ tab: 'new', parentId: t.id }); setAdding(true); }} onGone={(skip) => teamGone(t.id, skip)}
        onMoveFirst={() => { setHintTeam(t.id); setSelected(`team:${t.id}`); }} />
      {!collapsed.has(t.id) && <>{group(t.id, depth + 1)}{subtree(t.id, depth + 1)}</>}
    </div>
  ));
  const hasTeams = teams.length > 0;
  const noTeamAgents = reorder.items.filter((a) => !a.teamId);
  return (
    <ProjectFileContext value={openFile}>
    <main className={terminal ? 'split with-terminal' : 'split'}>
      <section className="list project-col">
        <div className="project-col-head">
          <h1 className="clip" title={project.name}>{project.name}</h1>
          <small className="clip" title={project.repoPath}>{project.repoPath}</small>
          <YoloSwitch project={project} on={yolo} />
          <CloneMergeNotice projectId={project.id} label={label} />
        </div>
        <div className="project-col-body">
        <div className="agents-head"><div className="side-head">Agents</div></div>
        {hasTeams ? <div className="agent-tree">
          {subtree(null, 0)}
          {noTeamAgents.length > 0 && <><div className="team-row no-team" style={{ paddingLeft: 10 }}><small>No team</small></div>{group(null, 1)}</>}
        </div> : reorder.items.map((a) => row(a))}
        <ReorderStatus r={reorder} />
        {removingOne && <RemoveClone clone={{ id: removingOne.id, name: label(removingOne.id, removingOne.name) }} onClose={() => setRemovingOne(null)} />}
        {removing && <RemoveAgent agent={removing} name={label(removing.id, removing.name)} onClose={() => setRemoving(null)} />}
        {movingAgent && <MoveAgent agent={movingAgent} name={label(movingAgent.id, movingAgent.name)} teams={teams} onClose={() => setMovingAgent(null)} />}
        <button className="nav quiet" onClick={() => { setAddOpts({}); setAdding(true); }}>+ Add agent/team</button>
        <div className="side-head">Project</div>
        {(Object.keys(VIEWS) as View[]).map((v) => <button key={v} className="nav" aria-current={selected === v} onClick={() => setSelected(v)}><span className="lab"><Icon name={VIEW_ICONS[v]} />{VIEWS[v]}</span></button>)}
        <button className="nav" aria-pressed={terminal} onClick={() => { terminalClicked.current = true; setTerminal(!terminal); }}><span className="lab"><Icon name="terminal" />Terminal</span></button>
        </div>
      </section>
      {sel?.startsWith('team:') && !orgTeams ? <section className="pane" /> // the remembered team is still loading
        : teamSel ? <TeamPane key={teamSel.id} team={teamSel} teams={teams} project={project} state={state} onSelectAgent={setSelected} onGone={(skip) => teamGone(teamSel.id, skip)} moveHint={hintTeam === teamSel.id} />
        : selected === 'calls' ? <Calls project={project} /> : selected === 'todo' ? <Todos project={project} /> : selected === 'files' ? <ProjectFiles project={project} jump={fileJump} onJumped={() => setFileJump(null)} /> : selected === 'doc' ? <Doc project={project} /> : agent ? <AgentPane key={agent.id} agent={agent} project={project} state={state} tab={keptTab?.agentId === agent.id ? keptTab.tab : 'activity'} setTab={(tab) => setKeptTab({ agentId: agent.id, tab })} /> : (
        <section className="pane empty">
          <h2>No agents yet</h2>
          <p>{orgTeams && !hasTeams ? 'Agents work in teams, and this project has none yet. Create a team first, then add agents or a whole starter pack to it.'
            : 'Make a new one, add one from your library, or add a whole starter pack at once. Each gets its own copy of the code on its own branch.'}</p>
          <div className="actions">
            {orgTeams && !hasTeams && <button className="primary" onClick={() => { setAddOpts({ tab: 'new' }); setAdding(true); }}>New team</button>}
            <button className={orgTeams && !hasTeams ? undefined : 'primary'} onClick={() => { setAddOpts({}); setAdding(true); }}>Add agent/team</button>
          </div>
        </section>
      )}
      {terminal && <TerminalPanel key={project.id} project={project} takeFocus={terminalClicked.current} onClose={() => setTerminal(false)} />}
      {skipped && <TeamDeletedNotice skipped={skipped} onClose={() => setSkipped(null)} />}
      {adding && <AddDialog project={project} state={state} openLibrary={openLibrary} onClose={() => setAdding(false)} {...addOpts}
        onTeamCreated={(t) => { setSelected(`team:${t.id}`); setAdding(false); }}
        onAdded={(a) => { setSelected(a.id); setAdding(false); }} />}
    </main>
    </ProjectFileContext>
  );
}

/** The row menu with one item, Delete. Opened by right-click, or the ContextMenu key / Shift+F10 on the focused row. Escape or a click elsewhere closes it. */
interface CloneInfoView { standalone: boolean; groupSize: number; isGroup: boolean; isHead: boolean; canClone: boolean; cloneDisabledReason?: string; canDeleteOne: boolean; deleteOneBlockers: string[]; groupBlockers: string[]; groupCloneCount: number }
const cloneApi = api;

function AgentMenu({ agent, open, setOpen, onDelete, onDeleteOne, onMove, isClone }: { agent: { id: string; name: string; status: AgentInstance['status'] }; open: boolean; setOpen: (o: boolean) => void; onDelete: () => void; onDeleteOne: () => void; onMove?: () => void; isClone?: boolean }) {
  const wrap = useRef<HTMLDivElement>(null);
  const idle = agent.status === 'idle';
  const { busy, act } = useAction();
  const [info, setInfo] = useState<CloneInfoView | null>(null);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    if (!open) return;
    setProblem('');
    let live = true;
    cloneApi.cloneInfo(agent.id).then((i) => { if (live) setInfo(i); }, () => { if (live) setInfo(null); });
    return () => { live = false; };
  }, [open, agent.id]);
  const clonable = !!info?.canClone && !busy;
  const cloneReason = info ? (info.canClone ? '' : info.cloneDisabledReason ?? 'Cannot clone this agent.') : 'Checking…';
  const doClone = () => void act(async () => {
    const r = await cloneApi.cloneAgent(agent.id);
    if (r.ok) setOpen(false); else setProblem(r.reason);
  });
  const head = !isClone && !!info?.isGroup;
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
          <button role="menuitem" type="button" aria-label={`Clone ${agent.name}`} aria-disabled={!clonable} title={cloneReason || undefined}
            onClick={() => { if (clonable) doClone(); }}>Clone</button>
          {cloneReason && <small>{cloneReason}</small>}
          {problem && <small role="alert">{problem}</small>}
          {onMove && <button role="menuitem" type="button" aria-disabled={!idle} onClick={() => { if (idle) onMove(); }}>Move to team</button>}
          {isClone ? (
            <button role="menuitem" type="button" className="danger" aria-disabled={!idle}
              onClick={() => { if (idle) onDeleteOne(); }}>Delete</button>
          ) : <>
            <button role="menuitem" type="button" className="danger" aria-disabled={!idle}
              onClick={() => { if (idle) onDelete(); }}>{head ? 'Delete group' : 'Delete'}</button>
            {head && <button role="menuitem" type="button" className="danger" aria-disabled={!idle || !info?.canDeleteOne}
              title={info?.canDeleteOne ? undefined : info?.deleteOneBlockers[0]}
              onClick={() => { if (idle && info?.canDeleteOne) onDeleteOne(); }}>Delete this clone only</button>}
            {head && !info?.canDeleteOne && info?.deleteOneBlockers[0] && <small>{info.deleteOneBlockers[0]}</small>}
          </>}
          {!idle && <small>Stop this agent before moving or deleting it.</small>}
        </div>
      )}
    </div>
  );
}

/** A group's status ("Working", "Working, 1 needs you") with the dot of its busiest member; a normal agent shows its own status. */
function Status({ agent, members, full }: { agent: AgentInstance; members: Pick<AgentInstance, 'status' | 'waiting'>[]; full?: boolean }) {
  return <StatusLabel {...shownAgent(agent, members)} full={full} />;
}

type AddTab = 'agent' | 'team' | 'new';
interface AddProps { project: Project; state: AppState; openLibrary: () => void; onClose: () => void; onAdded: (a: AgentInstance) => void; teamId?: string }

/** One dialog for all: a single agent (from the library or new), a whole starter pack, or a new team. */
function AddDialog(props: AddProps & { tab?: AddTab; parentId?: string; onTeamCreated: (t: OrgTeam) => void }) {
  const [tab, setTab] = useState<AddTab>(props.tab ?? 'agent');
  const teams = useOrgTeams(props.project.id) ?? [];
  const labels = { agent: 'Agents', team: 'Starter pack', new: 'New team' } as const;
  return (
    <Dialog title="Add agent/team" onClose={props.onClose}>
      <div className="tabs" role="tablist">
        {(['agent', 'team', 'new'] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={t === tab} onClick={() => setTab(t)}>{labels[t]}</button>
        ))}
      </div>
      {tab === 'agent' ? <AddAgent {...props} /> : tab === 'team' ? <AddTeam {...props} />
        : <CreateTeamForm project={props.project} teams={teams} parentId={props.parentId ?? null} onClose={props.onClose} onCreated={props.onTeamCreated} />}
    </Dialog>
  );
}

/** Where the new agent(s) work: one of the project's teams, or no team with their own folder. `where` is null until it is complete. */
function usePlace(projectId: string, initial?: string) {
  const teams = useOrgTeams(projectId);
  const [choice, setChoice] = useState<string | null>(initial ?? null); // team id, '' = no team, null = the first team
  const [pick, setPick] = useState<FolderPick | null>(null);
  const list = treeOrder(teams ?? []);
  // A chosen team that was deleted meanwhile is no longer valid: fall back to the first team.
  const valid = choice === '' || (choice !== null && list.some((x) => x.team.id === choice));
  const sel = valid ? choice! : list[0]?.team.id ?? '';
  const floating = sel === '';
  const teamId = floating ? null : sel; // the chosen team, known before a floating agent's folder is picked
  const repo = pick?.kind === 'repo' ? pick.repo : null;
  const where: AgentWhere | null = teams === null ? null : floating ? (repo ? { teamId: null, repoPath: repo.path } : null) : { teamId: sel };
  const field = (
    <>
      <label className="field"><span>Team</span>
        <select aria-label="Team" value={sel} onChange={(e) => setChoice(e.target.value)}>
          {list.map(({ team, depth }) => <option key={team.id} value={team.id}>{'  '.repeat(depth)}{team.name}</option>)}
          <option value="">No team</option>
        </select>
      </label>
      {list.length === 0 && teams !== null && <small className="hint">This project has no teams yet. Create a team, or give the agent its own folder.</small>}
      {floating && <FolderField pick={pick} onPick={setPick} label="The agent's own folder" />}
      {floating && <small className="hint">A floating agent needs its own git folder, not shared with a team or another agent.</small>}
    </>
  );
  return { where, teamId, field };
}

function AddAgent(props: AddProps) {
  const { templates } = props.state;
  // An empty library must not be a dead end: New agent is then the only choice.
  const [kind, setKind] = useState<'library' | 'new'>(templates.length ? 'library' : 'new');
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [name, setName] = useState(templates[0]?.name ?? '');
  const [draft, setDraft] = useState<TemplateConfig | null>(null); // the new agent's settings, kept while switching
  const setup = useOnce(loadSetup);
  const { busy, act } = useAction();
  const place = usePlace(props.project.id, props.teamId);
  const [clones, setClones] = useState('1');
  const n = Number(clones);
  const clonesOk = Number.isInteger(n) && n >= 1 && n <= 1000;
  const ready = !busy && !!place.where && clonesOk;
  const start = (
    <fieldset className="field">
      <legend>Start from</legend>
      <label className="check"><input type="radio" name="add-agent-kind" checked={kind === 'library'} disabled={!templates.length} onChange={() => setKind('library')} /> From the library</label>
      <label className="check"><input type="radio" name="add-agent-kind" checked={kind === 'new'} onChange={() => setKind('new')} /> New agent</label>
      <small>{kind === 'new'
        ? 'Only in this project, not saved to your library. Nothing is allowed until you allow it.'
        : 'A copy of an agent from your library, with its instructions and permissions.'}</small>
      {!templates.length && <small>Your library is empty. <button type="button" className="link" onClick={props.openLibrary}>Open agent library</button></small>}
    </fieldset>
  );
  const rest = (
    <>
      <label className="field"><span>Number of clones</span>
        <input type="number" min={1} step={1} value={clones} onChange={(e) => setClones(e.target.value)} />
      </label>
      <small className="hint">1 or more (at most 1000). Each clone has its own memory, branch and worktree; settings are shared.</small>
      {place.field}
    </>
  );
  if (kind === 'new') {
    if (!setup) return start;
    const initial = { ...blank, expectedDurationMs: setup.view.settings.expectedDurationMin * 60_000 };
    return (
      <NewAgentForm form={draft ?? initial} set={(patch) => setDraft((d) => ({ ...(d ?? initial), ...patch }))} setup={setup} start={start} rest={rest}
        ready={ready} onClose={props.onClose}
        onSubmit={(config) => void act(async () => props.onAdded(await api.addNewAgent(props.project.id, config, place.where ?? undefined, n)))} />
    );
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); void act(async () => props.onAdded(await api.addAgent(props.project.id, templateId, name, place.where ?? undefined, n))); }}>
      {start}
      <label className="field"><span>Agent</span>
        <select value={templateId} onChange={(e) => { setTemplateId(e.target.value); setName(templates.find((t) => t.id === e.target.value)!.name); }}>
          {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
      <label className="field"><span>Name in this project</span><input required value={name} onChange={(e) => setName(e.target.value)} /></label>
      {rest}
      <div className="actions"><button type="button" onClick={props.onClose}>Cancel</button><button className="primary" disabled={!ready || !name.trim()}>Add agent</button></div>
    </form>
  );
}

function NewAgentForm({ form, set, setup, start, rest, ready, onClose, onSubmit }: {
  form: TemplateConfig; set: (patch: Partial<TemplateConfig>) => void; setup: Setup; start: React.ReactNode; rest: React.ReactNode;
  ready: boolean; onClose: () => void; onSubmit: (config: TemplateConfig) => void;
}) {
  const { noTools, checking } = useConfigFields(form, setup);
  return (
    <form className="new-agent" onSubmit={(e) => { e.preventDefault(); onSubmit(form); }}>
      {start}
      {rest}
      <ConfigFields form={form} set={set} setup={setup} />
      <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={!ready || !form.name.trim() || !form.model.trim() || noTools || checking}
        title={noTools ? 'This model does not support tools' : checking ? 'Checking tool support…' : undefined}>Add agent</button></div>
    </form>
  );
}

function AddTeam(props: AddProps) {
  const { teams } = props.state;
  const [teamId, setTeamId] = useState(teams[0]?.id ?? '');
  const team = teams.find((t) => t.id === teamId) ?? teams[0];
  const { busy, act } = useAction();
  const place = usePlace(props.project.id, props.teamId);
  const names = packNames(team?.members ?? [], [...props.state.agents, ...props.state.clones], props.project.id, place.teamId);
  const fresh = names.fresh.join(', ');
  const already = names.already.join(', ');
  const there = place.teamId ? 'in this team' : 'without a team';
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
          <p className="hint">{fresh ? `Adds ${fresh}.` : team.members.length ? `Every agent in this starter pack is already ${there}.` : 'This starter pack has no agents.'}
            {fresh && already && ` Already ${there}: ${already}.`}</p>
          {place.field}
          <div className="actions"><button type="button" onClick={props.onClose}>Cancel</button><button className="primary" disabled={busy || !fresh || !place.where}>Add starter pack</button></div>
        </form>
      )}
    </>
  );
}

type AgentTab = 'activity' | 'changes' | 'memory' | 'identity';

function AgentPane({ agent, project, state, tab, setTab }: { agent: AgentInstance; project: Project; state: AppState; tab: AgentTab; setTab: (tab: AgentTab) => void }) {
  const template = agent.templateConfig;
  const teams = useOrgTeams(project.id) ?? [];
  const [moving, setMoving] = useState(false);
  const head = state.agents.find((a) => a.id === agent.cloneOf) ?? agent;
  const isClone = head.id !== agent.id;
  return (
    <section className="pane agent">
      <header>
        <div className="agent-head">
          <div className="row"><h2 className="clip">{agent.name}{!isClone && groupCount(agent) && <span className="count"> {groupCount(agent)}</span>}</h2>
            {isClone ? <StatusLabel status={shownStatus(agent)} text={columnText(agent)} title={statusTitle(agent)} full /> :<Status agent={agent} full members={(agent.clones ?? [agent]).map((c) => state.agents.find((x) => x.id === c.id) ?? state.clones.find((x) => x.id === c.id) ?? c)} />}</div>
          {isClone && <small className="clip">clone {agent.cloneIndex} of {head.cloneCount} · {head.name}</small>}
          <AgentUsageBar agentId={agent.id} status={agent.status} />
        </div>
        <div className="row"><small className="clip"><code>{agent.branch}</code>{`, ${template.name}, ${template.model}`}{agent.teamId ? `, team ${teams.find((t) => t.id === agent.teamId)?.name ?? ''}` : ', floating'}</small>
          <button disabled={agent.status !== 'idle'} title={agent.status === 'idle' ? undefined : 'Stop this agent before moving it'} onClick={() => setMoving(true)}>Move agent…</button></div>
        {moving && <MoveAgent agent={agent} name={labeller(state)(agent.id, agent.name)} teams={teams} onClose={() => setMoving(false)} />}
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
      {tab === 'identity' && <AgentIdentityTab agentId={agent.id} status={agent.status} footer={<><CloneSettings agent={agent} head={head} /><RemoveSection agent={agent} name={labeller(state)(agent.id, agent.name)} /></>} />}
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
function RemoveSection({ agent, name }: { agent: AgentInstance; name: string }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <section aria-label="Remove from project">
      <h3>Remove from project</h3>
      <p className="hint">Deletes this agent's working copy. Its branch is kept.</p>
      <button type="button" className="danger" disabled={agent.status !== 'idle'} onClick={() => setConfirming(true)}>Remove agent…</button>
      {confirming && <RemoveAgent agent={agent} name={name} onClose={() => setConfirming(false)} />}
    </section>
  );
}

/** Deletes one clone of a group: its worktree goes, its branch is kept. Reasons it was refused are listed plainly. */
function RemoveClone({ clone, onClose }: { clone: { id: string; name: string }; onClose: () => void }) {
  const { busy, act } = useAction();
  const [info, setInfo] = useState<CloneInfoView | null | undefined>(undefined);
  const [reasons, setReasons] = useState<string[]>([]);
  useEffect(() => { cloneApi.cloneInfo(clone.id).then(setInfo, () => setInfo(null)); }, []);
  const blockers = [...(info?.deleteOneBlockers ?? []), ...reasons.filter((r) => !(info?.deleteOneBlockers ?? []).includes(r))];
  return (
    <Dialog title={`Remove ${clone.name}?`} onClose={onClose}>
      <p>This deletes only this clone's working copy and takes it out of the group. Its branch is kept. The other clones stay.</p>
      {blockers.length > 0 && <><p className="warn">It cannot be removed:</p><ul>{blockers.map((r, i) => <li key={i}>{r}</li>)}</ul></>}
      <div className="actions">
        <button onClick={onClose}>Cancel</button>
        <button className="danger" disabled={busy || info === undefined || blockers.length > 0}
          onClick={() => act(async () => { const r = await cloneApi.deleteClone(clone.id); if (r.ok) onClose(); else setReasons(r.reasons); })}>
          Remove clone
        </button>
      </div>
    </Dialog>
  );
}

function RemoveAgent({ agent, name, onClose }: { agent: AgentInstance; name: string; onClose: () => void }) {
  const { busy, act } = useAction();
  const [uncommitted, setUncommitted] = useState<string | null>(null);
  const [info, setInfo] = useState<CloneInfoView | null | undefined>(undefined);
  const [lost, setLost] = useState(false);
  useEffect(() => { void act(async () => {
    try { setUncommitted((await api.branchChanges(agent.id)).uncommitted); } catch (e) {
      // With the repository lost, removing the agent touches nothing on disk, so it stays possible; the reason is still shown.
      if (/is no longer a git repository/.test((e as Error).message)) { setUncommitted(''); setLost(true); }
      throw e;
    }
  }); }, []);
  useEffect(() => { cloneApi.cloneInfo(agent.id).then(setInfo, () => setInfo(null)); }, []);
  const group = !!info?.isGroup && info.isHead;
  const blockers = group ? info!.groupBlockers : [];
  return (
    <Dialog title={group ? `Delete group ${name}?` : `Remove ${name}?`} onClose={onClose}>
      {lost
        ? <p>This takes {group ? `all ${info!.groupCloneCount + 1} clones of ${agent.name}` : agent.name} out of the project. The repository is lost, so {group ? 'their working copies stay' : 'the working copy stays'} on disk and no branch is touched.</p>
        : group
        ? <p>This deletes the whole group: all {info!.groupCloneCount + 1} clones of {agent.name}. Each clone's working copy goes and the group leaves the project. Their branches are kept.</p>
        : <p>This deletes {agent.name}'s working copy and takes it out of the project. Its branch <code>{agent.branch}</code> is kept.</p>}
      {blockers.length > 0 && <><p className="warn">This cannot go ahead yet:</p><ul>{blockers.map((b, i) => <li key={i}>{b}</li>)}</ul></>}
      {!group && uncommitted && <><p className="warn">These uncommitted changes will be lost:</p><pre className="output">{uncommitted}</pre></>}
      <div className="actions">
        <button onClick={onClose}>Cancel</button>
        <button className="danger" disabled={busy || info === undefined || blockers.length > 0 || (!group && uncommitted === null)}
          onClick={() => act(async () => { await api.deleteAgent(agent.id, group ? false : uncommitted !== ''); onClose(); })}>
          {group ? 'Delete group' : uncommitted ? 'Discard changes and remove' : 'Remove agent'}
        </button>
      </div>
    </Dialog>
  );
}
