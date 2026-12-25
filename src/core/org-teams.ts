import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Store } from './store';
import type { OrgTeam, OrgTeamDeletePreview as OrgDeletePreview } from '../shared/types';

export type { OrgTeam, OrgDeletePreview };

export interface OrgTeamsDeps {
  /** Removes one agent and its worktree the way deleting an agent does today (the orchestrator's deleteAgent). May throw. */
  removeAgent(instanceId: string): void | Promise<void>;
  /** Checks that a folder is a git repository with commits; returns its top folder and default branch. Default: no check, as given. */
  inspectRepo?(repoPath: string, defaultBranch?: string, opts?: { initIfPlain?: boolean; beforeInit?: (folder: string) => void | Promise<void> }): Promise<{ path: string; defaultBranch: string }>;
  /** True while the agent has a live run or is paused (the orchestrator's isBusy). The stored status is checked too. */
  isBusy?(instanceId: string): boolean;
  /** Unmerged commits and uncommitted files of the agent's current worktree (the orchestrator's git check). Default: nothing to lose. */
  assessMove?(instanceId: string): Promise<MoveLoss>;
  /** Makes the agent's fresh worktree and branch in the target repository, points the record at it, then removes the old worktree and branch. */
  relocate?(instanceId: string, to: { teamId: string | null; repoPath: string | null; defaultBranch: string | null }, loss: MoveLoss): Promise<void>;
}

/** What a move would throw away. */
export interface MoveLoss { ahead: number; dirty: boolean }
export function describeLoss(l: MoveLoss): string {
  return [l.ahead && `${l.ahead} commit${l.ahead === 1 ? '' : 's'} not yet merged`, l.dirty && 'uncommitted changes'].filter(Boolean).join(' and ');
}
/** Thrown when a move would lose work and the user has not confirmed. `loss` says what; send the request again with confirmLoss: true to go on. */
export class MoveNeedsConfirmation extends Error {
  constructor(agent: string, readonly loss: MoveLoss) {
    super(`Moving would lose work: ${agent} has ${describeLoss(loss)} on its current branch (loss: ${loss.ahead} commit${loss.ahead === 1 ? '' : 's'} ahead, ${loss.dirty ? 'uncommitted changes' : 'no uncommitted changes'}). Moving gives it a fresh branch in the new repository and removes the old branch and worktree. Merge or copy the work first, or confirm to discard it.`);
    this.name = 'MoveNeedsConfirmation';
  }
  toJSON() { return { name: this.name, message: this.message, loss: this.loss }; }
}

export const MAX_TEAM_NAME = 100;

/** Absolute, symlinks resolved (for a missing path: the nearest existing ancestor's real path plus the rest), no trailing slash.
 *  Comparison is case-sensitive (known limit: on a case-insensitive filesystem two spellings of one folder look different). */
export function normalisePath(p: string): string {
  const abs = path.resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { /* go up */ }
    const up = path.dirname(cur);
    if (up === cur) return abs;
    rest.push(path.basename(cur));
    cur = up;
  }
}

function related(a: string, b: string): boolean {
  const within = (x: string, y: string) => x === y || x.startsWith(y.endsWith(path.sep) ? y : y + path.sep);
  return within(a, b) || within(b, a);
}

const taken = (x: { path: string; owner: string }) =>
  `That folder is already used by ${x.owner} (${x.path}). Two teams cannot share one folder. A folder inside it can be a team's if it is a git repository of its own.`;

type Row = Record<string, any>;

export class OrgTeams {
  /** Teams being deleted right now (team id -> project id), in memory only. */
  private readonly deleting = new Map<string, string>();
  constructor(private readonly store: Store, private readonly deps: OrgTeamsDeps) {}

  /** True while a team of this project is being deleted: the orchestrator should refuse to add agents then. */
  isDeleting(projectId: string): boolean { return [...this.deleting.values()].includes(projectId); }
  isTeamDeleting(teamId: string): boolean { return this.deleting.has(teamId); }

  /** Teams whose folder is being changed, and work under way that such a change must not overlap (in memory only). */
  private readonly changing = new Set<string>();
  private readonly using = new Map<symbol, string>();
  isChanging(teamId: string): boolean { return this.changing.has(teamId); }
  refuseIfChanging(teamId: string): void {
    if (this.changing.has(teamId)) throw new Error(`The folder of the team ${this.get(teamId).name} is being changed. Try again in a moment.`);
  }
  /** Held while an agent is added, moved, removed or its work handled in a team. Call the returned function when done. */
  use(teamId: string | null | undefined): () => void {
    if (!teamId) return () => {};
    this.refuseIfChanging(teamId);
    const key = Symbol('use');
    this.using.set(key, teamId);
    return () => { this.using.delete(key); };
  }
  beginChange(teamId: string): () => void {
    this.refuseIfChanging(teamId);
    if (this.deleting.has(teamId)) throw new Error('That team is being deleted.');
    if ([...this.using.values()].includes(teamId)) throw new Error('Something is still being done in this team (an agent being added, moved or removed). Try again in a moment.');
    this.changing.add(teamId);
    return () => { this.changing.delete(teamId); };
  }
  /** Checks a team's new folder and holds it, so no other team or agent takes it meanwhile. */
  reserveTeamFolder(folder: string, projectId: string, teamId: string): () => void {
    const mine = this.checkFolder(folder, { projectId, forTeam: teamId });
    const key = Symbol('reservation');
    this.reserved.set(key, { folder: mine, agent: `team:${teamId}`, team: true });
    return () => { this.reserved.delete(key); };
  }

  private get db() { return this.store.db; }
  private all(sql: string, ...a: unknown[]): Row[] { return this.db.prepare(sql).all(...a) as Row[]; }
  private one(sql: string, ...a: unknown[]): Row | undefined { return this.db.prepare(sql).get(...a) as Row | undefined; }

  private from(r: Row): OrgTeam {
    return { id: r.id, projectId: r.project_id, parentTeamId: r.parent_team_id, name: r.name, repoPath: r.repo_path, defaultBranch: r.default_branch,
      doc: r.doc, budget: { usd: JSON.parse(r.budget).usd ?? null }, createdAt: r.created_at };
  }

  list(projectId: string): OrgTeam[] {
    return this.all('SELECT * FROM org_teams WHERE project_id = ? ORDER BY created_at, rowid', projectId).map((r) => this.from(r));
  }
  get(id: string): OrgTeam {
    const r = this.one('SELECT * FROM org_teams WHERE id = ?', id);
    if (!r) throw new Error('That team does not exist.');
    return this.from(r);
  }

  private cleanName(name: unknown): string {
    const n = typeof name === 'string' ? name.trim() : '';
    if (!n) throw new Error('A team needs a name.');
    if (n.length > MAX_TEAM_NAME) throw new Error(`A team name can be at most ${MAX_TEAM_NAME} characters.`);
    return n;
  }
  private checkSiblingName(projectId: string, parentId: string | null, name: string, selfId?: string): void {
    const clash = this.all('SELECT id, name FROM org_teams WHERE project_id = ? AND parent_team_id IS ?', projectId, parentId)
      .some((r) => r.id !== selfId && String(r.name).toLowerCase() === name.toLowerCase());
    if (clash) throw new Error(`There is already a team named "${name}" here. Names must differ between teams with the same parent.`);
  }
  private descendantIds(id: string): string[] {
    const out: string[] = [];
    const walk = (t: string) => { for (const r of this.all('SELECT id FROM org_teams WHERE parent_team_id = ?', t)) { out.push(r.id); walk(r.id); } };
    walk(id);
    return out;
  }

  /**
   * Throws if `folder` is one the app already uses: any team (any project), any other project, a floating agent, a standalone agent.
   * A team's folder may sit inside or around another team's or project's folder (each is its own git repository, and agents work in
   * worktrees elsewhere); only the very same folder is refused. Floating and standalone agents' folders may not nest with anything.
   * `forAgent`: the folder is for that floating agent (its own record is ignored, and the agent's own project folder counts too).
   * `projectId`: for a team, its own project's row is skipped (a team may take the project's folder).
   */
  private checkFolder(folder: string, o: { projectId: string; forAgent?: string; forTeam?: string }): string {
    const mine = normalisePath(folder);
    const owners: { path: string; owner: string; nests?: boolean }[] = [];
    const nests = !o.forAgent;
    for (const r of this.all('SELECT id, name, repo_path FROM org_teams')) {
      if (r.id !== o.forTeam) owners.push({ path: r.repo_path, owner: `the team ${r.name}`, nests });
    }
    for (const r of this.all('SELECT id, name, repo_path FROM projects WHERE standalone = 0')) {
      if (r.id !== o.projectId || o.forAgent) owners.push({ path: r.repo_path, owner: `the project ${r.name}`, nests });
    }
    for (const r of this.all(`SELECT id, name, repo_path FROM agent_instances WHERE deleted_at IS NULL AND folder_kind IS NULL AND team_id IS NULL AND repo_path IS NOT NULL`)) {
      if (r.id !== o.forAgent) owners.push({ path: r.repo_path, owner: `the agent ${r.name}` });
    }
    for (const r of this.all(`SELECT name, worktree_path FROM agent_instances WHERE deleted_at IS NULL AND folder_kind IS NOT NULL`)) {
      owners.push({ path: r.worktree_path, owner: `the standalone agent ${r.name}` });
    }
    // Folders promised to a floating agent being placed or moved, or a team changing folder (not in the database yet).
    for (const [, r] of this.reserved) {
      if (r.agent === o.forAgent || r.agent === `team:${o.forTeam}`) continue;
      owners.push(r.team ? { path: r.folder, owner: 'a team changing its folder', nests } : { path: r.folder, owner: 'a floating agent being set up' });
    }
    for (const x of owners) {
      if (!x.path) continue;
      const theirs = normalisePath(x.path);
      if (x.nests) {
        if (mine === theirs) throw new Error(taken(x));
      } else if (related(mine, theirs)) {
        throw new Error(`That folder overlaps ${x.owner} (${x.path}). An agent with its own folder cannot share it, or have it inside or around another one.`);
      }
    }
    return mine;
  }

  /** Throws if a team already has exactly this folder: said as soon as it is picked, before the form is filled in. */
  refuseTeamFolder(folder: string): void {
    const mine = normalisePath(folder);
    const r = this.all('SELECT name, repo_path FROM org_teams').find((t) => normalisePath(t.repo_path) === mine);
    if (r) throw new Error(taken({ path: r.repo_path, owner: `the team ${r.name}` }));
  }

  /** For a floating agent's own repository: throws if the folder overlaps a team, project, another floating agent or a standalone agent. Returns the normalised folder. */
  checkAgentFolder(folder: string, projectId: string, forAgent: string): string {
    return this.checkFolder(folder, { projectId, forAgent });
  }

  /** Folders held by floating agents that are being added or moved, until their record is written (in memory only). */
  private readonly reserved = new Map<symbol, { folder: string; agent: string; team?: boolean }>();
  /**
   * Checks the folder and, in the same synchronous step, holds it so a concurrent add or move cannot take it too.
   * Call `release()` when the agent's record has been written or the attempt failed.
   */
  reserveAgentFolder(folder: string, projectId: string, forAgent: string): { folder: string; release: () => void } {
    const mine = this.checkFolder(folder, { projectId, forAgent });
    const key = Symbol('reservation');
    this.reserved.set(key, { folder: mine, agent: forAgent });
    return { folder: mine, release: () => { this.reserved.delete(key); } };
  }

  private async repo(repoPath: string, branch?: string, opts?: { initIfPlain?: boolean; beforeInit?: (folder: string) => void | Promise<void> }):Promise<{ path: string; defaultBranch: string }> {
    if (this.deps.inspectRepo) return this.deps.inspectRepo(repoPath, branch, opts);
    return { path: repoPath, defaultBranch: branch ?? 'main' };
  }

  /** What create() would refuse, asked before a new folder is made for the team (`folder` does not exist yet), so none is left behind. */
  checkNewTeam(projectId: string, parentTeamId: string | null, name: string, folder: string): void {
    const n = this.cleanName(name);
    if (parentTeamId !== null) {
      if (this.get(parentTeamId).projectId !== projectId) throw new Error('The parent team belongs to a different project.');
      if (this.deleting.has(parentTeamId)) throw new Error('That team is being deleted.');
    }
    this.checkSiblingName(projectId, parentTeamId, n);
    this.checkFolder(folder, { projectId });
  }

  async create(i: { projectId: string; parentTeamId: string | null; name: string; repoPath: string; defaultBranch?: string }): Promise<OrgTeam> {
    this.store.getRealProject(i.projectId);
    const name = this.cleanName(i.name);
    if (i.parentTeamId !== null && this.get(i.parentTeamId).projectId !== i.projectId) throw new Error('The parent team belongs to a different project.');
    this.checkSiblingName(i.projectId, i.parentTeamId, name);
    // Everything that can refuse runs before `git init` writes into the folder, and again after the (asynchronous) repository check,
    // so two quick creates cannot share a folder or a name.
    const recheck = (folderPath: string): string => {
      if (i.parentTeamId !== null) {
        this.get(i.parentTeamId);
        if (this.deleting.has(i.parentTeamId)) throw new Error('That team is being deleted.');
      }
      this.checkSiblingName(i.projectId, i.parentTeamId, name);
      return this.checkFolder(folderPath, { projectId: i.projectId });
    };
    const repo = await this.repo(i.repoPath, i.defaultBranch, { initIfPlain: true, beforeInit: (p) => { recheck(p); } });
    const folder = recheck(repo.path);
    const id = randomUUID();
    // A project starts with no team. The team that takes the project's own folder is its root team, and the branch settings made
    // for that folder so far (kept on the project's row while there is no root) go with it, so no protection is lost.
    const project = this.store.getProject(i.projectId);
    const root = this.store.rootTeamId(i.projectId) === null && normalisePath(project.repoPath) === folder;
    this.db.prepare(`INSERT INTO org_teams (id, project_id, parent_team_id, name, repo_path, default_branch, created_at, is_root, protected_branches, merge_targets)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, i.projectId, i.parentTeamId, name, folder, repo.defaultBranch, Date.now(), root ? 1 : 0,
      JSON.stringify(root ? project.protectedBranches : []), JSON.stringify(root ? project.mergeTargets : []));
    this.store.audit({ instanceId: '', runId: null, action: 'team created', outcome: 'allowed', detail: `By the user. Team ${name} in project ${this.store.getProject(i.projectId).name}. Folder ${folder}.` });
    return this.get(id);
  }

  rename(id: string, name: string): OrgTeam {
    const t = this.get(id);
    const n = this.cleanName(name);
    this.checkSiblingName(t.projectId, t.parentTeamId, n, id);
    this.db.prepare('UPDATE org_teams SET name = ? WHERE id = ?').run(n, id);
    this.store.audit({ instanceId: '', runId: null, action: 'team renamed', outcome: 'allowed', detail: `By the user. Team ${t.name} is now ${n}.` });
    return this.get(id);
  }

  /** The team keeps its folder and agents; only its place in the tree changes. */
  move(id: string, newParentId: string | null): OrgTeam {
    const t = this.get(id);
    if (newParentId !== null) {
      const parent = this.get(newParentId);
      if (parent.projectId !== t.projectId) throw new Error('A team can only move inside its own project.');
      if (newParentId === id || this.descendantIds(id).includes(newParentId)) throw new Error('A team cannot be moved under itself or one of its own sub-teams.');
    }
    if (newParentId === t.parentTeamId) return t;
    this.checkSiblingName(t.projectId, newParentId, t.name, id);
    this.db.transaction(() => {
      this.db.prepare('UPDATE org_teams SET parent_team_id = ? WHERE id = ?').run(newParentId, id);
      // Past spend follows the team: swap the old ancestors in each record's chain (",self,...,T,old parent,...,root,") for the new ones.
      let ancestors = '';
      for (let cur = newParentId, n = 0; cur && n < 10000; n++) {
        ancestors += `${cur},`;
        cur = (this.one('SELECT parent_team_id p FROM org_teams WHERE id = ?', cur) as { p: string | null } | undefined)?.p ?? null;
      }
      const marker = `,${id},`;
      const upd = this.db.prepare('UPDATE usage_records SET team_path = ? WHERE id = ?');
      for (const r of this.all('SELECT id, team_path FROM usage_records WHERE instr(team_path, ?) > 0', marker)) {
        const at = (r.team_path as string).indexOf(marker);
        upd.run(`${(r.team_path as string).slice(0, at)}${marker}${ancestors}`, r.id);
      }
    })();
    this.store.audit({ instanceId: '', runId: null, action: 'team moved', outcome: 'allowed',
      detail: `By the user. Team ${t.name} moved under ${newParentId ? this.get(newParentId).name : 'the top level'}. Its folder and agents are unchanged.` });
    return this.get(id);
  }

  deletePreview(id: string): OrgDeletePreview {
    const root = this.get(id);
    const teams: OrgDeletePreview['teams'] = [];
    const walk = (t: OrgTeam, depth: number) => {
      teams.push({ id: t.id, name: t.name, depth });
      for (const r of this.all('SELECT * FROM org_teams WHERE parent_team_id = ? ORDER BY created_at, rowid', t.id)) walk(this.from(r), depth + 1);
    };
    walk(root, 0);
    const names = new Map(teams.map((t) => [t.id, t.name]));
    const agents: OrgDeletePreview['agents'] = [];
    for (const t of teams) {
      for (const r of this.all('SELECT id, name FROM agent_instances WHERE team_id = ? AND deleted_at IS NULL ORDER BY position, created_at, id', t.id)) {
        const runCount = (this.one('SELECT COUNT(*) n FROM runs WHERE instance_id = ?', r.id) as { n: number }).n;
        agents.push({ instanceId: r.id, name: r.name, teamId: t.id, teamName: names.get(t.id)!, runCount });
      }
    }
    return { teams, agents };
  }

  /** Removes the team, its sub-teams and all their agents. Records only: no folder on disk is touched. */
  async delete(id: string, opts: { confirm: true }): Promise<OrgDeletePreview> {
    if (!opts || (opts as { confirm: unknown }).confirm !== true) throw new Error('Deleting a team needs the user to confirm.');
    const team = this.get(id);
    // (Phase 2: deleting a project's last top-level team is allowed. A project with no teams is valid; teams can be created again.)
    const preview = this.deletePreview(id);
    for (const a of preview.agents) {
      const status = this.one('SELECT status FROM agent_instances WHERE id = ?', a.instanceId)?.status;
      if (this.deps.isBusy?.(a.instanceId) || (status && status !== 'idle')) throw new Error(`Cannot delete the team: ${a.name} is running or waiting. Stop it first.`);
    }
    const ids = preview.teams.map((t) => t.id);
    for (const t of ids) this.refuseIfChanging(t);
    // From here on no agent may be added to or moved into these teams.
    for (const t of ids) this.deleting.set(t, team.projectId);
    try {
      const done = new Set<string>();
      const skipped: string[] = [];
      const removeOne = async (a: OrgDeletePreview['agents'][number]) => {
        try { await this.deps.removeAgent(a.instanceId); } catch (e) {
          // A running agent must never be soft-deleted behind its run's back.
          if (/Stop this agent/i.test((e as Error).message) || this.deps.isBusy?.(a.instanceId)) {
            throw new Error(`Stopped before deleting the team: ${a.name} is running or waiting. Stop it first.${done.size ? ` ${done.size} agent(s) were already removed.` : ''}`);
          }
          // Cleanup of the worktree or branch failed. If the record can still be removed, the team is not stuck because of it.
          try { this.store.deleteInstance(a.instanceId); } catch {
            throw new Error(`Stopped before deleting the team: ${a.name} could not be removed (${(e as Error).message})${done.size ? `. ${done.size} agent(s) were already removed.` : ''}`);
          }
          skipped.push(`${a.name}: ${(e as Error).message}`);
        }
        done.add(a.instanceId);
      };
      for (const a of preview.agents) await removeOne(a);
      // An agent that appeared while the removals ran (or its own removal) is found again here, just before the rows go.
      const agents = [...preview.agents];
      for (let round = 0; round < 5; round++) {
        const extra = this.deletePreview(id).agents.filter((a) => !done.has(a.instanceId));
        if (!extra.length) break;
        for (const a of extra) {
          const status = this.one('SELECT status FROM agent_instances WHERE id = ?', a.instanceId)?.status;
          if (this.deps.isBusy?.(a.instanceId) || (status && status !== 'idle')) throw new Error(`Cannot delete the team: ${a.name} was added and is running or waiting. Stop it first, then try again.`);
          await removeOne(a);
          agents.push(a);
        }
      }
      if (this.deletePreview(id).agents.some((a) => !done.has(a.instanceId))) throw new Error('Cannot delete the team: agents keep being added to it. Try again.');
      this.db.transaction(() => { for (const t of ids) this.db.prepare('DELETE FROM org_teams WHERE id = ?').run(t); })();
      this.store.audit({ instanceId: '', runId: null, action: 'team deleted', outcome: 'allowed',
        detail: `By the user. Team ${team.name} with ${ids.length - 1} sub-team(s) and ${agents.length} agent(s). No folder was deleted.${skipped.length ? ` Cleanup skipped for: ${skipped.join('; ')}.` : ''}` });
      return skipped.length ? { teams: preview.teams, agents, skipped } : { teams: preview.teams, agents };
    } finally {
      for (const t of ids) this.deleting.delete(t);
    }
  }

  /**
   * What moving this agent would lose: commits on its branch that are not in its team's default branch, and uncommitted files.
   * The old worktree and branch are removed by a move; nothing else is touched.
   */
  async previewMoveAgent(instanceId: string): Promise<MoveLoss> {
    const r = await this.deps.assessMove?.(instanceId);
    return { ahead: r?.ahead ?? 0, dirty: r?.dirty ?? false };
  }

  /**
   * teamId null = floating: needs its own `repoPath`, which no team, project or other agent may share, contain or sit inside.
   * Refused while the agent is running or paused. The agent gets a fresh worktree and branch in the new repository and the old worktree
   * and branch are removed (the old repository and folder never are). If the old branch has commits that were never merged, or the old
   * worktree has uncommitted files, nothing happens unless `confirmLoss` is true; the refusal is a MoveNeedsConfirmation saying what would be lost.
   */
  async moveAgent(instanceId: string, teamId: string | null, repoPath?: string, opts: { confirmLoss?: boolean } = {}):
    Promise<{ instanceId: string; projectId: string; teamId: string | null; repoPath: string | null }> {
    const inst = this.store.getInstance(instanceId);
    if (inst.folderKind) throw new Error(`${inst.name} is a standalone agent; it has no team.`);
    if (this.deps.isBusy?.(instanceId) || inst.status !== 'idle') throw new Error(`${inst.name} is running or waiting. Stop it before moving it.`);
    let folder: string | null = null;
    let branch: string | null = null;
    let release = () => {};
    const leftFrom = this.use(inst.teamId);
    let joining = () => {};
    try {
    joining = this.use(teamId);
    if (teamId !== null) {
      if (this.get(teamId).projectId !== inst.projectId) throw new Error('An agent can only move to a team in its own project.');
      if (this.deleting.has(teamId)) throw new Error('That team is being deleted.');
      if (inst.teamId === teamId) return { instanceId, projectId: inst.projectId, teamId, repoPath: null };
    } else {
      if (!repoPath || !repoPath.trim()) throw new Error('A floating agent needs its own repository folder.');
      // A commit-less folder gets a commit while it is inspected, so every refusal of this move (the loss warning too) comes before that.
      const repo = await this.repo(repoPath, undefined, { beforeInit: async (p) => {
        this.checkAgentFolder(p, inst.projectId, instanceId);
        this.store.refuseNameInTeam(instanceId, null);
        const loss = await this.previewMoveAgent(instanceId);
        if ((loss.ahead || loss.dirty) && opts.confirmLoss !== true) throw new MoveNeedsConfirmation(inst.name, loss);
        if (this.deps.isBusy?.(instanceId) || this.store.getInstance(instanceId).status !== 'idle') throw new Error(`${inst.name} is running or waiting. Stop it before moving it.`);
      } });
      const now = this.store.getInstance(instanceId);
      if (this.deps.isBusy?.(instanceId) || now.status !== 'idle') throw new Error(`${inst.name} is running or waiting. Stop it before moving it.`);
      const held = this.reserveAgentFolder(repo.path, inst.projectId, instanceId);
      release = held.release;
      folder = held.folder;
      branch = repo.defaultBranch;
    }
    this.store.refuseNameInTeam(instanceId, teamId);
    const loss = await this.previewMoveAgent(instanceId);
    if ((loss.ahead || loss.dirty) && opts.confirmLoss !== true) throw new MoveNeedsConfirmation(inst.name, loss);
    if (this.deps.relocate) {
      await this.deps.relocate(instanceId, { teamId, repoPath: folder, defaultBranch: branch }, loss);
    } else {
      this.db.prepare('UPDATE agent_instances SET team_id = ?, repo_path = ?, repo_default_branch = ? WHERE id = ?').run(teamId, folder, branch, instanceId);
    }
    this.store.audit({ instanceId, runId: null, action: 'agent moved', outcome: 'allowed',
      detail: `By the user. ${inst.name} moved to ${teamId ? `team ${this.get(teamId).name}` : `floating, folder ${folder}`}. ` +
        `${this.deps.relocate ? 'It got a fresh worktree and branch; the old ones were removed' : 'Its worktree is unchanged'}${loss.ahead || loss.dirty ? ` (discarded, as confirmed: ${describeLoss(loss)})` : ''}.` });
    return { instanceId, projectId: inst.projectId, teamId, repoPath: folder };
    } finally { release(); joining(); leftFrom(); }
  }
}
