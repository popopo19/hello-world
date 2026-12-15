import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { makeRepo, setup, sh } from './helpers';

const branches = (repo: string) => sh(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n').filter(Boolean).sort();

/** Tables with a project_id column, found from the schema so a new table is caught. */
const projectTables = (db: any): string[] =>
  (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[])
    .map((t) => t.name).filter((t) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).some((c) => c.name === 'project_id'));

async function world() {
  const s = await setup({ loop: async () => 'done' });
  const { app, project, agent } = s;
  const db = app.store.db;
  const run = await app.startRun(agent.id, 'work').finished;
  // Rows in every table that can reference the project, written directly so each table is covered.
  const pid = project.id;
  const iid = agent.id;
  const now = Date.now();
  db.prepare(`INSERT INTO approval_requests (id, kind, project_id, instance_id, run_id, summary, reason, created_at) VALUES ('ap1','permission',?,?,?,'s','r',?)`).run(pid, iid, run.id, now);
  db.prepare(`INSERT INTO calls (id, project_id, caller_id, callee_id, kind, message, reason, depth, status, approval_id, run_id, created_at) VALUES ('c1',?,?,?,'ask','m','r',0,'done','ap1',?,?)`).run(pid, iid, iid, run.id, now);
  db.prepare(`INSERT INTO usage_records (id, run_id, call_id, model, input_tokens, output_tokens, cached_tokens, cost_usd, created_at) VALUES ('u1',?,'c1','m',1,1,0,0.1,?)`).run(run.id, now);
  db.prepare(`INSERT INTO memory_entries (id, instance_id, type, text, created_at, updated_at) VALUES ('m1',?,'fact','x',?,?)`).run(iid, now, now);
  db.prepare(`INSERT INTO board_posts (id, project_id, instance_id, text, created_at) VALUES ('b1',?,?,'t',?)`).run(pid, iid, now);
  db.prepare(`INSERT INTO graph_groups (id, instance_id, run_id, request, created_at) VALUES ('g1',?,?,'r',?)`).run(iid, run.id, now);
  db.prepare(`INSERT INTO graph_events (id, group_id, instance_id, kind, label, at) VALUES ('ge1','g1',?,'k','l',?)`).run(iid, now);
  db.prepare(`INSERT INTO checkpoints (id, agent_instance_id, group_id, n, ref, commit_sha, branch_head, event_seq, created_at) VALUES ('cp1',?,'g1',1,'r','s','h',1,?)`).run(iid, now);
  db.prepare(`INSERT INTO agent_notices (instance_id, text, created_at) VALUES (?,'n',?)`).run(iid, now);
  db.prepare(`INSERT INTO agent_read_paths (instance_id, path, kind, added_at) VALUES (?,'/tmp','folder',?)`).run(iid, now);
  app.store.setDoc(pid, 'doc v2', 'User', 'edit');
  db.prepare(`INSERT INTO todos (id, project_id, title, position, created_at) VALUES ('t1',?,'t',0,?)`).run(pid, now);
  app.store.listTodoColumns(pid);
  db.prepare(`INSERT INTO todo_columns (project_id, id, name, position) VALUES (?,'c_x','Custom',3)`).run(pid);
  db.prepare(`INSERT INTO project_files (project_id, name, size, added_by_kind, added_by_name, last_changed_kind, last_changed_by, created_at, updated_at) VALUES (?,'a.txt',1,'user','user','user','user',?,?)`).run(pid, now, now);
  const filesDir = path.join(s.dir, 'data', 'projects', pid, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.writeFileSync(path.join(filesDir, 'a.txt'), 'x');
  const raw = createHandlers(app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;
  return { ...s, db, raw, filesDir };
}

describe('delete project', () => {
  it('removes every row, the worktrees, the Files copies and the agent branches, and keeps the repo and other branches', async () => {
    const w = await world();
    sh(w.repo, 'branch', 'feature');
    // Another project in the same app must be left alone.
    const repo2 = makeRepo(path.join(w.dir, 'repo2'));
    const other = await w.app.createProject('Other', repo2, 'main', 'Other');
    const otherAgent = await w.app.addAgent(other.id, w.t.id, 'Helper');
    expect(branches(w.repo)).toContain(w.agent.branch);
    expect(fs.existsSync(w.agent.worktreePath)).toBe(true);

    const n = (sql: string, ...a: unknown[]) => (w.db.prepare(sql).get(...a) as { n: number }).n;
    w.app.store.audit({ instanceId: w.agent.id, runId: null, action: 'x', outcome: 'allowed', detail: 'old' });
    const auditBefore = n('SELECT COUNT(*) n FROM audit_log WHERE instance_id = ?', w.agent.id);
    const auditTotalBefore = n('SELECT COUNT(*) n FROM audit_log');
    expect(auditBefore).toBeGreaterThan(0);
    const result = await w.raw.deleteProject({ projectId: w.project.id, confirm: true });

    expect(result.repoKept).toBe(true);
    expect(result.repoPath).toBe(w.repo);
    expect(result.branchesDeleted).toEqual([w.agent.branch]);
    expect(fs.existsSync(w.repo) && fs.existsSync(path.join(w.repo, 'a.txt'))).toBe(true);
    expect(branches(w.repo)).toEqual(['feature', 'main']);
    expect(fs.existsSync(w.agent.worktreePath)).toBe(false);
    expect(fs.existsSync(path.join(w.dir, 'data', 'projects', w.project.id))).toBe(false);
    expect(sh(w.repo, 'worktree', 'list')).not.toContain('worktrees');

    for (const t of projectTables(w.db)) {
      expect((w.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE project_id = ?`).get(w.project.id) as { n: number }).n, t).toBe(0);
    }
    const iid = w.agent.id;
    const count = (sql: string, ...a: unknown[]) => (w.db.prepare(sql).get(...a) as { n: number }).n;
    for (const [t, col] of [['agent_instances', 'id'], ['runs', 'instance_id'], ['memory_entries', 'instance_id'], ['graph_groups', 'instance_id'],
      ['checkpoints', 'agent_instance_id'], ['agent_notices', 'instance_id'], ['agent_read_paths', 'instance_id']] as const) {
      expect(count(`SELECT COUNT(*) n FROM ${t} WHERE ${col} = ?`, iid), t).toBe(0);
    }
    for (const t of ['run_events', 'usage_records', 'graph_events', 'calls', 'approval_requests']) expect(count(`SELECT COUNT(*) n FROM ${t}`), t).toBe(0);
    expect(count('SELECT COUNT(*) n FROM projects WHERE id = ?', w.project.id)).toBe(0);
    // The audit log keeps its entries and gains one.
    expect(count(`SELECT COUNT(*) n FROM audit_log WHERE action = 'project deleted' AND detail LIKE ?`, `%${w.project.id}%`)).toBe(1);
    expect(count('SELECT COUNT(*) n FROM audit_log WHERE instance_id = ?', iid)).toBe(auditBefore);
    expect(count('SELECT COUNT(*) n FROM audit_log')).toBe(auditTotalBefore + 1);
    expect(result.worktreesRemoved).toBe(1);
    // The other project is intact.
    expect(w.app.store.getProject(other.id).name).toBe('Other');
    expect(w.app.store.getInstance(otherAgent.id).name).toBe('Helper');
    expect(branches(repo2)).toContain(otherAgent.branch);
    expect(fs.existsSync(otherAgent.worktreePath)).toBe(true);
    expect(w.app.store.listProjects().map((p) => p.id)).toEqual([other.id]);
  });

  it('needs confirm: true', async () => {
    const w = await world();
    for (const bad of [{ projectId: w.project.id }, { projectId: w.project.id, confirm: false }, { projectId: w.project.id, confirm: 'true' },
      { projectId: w.project.id, confirm: true, extra: 1 }]) {
      await expect(w.raw.deleteProject(bad)).rejects.toThrow();
    }
    await expect(w.app.deleteProject(w.project.id, false)).rejects.toThrow(/confirm/);
    expect(w.app.store.getProject(w.project.id).name).toBe('Demo');
    expect(branches(w.repo)).toContain(w.agent.branch);
  });

  it('is refused while an agent is running, and says which', async () => {
    const s = await setup(); // the default loop waits until stopped
    const raw = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;
    s.app.startRun(s.agent.id, 'work');
    await new Promise((r) => setTimeout(r, 100));
    await expect(raw.deleteProject({ projectId: s.project.id, confirm: true })).rejects.toThrow(/Worker is running/);
    expect(s.app.store.getProject(s.project.id).name).toBe('Demo');
    expect(branches(s.repo)).toContain(s.agent.branch);
  });

  it('works when the repository folder is gone, and reports what it skipped', async () => {
    const w = await world();
    fs.rmSync(w.agent.worktreePath, { recursive: true, force: true });
    fs.renameSync(w.repo, `${w.repo}-moved`);
    const result = await w.raw.deleteProject({ projectId: w.project.id, confirm: true });
    expect(result.branchesDeleted).toEqual([]);
    expect(result.skipped.join(' ')).toMatch(/missing or moved/);
    expect(fs.existsSync(`${w.repo}-moved/a.txt`)).toBe(true);
    expect(w.app.store.listProjects()).toEqual([]);
  });

  it('leaves a project whose name starts the same way alone ("a" vs "a-b")', async () => {
    const s = await setup({ loop: async () => 'done' });
    const repoA = makeRepo(path.join(s.dir, 'repoA'));
    const repoB = makeRepo(path.join(s.dir, 'repoB'));
    const a = await s.app.createProject('a', repoA, 'main', 'a');
    const ab = await s.app.createProject('a-b', repoB, 'main', 'a-b');
    const ia = await s.app.addAgent(a.id, s.t.id, 'One');
    const iab = await s.app.addAgent(ab.id, s.t.id, 'Two');
    const raw = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;
    const result = await raw.deleteProject({ projectId: a.id, confirm: true });
    expect(result.branchesDeleted).toEqual([ia.branch]);
    expect(fs.existsSync(ia.worktreePath)).toBe(false);
    expect(branches(repoB)).toContain(iab.branch);
    expect(fs.existsSync(iab.worktreePath)).toBe(true);
    expect(s.app.store.getInstance(iab.id).name).toBe('Two');
  });

  it('reports a branch that cannot be deleted (checked out) without failing', async () => {
    const w = await world();
    fs.rmSync(w.agent.worktreePath, { recursive: true, force: true });
    sh(w.repo, 'worktree', 'prune');
    sh(w.repo, 'checkout', w.agent.branch);
    const result = await w.raw.deleteProject({ projectId: w.project.id, confirm: true });
    expect(result.branchesDeleted).toEqual([]);
    expect(result.worktreesRemoved).toBe(0);
    expect(result.skipped.join(' ')).toContain(`Branch ${w.agent.branch} was not deleted`);
    expect(w.app.store.listProjects()).toEqual([]);
    expect(branches(w.repo)).toContain(w.agent.branch);
  });

  it('refuses to start an agent of a project that is being deleted', async () => {
    const w = await world();
    const pending = w.app.deleteProject(w.project.id, true);
    expect(() => w.app.startRun(w.agent.id, 'more')).toThrow();
    await expect(w.app.deleteProject(w.project.id, true)).rejects.toThrow();
    await pending;
    expect(w.app.store.listProjects()).toEqual([]);
  });

  it('touches nothing on disk when the database step fails', async () => {
    const w = await world();
    w.db.exec(`CREATE TRIGGER block_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
    await expect(w.raw.deleteProject({ projectId: w.project.id, confirm: true })).rejects.toThrow(/blocked/);
    expect(fs.existsSync(w.agent.worktreePath)).toBe(true);
    expect(branches(w.repo)).toContain(w.agent.branch);
    expect(fs.existsSync(w.filesDir)).toBe(true);
    expect(w.app.store.getProject(w.project.id).name).toBe('Demo');
  });

  it('never follows a link: a worktree folder that is a symlink is left alone', async () => {
    const w = await world();
    const outside = path.join(w.dir, 'precious');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    const root = path.join(w.dir, 'data', 'worktrees', w.project.slug);
    fs.rmSync(root, { recursive: true, force: true });
    fs.symlinkSync(outside, root);
    const result = await w.raw.deleteProject({ projectId: w.project.id, confirm: true });
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    expect(result.skipped.join(' ')).toMatch(/not a plain folder/);
  });
});
