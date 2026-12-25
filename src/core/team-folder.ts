import fs from 'node:fs';
import path from 'node:path';
import type { AgentInstance, OrgTeam } from '../shared/types';
import { normalisePath, type MoveLoss, type OrgTeams } from './org-teams';
import type { Store } from './store';
import { git, type RepoView, type Workspaces } from './workspace/git';
import { checkTeamLocation, folderState, isCommitless, makeFolder, type LocationRules } from './workspace/new-project';

/**
 * Changes a team's folder: to a different repository (every agent gets a fresh worktree and branch there, and nothing with work in it
 * may be left behind), or to the same repository after it was moved or renamed ("reconnect": only the links are repaired, so
 * uncommitted work stays where it is). Window only. Every refusal comes before anything is written.
 */
export interface TeamFolderDeps {
  store: Store;
  orgTeams: OrgTeams;
  workspaces: Workspaces;
  /** Running, waiting, paused or with a call under way. */
  busy(agent: AgentInstance): boolean;
  /** Unmerged commits, and uncommitted or gitignored files. Throws if it cannot tell. */
  assess(instanceId: string): Promise<MoveLoss>;
  /** The real path of a folder a team may use, or throws saying why not. */
  checkLocation(folder: string): string;
  locationRules(): LocationRules;
  /** git init or an empty commit where needed, as when a team is created. */
  inspect(folder: string): Promise<{ path: string; defaultBranch: string }>;
}

type Verified = { ok: true; admin: Map<string, string> } | { ok: false; missing: string[] };

/** The folder is the top of a git repository. */
async function isOwnRepo(folder: string): Promise<boolean> {
  if (!fs.existsSync(folder)) return false;
  const state = await folderState(folder).catch(() => null);
  return !!state?.git && normalisePath(state.top) === normalisePath(folder);
}

/**
 * Is this the repository the agents' worktrees belong to? It must hold every agent's branch, and its own record of each worktree must
 * point back at the folder the app made. The worktree's `.git` file is never read: the agent can write it.
 */
async function verify(repo: string, agents: AgentInstance[]): Promise<Verified> {
  const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo })).trim();
  const admin = new Map<string, string>();
  const missing: string[] = [];
  for (const a of agents) {
    const dir = path.join(common, 'worktrees', path.basename(a.gitDir));
    let linked = false;
    try {
      const file = path.join(dir, 'gitdir');
      linked = fs.lstatSync(file).isFile() && path.resolve(dir, fs.readFileSync(file, 'utf8').trim()) === path.join(a.worktreePath, '.git');
    } catch { /* no such record */ }
    const branch = linked && await git(['rev-parse', '--verify', '--quiet', `refs/heads/${a.branch}`], { cwd: repo }).then(() => true, () => false);
    if (branch) admin.set(a.id, dir);
    else missing.push(a.name);
  }
  return missing.length ? { ok: false, missing } : { ok: true, admin };
}

/**
 * Writes each worktree's `.git` link from the app's own records. Undone if anything fails. Never `git worktree repair`: it writes into
 * every folder listed in the repository's records, not only the ones given, and a forged record can name any folder.
 */
async function relink(agents: AgentInstance[], admin: Map<string, string>): Promise<() => void> {
  const links = agents.filter((a) => fs.lstatSync(a.worktreePath, { throwIfNoEntry: false })?.isDirectory()).map((a) => {
    const file = path.join(a.worktreePath, '.git');
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st?.isDirectory()) throw new Error(`${a.name}'s worktree has a folder where its git link should be (${file}). Remove it first.`);
    return { a, file, before: st?.isFile() ? fs.readFileSync(file) : null };
  });
  const write = (file: string, content: string | Buffer | null) => {
    fs.rmSync(file, { force: true }); // never written through a link
    if (content !== null) fs.writeFileSync(file, content, { flag: 'wx' });
  };
  const undo = () => { for (const l of links) write(l.file, l.before); };
  try {
    for (const l of links) write(l.file, `gitdir: ${admin.get(l.a.id)}\n`);
    for (const l of links) await git([`--git-dir=${admin.get(l.a.id)}`, `--work-tree=${l.a.worktreePath}`, 'status', '--porcelain', '--ignore-submodules=all'], { cwd: l.a.worktreePath });
  } catch (e) {
    undo();
    throw new Error(`The team's folder was not changed: the worktrees could not be reconnected (${(e as Error).message}).`);
  }
  return undo;
}

export async function setTeamFolder(d: TeamFolderDeps, req: { id: string; repoPath: string; newFolder?: string }): Promise<OrgTeam> {
  const team = d.orgTeams.get(req.id);
  const unlock = d.orgTeams.beginChange(team.id);
  let release = () => {};
  try {
    const members = () => d.store.listInstances().filter((a) => a.teamId === team.id);
    const agents = members();
    const refuseRunning = () => {
      const busy = members().filter((a) => d.busy(a)).map((a) => a.name);
      if (busy.length) throw new Error(`Stop ${busy.join(', ')} before changing the team's folder: ${busy.length === 1 ? 'it is' : 'they are'} running, waiting or paused.`);
    };
    refuseRunning();

    const oldGone = !await isOwnRepo(team.repoPath);
    // Where the team would go, worked out without writing anything.
    let target: string;
    let location: string | null = null;
    let existingRepo = false;
    if (req.newFolder !== undefined) {
      location = await checkTeamLocation(req.repoPath);
      target = path.join(location, req.newFolder);
    } else {
      target = d.checkLocation(req.repoPath);
      const state = await folderState(target);
      if (state.git) {
        target = d.checkLocation(state.top);
        existingRepo = !(!state.commits && await isCommitless(state.top));
      }
    }
    if (!oldGone && normalisePath(target) === normalisePath(team.repoPath)) throw new Error('That is already the team\'s folder.');
    release = d.orgTeams.reserveTeamFolder(target, team.projectId, team.id);

    let reconnect: Map<string, string> | null = null;
    let missing: string[] | null = null;
    if (existingRepo && agents.length) {
      const stillThere = !oldGone && (await verify(team.repoPath, agents)).ok; // a copy, not a move
      if (!stillThere) {
        const v = await verify(target, agents);
        if (v.ok) reconnect = v.admin; else missing = v.missing;
      }
    }
    if (!reconnect && oldGone && agents.length) {
      throw new Error(`The team's folder was not changed. ${team.repoPath} is missing or is no longer a git repository, so unmerged work cannot be checked, ` +
        `and ${target} is not that repository moved${missing ? ` (it does not hold the work of ${missing.join(', ')})` : ''}. ` +
        'Choose the folder the repository was moved to, or remove those agents first (deleting the team removes them).');
    }

    // Diffs and merges are against this branch, and a reconnected team cannot choose its folder again to fix it.
    if (reconnect && !await git(['rev-parse', '--verify', '--quiet', `refs/heads/${team.defaultBranch}^{commit}`], { cwd: target }).then(() => true, () => false)) {
      throw new Error(`The team's folder was not changed: the repository at ${target} has no branch "${team.defaultBranch}", which the team merges into. ` +
        'Rename it back (or create it), then choose the folder again.');
    }

    const project = d.store.getRealProject(team.projectId);
    const followProject = d.store.rootTeamId(team.projectId) === team.id && normalisePath(project.repoPath) === normalisePath(team.repoPath);
    const oldView = d.store.repoForTeam(team.id);
    const done = (detail: string) => {
      d.store.audit({ instanceId: '', runId: null, action: 'team folder changed', outcome: 'allowed',
        detail: `By the user. Team ${team.name}: ${team.repoPath} to ${d.orgTeams.get(team.id).repoPath}. ${detail}${followProject ? ' The project\'s folder moved with it.' : ''}` });
    };

    if (reconnect) {
      refuseRunning();
      const undo = await relink(agents, reconnect);
      try {
        refuseRunning();
        d.store.changeTeamFolder(team.id, {
          repoPath: target, defaultBranch: team.defaultBranch, newRepository: false, followProject,
          agents: agents.map((a) => ({ id: a.id, worktreePath: a.worktreePath, gitDir: reconnect.get(a.id)!, branch: a.branch })),
        });
      } catch (e) { undo(); throw e; }
      done('The same repository: its worktrees were reconnected, with their branches and uncommitted files.');
      return d.orgTeams.get(team.id);
    }

    const losses: string[] = [];
    for (const a of agents) {
      try {
        const l = await d.assess(a.id);
        if (l.ahead) losses.push(`${a.name}: merge or discard ${l.ahead} commit${l.ahead === 1 ? '' : 's'} not yet merged into ${team.defaultBranch}`);
        if (l.dirty) losses.push(`${a.name}: commit and merge, or discard, the uncommitted or gitignored files in its worktree`);
      } catch (e) { losses.push((e as Error).message); }
    }
    if (losses.length) throw new Error(`The team's folder was not changed, because its agents have work that would be left behind.\n- ${losses.join('\n- ')}`);

    refuseRunning();
    if (location !== null) target = makeFolder(location, req.newFolder!, d.locationRules());
    const repo = await d.inspect(target);
    const branches = (await d.workspaces.inspect(repo.path)).branches;
    // The same first choice as the create form.
    const defaultBranch = branches.find((b) => b === 'main' || b === 'master') ?? repo.defaultBranch;
    const view: RepoView = { ...oldView, repoPath: repo.path, defaultBranch, mergeTargets: [] };

    const made: { id: string; worktreePath: string; gitDir: string; branch: string }[] = [];
    try {
      for (const a of agents) made.push({ id: a.id, ...await d.workspaces.create(view, a.name) });
      refuseRunning();
      d.store.changeTeamFolder(team.id, { repoPath: repo.path, defaultBranch, newRepository: true, followProject, agents: made });
    } catch (e) {
      const left: string[] = [...((e as { leftover?: string[] }).leftover ?? [])];
      for (const t of made) {
        const tree = { ...t, folderKind: undefined };
        await d.workspaces.remove(view, tree, { discardUncommitted: true }).catch((x) => left.push((x as Error).message));
        await d.workspaces.deleteBranch(view, t.branch).catch((x) => left.push((x as Error).message));
      }
      throw new Error(`The team's folder was not changed: ${(e as Error).message}${left.length ? ` Could not clean up: ${left.join('; ')}.` : ''}`);
    }

    // The old worktrees go last, and only those that still hold nothing. A failure here is noted, not thrown.
    const notes: string[] = [];
    for (const a of agents) {
      try {
        const p = await d.workspaces.progress(oldView, a);
        if (p.ahead || p.dirty || await d.workspaces.ignoredCount(a)) { notes.push(`${a.name}'s old worktree ${a.worktreePath} was kept: it has work in it now`); continue; }
        await d.workspaces.remove(oldView, a, { discardUncommitted: false });
        if (!(await d.workspaces.overview(oldView, a)).commits) await d.workspaces.deleteBranch(oldView, a.branch);
      } catch (e) {
        if (!oldGone) notes.push(`${a.name}'s old worktree or branch was not removed (${(e as Error).message})`);
      }
    }
    done(`A different repository: ${agents.length} agent(s) got a fresh worktree and branch.${notes.length ? ` ${notes.join('; ')}.` : ''}`);
    return d.orgTeams.get(team.id);
  } finally { release(); unlock(); }
}
