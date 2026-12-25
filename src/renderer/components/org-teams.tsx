import { useEffect, useRef, useState } from 'react';
import type { AppState } from '../../shared/api';
import { groupCount } from '../../shared/groups';
import { labeller, teamLabel } from '../../shared/agent-label';
import type { AgentInstance, FolderPick, OrgTeam, OrgTeamDeletePreview, Project } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction, useLive } from '../hooks';
import { Markdown } from './markdown';
import { ProjectBranches } from './project-branches';

/** A project's teams, kept up to date. null while loading. */
export const useOrgTeams = (projectId: string) => useLive(`teams:${projectId}`, () => api.listOrgTeams(projectId));

export interface Node { team: OrgTeam; depth: number }
/** The teams in tree order (a parent, then its sub-teams), with their depth. */
export function treeOrder(teams: OrgTeam[]): Node[] {
  const out: Node[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const t of teams) if (t.parentTeamId === parent) { out.push({ team: t, depth }); walk(t.id, depth + 1); }
  };
  walk(null, 0);
  return out;
}
const indent = (depth: number) => '  '.repeat(depth);
const descendantIds = (teams: OrgTeam[], id: string): string[] => {
  const out = [id];
  for (let i = 0; i < out.length; i++) for (const t of teams) if (t.parentTeamId === out[i]) out.push(t.id);
  return out;
};
const pathOf = (teams: OrgTeam[], t: OrgTeam): string => {
  const names = [t.name];
  for (let p = teams.find((x) => x.id === t.parentTeamId); p; p = teams.find((x) => x.id === p!.parentTeamId)) names.unshift(p.name);
  return names.join(' / ');
};
const usd = (n: number) => `$${n.toFixed(2)}`;
const folderOf = (p: FolderPick) => (p.kind === 'repo' ? p.repo.path : p.path);

/** The server's message for a name that a sibling team already has, in plain words; other messages pass through. */
const teamProblem = (e: Error) => (/There is already a team named/.test(e.message) ? 'A sibling team already has that name. Choose a different name (teams with the same parent need different names).' : e.message);

const MOVE_HINT = 'Use Move… next to each agent, then delete the team.';

/** One team in the agent column: name (opens the team page), a collapse chevron and a right-click menu. */
export function TeamRow({ team, teams, depth, expanded, onToggle, selected, onSelect, onAddAgent, onAddSub, onGone, onMoveFirst }: {
  team: OrgTeam; teams: OrgTeam[]; depth: number; expanded: boolean; onToggle: () => void; selected: boolean;
  onSelect: () => void; onAddAgent: () => void; onAddSub: () => void; onGone: (skipped?: string[]) => void; onMoveFirst: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<null | 'rename' | 'move' | 'delete'>(null);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    wrap.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
    const away = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as globalThis.Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  const item = (label: string, fn: () => void, cls?: string) => <button role="menuitem" type="button" className={cls} onClick={() => { setOpen(false); fn(); }}>{label}</button>;
  return (
    <div className="team-row" style={{ paddingLeft: depth * 14 }}>
      <div className="row">
        <button type="button" className="item" aria-label={`Team ${team.name}`} aria-current={selected} aria-haspopup="menu" aria-expanded={open}
          onClick={onSelect}
          onKeyDown={(e) => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); setOpen(true); } }}
          onContextMenu={(e) => { e.preventDefault(); setOpen(true); }}>
          <b className="clip">{team.name}</b>
        </button>
        <button type="button" className="chev" aria-label={`${expanded ? 'Collapse' : 'Expand'} ${team.name}`} aria-expanded={expanded} onClick={onToggle}>{expanded ? '▾' : '▸'}</button>
      </div>
      <div className="agent-menu" ref={wrap} onKeyDown={(e) => { if (open && e.key === 'Escape') { e.stopPropagation(); setOpen(false); wrap.current?.parentElement?.querySelector<HTMLElement>('.item')?.focus(); } }}>
        {open && (
          <div role="menu" aria-label={`${team.name} actions`} className="menu-pop">
            {item('Settings', onSelect)}
            {item('Rename', () => setDialog('rename'))}
            {item('Move', () => setDialog('move'))}
            {item('Add agent here', onAddAgent)}
            {item('Add sub-team', onAddSub)}
            {item('Delete', () => setDialog('delete'), 'danger')}
          </div>
        )}
      </div>
      {dialog === 'rename' && <RenameTeam team={team} onClose={() => setDialog(null)} />}
      {dialog === 'move' && <MoveTeam team={team} teams={teams} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && <DeleteTeam team={team} teams={teams} onClose={() => setDialog(null)} onDeleted={(skipped) => { setDialog(null); onGone(skipped); }} onMoveFirst={() => { setDialog(null); onMoveFirst(); }} />}
    </div>
  );
}

/** Asks for the folder with the native picker. A repository with no commits is fine: it gets an empty one when it is used. */
export function FolderField({ pick, onPick, label = 'Folder', willInit = false, onNew, when = 'create the team' }: { pick: FolderPick | null; onPick: (p: FolderPick) => void; label?: string; willInit?: boolean; onNew?: () => void; when?: string }) {
  const { busy, act } = useAction();
  return (
    <div className="field"><span>{label}</span>
      <div className="row"><code className="clip" title={pick ? folderOf(pick) : undefined}>{pick ? folderOf(pick) : 'None chosen'}</code>
        <button type="button" disabled={busy} onClick={() => act(async () => { const r = await api.pickTeamFolder(); if (r) onPick(r); })}>Choose folder…</button>
        {onNew && <button type="button" onClick={onNew}>New folder…</button>}</div>
      {pick?.kind === 'repo' && pick.picked && <small role="note" className="hint">You chose a folder inside a git repository. The {willInit ? 'team' : 'agent'} gets the whole repository, from its top folder: <code>{pick.repo.path}</code></small>}
      {pick?.kind === 'repo' && pick.emptyCommit && <small role="note" className="hint">This git repository has no commits yet. When you {willInit ? when : 'add or move the agent'}, hello world will make an empty first commit in it. Your existing files are not committed, so agents will not see them.</small>}
      {pick?.kind === 'plain' && !pick.hasGit && willInit&& <small role="note" className="hint">This folder is not a git repository. When you {when}, hello world will run "git init" in it and make an empty first commit (your files are not committed).</small>}
      {pick?.kind === 'plain' && (pick.hasGit || !willInit) && <small role="alert" className="warn">That folder is not a git repository with commits. Set it up with git first, or choose another folder.</small>}
    </div>
  );
}

function CreateTeam(p: { project: Project; teams: OrgTeam[]; parentId: string | null; onClose: () => void; onCreated: (t: OrgTeam) => void }) {
  return <Dialog title="Create team" onClose={p.onClose}><CreateTeamForm {...p} /></Dialog>;
}

/** The form to make a team; used in its own dialog and in the "New team" tab of the add dialog. */
export function CreateTeamForm({ project, teams, parentId, onClose, onCreated }: { project: Project; teams: OrgTeam[]; parentId: string | null; onClose: () => void; onCreated: (t: OrgTeam) => void }) {
  const [name, setName] = useState('');
  const [parent, setParent] = useState(parentId ?? '');
  const [pick, setPick] = useState<FolderPick | null>(null);
  const [branch, setBranch] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  // Set while the team's folder is one to be made: where (null = an existing folder is used).
  const [location, setLocation] = useState<string | null>(null);
  const [folderName, setFolderName] = useState('');
  const { busy: picking, act } = useAction();
  // A refusal goes in the form: the app's toast is behind the dialog.
  const chooseLocation = () => act(async () => {
    try { const r = await api.pickTeamLocation(); if (r) { setLocation(r); setProblem(''); } }
    catch (e) { setProblem(teamProblem(e as Error)); }
  });
  // Until a folder is chosen: the project's own, if no team has it yet.
  const own: FolderPick | null = teams.some((t) => t.repoPath === project.repoPath) ? null
    : { kind: 'repo', repo: { path: project.repoPath, branches: [project.defaultBranch], current: project.defaultBranch } };
  const shown = pick ?? own;
  const repo = shown?.kind === 'repo' ? shown.repo : null;
  // A folder that is not a git repository: the app runs git init when the team is created.
  const plainPath = shown?.kind === 'plain' && !shown.hasGit ? shown.path : null;
  const branchNow = branch || repo?.current || '';
  const ready = location !== null ? !!folderName.trim() : !!repo || !!plainPath;
  const choose = (p: FolderPick) => { setPick(p); setProblem(''); if (p.kind === 'repo') setBranch(p.repo.branches.find((b) => b === 'main' || b === 'master') ?? p.repo.current); };
  const submit = async () => {
    if (!ready) return;
    setBusy(true); setProblem('');
    const folder = location !== null ? { repoPath: location, newFolder: folderName } : repo ? { repoPath: repo.path, defaultBranch: branchNow } : { repoPath: plainPath! };
    try { onCreated(await api.createOrgTeam({ projectId: project.id, parentTeamId: parent || null, name, ...folder })); }
    catch (e) { setProblem(teamProblem(e as Error)); } finally { setBusy(false); }
  };
  return (
    <>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label className="field"><span>Team name</span><input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field"><span>Parent team</span>
          <select value={parent} onChange={(e) => setParent(e.target.value)}>
            <option value="">Top level</option>
            {treeOrder(teams).map(({ team, depth }) => <option key={team.id} value={team.id}>{indent(depth)}{team.name}</option>)}
          </select>
        </label>
        {location === null ? <FolderField pick={shown} onPick={choose} label="Team folder" willInit onNew={chooseLocation} /> : <>
          <div className="field"><span>Location of the new folder</span>
            <div className="row"><code className="clip" title={location}>{location}</code>
              <button type="button" disabled={picking} onClick={chooseLocation}>Change location…</button>
              <button type="button" onClick={() => { setLocation(null); setProblem(''); }}>Use an existing folder</button></div></div>
          <label className="field"><span>New folder name</span><input required maxLength={100} value={folderName} onChange={(e) => { setFolderName(e.target.value); setProblem(''); }} /></label>
          <small role="note" className="hint">When you create the team, hello world makes this folder, runs "git init" in it and makes an empty first commit.</small>
        </>}
        <small className="hint">{location === null && !pick && own ? "This is the project's folder. " : ''}Each team has its own git folder. It can be inside another team's folder, but two teams cannot share one.</small>
        {location === null && repo &&<label className="field"><span>Default branch</span>
          <select value={branchNow} onChange={(e) => setBranch(e.target.value)}>{repo.branches.map((b) => <option key={b}>{b}</option>)}</select></label>}
        {problem && <p className="warn" role="alert">{problem}</p>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !name.trim() || !ready}>Create team</button></div>
      </form>
    </>
  );
}

/** Another folder for the team: a different repository, or the same one after it was moved or renamed. */
function ChangeFolder({ team, onClose }: { team: OrgTeam; onClose: () => void }) {
  const [pick, setPick] = useState<FolderPick | null>(null);
  const [location, setLocation] = useState<string | null>(null);
  const [folderName, setFolderName] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const { busy: picking, act } = useAction();
  const chooseLocation = () => act(async () => {
    try { const r = await api.pickTeamLocation(); if (r) { setLocation(r); setProblem(''); } }
    catch (e) { setProblem((e as Error).message); }
  });
  // A repository, or a plain folder that will get git init.
  const chosen = pick && (pick.kind === 'repo' || !pick.hasGit) ? folderOf(pick) : null;
  const ready = location !== null ? !!folderName.trim() : !!chosen;
  const submit = async () => {
    if (!ready) return;
    setBusy(true); setProblem('');
    try {
      await api.setOrgTeamFolder(location !== null ? { id: team.id, repoPath: location, newFolder: folderName } : { id: team.id, repoPath: chosen! });
      onClose();
    } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog title={`Change folder of ${team.name}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <p className="hint">Current folder: <code>{team.repoPath}</code></p>
        {location === null ? <FolderField pick={pick} onPick={(p) => { setPick(p); setProblem(''); }} label="New team folder" willInit when="change the folder" onNew={chooseLocation} /> : <>
          <div className="field"><span>Location of the new folder</span>
            <div className="row"><code className="clip" title={location}>{location}</code>
              <button type="button" disabled={picking} onClick={chooseLocation}>Change location…</button>
              <button type="button" onClick={() => { setLocation(null); setProblem(''); }}>Use an existing folder</button></div></div>
          <label className="field"><span>New folder name</span><input required maxLength={100} value={folderName} onChange={(e) => { setFolderName(e.target.value); setProblem(''); }} /></label>
          <small role="note" className="hint">When you change the folder, hello world makes this folder, runs "git init" in it and makes an empty first commit.</small>
        </>}
        <small className="hint">If you moved or renamed this team's folder, choose where it is now: its agents keep their branches and uncommitted files.
          For a different repository, agents get fresh branches there, so merge or discard their work first. An open terminal stays where it was.</small>
        {problem && <p className="warn wrap" role="alert" style={{ whiteSpace: 'pre-line' }}>{problem}</p>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !ready}>Change folder</button></div>
      </form>
    </Dialog>
  );
}

function RenameTeam({ team, onClose }: { team: OrgTeam; onClose: () => void }) {
  const [name, setName] = useState(team.name);
  const [problem, setProblem] = useState('');
  return (
    <Dialog title={`Rename ${team.name}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); api.renameOrgTeam(team.id, name).then(onClose, (x: Error) => setProblem(teamProblem(x))); }}>
        <label className="field"><span>Team name</span><input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
        {problem && <p className="warn" role="alert">{problem}</p>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={!name.trim() || name.trim() === team.name}>Rename</button></div>
      </form>
    </Dialog>
  );
}

function MoveTeam({ team, teams, onClose }: { team: OrgTeam; teams: OrgTeam[]; onClose: () => void }) {
  const [to, setTo] = useState(team.parentTeamId ?? '');
  const [problem, setProblem] = useState('');
  const banned = new Set(descendantIds(teams, team.id));
  return (
    <Dialog title={`Move ${team.name}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); api.moveOrgTeam(team.id, to || null).then(onClose, (x: Error) => setProblem(teamProblem(x))); }}>
        <label className="field"><span>New parent team</span>
          <select value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">None (top level)</option>
            {treeOrder(teams).filter((n) => !banned.has(n.team.id)).map(({ team: t, depth }) => <option key={t.id} value={t.id}>{indent(depth)}{t.name}</option>)}
          </select>
          <small>The team keeps its folder and its agents. Only the teams it can reach, the docs it inherits and its budget slice change.</small>
        </label>
        {problem && <p className="warn" role="alert">{problem}</p>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={to === (team.parentTeamId ?? '')}>Move team</button></div>
      </form>
    </Dialog>
  );
}

/** The warning shown after a delete whose cleanup did not finish for some agents. Owned by the Dashboard so it survives the team vanishing. */
export function TeamDeletedNotice({ skipped, onClose }: { skipped: string[]; onClose: () => void }) {
  return (
    <Dialog title="Team deleted" onClose={onClose}>
      <p>The team and its agents are gone. Cleaning up these agents' working copies did not finish; their records were removed anyway:</p>
      <ul>{skipped.map((s) => <li key={s}>{s}</li>)}</ul>
      <div className="actions"><button className="primary" onClick={onClose}>Close</button></div>
    </Dialog>
  );
}

function DeleteTeam({ team, teams: allTeams, onClose, onDeleted, onMoveFirst }: { team: OrgTeam; teams: OrgTeam[]; onClose: () => void; onDeleted: (skipped?: string[]) => void; onMoveFirst: () => void }) {
  const preview = useLive(`del:${team.id}`, () => api.previewDeleteOrgTeam(team.id));
  const [typed, setTyped] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    setBusy(true); setProblem('');
    try { const r = await api.deleteOrgTeam({ id: team.id, confirm: true }); onDeleted(r.skipped?.length ? r.skipped : undefined); }
    catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog title={`Delete ${team.name}?`} onClose={onClose}>
      {!preview ? <p className="hint">Loading…</p> : <>
        <p>This deletes the team, its sub-teams and every agent in them. Their folders on disk are never deleted, and branches are kept.</p>
        <h3>Teams</h3>
        <ul aria-label="Teams to delete">{preview.teams.map((t) => <li key={t.id} style={{ marginLeft: t.depth * 16 }}>{t.name}</li>)}</ul>
        <h3>Agents</h3>
        {preview.agents.length === 0 ? <p className="hint">No agents.</p>
          : <ul aria-label="Agents to delete">{preview.agents.map((a) => <li key={a.instanceId}>{a.name} <small>in {teamLabel(a.teamId, allTeams) || a.teamName}, {a.runCount} run{a.runCount === 1 ? '' : 's'}</small>
            {(a.ahead || a.dirty || a.unknownLoss) ? <small className="warn"> Will be lost: {a.unknownLoss ? 'could not check for unmerged or uncommitted work' : [a.ahead ? `${a.ahead} unmerged commit${a.ahead === 1 ? '' : 's'}` : '', a.dirty ? 'uncommitted files' : ''].filter(Boolean).join(' and ')}.</small> : null}</li>)}</ul>}
        <label className="field"><span>Type the team name ({team.name}) to confirm</span>
          <input value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} /></label>
        {problem && <p className="warn" role="alert">{problem}</p>}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          {preview.agents.length > 0 && <button type="button" onClick={onMoveFirst}>Move agents first</button>}
          <button type="button" className="danger" disabled={busy || typed !== team.name} onClick={() => void remove()}>Delete team and agents</button>
        </div>
      </>}
    </Dialog>
  );
}

/** Moves one agent to a team, or to floating (its own folder). A refusal that explains a loss can be accepted on purpose. */
export function MoveAgent({ agent, name, teams, onClose }: { agent: AgentInstance; name: string; teams: OrgTeam[]; onClose: () => void }) {
  const [to, setTo] = useState<string>(agent.teamId ?? '');
  const [pick, setPick] = useState<FolderPick | null>(null);
  const [problem, setProblem] = useState('');
  const [loss, setLoss] = useState(false);
  const [busy, setBusy] = useState(false);
  const preview = useLive(`move-preview:${agent.id}`, () => api.previewMoveAgent(agent.id));
  const atRisk = !!preview && (preview.ahead > 0 || preview.dirty);
  const floating = to === '';
  const repo = pick?.kind === 'repo' ? pick.repo : null;
  const go = async (confirmLoss: boolean) => {
    setBusy(true); setProblem('');
    try {
      await api.moveAgentToTeam({ instanceId: agent.id, teamId: floating ? null : to, ...(floating && repo ? { repoPath: repo.path } : {}), ...(confirmLoss ? { confirmLoss: true as const } : {}) });
      onClose();
    } catch (e) { const m = (e as Error).message; setProblem(m); setLoss(/\b(lose|lost|loss)\b/i.test(m)); } finally { setBusy(false); }
  };
  return (
    <Dialog title={`Move ${name}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void go(false); }}>
        <label className="field"><span>Move to</span>
          <select value={to} onChange={(e) => { setTo(e.target.value); setProblem(''); setLoss(false); }}>
            {treeOrder(teams).map(({ team, depth }) => <option key={team.id} value={team.id}>{indent(depth)}{team.name}</option>)}
            <option value="">No team</option>
          </select>
        </label>
        {floating && <FolderField pick={pick} onPick={(p) => { setPick(p); setProblem(''); }} label="The agent's own folder" />}
        {floating && <small className="hint">A floating agent needs its own git folder, not shared with a team or another agent.</small>}
        {atRisk && <p className="warn" role="status">{[preview!.ahead > 0 && `${preview!.ahead} commit${preview!.ahead === 1 ? '' : 's'} not yet merged`, preview!.dirty && 'uncommitted changes'].filter(Boolean).join(' and ')} on this agent's branch would be lost: moving gives it a fresh branch and removes the old one. Merge or copy the work first, or choose Move anyway.</p>}
        {problem && <p className="warn" role="alert">{problem}</p>}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          {(loss || atRisk) && <button type="button" className="danger" disabled={busy || (floating && !repo) || (to === (agent.teamId ?? '') && !floating)} onClick={() => void go(true)}>Move anyway</button>}
          <button className="primary" disabled={busy || atRisk || to === (agent.teamId ?? '') && !floating || (floating && !repo)}>Move agent</button>
        </div>
      </form>
    </Dialog>
  );
}

/** One team: its folder, agents, doc, budget and spending. */
export function TeamPane({ team, teams, project, state, onSelectAgent, onGone, moveHint }: { team: OrgTeam; teams: OrgTeam[]; project: Project; state: AppState; onSelectAgent: (id: string) => void; onGone: (skipped?: string[]) => void; moveHint?: boolean }) {
  const [dialog, setDialog] = useState<null | 'create' | 'folder' | 'rename' | 'move' | 'delete'>(null);
  const [moving, setMoving] = useState<AgentInstance | null>(null);
  const [ownHint, setHint] = useState('');
  const hint = ownHint || (moveHint ? MOVE_HINT : '');
  const agents = state.agents.filter((a) => a.projectId === project.id && a.teamId === team.id);
  const subs = teams.filter((t) => t.parentTeamId === team.id);
  return (
    <section className="pane">
      <div className="scroll team-page">
        <div className="row"><div><h2 className="clip">{team.name}</h2><small className="clip">{pathOf(teams, team)}</small></div>
          <span className="links">
            <button onClick={() => setDialog('create')}>Add sub-team</button>
            <button onClick={() => setDialog('rename')}>Rename team…</button>
            <button onClick={() => setDialog('move')}>Move team…</button>
            <button className="danger" onClick={() => setDialog('delete')}>Delete team…</button>
          </span></div>
        <h3>Folder</h3>
        <div className="row"><code className="clip" title={team.repoPath}>{team.repoPath}</code><small>default branch <code>{team.defaultBranch}</code></small><button onClick={() => setDialog('folder')}>Change folder…</button></div>
        <p className="hint">Every agent in this team works on its own branch of this folder. Moving or renaming the team never changes the folder; Change folder does.</p>
        <h3>Agents</h3>
        {hint && <p className="hint" role="status">{hint}</p>}
        {agents.length === 0 ? <p className="hint">No agents in this team.</p> : agents.map((a) => (
          <div key={a.id} className="row team-agent">
            <button className="item" onClick={() => onSelectAgent(a.id)}><b className="clip">{a.name}{groupCount(a) && ` ${groupCount(a)}`}</b> <small>{a.templateConfig.name}</small></button>
            <button aria-label={`Move ${a.name} to another team`} disabled={a.status !== 'idle'} title={a.status === 'idle' ? undefined : 'Stop this agent before moving it'} onClick={() => setMoving(a)}>Move…</button>
          </div>
        ))}
        {subs.length > 0 && <><h3>Sub-teams</h3><p className="hint">{subs.map((s) => s.name).join(', ')}</p></>}
        <ProjectBranches project={project} teamId={team.id} />
        <TeamDoc team={team} teams={teams} />
        <TeamBudget team={team} />
      </div>
      {dialog === 'create' && <CreateTeam project={project} teams={teams} parentId={team.id} onClose={() => setDialog(null)} onCreated={() => setDialog(null)} />}
      {dialog === 'folder' && <ChangeFolder team={team} onClose={() => setDialog(null)} />}
      {dialog === 'rename' && <RenameTeam team={team} onClose={() => setDialog(null)} />}
      {dialog === 'move' && <MoveTeam team={team} teams={teams} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && <DeleteTeam team={team} teams={teams} onClose={() => setDialog(null)} onDeleted={(skipped) => { setDialog(null); onGone(skipped); }}
        onMoveFirst={() => { setDialog(null); setHint(MOVE_HINT); }} />}
      {moving && <MoveAgent agent={moving} name={labeller(state)(moving.id, moving.name)} teams={teams} onClose={() => setMoving(null)} />}
    </section>
  );
}

function TeamDoc({ team, teams }: { team: OrgTeam; teams: OrgTeam[] }) {
  const [text, setText] = useState<string | null>(null);
  const { busy, act } = useAction();
  const parent = teams.find((t) => t.id === team.parentTeamId);
  return <>
    <div className="row section"><h3>Team doc</h3>{text === null && <button onClick={() => setText(team.doc)}>Edit</button>}</div>
    <p className="hint">Agents in this team are given this after the project doc{parent ? ' and the docs of the teams above it' : ''}. It is not inherited by other teams' permissions.</p>
    {text === null
      ? (team.doc.trim() ? <div className="doc-view" aria-label="Team doc"><Markdown text={team.doc} /></div> : <p className="hint">The team doc is empty. Click Edit to write it.</p>)
      : <>
        <textarea className="mono" aria-label="Team doc" rows={12} maxLength={100_000} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="actions"><button onClick={() => setText(null)}>Cancel</button>
          <button className="primary" disabled={busy || text === team.doc} onClick={() => act(async () => { await api.setOrgTeamDoc(team.id, text); setText(null); })}>Save doc</button></div>
      </>}
  </>;
}

function TeamBudget({ team }: { team: OrgTeam }) {
  const usage = useLive(`usage:${team.id}:${team.budget.usd}`, () => api.orgTeamUsage(team.id));
  const [value, setValue] = useState(team.budget.usd === null ? '' : String(team.budget.usd));
  const [warning, setWarning] = useState('');
  const { busy, act } = useAction();
  const n = value.trim() === '' ? null : Number(value);
  const bad = n !== null && !(n > 0);
  const same = n === team.budget.usd;
  return <>
    <h3>Budget and usage</h3>
    {usage && <p data-testid="team-usage">{usd(usage.spentUsd)} used by this team and its sub-teams{usage.budgetUsd !== null ? ` of ${usd(usage.budgetUsd)} (${usage.percent ?? 0}%), ${usd(usage.remainingUsd ?? 0)} left` : '. No budget set for this team'}.
      {usage.parentBudgetUsd !== null && ` Its parent has ${usd(usage.parentBudgetUsd)}.`}</p>}
    {usage && usage.percent !== null && usage.percent >= 80 && <p className="warn" role="status" data-testid="team-budget-warning">{usage.percent >= 100 ? 'This team has used its whole budget.' : `This team has used ${usage.percent}% of its budget.`}</p>}
    {usage && usage.budgetUsd !== null && usage.parentBudgetUsd !== null && usage.budgetUsd > usage.parentBudgetUsd && <p className="warn" data-testid="team-slice-warning">This slice is more than the {usd(usage.parentBudgetUsd)} its parent has. Spending is still capped by the parent.</p>}
    <form className="row" onSubmit={(e) => { e.preventDefault(); void act(async () => { const r = await api.setOrgTeamBudget(team.id, n); setWarning(r.warning ?? ''); }); }}>
      <label className="field"><span>Budget for this team (USD, empty = none)</span>
        <input type="number" min={0} step="any" value={value} onChange={(e) => { setValue(e.target.value); setWarning(''); }} /></label>
      <button className="primary" disabled={busy || bad || same}>Save budget</button>
    </form>
    <p className="hint">A team's budget is a slice of its parent's. Spending is always capped by the parent, so a team can never spend more than its parent has.</p>
    {warning && <p className="warn" role="status">{warning}</p>}
  </>;
}
