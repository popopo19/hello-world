import { randomUUID } from 'node:crypto';
import type { Db } from './db';
import { parsePermissions, parseTemplate } from './permissions/capabilities';
import type {
  FolderKind, AgentDecision, AgentInstance,AgentTemplate, ApprovalRequest, Call, CallReport, DocRevision, MemoryEntry, UsageRow, ApprovalStatus, AuditEntry, InstanceStatus,
  PermissionSet, Project, ProjectFileInfo, Todo, TodoColumn, TodoStatus, Run, RunStatus, RuntimeEvent, StoredEvent, TemplateConfig, TemplateVersion, Usage,
} from '../shared/types';
import { MAX_TODO_COLUMNS, MAX_TODO_COLUMN_NAME } from '../shared/types';
import { distinctSubcategories } from './todos';
import { slugify, type RepoView } from './workspace/git';
import { cloneName } from './clones';
/** Who changed a task: an agent, with the name it had then, or null for the user. */
export type TodoAuthor = { id: string; name: string } | null;

type Row = Record<string, any>;

/** Where an agent came from: a library template (and its version and name then), a team's own settings, or nothing (blank). */

/** Most to-dos (open and completed together) one project can hold. */
export const MAX_TODOS = 500;

/** All SQL lives here. Plain synchronous reads and writes, no policy. */
export class Store {
  constructor(readonly db: Db) {}

  private one(sql: string, ...args: unknown[]): Row | undefined {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }
  private all(sql: string, ...args: unknown[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }
  private exec(sql: string, ...args: unknown[]): void {
    this.db.prepare(sql).run(...args);
  }

  // Templates
  /** hidden: the template of a blank standalone agent. Never in the library. */
  createTemplate(config: TemplateConfig, hidden = false): AgentTemplate {
    const parsed = parseTemplate(config);
    const id = randomUUID();
    this.db.transaction(() => {
      this.exec('INSERT INTO agent_templates (id, current_version, hidden) VALUES (?, 1, ?)', id, hidden ? 1 : 0);
      this.insertVersion(id, 1, parsed);
    })();
    return { ...parsed, id, version: 1 };
  }
  updateTemplate(id: string, patch: Partial<TemplateConfig>): AgentTemplate {
    return this.db.transaction(() => {
      this.requireTemplate(id);
      const { id: _id, version, ...config } = this.getTemplate(id);
      const parsed = parseTemplate({ ...config, ...patch });
      this.insertVersion(id, version + 1, parsed);
      this.exec('UPDATE agent_templates SET current_version = ? WHERE id = ?', version + 1, id);
      return { ...parsed, id, version: version + 1 };
    })();
  }
  /** An independent library copy of the template's current config: its own first version, name "<name> copy", "<name> copy 2", ... */
  duplicateTemplate(id: string): AgentTemplate {
    return this.db.transaction(() => {
      this.requireTemplate(id);
      const { id: _id, version: _v, ...config } = this.getTemplate(id);
      const taken = new Set(this.listTemplates().map((t) => t.name));
      let name = `${config.name} copy`;
      for (let n = 2; taken.has(name); n++) name = `${config.name} copy ${n}`;
      return this.createTemplate(structuredClone({ ...config, name }));
    })();
  }
  private insertVersion(id: string, version: number, config: TemplateConfig): void {
    this.exec('INSERT INTO template_versions VALUES (?, ?, ?, ?)', id, version, JSON.stringify(config), Date.now());
  }
  /** Current version unless one is named. */
  getTemplate(id: string, version?: number): AgentTemplate {
    const r = this.one(
      `SELECT v.* FROM template_versions v JOIN agent_templates t ON t.id = v.template_id
       WHERE t.id = ? AND v.version = COALESCE(?, t.current_version)`, id, version ?? null);
    if (!r) throw new Error(`No such template: ${id}`);
    return { ...parseTemplate(JSON.parse(r.config)), id, version: r.version };
  }

  /** Throws if it has been deleted from the library, or is not a library agent at all (a blank agent's hidden template). */
  requireTemplate(id: string): void {
    if (!this.one('SELECT 1 FROM agent_templates WHERE id = ? AND archived = 0 AND hidden = 0', id)) throw new Error('That agent is no longer in the library.');
  }
  /** Hidden, not erased: past runs still point at it. */
  archiveTemplate(id: string): void {
    this.exec('UPDATE agent_templates SET archived = 1 WHERE id = ?', id);
  }
  /** Counts deleted ones too. */
  hasHadTemplates(): boolean { return !!this.one('SELECT 1 FROM agent_templates WHERE hidden = 0'); }
  isHiddenTemplate(id: string): boolean { return !!this.one('SELECT 1 FROM agent_templates WHERE id = ? AND hidden = 1', id); }
  listTemplates(): AgentTemplate[] {
    return this.all('SELECT id FROM agent_templates WHERE archived = 0 AND hidden = 0').map((r) => this.getTemplate(r.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Newest first. */
  templateVersions(id: string): TemplateVersion[] {
    return this.all('SELECT * FROM template_versions WHERE template_id = ? ORDER BY version DESC', id)
      .map((r) => ({ version: r.version, createdAt: r.created_at, config: parseTemplate(JSON.parse(r.config)) }));
  }

  // Projects
  /** Real projects only: the hidden rows kept for standalone agents are not listed. */
  listProjects(): Project[] {
    return this.all('SELECT id FROM projects WHERE standalone = 0 ORDER BY name').map((r) => this.getProject(r.id));
  }
  /** Throws unless it is a real project (not a standalone agent's hidden row). */
  getRealProject(id: string): Project {
    if (this.one('SELECT standalone s FROM projects WHERE id = ?', id)?.s) throw new Error('That is a standalone agent, not a project.');
    return this.getProject(id);
  }
  isStandaloneProject(id: string): boolean {
    return !!this.one('SELECT 1 x FROM projects WHERE id = ? AND standalone = 1', id);
  }
  /** Standalone agent: its hidden bookkeeping row and the agent itself, together.
   *  A blank agent passes the config for its own hidden template instead of a library template's id. */
  createStandalone(i: { id: string; templateId: string | { blank: TemplateConfig }; name: string; folder: string; folderKind: FolderKind }): AgentInstance {
    return this.transaction(() => {
      const templateId = typeof i.templateId === 'string' ? this.ownCopy(i.templateId) : this.createTemplate(i.templateId.blank, true).id;
      const projectId = randomUUID();
      this.exec(`INSERT INTO projects (id, name, slug, repo_path, default_branch, standalone, created_at) VALUES (?,?,?,'','',1,?)`,
        projectId, i.name, `standalone-${projectId}`, Date.now());
      const id = i.id;
      const overrides: PermissionSet = { modes: {}, commands: [] };
      this.exec(
        `INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, folder_kind, created_at)
         VALUES (?,?,?,?,?,'','',?,?,?)`, id, projectId, templateId, i.name, i.folder, JSON.stringify(overrides), i.folderKind, Date.now());
      if (typeof i.templateId !== 'string') this.exec(`UPDATE agent_instances SET origin_kind = 'blank' WHERE id = ?`, id);
      return this.getInstance(id);
    });
  }
  createdAt(instanceId: string): number { return this.one('SELECT created_at t FROM agent_instances WHERE id = ?', instanceId)?.t ?? 0; }
  /** `rootTeamName`: also make a team of that name on the project's folder. Absent or blank: the project starts with no team. */
  createProject(input: Omit<Project, 'id' | 'budgetUsd' | 'protectedBranches' | 'mergeTargets'> & { rootTeamName?: string }): Project {
    const { rootTeamName, ...p } = input;
    const id = randomUUID();
    const now = Date.now();
    this.transaction(() => {
      this.exec('INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES (?,?,?,?,?,?)',
        id, p.name, p.slug, p.repoPath, p.defaultBranch, now);
      const team = rootTeamName?.trim();
      if (team) this.exec(`INSERT INTO org_teams (id, project_id, parent_team_id, name, repo_path, default_branch, created_at, is_root) VALUES (?,?,NULL,?,?,?,?,1)`,
        randomUUID(), id, team, p.repoPath, p.defaultBranch, now);
    });
    return { ...p, id, budgetUsd: null, protectedBranches: [], mergeTargets: [] };
  }
  /** The project's root team: the team on the project's own folder (marked is_root, so moving other teams or deleting the oldest never changes it).
   *  Null when there is none yet or it was deleted, and for standalone rows; branch settings then fall back to the project's own row. */
  rootTeamId(projectId: string): string | null {
    return this.one('SELECT id FROM org_teams WHERE project_id = ? AND is_root = 1 LIMIT 1', projectId)?.id ?? null;
  }
  /** Where an agent goes when no team is named: the root team, else the oldest top-level team. */
  defaultTeamId(projectId: string): string | null {
    return this.rootTeamId(projectId)
      ?? this.one('SELECT id FROM org_teams WHERE project_id = ? AND parent_team_id IS NULL ORDER BY created_at, id LIMIT 1', projectId)?.id ?? null;
  }
  // (There is no syncRootTeam any more: projects.repo_path changes only with the root team's folder (changeTeamFolder), and from Phase 2 on the team row is the
  // only source for a team's folder and branch. projects.repo_path / default_branch are the legacy values the root team started from.)
  /** Branch settings of a team (protected extra branches and pre-approved merge targets). */
  setTeamBranchSettings(teamId: string, s: { protectedBranches: string[]; mergeTargets: string[] }): void {
    this.exec('UPDATE org_teams SET protected_branches = ?, merge_targets = ? WHERE id = ?',
      JSON.stringify(s.protectedBranches), JSON.stringify(s.mergeTargets), teamId);
  }
  /** The project-level call used by the window today: it edits the root team's settings (the project's old values if it has no team). */
  setBranchSettings(projectId: string, s: { protectedBranches: string[]; mergeTargets: string[] }): void {
    const root = this.rootTeamId(projectId);
    if (root) return this.setTeamBranchSettings(root, s);
    this.exec('UPDATE projects SET protected_branches = ?, merge_targets = ? WHERE id = ?',
      JSON.stringify(s.protectedBranches), JSON.stringify(s.mergeTargets), projectId);
  }
  /** The project with its root team's branch settings (the project's own old values when it has no team). */
  getProject(id: string): Project {
    const r = this.one('SELECT * FROM projects WHERE id = ?', id);
    if (!r) throw new Error(`No such project: ${id}`);
    const root = this.rootTeamId(id);
    const t = root ? this.one('SELECT protected_branches, merge_targets FROM org_teams WHERE id = ?', root) : undefined;
    return { id, name: r.name, slug: r.slug, repoPath: r.repo_path, defaultBranch: r.default_branch, budgetUsd: JSON.parse(r.budget).usd ?? null,
      protectedBranches: JSON.parse((t ?? r).protected_branches ?? '[]'), mergeTargets: JSON.parse((t ?? r).merge_targets ?? '[]') };
  }
  /** One team as a repository view: its folder, default branch and branch settings. */
  repoForTeam(teamId: string): RepoView {
    const t = this.one('SELECT * FROM org_teams WHERE id = ?', teamId);
    if (!t) throw new Error('That team does not exist.');
    const p = this.getProject(t.project_id);
    return { ...p, repoPath: t.repo_path, defaultBranch: t.default_branch, teamId, protectedBranches: JSON.parse(t.protected_branches ?? '[]'),
      mergeTargets: JSON.parse(t.merge_targets ?? '[]'), ...(teamId === this.rootTeamId(t.project_id) ? {} : { teamSlug: slugify(t.name) }) };
  }
  /**
   * THE resolver: the repository (folder, default branch, branch settings) a project agent works against. A team agent: its team's.
   * A floating agent: its own repository (no branch settings: nothing is pre-approved or extra-protected there).
   * Standalone agents have none and throw. Read fresh on every call, so a change in the window applies in the middle of a run.
   */
  repoFor(i: Pick<AgentInstance, 'id'> | string): RepoView {
    const id = typeof i === 'string' ? i : i.id;
    const r = this.one('SELECT project_id, team_id, repo_path, repo_default_branch, folder_kind FROM agent_instances WHERE id = ?', id);
    if (!r) throw new Error(`No such agent: ${id}`);
    if (r.folder_kind) throw new Error('A standalone agent has no repository.');
    if (r.team_id) return this.repoForTeam(r.team_id);
    const p = this.getProject(r.project_id);
    // Floating: its own repository. (A project agent with neither, from before teams, falls back to the project's folder.)
    if (r.repo_path) return { ...p, repoPath: r.repo_path, defaultBranch: r.repo_default_branch ?? p.defaultBranch, teamId: null, protectedBranches: [], mergeTargets: [] };
    return { ...p, teamId: null };
  }
  projectSlugs(): string[] {
    return this.all('SELECT slug FROM projects').map((r) => r.slug);
  }

  // Instances
  /** `i.templateId`: a library template (copied now; the agent keeps no link) or an already-private config. */
  /** `i.teamId`: the team (omitted: the root team; null: a floating agent, which needs `i.repoPath` and `repoBranch` for its own repository). */
  createInstance(i: Omit<AgentInstance, 'id' | 'status' | 'overrides' | 'templateConfig' | 'templatePermissions'>, repoBranch?: string): AgentInstance {
    const id = randomUUID();
    const templateId = this.ownCopy(i.templateId);
    const overrides: PermissionSet = { modes: {}, commands: [] };
    const teamId = i.teamId === undefined ? this.rootTeamId(i.projectId) : i.teamId;
    if (teamId === null && !i.repoPath) throw new Error('An agent needs a team or its own repository.');
    this.exec(
      `INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at, position, team_id, repo_path, repo_default_branch)
       VALUES (?,?,?,?,?,?,?,?,?, (SELECT COALESCE(MAX(position), -1) + 1 FROM agent_instances WHERE project_id = ? AND deleted_at IS NULL), ?,?,?)`,
      id, i.projectId, templateId, i.name, i.worktreePath, i.gitDir, i.branch, JSON.stringify(overrides), Date.now(), i.projectId, teamId,
      teamId === null ? i.repoPath ?? null : null, teamId === null ? repoBranch ?? null : null);
    return this.getInstance(id);
  }

  /** Points an agent at a new team (or its own repo, when teamId is null) and a new worktree and branch, in one write. */
  relocateInstance(id: string, to: { teamId: string | null; repoPath: string | null; repoBranch: string | null; worktreePath: string; gitDir: string; branch: string }): void {
    this.exec('UPDATE agent_instances SET team_id = ?, repo_path = ?, repo_default_branch = ?, worktree_path = ?, git_dir = ?, branch = ? WHERE id = ?',
      to.teamId, to.teamId === null ? to.repoPath : null, to.teamId === null ? to.repoBranch : null, to.worktreePath, to.gitDir, to.branch, id);
  }

  /** A team's folder changed (team-folder.ts): the team, its agents' worktrees and, if it follows, the project's folder, in one step.
   *  `newRepository` also resets the merge targets and forgets the agents' session ids (sessions belong to the old worktree folders); runs are kept. */
  changeTeamFolder(teamId: string, to: { repoPath: string; defaultBranch: string; newRepository: boolean; followProject: boolean;
    agents: { id: string; worktreePath: string; gitDir: string; branch: string }[] }): void {
    this.db.transaction(() => {
      this.exec('UPDATE org_teams SET repo_path = ?, default_branch = ? WHERE id = ?', to.repoPath, to.defaultBranch, teamId);
      if (to.newRepository) this.exec("UPDATE org_teams SET merge_targets = '[]' WHERE id = ?", teamId);
      for (const a of to.agents) {
        this.exec('UPDATE agent_instances SET worktree_path = ?, git_dir = ?, branch = ? WHERE id = ?', a.worktreePath, a.gitDir, a.branch, a.id);
        if (to.newRepository) this.exec('UPDATE runs SET session_id = NULL WHERE instance_id = ?', a.id);
      }
      if (to.followProject) this.exec('UPDATE projects SET repo_path = ?, default_branch = ? WHERE id = (SELECT project_id FROM org_teams WHERE id = ?)', to.repoPath, to.defaultBranch, teamId);
    })();
  }

  // Identity: an agent's own copy of its settings. Changed from the window only, or by an instruction proposal the user approved.
  /** True for an agent made without a template (only for the standalone list's label). Nothing records where other agents came from. */
  isBlank(instanceId: string): boolean {
    return this.one('SELECT origin_kind FROM agent_instances WHERE id = ?', instanceId)?.origin_kind === 'blank';
  }
  /** An independent, hidden copy of a library template's current settings (a hidden template is returned as it is). The agent owns the copy; the library is never read again. */
  private ownCopy(templateId: string): string {
    if (this.isHiddenTemplate(templateId)) return templateId;
    const { id: _i, version: _v, ...config } = this.getTemplate(templateId);
    return this.createTemplate(structuredClone(config), true).id;
  }
  /** Saves new settings on this agent's own copy, as a new version. Past runs keep the version they used.
   *  A clone's settings are the group's: the change goes to the group head and is copied to every clone. */
  setInstanceConfig(instanceId: string, config: TemplateConfig): void {
    const parsed = parseTemplate(config);
    this.db.transaction(() => {
      const head = this.headIdOf(instanceId);
      this.writeConfig(head, parsed);
      this.syncGroup(head);
    })();
  }
  /** Renames a group (or a single agent): the head gets `name`, every clone "<name> <index>". Stored names only; branches and worktrees keep theirs. */
  renameGroup(headId: string, name: string): void {
    this.db.transaction(() => {
      this.exec('UPDATE agent_instances SET name = ? WHERE id = ? AND deleted_at IS NULL', name, headId);
      this.syncGroup(headId);
    })();
  }
  /** The first name an agent of this team (null: the project's agents without a team) uses that is one of `names`, ignoring case; else null. */
  takenName(projectId: string, teamId: string | null, names: string[], except: ReadonlySet<string> = new Set()): string | null {
    const wanted = new Set(names.map((n) => n.toLowerCase()));
    return this.all('SELECT id, name FROM agent_instances WHERE project_id = ? AND team_id IS ? AND deleted_at IS NULL AND folder_kind IS NULL', projectId, teamId)
      .find((r) => !except.has(r.id) && wanted.has(String(r.name).toLowerCase()))?.name ?? null;
  }
  /** Throws if moving this agent (with its clone group) to `teamId` would put two agents of one name in that team. */
  refuseNameInTeam(agentId: string, teamId: string | null): void {
    const group = this.groupIds(this.headIdOf(agentId));
    const hit = this.takenName(this.getInstance(agentId).projectId, teamId, group.map((id) => this.getInstance(id).name), new Set(group));
    if (hit === null) return;
    const where = teamId === null ? 'The project already has an agent without a team' : `Team ${this.one('SELECT name FROM org_teams WHERE id = ?', teamId)!.name} already has an agent`;
    throw new Error(`${where} named ${hit}. Rename one of them first.`);
  }
  /** The name another agent (outside the group of `agentId`) already uses in the same team or the standalone list, compared ignoring case; else null.
   *  `base` is the proposed head name; clone names ("<base> N") are checked too. */
  nameClash(agentId: string, base: string): string | null {
    const head = this.headIdOf(agentId);
    const group = this.groupIds(head);
    const me = this.getInstance(head);
    const mine = new Set(group);
    const wanted = new Set(group.map((id, n) => (id === head ? base : cloneName({ name: base }, this.getInstance(id).cloneIndex ?? n + 1, group.length)).toLowerCase()));
    const pool = me.folderKind ? this.listStandalone() : this.listInstances().filter((i) => i.projectId === me.projectId && i.teamId === me.teamId);
    return pool.find((i) => !mine.has(i.id) && wanted.has(i.name.toLowerCase()))?.name ?? null;
  }
  private writeConfig(instanceId: string, parsed: TemplateConfig): void {
    const r = this.one('SELECT template_id FROM agent_instances WHERE id = ? AND deleted_at IS NULL', instanceId);
    if (!r) throw new Error(`No such agent: ${instanceId}`);
    const next = this.getTemplate(r.template_id).version + 1;
    this.insertVersion(r.template_id, next, parsed);
    this.exec('UPDATE agent_templates SET current_version = ? WHERE id = ?', next, r.template_id);
  }

  // Clone groups: columns clone_of (NULL = head) and clone_index (head = 1) on agent_instances.
  private clonesKnown?: boolean;
  private hasCloneColumns(): boolean {
    if (this.clonesKnown) return true;
    return this.clonesKnown = (this.db.prepare('PRAGMA table_info(agent_instances)').all() as Row[]).some((c) => c.name === 'clone_of');
  }
  /** The group head's id: the agent itself unless it is a clone. */
  headIdOf(id: string): string {
    if (!this.hasCloneColumns()) return id;
    return this.one('SELECT clone_of c FROM agent_instances WHERE id = ?', id)?.c ?? id;
  }
  /** Head first, then clones by index. Deleted agents are left out. */
  groupIds(headId: string): string[] {
    if (!this.hasCloneColumns()) return [headId];
    return this.all(`SELECT id FROM agent_instances WHERE deleted_at IS NULL AND (id = ? OR clone_of = ?) ORDER BY (clone_of IS NOT NULL), clone_index, created_at`, headId, headId)
      .map((r) => r.id as string);
  }
  /**
   * Copies the head's shared settings to every clone: its own settings copy (identity, runtime, model, budget, permissions, commands, reach),
   * the permission overrides and the extra read access. Never memory, branch, worktree, history or usage. Also refreshes the clones' names.
   */
  syncGroup(headId: string): void {
    const ids = this.groupIds(headId);
    if (ids.length < 2) return;
    this.db.transaction(() => {
      const { id: _i, version: _v, ...config } = this.getTemplate(this.getInstance(headId).templateId);
      const head = this.one('SELECT name, overrides FROM agent_instances WHERE id = ?', headId)!;
      const paths = this.all('SELECT path, kind, added_at, approved, writable FROM agent_read_paths WHERE instance_id = ? ORDER BY id', headId);
      ids.slice(1).forEach((id, n) => {
        if (JSON.stringify(this.getInstance(id).templateConfig) !== JSON.stringify(config)) this.writeConfig(id, structuredClone(config));
        // The stored index, so deleting one clone renames nobody (it equals the position when there is no gap).
        this.exec('UPDATE agent_instances SET overrides = ?, name = ? WHERE id = ?', head.overrides,
          cloneName({ name: head.name }, this.getInstance(id).cloneIndex ?? n + 2, ids.length), id);
        this.exec('DELETE FROM agent_read_paths WHERE instance_id = ?', id);
        for (const p of paths) this.exec('INSERT INTO agent_read_paths (instance_id, path, kind, added_at, approved, writable) VALUES (?,?,?,?,?,?)',
          id, p.path, p.kind, p.added_at, p.approved, p.writable);
      });
    })();
  }
  /** A new clone of `headId` with the given worktree: its own settings copy, same place (team or repo) and overrides as the head. */
  createClone(headId: string, index: number, tree: { worktreePath: string; gitDir: string; branch: string }): AgentInstance {
    return this.transaction(() => {
      const head = this.getInstance(headId);
      const hr = this.one('SELECT overrides, team_id, repo_path, repo_default_branch FROM agent_instances WHERE id = ?', headId)!;
      const total = this.groupIds(headId).length + 1;
      const id = randomUUID();
      this.exec(
        `INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at, position, team_id, repo_path, repo_default_branch, clone_of, clone_index)
         VALUES (?,?,?,?,?,?,?,?,?, (SELECT COALESCE(MAX(position), -1) + 1 FROM agent_instances WHERE project_id = ? AND deleted_at IS NULL), ?,?,?,?,?)`,
        id, head.projectId, this.ownCopy(head.templateId), cloneName(head, index, total), tree.worktreePath, tree.gitDir, tree.branch, hr.overrides, Date.now(),
        head.projectId, hr.team_id, hr.repo_path, hr.repo_default_branch, headId, index);
      this.syncGroup(headId);
      return this.getInstance(id);
    });
  }
  /** Sets a project's display order. `ids` must be exactly its current agents, each once. Throws otherwise, changing nothing. */
  reorderInstances(projectId: string, ids: string[]): void {
    this.db.transaction(() => {
      const current = this.all('SELECT id FROM agent_instances WHERE project_id = ? AND deleted_at IS NULL AND folder_kind IS NULL', projectId).map((r) => r.id as string);
      const set = new Set(ids);
      if (set.size !== ids.length) throw new Error('An agent is listed twice.');
      if (ids.length !== current.length || current.some((c) => !set.has(c))) throw new Error('The order must list exactly the agents of this project.');
      ids.forEach((id, n) => this.exec('UPDATE agent_instances SET position = ? WHERE id = ?', n, id));
    })();
  }
  getInstance(id: string): AgentInstance {
    const r = this.one('SELECT * FROM agent_instances WHERE id = ? AND deleted_at IS NULL', id);
    if (!r) throw new Error(`No such agent: ${id}`);
    const { id: _tid, version: _v, ...templateConfig } = this.getTemplate(r.template_id);
    return {
      id, projectId: r.project_id, templateId: r.template_id, name: r.name, status: r.status,
      worktreePath: r.worktree_path, gitDir: r.git_dir, branch: r.branch,
      overrides: parsePermissions(JSON.parse(r.overrides)),
      templateConfig, templatePermissions: templateConfig.permissions,
      ...(r.folder_kind ? { folderKind: r.folder_kind } : { teamId: r.team_id ?? null }),
      ...(r.repo_path ? { repoPath: r.repo_path } : {}),
      ...(r.clone_index != null ? { cloneOf: r.clone_of ?? null, cloneIndex: r.clone_index } : {}),
    };
  }
  /** Works for deleted agents too (not for those of a deleted project, whose rows are gone). */
  instanceName(id: string): string {
    return this.one('SELECT name FROM agent_instances WHERE id = ?', id)?.name ?? 'a deleted agent';
  }
  /** Where an agent belongs, deleted ones included. */
  instanceHome(id: string): { projectId: string; standalone: boolean } | undefined {
    const r = this.one('SELECT project_id, folder_kind FROM agent_instances WHERE id = ?', id);
    return r && { projectId: r.project_id, standalone: !!r.folder_kind };
  }
  // Connections between standalone agents and projects. Set only by the window.
  linksOf(agentId: string): string[] {
    return this.all('SELECT project_id FROM standalone_links WHERE agent_id = ? ORDER BY rowid', agentId).map((r) => r.project_id);
  }
  /** Ids of the standalone agents connected to a project. */
  linkedTo(projectId: string): string[] {
    return this.all(`SELECT l.agent_id FROM standalone_links l JOIN agent_instances i ON i.id = l.agent_id
      WHERE l.project_id = ? AND i.deleted_at IS NULL ORDER BY i.created_at, i.id`, projectId).map((r) => r.agent_id);
  }
  setLinks(agentId: string, projectIds: string[]): void {
    this.transaction(() => {
      this.exec('DELETE FROM standalone_links WHERE agent_id = ?', agentId);
      for (const p of projectIds) this.exec('INSERT INTO standalone_links (agent_id, project_id) VALUES (?,?)', agentId, p);
    });
  }
  /** Project agents only. Standalone agents are in listStandalone. */
  listInstances(): AgentInstance[] {
    return this.all('SELECT id FROM agent_instances WHERE deleted_at IS NULL AND folder_kind IS NULL ORDER BY position, created_at, id').map((r) => this.getInstance(r.id));
  }
  listStandalone(): AgentInstance[] {
    return this.all('SELECT id FROM agent_instances WHERE deleted_at IS NULL AND folder_kind IS NOT NULL ORDER BY created_at').map((r) => this.getInstance(r.id));
  }
  hasStandaloneNamed(name: string): boolean {
    return this.listStandalone().some((i) => i.name.toLowerCase() === name.toLowerCase());
  }
  hasInstanceNamed(projectId: string, teamId: string | null, name: string): boolean {
    return this.takenName(projectId, teamId, [name]) !== null;
  }
  setInstanceStatus(id: string, status: InstanceStatus): void {
    this.exec('UPDATE agent_instances SET status = ? WHERE id = ?', status, id);
  }
  setOverrides(id: string, overrides: PermissionSet): void {
    const head = this.headIdOf(id);
    this.exec('UPDATE agent_instances SET overrides = ? WHERE id = ?', JSON.stringify(parsePermissions(overrides)), head);
    this.syncGroup(head);
  }
  /** Changes the permissions saved on this agent itself (an approval's "Always allow" lands here, the same place as the Identity tab).
   *  Takes `fn`'s copy of them. */
  updateOwnPermissions(id: string, fn: (p: PermissionSet) => void): void {
    id = this.headIdOf(id);
    const { id: _t, version: _v, ...config } = this.getTemplate(this.getInstance(id).templateId);
    const permissions = structuredClone(config.permissions);
    fn(permissions);
    if (JSON.stringify(permissions) !== JSON.stringify(config.permissions)) this.setInstanceConfig(id, { ...config, permissions });
  }
  // Extra read access: per agent instance, never per template.
  listReadPaths(instanceId: string): { path: string; kind: 'folder' | 'file'; addedAt: number; approved: boolean; write: boolean }[] {
    return this.all('SELECT path, kind, added_at, approved, writable FROM agent_read_paths WHERE instance_id = ? ORDER BY id', instanceId)
      .map((r) => ({ path: r.path, kind: r.kind, addedAt: r.added_at, approved: !!r.approved, write: !!r.writable }));
  }
  addReadPath(instanceId: string, p: string, kind: 'folder' | 'file'): void {
    const head = this.headIdOf(instanceId);
    this.exec('INSERT INTO agent_read_paths (instance_id, path, kind, added_at) VALUES (?,?,?,?)', head, p, kind, Date.now());
    this.syncGroup(head);
  }
  /** Access the user approved when the agent asked. Never narrows what is already there. */
  approveReadPath(instanceId: string, p: string, kind: 'folder' | 'file', write: boolean): void {
    const head = this.headIdOf(instanceId);
    this.exec(`INSERT INTO agent_read_paths (instance_id, path, kind, added_at, approved, writable) VALUES (?,?,?,?,1,?)
      ON CONFLICT (instance_id, path) DO UPDATE SET approved = 1, writable = MAX(writable, excluded.writable)`, head, p, kind, Date.now(), write ? 1 : 0);
    this.syncGroup(head);
  }
  /** True if it was there. */
  removeReadPath(instanceId: string, p: string): boolean {
    const head = this.headIdOf(instanceId);
    const had = !!this.one('SELECT 1 x FROM agent_read_paths WHERE instance_id = ? AND path = ?', head, p);
    this.exec('DELETE FROM agent_read_paths WHERE instance_id = ? AND path = ?', head, p);
    this.syncGroup(head);
    return had;
  }
  /**
   * Removes the head (soft delete) and makes clone `newHeadId` the head: it takes the head's name and index 1, the other clones follow it.
   * Its settings, overrides and read access are already the head's copies (syncGroup), and are synced once more here.
   */
  promoteClone(oldHeadId: string, newHeadId: string): void {
    this.db.transaction(() => {
      const name = this.getInstance(oldHeadId).name;
      this.syncGroup(oldHeadId);
      // The group keeps the old head's place in the agent list (deleteInstance below closes the gap the old head leaves).
      this.exec('UPDATE agent_instances SET position = (SELECT position FROM agent_instances WHERE id = ?) WHERE id = ?', oldHeadId, newHeadId);
      this.deleteInstance(oldHeadId);
      this.exec('UPDATE agent_instances SET clone_of = NULL, clone_index = 1, name = ? WHERE id = ?', name, newHeadId);
      this.exec('UPDATE agent_instances SET clone_of = ? WHERE clone_of = ? AND deleted_at IS NULL', newHeadId, oldHeadId);
      this.syncGroup(newHeadId);
    })();
  }
  /** Soft delete, so past runs and the audit log stay readable. */
  deleteInstance(id: string): void {
    this.db.transaction(() => {
      const r = this.one('SELECT project_id, folder_kind FROM agent_instances WHERE id = ?', id);
      this.exec('UPDATE agent_instances SET deleted_at = ? WHERE id = ?', Date.now(), id);
      this.exec('DELETE FROM standalone_links WHERE agent_id = ?', id);
      // Close the gap: the remaining agents of that project are renumbered 0..n-1 in their current order.
      if (r && !r.folder_kind) {
        this.all('SELECT id FROM agent_instances WHERE project_id = ? AND deleted_at IS NULL ORDER BY position, created_at, id', r.project_id)
          .forEach((o, n) => this.exec('UPDATE agent_instances SET position = ? WHERE id = ?', n, o.id));
      }
    })();
  }

  // Runs
  createRun(instanceId: string, template: AgentTemplate, input: string, expectedDurationMs = template.expectedDurationMs): Run {
    const id = randomUUID();
    this.exec(
      `INSERT INTO runs (id, instance_id, template_id, template_version, input, status, expected_duration_ms, started_at)
       VALUES (?,?,?,?,?,'running',?,?)`,
      id, instanceId, template.id, template.version, input, expectedDurationMs, Date.now());
    return this.getRun(id);
  }
  getRun(id: string): Run {
    const r = this.one('SELECT * FROM runs WHERE id = ?', id);
    if (!r) throw new Error(`No such run: ${id}`);
    return {
      id, instanceId: r.instance_id, templateId: r.template_id, templateVersion: r.template_version,
      input: r.input, output: r.output, error: r.error, status: r.status, sessionId: r.session_id,
      startedAt: r.started_at, endedAt: r.ended_at,
    };
  }
  /** The most recent runs, oldest first. */
  listRuns(instanceId: string, limit = 20): Run[] {
    return this.all('SELECT id FROM runs WHERE instance_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?', instanceId, limit)
      .map((r) => this.getRun(r.id)).reverse();
  }
  setRunSession(id: string, sessionId: string): void {
    this.exec('UPDATE runs SET session_id = ? WHERE id = ?', sessionId, id);
  }
  finishRun(id: string, status: RunStatus, output: string | null, error: string | null): void {
    this.exec('UPDATE runs SET status = ?, output = ?, error = ?, ended_at = ? WHERE id = ?', status, output, error, Date.now(), id);
  }
  addRunEvent(runId: string, event: RuntimeEvent): StoredEvent {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO run_events (run_id, at, event) VALUES (?,?,?)').run(runId, Date.now(), JSON.stringify(event));
    return { id: Number(lastInsertRowid), event };
  }
  listRunEvents(runId: string): StoredEvent[] {
    return this.all('SELECT id, event FROM run_events WHERE run_id = ? ORDER BY id', runId).map((r) => ({ id: r.id, event: JSON.parse(r.event) }));
  }
  /** `of`: the run that spent it, or for spend outside any run (an approval judgement) the agent itself. */
  addUsage(of: string | { instanceId: string }, u: Usage & { costUsd: number }): void {
    const runId = typeof of === 'string' ? of : null;
    const instanceId = typeof of === 'string' ? null : of.instanceId;
    // Remember which team (and its ancestors) this spend belongs to now; later moves and deletes must not change it.
    const teamId: string | null = this.one('SELECT team_id t FROM agent_instances WHERE id = COALESCE(?, (SELECT instance_id FROM runs WHERE id = ?))', instanceId, runId)?.t ?? null;
    let path: string | null = null;
    if (teamId) {
      path = ',';
      const seen = new Set<string>();
      for (let cur: string | null = teamId; cur && !seen.has(cur); cur = this.one('SELECT parent_team_id p FROM org_teams WHERE id = ?', cur)?.p ?? null) {
        seen.add(cur);
        path += `${cur},`;
      }
    }
    this.exec('INSERT INTO usage_records (id, run_id, instance_id, model, input_tokens, output_tokens, cached_tokens, cost_usd, created_at, team_id, team_path) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      randomUUID(), runId, instanceId, u.model, u.inputTokens, u.outputTokens, u.cachedTokens, u.costUsd, Date.now(), teamId, path);
  }
  runUsage(runId: string): Usage[] {
    return this.all('SELECT * FROM usage_records WHERE run_id = ?', runId).map((r) => ({
      model: r.model, inputTokens: r.input_tokens, outputTokens: r.output_tokens, cachedTokens: r.cached_tokens, costUsd: r.cost_usd,
    }));
  }

  runCost(runId: string): number {
    return this.one('SELECT COALESCE(SUM(cost_usd), 0) n FROM usage_records WHERE run_id = ?', runId)!.n;
  }
  /** Tokens actually processed; re-read cached tokens would swamp the count. */
  runTokens(runId: string): number {
    return this.one('SELECT COALESCE(SUM(input_tokens + output_tokens), 0) n FROM usage_records WHERE run_id = ?', runId)!.n;
  }
  /** Cost and tokens from the usage records of one run, or of all of an agent's runs. null = no record at all (the runtime reported none). */
  private usageSum(by: 'run' | 'agent', id: string): { costUsd: number; tokens: number } | null {
    const r = this.one(`SELECT COUNT(*) n, COALESCE(SUM(u.cost_usd), 0) cost, COALESCE(SUM(u.input_tokens + u.output_tokens), 0) tokens
      FROM usage_records u LEFT JOIN runs r ON r.id = u.run_id WHERE ${by === 'run' ? 'r.id' : 'COALESCE(r.instance_id, u.instance_id)'} = ?`, id)!;
    return r.n === 0 ? null : { costUsd: r.cost, tokens: r.tokens };
  }
  runUsageSum(runId: string) { return this.usageSum('run', runId); }
  agentUsageSum(instanceId: string) { return this.usageSum('agent', instanceId); }
  projectCost(projectId: string): number {
    return this.one(`SELECT COALESCE(SUM(u.cost_usd), 0) n FROM usage_records u LEFT JOIN runs r ON r.id = u.run_id
      JOIN agent_instances i ON i.id = COALESCE(r.instance_id, u.instance_id) WHERE i.project_id = ?`, projectId)!.n;
  }
  usageRows(): UsageRow[] {
    return this.all(`SELECT i.project_id, i.id agent_id, i.name agent, u.model, (SELECT standalone FROM projects WHERE id = i.project_id) standalone,
        date(u.created_at / 1000, 'unixepoch', 'localtime') day, SUM(u.input_tokens) input, SUM(u.output_tokens) output,
        SUM(u.cached_tokens) cached, SUM(u.cost_usd) cost
      FROM usage_records u LEFT JOIN runs r ON r.id = u.run_id JOIN agent_instances i ON i.id = COALESCE(r.instance_id, u.instance_id)
      GROUP BY i.id, u.model, day ORDER BY day DESC`).map((r) => ({
      projectId: r.project_id, agentId: r.agent_id, agent: r.agent, day: r.day, model: r.model,
      inputTokens: r.input, outputTokens: r.output, cachedTokens: r.cached, costUsd: r.cost,
      ...(r.standalone ? { standalone: true as const } : {}),
    }));
  }

  // Calls
  createCall(c: Pick<Call, 'projectId' | 'callerId' | 'calleeId' | 'kind' | 'message' | 'reason' | 'depth' | 'parentCallId' | 'callerRunId'>): Call {
    const id = randomUUID();
    this.exec(`INSERT INTO calls (id, project_id, caller_id, callee_id, kind, message, reason, depth, parent_call_id, caller_run_id, status, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'waiting',?)`,
      id, c.projectId, c.callerId, c.calleeId, c.kind, c.message, c.reason, c.depth, c.parentCallId, c.callerRunId, Date.now());
    return this.getCall(id)!;
  }
  updateCall(id: string, p: Partial<Pick<Call, 'status' | 'runId' | 'reply' | 'error' | 'tokens' | 'endedAt'>>): void {
    const col = { status: 'status', runId: 'run_id', reply: 'reply', error: 'error', tokens: 'tokens', endedAt: 'ended_at' } as const;
    for (const [k, v] of Object.entries(p)) this.exec(`UPDATE calls SET ${col[k as keyof typeof col]} = ? WHERE id = ?`, v, id);
  }
  private toCall = (r: Row): Call => ({
    id: r.id, projectId: r.project_id, callerId: r.caller_id, calleeId: r.callee_id, kind: r.kind, message: r.message,
    reason: r.reason, reply: r.reply, error: r.error, depth: r.depth, tokens: r.tokens, status: r.status,
    parentCallId: r.parent_call_id, callerRunId: r.caller_run_id, runId: r.run_id, createdAt: r.created_at, endedAt: r.ended_at,
  });
  getCall(id: string): Call | undefined {
    const r = this.one('SELECT * FROM calls WHERE id = ?', id);
    return r && this.toCall(r);
  }
  setReport(id: string, report: CallReport): void { this.exec('UPDATE calls SET report = ? WHERE id = ?', report, id); }
  getReport(id: string): CallReport | null { return this.one('SELECT report FROM calls WHERE id = ?', id)?.report ?? null; }
  /** Ended calls an agent has not been told about, oldest first. */
  untold(callerId: string, report: 'due' | 'later'): Call[] {
    return this.all('SELECT * FROM calls WHERE caller_id = ? AND report = ? ORDER BY ended_at, rowid', callerId, report).map(this.toCall);
  }
  /** Tasks given out while answering a call that are running, or have ended without the agent being told. */
  openTasks(parentCallId: string): Call[] {
    return this.all(`SELECT * FROM calls WHERE parent_call_id = ? AND kind = 'task' AND (ended_at IS NULL OR report = 'due') ORDER BY ended_at, rowid`, parentCallId).map(this.toCall);
  }
  /** Or ended, without the agent having been told. */
  /** True while a call or task addressed to this agent is running. */
  hasRunningCallTo(calleeId: string): boolean {
    return !!this.one(`SELECT 1 x FROM calls WHERE callee_id = ? AND status = 'running'`, calleeId);
  }
  hasRunningTasks(callerRunId: string): boolean {
    return !!this.one(`SELECT 1 FROM calls WHERE caller_run_id = ? AND kind = 'task' AND (ended_at IS NULL OR report = 'due')`, callerRunId);
  }
  /** The call this run is answering, if any. */
  callForRun(runId: string): Call | undefined {
    const r = this.one('SELECT * FROM calls WHERE run_id = ?', runId);
    return r && this.toCall(r);
  }
  listCalls(projectId: string, limit = 200): Call[] {
    return this.all('SELECT * FROM calls WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', projectId, limit).map(this.toCall);
  }
  /** Messages an agent sent or received, and their tokens. */
  commTotals(instanceId: string, since: number): { messages: number; tokens: number } {
    const r = this.one(`SELECT COUNT(*) messages, COALESCE(SUM(tokens), 0) tokens FROM calls
      WHERE (caller_id = ? OR callee_id = ?) AND created_at > ?`, instanceId, instanceId, since)!;
    return { messages: r.messages, tokens: r.tokens };
  }

  /** Calls between each caller and callee. */
  commPairs(projectId: string, since: number): { callerId: string; calleeId: string; messages: number; tokens: number }[] {
    return this.all(`SELECT caller_id, callee_id, COUNT(*) messages, COALESCE(SUM(tokens), 0) tokens FROM calls
      WHERE project_id = ? AND created_at > ? GROUP BY caller_id, callee_id`, projectId, since)
      .map((r) => ({ callerId: r.caller_id, calleeId: r.callee_id, messages: r.messages, tokens: r.tokens }));
  }

  // Memory
  addMemory(instanceId: string, type: MemoryEntry['type'], text: string): MemoryEntry {
    const id = randomUUID(), now = Date.now();
    this.exec('INSERT INTO memory_entries VALUES (?,?,?,?,?,?)', id, instanceId, type, text, now, now);
    return { id, instanceId, type, text, createdAt: now, updatedAt: now };
  }
  /** Oldest first. */
  listMemory(instanceId: string): MemoryEntry[] {
    return this.all('SELECT * FROM memory_entries WHERE instance_id = ? ORDER BY created_at, rowid', instanceId).map((r) => ({
      id: r.id, instanceId: r.instance_id, type: r.type, text: r.text, createdAt: r.created_at, updatedAt: r.updated_at,
    }));
  }
  /** Scoped to one agent, so an id from elsewhere does nothing. Returns whether it existed. */
  updateMemory(instanceId: string, id: string, text: string): boolean {
    return this.db.prepare('UPDATE memory_entries SET text = ?, updated_at = ? WHERE id = ? AND instance_id = ?').run(text, Date.now(), id, instanceId).changes > 0;
  }
  deleteMemory(instanceId: string, id: string): boolean {
    return this.db.prepare('DELETE FROM memory_entries WHERE id = ? AND instance_id = ?').run(id, instanceId).changes > 0;
  }
  /** Dated just before the first entry, so the result still sorts as oldest. */
  replaceMemory(instanceId: string, old: MemoryEntry[], text: string): void {
    this.db.transaction(() => {
      for (const e of old) this.deleteMemory(instanceId, e.id);
      this.exec('INSERT INTO memory_entries VALUES (?,?,?,?,?,?)', randomUUID(), instanceId, 'compacted', text, old[0]!.createdAt - 1, Date.now());
    })();
  }

  // Project doc
  getDoc(projectId: string): string {
    return this.one('SELECT doc FROM projects WHERE id = ?', projectId)!.doc;
  }
  setDoc(projectId: string, content: string, author: string, reason: string): void {
    this.db.transaction(() => {
      this.exec('UPDATE projects SET doc = ? WHERE id = ?', content, projectId);
      this.exec('INSERT INTO project_doc_revisions VALUES (?,?,?,?,?,?)', randomUUID(), projectId, author, reason, content, Date.now());
    })();
  }
  docFileHash(projectId: string): string | null {
    return this.one('SELECT value FROM settings WHERE key = ?', `docfile:${projectId}`)?.value ?? null;
  }
  /** Kept in the settings table (key `docfile:<project id>`); project delete removes it. */
  setDocFileHash(projectId: string, hash: string): void {
    this.exec('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', `docfile:${projectId}`, hash);
  }
  docRevisions(projectId: string): DocRevision[] {
    return this.all('SELECT * FROM project_doc_revisions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50', projectId)
      .map((r) => ({ id: r.id, author: r.author, reason: r.reason, content: r.content, createdAt: r.created_at }));
  }
  setProjectBudget(projectId: string, usd: number | null): void {
    this.exec('UPDATE projects SET budget = ? WHERE id = ?', JSON.stringify(usd === null ? {} : { usd }), projectId);
  }

  /** The current name of the agent that made a change ("Engineer 1" for a group's head). A removed agent, or a row from before
   *  ids were recorded, keeps the name stored with the change. Qualifying same-named agents is left to whoever shows it. */
  private authorName(agentId: string | null | undefined, stored: string): string {
    if (!agentId) return stored;
    const r = this.one('SELECT name, clone_of FROM agent_instances WHERE id = ? AND deleted_at IS NULL', agentId);
    if (!r) return stored;
    const size = r.clone_of ? 1 : this.groupIds(agentId).length;
    return size > 1 ? cloneName({ name: r.name }, 1, size) : r.name;
  }

  // To-dos. The window writes freely; agents only through the gated edit_todos tools, passing who they are as `by`. Delete is window-only.
  private todoFrom(r: Row): Todo {
    return {
      id: r.id, projectId: r.project_id, title: r.title, details: r.details, position: r.position, done: r.status === 'done', status: r.status,
      createdAt: r.created_at, completedAt: r.completed_at, lastChangedByAgent: r.last_changed_agent === null ? null : this.authorName(r.last_changed_agent_id, r.last_changed_agent),
      lastChangedByAgentId: r.last_changed_agent_id ?? null,
      subcategory: r.subcategory ?? '',
    };
  }
  private nextTodoPosition(projectId: string, status: TodoStatus): number {
    return (this.one('SELECT COALESCE(MAX(position), -1) + 1 p FROM todos WHERE project_id = ? AND status = ?', projectId, status)!.p as number);
  }
  /** The project's columns in display order. A project that has none yet gets the three built-in ones. */
  listTodoColumns(projectId: string): TodoColumn[] {
    let rows = this.all('SELECT * FROM todo_columns WHERE project_id = ? ORDER BY position', projectId);
    if (rows.length === 0) {
      this.db.transaction(() => ([['open', 'Open'], ['in_progress', 'In progress'], ['done', 'Completed']] as const).forEach(([id, name], n) =>
        this.exec('INSERT OR IGNORE INTO todo_columns (project_id, id, name, position, builtin) VALUES (?,?,?,?,1)', projectId, id, name, n)))();
      rows = this.all('SELECT * FROM todo_columns WHERE project_id = ? ORDER BY position', projectId);
    }
    return rows.map((r) => ({ id: r.id, name: r.name, builtin: !!r.builtin }));
  }
  private requireColumn(projectId: string, id: string): TodoColumn {
    const c = this.listTodoColumns(projectId).find((x) => x.id === id);
    if (!c) throw new Error('That column no longer exists.');
    return c;
  }
  private checkColumnName(projectId: string, name: string, exceptId?: string): string {
    const n = name.trim();
    if (!n) throw new Error('Give the column a name.');
    if (n.length > MAX_TODO_COLUMN_NAME) throw new Error(`A column name can have at most ${MAX_TODO_COLUMN_NAME} characters.`);
    if (/[\u0000-\u001f\u007f]/.test(n)) throw new Error('A column name cannot contain control characters or line breaks.');
    if (this.listTodoColumns(projectId).some((c) => c.id !== exceptId && c.name.toLowerCase() === n.toLowerCase())) throw new Error(`There is already a column called “${n}”.`);
    return n;
  }
  addTodoColumn(projectId: string, name: string): TodoColumn[] {
    const cols = this.listTodoColumns(projectId);
    if (cols.length >= MAX_TODO_COLUMNS) throw new Error(`A project can have at most ${MAX_TODO_COLUMNS} columns.`);
    const n = this.checkColumnName(projectId, name);
    this.exec('INSERT INTO todo_columns (project_id, id, name, position, builtin) VALUES (?,?,?,?,0)', projectId, `c_${randomUUID()}`, n, cols.length);
    return this.listTodoColumns(projectId);
  }
  renameTodoColumn(projectId: string, id: string, name: string): TodoColumn[] {
    if (this.requireColumn(projectId, id).builtin) throw new Error('The built-in columns cannot be renamed.');
    this.exec('UPDATE todo_columns SET name = ? WHERE project_id = ? AND id = ?', this.checkColumnName(projectId, name, id), projectId, id);
    return this.listTodoColumns(projectId);
  }
  /** ids must be exactly the project's columns, each once. */
  reorderTodoColumns(projectId: string, ids: string[]): TodoColumn[] {
    const have = this.listTodoColumns(projectId).map((c) => c.id);
    if (new Set(ids).size !== ids.length || ids.length !== have.length || ids.some((i) => !have.includes(i))) throw new Error('The list must contain exactly the columns of this project, each once.');
    this.db.transaction(() => ids.forEach((i, n) => this.exec('UPDATE todo_columns SET position = ? WHERE project_id = ? AND id = ?', n, projectId, i)))();
    return this.listTodoColumns(projectId);
  }
  /** Deletes a custom column. Its to-dos move to the bottom of Open, in their order; none is deleted. */
  deleteTodoColumn(projectId: string, id: string): TodoColumn[] {
    if (this.requireColumn(projectId, id).builtin) throw new Error('The built-in columns cannot be deleted.');
    this.db.transaction(() => {
      let pos = this.nextTodoPosition(projectId, 'open');
      for (const r of this.all('SELECT id FROM todos WHERE project_id = ? AND status = ? ORDER BY position, rowid', projectId, id)) {
        this.exec("UPDATE todos SET status = 'open', done = 0, completed_at = NULL, position = ? WHERE id = ?", pos++, r.id);
      }
      this.exec('DELETE FROM todo_columns WHERE project_id = ? AND id = ?', projectId, id);
      this.listTodoColumns(projectId).forEach((c, n) => this.exec('UPDATE todo_columns SET position = ? WHERE project_id = ? AND id = ?', n, projectId, c.id));
    })();
    return this.listTodoColumns(projectId);
  }
  /** By column position (and by position inside a column); done ones newest completed first. */
  listTodos(projectId: string): Todo[] {
    const order = new Map(this.listTodoColumns(projectId).map((c, n) => [c.id, n]));
    return this.all(
      `SELECT * FROM todos WHERE project_id = ? ORDER BY CASE WHEN status = 'done' THEN 1 ELSE 0 END,
       CASE WHEN status != 'done' THEN position END ASC, completed_at DESC, rowid DESC`, projectId)
      .map((r) => this.todoFrom(r)).sort((a, b) => (order.get(a.status) ?? 99) - (order.get(b.status) ?? 99));
  }
  /** Subcategories already used by the project's tasks, for the window's suggestions. */
  listTodoSubcategories(projectId: string): string[] {
    return distinctSubcategories(this.all("SELECT subcategory FROM todos WHERE project_id = ? AND subcategory != '' ORDER BY rowid", projectId)
      .map((r) => ({ subcategory: r.subcategory as string })));
  }
  getTodo(id: string): Todo {
    const r = this.one('SELECT * FROM todos WHERE id = ?', id);
    if (!r) throw new Error('That task no longer exists.');
    return this.todoFrom(r);
  }
  addTodo(projectId: string, title: string, details = '', by: TodoAuthor = null, subcategory = ''): Todo {
    const count = (this.one('SELECT COUNT(*) AS n FROM todos WHERE project_id = ?', projectId) as { n: number }).n;
    if (count >= MAX_TODOS) throw new Error(`A project can have at most ${MAX_TODOS} tasks. Delete some to add more.`);
    const id = randomUUID();
    this.exec('INSERT INTO todos (id, project_id, title, details, position, done, created_at, completed_at, status, last_changed_agent, last_changed_agent_id, subcategory) VALUES (?,?,?,?,?,0,?,NULL,?,?,?,?)',
      id, projectId, title, details, this.nextTodoPosition(projectId, 'open'), Date.now(), 'open', by?.name ?? null, by?.id ?? null, subcategory);
    return this.getTodo(id);
  }
  editTodo(id: string, title: string, details: string, by: TodoAuthor = null, subcategory?: string): Todo {
    const old = this.getTodo(id);
    // Left out (agents, or a window call without it) keeps the current subcategory.
    this.exec('UPDATE todos SET title = ?, details = ?, last_changed_agent = ?, last_changed_agent_id = ?, subcategory = ? WHERE id = ?', title, details, by?.name ?? null, by?.id ?? null, subcategory ?? old.subcategory, id);
    return this.getTodo(id);
  }
  deleteTodo(id: string): void {
    this.getTodo(id);
    this.exec('DELETE FROM todos WHERE id = ?', id);
  }
  /** ids must be exactly the project's to-dos in that column (open by default). Only items that actually move are marked as changed by `by`. */
  reorderTodos(projectId: string, ids: string[], status: TodoStatus = 'open', by: TodoAuthor = null): Todo[] {
    if (status === 'done') throw new Error('The Completed column is ordered by completion time and cannot be reordered.');
    const colName = this.requireColumn(projectId, status).name;
    const before = this.listTodos(projectId).filter((t) => t.status === status).map((t) => t.id);
    if (new Set(ids).size !== ids.length) throw new Error('A task is listed twice.');
    if (ids.length !== before.length || ids.some((i) => !before.includes(i))) throw new Error(`The list must contain exactly the tasks of the “${colName}” column of this project.`);
    this.db.transaction(() => ids.forEach((i, n) => {
      this.exec('UPDATE todos SET position = ? WHERE id = ?', n, i);
      if (before[n] !== i) this.exec('UPDATE todos SET last_changed_agent = ?, last_changed_agent_id = ? WHERE id = ?', by?.name ?? null, by?.id ?? null, i);
    }))();
    return this.listTodos(projectId);
  }
  /** Moves to the bottom of the target column; moving to done records the time. */
  setTodoStatus(id: string, status: TodoStatus, by: TodoAuthor = null): Todo {
    const t = this.getTodo(id);
    this.requireColumn(t.projectId, status);
    if (t.status === status) return t;
    if (status === 'done') this.exec('UPDATE todos SET status = ?, done = 1, completed_at = ?, last_changed_agent = ?, last_changed_agent_id = ? WHERE id = ?', status, Date.now(), by?.name ?? null, by?.id ?? null, id);
    else this.exec('UPDATE todos SET status = ?, done = 0, completed_at = NULL, position = ?, last_changed_agent = ?, last_changed_agent_id = ? WHERE id = ?', status, this.nextTodoPosition(t.projectId, status), by?.name ?? null, by?.id ?? null, id);
    return this.getTodo(id);
  }
  completeTodo(id: string): Todo { return this.setTodoStatus(id, 'done'); }
  reopenTodo(id: string): Todo {
    const t = this.getTodo(id);
    return t.status === 'done' ? this.setTodoStatus(id, 'open') : t;
  }

  // Settings
  getSetting(key: string): unknown {
    const r = this.one('SELECT value FROM settings WHERE key = ?', key);
    return r ? JSON.parse(r.value) : undefined;
  }
  setSetting(key: string, value: unknown): void {
    this.exec('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }

  // Approvals
  createApproval(a: Pick<ApprovalRequest, 'kind' | 'projectId' | 'instanceId' | 'runId' | 'summary' | 'reason' | 'payload'>): ApprovalRequest {
    const id = randomUUID();
    const createdAt = Date.now();
    this.exec('INSERT INTO approval_requests (id, kind, project_id, instance_id, run_id, summary, reason, payload, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      // The table's CHECK list predates questions and instruction proposals (it cannot be changed in place): they are stored as 'permission' and read back by their payload.
      id, a.kind === 'question' || a.kind === 'instructions' ? 'permission' : a.kind, a.projectId, a.instanceId, a.runId, a.summary, a.reason, JSON.stringify(a.payload), createdAt);
    return { ...a, id, status: 'pending', createdAt, resolvedAt: null };
  }
  resolveApproval(id: string, status: ApprovalStatus, decision: unknown): void {
    this.exec('UPDATE approval_requests SET status = ?, decision = ?, resolved_at = ? WHERE id = ?', status, JSON.stringify(decision), Date.now(), id);
  }
  listApprovals(status?: ApprovalStatus): ApprovalRequest[] {
    const kindOf = (r: Row) => {
      if (r.kind !== 'permission') return r.kind;
      const payload = JSON.parse(r.payload);
      return 'questions' in payload ? 'question' : 'after' in payload ? 'instructions' : r.kind;
    };
    return this.all('SELECT * FROM approval_requests WHERE ? IS NULL OR status = ? ORDER BY created_at', status ?? null, status ?? null).map((r) => ({
      id: r.id, kind: kindOf(r), projectId: r.project_id, instanceId: r.instance_id, runId: r.run_id, summary: r.summary,
      reason: r.reason, payload: JSON.parse(r.payload), status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at,
    }));
  }

  /** Requests an agent approved or denied, newest first. */
  listAgentDecisions(limit = 20): AgentDecision[] {
    return this.all(`SELECT * FROM approval_requests WHERE status IN ('approved','denied') AND json_extract(decision, '$.by.agentId') IS NOT NULL
      ORDER BY resolved_at DESC, rowid DESC LIMIT ?`, limit).map((r) => ({
      id: r.id, at: r.resolved_at, projectId: r.project_id, instanceId: r.instance_id, summary: r.summary,
      approved: r.status === 'approved', by: JSON.parse(r.decision).by,
    }));
  }

  // Audit
  audit(e: Omit<AuditEntry, 'id' | 'at'>): void {
    this.exec('INSERT INTO audit_log (at, instance_id, run_id, action, outcome, detail, auto_allowed) VALUES (?,?,?,?,?,?,?)',
      Date.now(), e.instanceId, e.runId, e.action, e.outcome, e.detail, e.autoAllowed ? 1 : 0);
  }
  listAudit(runId: string): AuditEntry[] {
    return this.all('SELECT * FROM audit_log WHERE run_id = ? ORDER BY id', runId).map((r) => ({
      id: r.id, at: r.at, instanceId: r.instance_id, runId: r.run_id, action: r.action, outcome: r.outcome, detail: r.detail,
      ...(r.auto_allowed ? { autoAllowed: true } : {}),
    }));
  }

  /** Runs several writes as one: all happen or none. */
  transaction<T>(fn: () => T): T { return this.db.transaction(fn)(); }

  /** After a crash nothing is really running: clear state left by the previous process. */
  // Project files (records only; the content is on disk, see project-files.ts)
  private projectFileFrom(r: Row): ProjectFileInfo {
    const who = (kind: 'user' | 'agent', agentId: string | null, stored: string) =>
      ({ kind, name: this.authorName(agentId, stored), ...(agentId ? { agentId } : {}) });
    return {
      name: r.name, size: r.size,
      addedBy: who(r.added_by_kind, r.added_by_agent_id, r.added_by_name), lastChangedBy: who(r.last_changed_kind, r.last_changed_agent_id, r.last_changed_by),
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }
  listProjectFiles(projectId: string): ProjectFileInfo[] {
    return this.all('SELECT * FROM project_files WHERE project_id = ? ORDER BY name', projectId).map((r) => this.projectFileFrom(r));
  }
  getProjectFile(projectId: string, name: string): ProjectFileInfo | undefined {
    const r = this.one('SELECT * FROM project_files WHERE project_id = ? AND name = ?', projectId, name);
    return r && this.projectFileFrom(r);
  }
  /** A new file, or the replacement of one (which keeps who added it and when). */
  putProjectFile(projectId: string, name: string, size: number, by: { kind: 'user' | 'agent'; agentId?: string; name: string }): void {
    const now = Date.now();
    this.exec(
      `INSERT INTO project_files (project_id, name, size, added_by_kind, added_by_agent_id, added_by_name, last_changed_kind, last_changed_by, last_changed_agent_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (project_id, name) DO UPDATE SET size = excluded.size, last_changed_kind = excluded.last_changed_kind, last_changed_by = excluded.last_changed_by, last_changed_agent_id = excluded.last_changed_agent_id, updated_at = excluded.updated_at`,
      projectId, name, size, by.kind, by.agentId ?? null, by.name, by.kind, by.name, by.agentId ?? null, now, now);
  }
  setProjectFileSize(projectId: string, name: string, size: number): void {
    this.exec('UPDATE project_files SET size = ? WHERE project_id = ? AND name = ?', size, projectId, name);
  }
  renameProjectFile(projectId: string, name: string, newName: string): void {
    this.exec('UPDATE project_files SET name = ?, last_changed_kind = ?, last_changed_by = ?, last_changed_agent_id = NULL, updated_at = ? WHERE project_id = ? AND name = ?', newName, 'user', 'User', Date.now(), projectId, name);
  }
  deleteProjectFile(projectId: string, name: string): void {
    this.exec('DELETE FROM project_files WHERE project_id = ? AND name = ?', projectId, name);
  }

  recover(): void {
    const now = Date.now();
    this.db.transaction(() => {
      this.exec(`UPDATE runs SET status = 'cancelled', error = 'The app closed during this run.', ended_at = ? WHERE status = 'running'`, now);
      this.exec(`UPDATE approval_requests SET status = 'cancelled', resolved_at = ? WHERE status = 'pending'`, now);
      this.exec(`UPDATE calls SET report = 'later' WHERE report = 'due' OR (kind = 'task' AND status IN ('waiting','queued','running'))`);
      this.exec(`UPDATE calls SET status = 'failed', error = 'The app closed during this call.', ended_at = ? WHERE status IN ('waiting','queued','running')`, now);
      this.exec(`UPDATE agent_instances SET status = 'idle' WHERE status IN ('running','waiting-for-approval')`);
    })();
  }
}
