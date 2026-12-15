import { useState } from 'react';
import type { AppState } from '../../shared/api';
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

/** The sidebar tree under the open project: each team with sub-teams can collapse. */
export function SidebarTeams({ teams, current, onOpen }: { teams: OrgTeam[]; current?: string; onOpen: (id: string) => void }) {
  const [shut, setShut] = useState<string[]>([]);
  const hidden = new Set<string>();
  for (const n of treeOrder(teams)) if (shut.includes(n.team.id) || (n.team.parentTeamId && hidden.has(n.team.parentTeamId))) hidden.add(n.team.id);
  return (
    <div className="team-tree" role="tree" aria-label="Teams">
      {treeOrder(teams).filter((n) => !(n.team.parentTeamId && hidden.has(n.team.parentTeamId))).map(({ team, depth }) => {
        const kids = teams.some((t) => t.parentTeamId === team.id);
        const closed = shut.includes(team.id);
        return (
          <div key={team.id} className="team-node" role="treeitem" aria-level={depth + 1} aria-expanded={kids ? !closed : undefined} aria-selected={current === team.id} style={{ paddingLeft: depth * 14 }}>
            {kids
              ? <button type="button" className="chev" aria-label={`${closed ? 'Expand' : 'Collapse'} team ${team.name}`} onClick={() => setShut(closed ? shut.filter((x) => x !== team.id) : [...shut, team.id])}>{closed ? '▸' : '▾'}</button>
              : <span className="chev" aria-hidden />}
            <button type="button" className="tnav" aria-label={`Team ${team.name}`} aria-current={current === team.id} onClick={() => onOpen(team.id)}><span className="clip">{team.name}</span></button>
          </div>
        );
      })}
    </div>
  );
}

/** The "Teams" page of a project: the tree with agents and spending, and the way to make a team. */
export function TeamsView({ project, state, teams, onOpen }: { project: Project; state: AppState; teams: OrgTeam[]; onOpen: (id: string) => void }) {
  const [creating, setCreating] = useState(false);
  const spend = useLive(`spend:${project.id}`, () => api.projectUsageByTeam(project.id));
  const agents = state.agents.filter((a) => a.projectId === project.id);
  const cost = (id: string | null) => spend?.find((s) => s.teamId === id)?.spentUsd ?? 0;
  const floating = agents.filter((a) => !a.teamId);
  return (
    <section className="pane">
      <div className="scroll">
        <div className="row"><h2>Teams</h2><button className="primary" onClick={() => setCreating(true)}>Create team</button></div>
        {teams.length === 0
          ? <div className="empty-teams"><h3>No teams yet</h3>
            <p className="hint">A team has its own git folder, doc and budget, and the agents in it. Create a team to add agents, or give an agent its own repository (a floating agent).</p></div>
          : <ul className="team-list" aria-label="Teams">
            {treeOrder(teams).map(({ team, depth }) => (
              <li key={team.id} style={{ paddingLeft: depth * 18 }}>
                <button className="item" onClick={() => onOpen(team.id)}>
                  <span className="row"><b className="clip">{team.name}</b><small>{agents.filter((a) => a.teamId === team.id).length} agent{agents.filter((a) => a.teamId === team.id).length === 1 ? '' : 's'} · {usd(cost(team.id))} used</small></span>
                  <small className="clip">{team.repoPath}</small>
                </button>
              </li>
            ))}
          </ul>}
        {floating.length > 0 && <p className="hint">Floating agents (no team, each with its own folder): {floating.map((a) => a.name).join(', ')}. {usd(cost(null))} used.</p>}
      </div>
      {creating && <CreateTeam project={project} teams={teams} parentId={null} onClose={() => setCreating(false)} onCreated={(t) => { setCreating(false); onOpen(t.id); }} />}
    </section>
  );
}

/** Asks for the folder with the native picker; only a git folder with commits can be a team's. */
export function FolderField({ pick, onPick, label = 'Folder' }: { pick: FolderPick | null; onPick: (p: FolderPick) => void; label?: string }) {
  const { busy, act } = useAction();
  return (
    <div className="field"><span>{label}</span>
      <div className="row"><code className="clip">{pick ? folderOf(pick) : 'None chosen'}</code>
        <button type="button" disabled={busy} onClick={() => act(async () => { const r = await api.pickTeamFolder(); if (r) onPick(r); })}>Choose folder…</button></div>
      {pick?.kind === 'plain' && <small role="alert" className="warn">That folder is not a git repository with commits. Set it up with git first, or choose another folder.</small>}
    </div>
  );
}

function CreateTeam({ project, teams, parentId, onClose, onCreated }: { project: Project; teams: OrgTeam[]; parentId: string | null; onClose: () => void; onCreated: (t: OrgTeam) => void }) {
  const [name, setName] = useState('');
  const [parent, setParent] = useState(parentId ?? '');
  const [pick, setPick] = useState<FolderPick | null>(null);
  const [branch, setBranch] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const repo = pick?.kind === 'repo' ? pick.repo : null;
  const choose = (p: FolderPick) => { setPick(p); setProblem(''); if (p.kind === 'repo') setBranch(p.repo.branches.find((b) => b === 'main' || b === 'master') ?? p.repo.current); };
  const submit = async () => {
    if (!repo) return;
    setBusy(true); setProblem('');
    try { onCreated(await api.createOrgTeam({ projectId: project.id, parentTeamId: parent || null, name, repoPath: repo.path, defaultBranch: branch })); }
    catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog title="Create team" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label className="field"><span>Team name</span><input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field"><span>Parent team</span>
          <select value={parent} onChange={(e) => setParent(e.target.value)}>
            <option value="">None (top level)</option>
            {treeOrder(teams).map(({ team, depth }) => <option key={team.id} value={team.id}>{indent(depth)}{team.name}</option>)}
          </select>
        </label>
        <FolderField pick={pick} onPick={choose} label="Team folder" />
        <small className="hint">Each team owns one git folder. A folder cannot be shared by two teams, or sit inside another team's folder.</small>
        {repo && <label className="field"><span>Default branch</span>
          <select value={branch} onChange={(e) => setBranch(e.target.value)}>{repo.branches.map((b) => <option key={b}>{b}</option>)}</select></label>}
        {problem && <p className="warn" role="alert">{problem}</p>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !name.trim() || !repo}>Create team</button></div>
      </form>
    </Dialog>
  );
}

function RenameTeam({ team, onClose }: { team: OrgTeam; onClose: () => void }) {
  const [name, setName] = useState(team.name);
  const [problem, setProblem] = useState('');
  return (
    <Dialog title={`Rename ${team.name}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); api.renameOrgTeam(team.id, name).then(onClose, (x: Error) => setProblem(x.message)); }}>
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
      <form onSubmit={(e) => { e.preventDefault(); api.moveOrgTeam(team.id, to || null).then(onClose, (x: Error) => setProblem(x.message)); }}>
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

function DeleteTeam({ team, onClose, onDeleted, onMoveFirst }: { team: OrgTeam; onClose: () => void; onDeleted: () => void; onMoveFirst: () => void }) {
  const preview = useLive(`del:${team.id}`, () => api.previewDeleteOrgTeam(team.id));
  const [typed, setTyped] = useState('');
  const [done, setDone] = useState<OrgTeamDeletePreview | null>(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    setBusy(true); setProblem('');
    try { const r = await api.deleteOrgTeam({ id: team.id, confirm: true }); if (r.skipped?.length) setDone(r); else onDeleted(); }
    catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  if (done) {
    return (
      <Dialog title="Team deleted" onClose={onDeleted}>
        <p>The team and its agents are gone. Cleaning up these agents' working copies did not finish; their records were removed anyway:</p>
        <ul>{done.skipped!.map((s) => <li key={s}>{s}</li>)}</ul>
        <div className="actions"><button className="primary" onClick={onDeleted}>Close</button></div>
      </Dialog>
    );
  }
  return (
    <Dialog title={`Delete ${team.name}?`} onClose={onClose}>
      {!preview ? <p className="hint">Loading…</p> : <>
        <p>This deletes the team, its sub-teams and every agent in them. Their folders on disk are never deleted, and branches are kept.</p>
        <h3>Teams</h3>
        <ul aria-label="Teams to delete">{preview.teams.map((t) => <li key={t.id} style={{ marginLeft: t.depth * 16 }}>{t.name}</li>)}</ul>
        <h3>Agents</h3>
        {preview.agents.length === 0 ? <p className="hint">No agents.</p>
          : <ul aria-label="Agents to delete">{preview.agents.map((a) => <li key={a.instanceId}>{a.name} <small>in {a.teamName}, {a.runCount} run{a.runCount === 1 ? '' : 's'}</small>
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
export function MoveAgent({ agent, teams, onClose }: { agent: AgentInstance; teams: OrgTeam[]; onClose: () => void }) {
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
    <Dialog title={`Move ${agent.name}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void go(false); }}>
        <label className="field"><span>Move to</span>
          <select value={to} onChange={(e) => { setTo(e.target.value); setProblem(''); setLoss(false); }}>
            {treeOrder(teams).map(({ team, depth }) => <option key={team.id} value={team.id}>{indent(depth)}{team.name}</option>)}
            <option value="">Floating (no team, its own folder)</option>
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
export function TeamPane({ team, teams, project, state, onSelectAgent, onGone }: { team: OrgTeam; teams: OrgTeam[]; project: Project; state: AppState; onSelectAgent: (id: string) => void; onGone: () => void }) {
  const [dialog, setDialog] = useState<null | 'create' | 'rename' | 'move' | 'delete'>(null);
  const [moving, setMoving] = useState<AgentInstance | null>(null);
  const [hint, setHint] = useState('');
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
        <div className="row"><code className="clip" title={team.repoPath}>{team.repoPath}</code><small>default branch <code>{team.defaultBranch}</code></small></div>
        <p className="hint">Every agent in this team works on its own branch of this folder. Moving or renaming the team never changes the folder.</p>
        <h3>Agents</h3>
        {hint && <p className="hint" role="status">{hint}</p>}
        {agents.length === 0 ? <p className="hint">No agents in this team.</p> : agents.map((a) => (
          <div key={a.id} className="row team-agent">
            <button className="item" onClick={() => onSelectAgent(a.id)}><b className="clip">{a.name}</b> <small>{a.templateConfig.name}</small></button>
            <button aria-label={`Move ${a.name} to another team`} disabled={a.status !== 'idle'} title={a.status === 'idle' ? undefined : 'Stop this agent before moving it'} onClick={() => setMoving(a)}>Move…</button>
          </div>
        ))}
        {subs.length > 0 && <><h3>Sub-teams</h3><p className="hint">{subs.map((s) => s.name).join(', ')}</p></>}
        <ProjectBranches project={project} teamId={team.id} />
        <TeamDoc team={team} teams={teams} />
        <TeamBudget team={team} />
      </div>
      {dialog === 'create' && <CreateTeam project={project} teams={teams} parentId={team.id} onClose={() => setDialog(null)} onCreated={() => setDialog(null)} />}
      {dialog === 'rename' && <RenameTeam team={team} onClose={() => setDialog(null)} />}
      {dialog === 'move' && <MoveTeam team={team} teams={teams} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && <DeleteTeam team={team} onClose={() => setDialog(null)} onDeleted={() => { setDialog(null); onGone(); }}
        onMoveFirst={() => { setDialog(null); setHint('Use Move… next to each agent, then delete the team.'); }} />}
      {moving && <MoveAgent agent={moving} teams={teams} onClose={() => setMoving(null)} />}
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
