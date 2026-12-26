import fs from 'node:fs';
import path from 'node:path';
import type { ProjectDeleteResult } from '../shared/api';
import type { Store } from './store';
import { git, slugify } from './workspace/git';

export interface ProjectDeleteDeps {
  store: Store;
  dataDir: string;
  /** True while the agent has a live run or is paused. */
  isBusy: (instanceId: string) => boolean;
  removeProjectFiles: (projectId: string) => void;
}

const UUID = /^[0-9a-f-]{8,64}$/i;

/** Removes a directory only if it is a real directory (no link) whose real path is exactly `expected`. Returns whether it was removed. */
function removeExactly(dir: string, expected: string): 'removed' | 'missing' | 'refused' {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return 'missing';
  if (!st.isDirectory() || st.isSymbolicLink()) return 'refused';
  if (fs.realpathSync(dir) !== expected) return 'refused';
  fs.rmSync(dir, { recursive: true, force: true });
  return 'removed';
}

/**
 * The part of a project delete that is the app's own: database rows, its Files copies, its worktrees and its agent branches.
 * The user's repository folder is never touched (git is only asked to forget worktrees and delete exact agent branches).
 * Window only: the caller must have the user's confirmation.
 */
export async function deleteProject(deps: ProjectDeleteDeps, projectId: string, confirm: unknown): Promise<ProjectDeleteResult> {
  if (confirm !== true) throw new Error('Deleting a project needs the user to confirm.');
  const { store, dataDir } = deps;
  const project = store.getRealProject(projectId);
  const db = store.db;
  const all = (sql: string, ...a: unknown[]) => db.prepare(sql).all(...a) as Record<string, any>[];

  // Everything the disk and git steps need is read first, so they can run after the database is done.
  const instances = all('SELECT id, name, status, worktree_path, branch, deleted_at, team_id, repo_path, repo_default_branch FROM agent_instances WHERE project_id = ?', projectId);
  // The repositories this project's agents work in: each team's folder and a floating agent's own, plus the project's legacy folder.
  // Read now: the team rows go with the database step.
  const teamRows = new Map(all('SELECT id, repo_path, default_branch, protected_branches FROM org_teams WHERE project_id = ?', projectId).map((t) => [t.id as string, t]));
  const repos = new Map<string, { path: string; protectedNames: Set<string>; branches: Set<string> }>();
  const repoOf = (p: string, extraProtected: string[]) => {
    let r = repos.get(p);
    if (!r) repos.set(p, (r = { path: p, protectedNames: new Set(['main', 'master']), branches: new Set() }));
    for (const b of extraProtected) r.protectedNames.add(b);
    return r;
  };
  repoOf(project.repoPath, [project.defaultBranch, ...project.protectedBranches]);
  for (const t of teamRows.values()) repoOf(t.repo_path, [t.default_branch, ...JSON.parse(t.protected_branches ?? '[]')]);
  for (const i of instances) {
    const t = i.team_id ? teamRows.get(i.team_id) : undefined;
    const r = t ? repoOf(t.repo_path, []) : i.repo_path ? repoOf(i.repo_path, i.repo_default_branch ? [i.repo_default_branch] : []) : repoOf(project.repoPath, []);
    if (i.branch) r.branches.add(String(i.branch));
  }
  const slug = project.slug;
  const busyCheck = () => {
    for (const i of instances) {
      if (i.deleted_at !== null) continue;
      const status = (db.prepare('SELECT status FROM agent_instances WHERE id = ?').get(i.id) as { status: string } | undefined)?.status;
      if (deps.isBusy(i.id) || status !== 'idle') throw new Error(`Cannot delete the project: ${i.name} is running or waiting. Stop it first.`);
    }
    if (all(`SELECT 1 FROM runs WHERE status = 'running' AND instance_id IN (SELECT id FROM agent_instances WHERE project_id = ?)`, projectId).length) {
      throw new Error('Cannot delete the project: a run is still in progress. Stop it first.');
    }
  };
  busyCheck();

  const skipped: string[] = [];
  const result: ProjectDeleteResult = {
    name: project.name, repoPath: project.repoPath, repoKept: true, branchesDeleted: [], worktreesRemoved: 0, skipped,
  };

  // 1. Database first: every row that belongs to the project, in one transaction. The audit log is kept.
  // The busy check runs again right before it with nothing asynchronous in between. If this throws, nothing on disk was touched.
  const ids = (sql: string) => `(${sql})`;
  const inst = ids('SELECT id FROM agent_instances WHERE project_id = :p');
  const runs = ids(`SELECT id FROM runs WHERE instance_id IN ${inst}`);
  const calls = ids(`SELECT id FROM calls WHERE project_id = :p OR caller_id IN ${inst} OR callee_id IN ${inst}`);
  const groups = ids(`SELECT id FROM graph_groups WHERE instance_id IN ${inst}`);
  const steps = [
    `DELETE FROM usage_records WHERE run_id IN ${runs} OR call_id IN ${calls} OR instance_id IN ${inst}`,
    `DELETE FROM run_events WHERE run_id IN ${runs}`,
    `DELETE FROM graph_events WHERE group_id IN ${groups} OR instance_id IN ${inst}`,
    `DELETE FROM checkpoints WHERE agent_instance_id IN ${inst} OR group_id IN ${groups}`,
    `DELETE FROM graph_groups WHERE id IN ${groups}`,
    `DELETE FROM calls WHERE id IN ${calls}`,
    `DELETE FROM approval_requests WHERE project_id = :p OR instance_id IN ${inst}`,
    `DELETE FROM runs WHERE id IN ${runs}`,
    `DELETE FROM memory_entries WHERE instance_id IN ${inst}`,
    `DELETE FROM agent_notices WHERE instance_id IN ${inst}`,
    `DELETE FROM agent_read_paths WHERE instance_id IN ${inst}`,
    `DELETE FROM board_posts WHERE project_id = :p OR instance_id IN ${inst}`,
    `DELETE FROM project_doc_revisions WHERE project_id = :p`,
    `DELETE FROM settings WHERE key = 'docfile:' || :p`, // the hash of the .hello/PROJECT.md copy (the file itself stays in the repo)
    `DELETE FROM todos WHERE project_id = :p`,
    `DELETE FROM todo_columns WHERE project_id = :p`,
    `DELETE FROM project_files WHERE project_id = :p`,
    `DELETE FROM org_teams WHERE project_id = :p`, // records only: no team folder is touched
    `DELETE FROM standalone_links WHERE project_id = :p`,
  ];
  db.transaction(() => {
    busyCheck();
    const hiddenTemplates = (db.prepare(`SELECT DISTINCT template_id t FROM agent_instances WHERE project_id = :p AND template_id IN (SELECT id FROM agent_templates WHERE hidden = 1)
      AND NOT EXISTS (SELECT 1 FROM agent_instances o WHERE o.template_id = agent_instances.template_id AND o.project_id <> :p)`).all({ p: projectId }) as { t: string }[])
      .map((r) => r.t);
    for (const s of steps) db.prepare(s).run({ p: projectId });
    db.prepare('DELETE FROM agent_instances WHERE project_id = ?').run(projectId);
    // The agents' own hidden template copies (never library templates, never one another project's agent uses).
    for (const t of hiddenTemplates) {
      // Runs of other projects cannot point at them: they were only ever used by this project's agents.
      db.prepare('DELETE FROM template_versions WHERE template_id = ?').run(t);
      db.prepare('DELETE FROM agent_templates WHERE id = ?').run(t);
    }
    db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    store.audit({ instanceId: '', runId: null, action: 'project deleted', outcome: 'allowed',
      detail: `By the user. Project ${project.name} (${projectId}). The repository folder ${project.repoPath} was kept.` });
  })();

  // 2. Disk and git cleanup. The project is already gone, so a failure here is reported, not thrown.
  // Worktrees: only real folders directly under <data dir>/worktrees/<slug>/ for this project.
  try {
    const safeSlug = slug === slugify(slug) && !slug.startsWith('standalone-');
    let worktreeRoot: string | null = null;
    try { worktreeRoot = path.join(fs.realpathSync(path.join(dataDir, 'worktrees')), slug); } catch { /* no worktrees folder */ }
    if (worktreeRoot && safeSlug) {
      const root: string = worktreeRoot;
      const before = instances.filter((i) => String(i.worktree_path).startsWith(root + path.sep) && fs.existsSync(i.worktree_path)).length;
      switch (removeExactly(root, root)) {
        case 'removed': result.worktreesRemoved = before; break;
        case 'refused': skipped.push(`Worktree folder ${root} is not a plain folder where the app made it; left alone.`); break;
      }
    } else if (worktreeRoot) skipped.push('The project has an unusual name, so its worktree folder was left alone.');
    // What the app keeps for each agent outside its worktree.
    try {
      const agentsRoot = path.join(fs.realpathSync(dataDir), 'agents');
      for (const i of instances) if (UUID.test(i.id)) removeExactly(path.join(agentsRoot, i.id), path.join(agentsRoot, i.id));
    } catch { /* nothing kept */ }
  } catch (e) { skipped.push(`Worktrees were not removed: ${(e as Error).message}`); }

  // Git: forget the removed worktrees, then delete exactly this project's recorded agent branches. Never the repo folder.
  // Every repository involved is cleaned the same way: only this project's recorded agent branches, in that repository.
  for (const repo of repos.values()) {
    const repoOk = repo.path && fs.existsSync(path.join(repo.path, '.git'));
    if (!repoOk) {
      if (repo.branches.size || repo.path === project.repoPath) skipped.push(`The repository folder ${repo.path} is missing or moved, so its agent branches were not deleted.`);
      continue;
    }
    const prefix = `agents/${slug}/`;
    // agents/<project>/<agent> or agents/<project>/<team>.t/<agent>
    const wanted = [...repo.branches].filter(
      (b) => b.startsWith(prefix) && !repo.protectedNames.has(b) && /^agents\/[a-z0-9-]+\/([a-z0-9]+(-[a-z0-9]+)*\.t\/)?[a-z0-9]+(-[a-z0-9]+)*$/.test(b));
    try {
      await git(['worktree', 'prune'], { cwd: repo.path });
      for (const b of wanted) {
        try {
          await git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], { cwd: repo.path });
        } catch { continue; } // already gone
        try {
          await git(['branch', '-D', '--', b], { cwd: repo.path });
          result.branchesDeleted.push(b);
        } catch (e) { skipped.push(`Branch ${b} was not deleted: ${(e as Error).message}`); }
      }
    } catch (e) { skipped.push(`Git could not be used in ${repo.path}: ${(e as Error).message}`); }
  }

  // Files copies (exactly <data dir>/projects/<id>).
  try { deps.removeProjectFiles(projectId); } catch (e) { skipped.push(`Files copies were not removed: ${(e as Error).message}`); }
  return result;
}
