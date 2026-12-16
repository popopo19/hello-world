import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyCloneMerge, mergeNumberedAgents, planCloneMerge } from '../src/core/clone-merge';
import { migrate, type Db } from '../src/core/db';

const cfg = (over: Record<string, unknown> = {}) => ({
  description: 'Builds things', instructions: 'Write code.', runtime: 'claude-code', model: 'sonnet',
  permissions: { modes: { write: 'ask', network: 'never' }, commands: ['npm test'], reach: 'team' }, budgetUsd: 5, ...over,
});

let db: Db;
let n = 0;
function project(id: string) {
  db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES (?,?,?,?,?,1)`).run(id, id, id, '/r', 'main');
}
function agent(project_id: string, name: string, config: Record<string, unknown> = cfg(), o: { team?: string | null; status?: string; overrides?: unknown; created?: number } = {}) {
  const tid = `t${++n}`, id = `a${n}`;
  db.prepare(`INSERT INTO agent_templates (id, current_version, hidden) VALUES (?,1,1)`).run(tid);
  db.prepare(`INSERT INTO template_versions VALUES (?,1,?,1)`).run(tid, JSON.stringify({ id: tid, name, ...config }));
  db.prepare(
    `INSERT INTO agent_instances (id, project_id, template_id, name, status, worktree_path, git_dir, branch, overrides, created_at, team_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, project_id, tid, name, o.status ?? 'idle', `/w/${id}`, `/g/${id}`, `b-${id}`, JSON.stringify(o.overrides ?? { modes: {}, commands: [] }), o.created ?? n, o.team ?? null);
  db.prepare(`INSERT INTO memory_entries VALUES (?,?,?,?,1,1)`).run(`m${id}`, id, 'fact', 'remember me');
  db.prepare(`INSERT INTO runs (id, instance_id, template_id, template_version, input, status, started_at) VALUES (?,?,?,1,'x','succeeded',1)`).run(`r${id}`, id, tid);
  return id;
}
const row = (id: string) => db.prepare(`SELECT name, clone_of, clone_index FROM agent_instances WHERE id = ?`).get(id) as { name: string; clone_of: string | null; clone_index: number };
const counts = () => Object.fromEntries(['agent_instances', 'agent_templates', 'template_versions', 'memory_entries', 'runs', 'usage_records', 'approval_requests']
  .map((t) => [t, (db.prepare(`SELECT count(*) c FROM ${t}`).get() as { c: number }).c]));

beforeEach(() => {
  n = 0;
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  project('p1');
});

describe('clone merge', () => {
  it('migration adds the columns with defaults', () => {
    const id = agent('p1', 'Solo');
    expect(row(id)).toEqual({ name: 'Solo', clone_of: null, clone_index: 1 });
  });

  it('merges Engineer 1..4 into one group, head renamed', () => {
    const ids = [1, 2, 3, 4].map((i) => agent('p1', `Engineer ${i}`));
    agent('p1', 'Lead');
    const plan = planCloneMerge(db);
    expect(plan.skipped).toEqual([]);
    expect(plan.merges).toHaveLength(1);
    expect(plan.merges[0]).toMatchObject({ base: 'Engineer', headId: ids[0], members: [
      { id: ids[0], name: 'Engineer', cloneIndex: 1 }, { id: ids[1], name: 'Engineer 2', cloneIndex: 2 },
      { id: ids[2], name: 'Engineer 3', cloneIndex: 3 }, { id: ids[3], name: 'Engineer 4', cloneIndex: 4 },
    ] });
    // planning changed nothing
    expect(row(ids[0]!).name).toBe('Engineer 1');
    const before = counts();
    applyCloneMerge(db, plan);
    expect(row(ids[0]!)).toEqual({ name: 'Engineer', clone_of: null, clone_index: 1 });
    expect(row(ids[3]!)).toEqual({ name: 'Engineer 4', clone_of: ids[0], clone_index: 4 });
    expect(counts()).toEqual(before);
    const kept = db.prepare(`SELECT branch, worktree_path FROM agent_instances WHERE id = ?`).get(ids[2]!);
    expect(kept).toEqual({ branch: `b-${ids[2]}`, worktree_path: `/w/${ids[2]}` });
  });

  it('does not merge when a setting differs, and says which', () => {
    [1, 2, 3].forEach((i) => agent('p1', `Writer ${i}`, cfg(i === 3 ? { model: 'opus' } : {})));
    const ids = [1, 2].map((i) => agent('p1', `Tester ${i}`, cfg({ permissions: { modes: { write: i === 1 ? 'ask' : 'always', network: 'never' }, commands: ['npm test'], reach: 'team' } })));
    const plan = planCloneMerge(db);
    expect(plan.merges).toEqual([]);
    const w = plan.skipped.find((s) => s.base === 'Writer')!;
    expect(w).toMatchObject({ reason: 'settings-differ', differing: ['model'] });
    expect(w.agents.map((a) => a.name)).toEqual(['Writer 1', 'Writer 2', 'Writer 3']);
    expect(plan.skipped.find((s) => s.base === 'Tester')).toBeUndefined(); // permissions only: a proposal, never merged by itself
    expect(plan.proposals.map((p) => p.base)).toEqual(['Tester']);
    applyCloneMerge(db, plan);
    expect(row(ids[0]!).name).toBe('Tester 1');
  });

  it('detects differing exceptions and extra read access', () => {
    agent('p1', 'A 1'); agent('p1', 'A 2', cfg(), { overrides: { modes: { write: 'always' }, commands: [] } });
    const b1 = agent('p1', 'B 1'); agent('p1', 'B 2');
    db.prepare(`INSERT INTO agent_read_paths (instance_id, path, kind, added_at) VALUES (?, '/docs', 'folder', 1)`).run(b1);
    const plan = planCloneMerge(db);
    expect(plan.skipped.map((s) => [s.base, s.differing])).toEqual([['A', ['overrides']], ['B', ['extraReadAccess']]]);
  });

  it('skips a group with a running member, then merges it later', () => {
    const ids = [1, 2, 3].map((i) => agent('p1', `Dev ${i}`, cfg(), { status: i === 2 ? 'running' : 'idle' }));
    const plan = planCloneMerge(db);
    expect(plan.merges).toEqual([]);
    expect(plan.skipped[0]).toMatchObject({ reason: 'running', base: 'Dev' });
    applyCloneMerge(db, plan);
    expect(row(ids[0]!).name).toBe('Dev 1');
    db.prepare(`UPDATE agent_instances SET status = 'idle'`).run();
    mergeNumberedAgents(db);
    expect(row(ids[0]!).name).toBe('Dev');
    expect(row(ids[1]!).clone_of).toBe(ids[0]);
  });

  it('does not merge across projects or teams, or single agents', () => {
    project('p2');
    agent('p1', 'Eng 1'); agent('p2', 'Eng 2');
    agent('p1', 'Ops 1', cfg(), { team: 'x' }); agent('p1', 'Ops 2', cfg(), { team: 'y' });
    agent('p1', 'Solo 1');
    expect(planCloneMerge(db)).toEqual({ merges: [], skipped: [], proposals: [] });
  });

  it('does not merge floating agents in different repos or default branches', () => {
    const a = agent('p1', 'Foo 1'), b = agent('p1', 'Foo 2');
    db.prepare(`UPDATE agent_instances SET repo_path = '/r1', repo_default_branch = 'main' WHERE id = ?`).run(a);
    db.prepare(`UPDATE agent_instances SET repo_path = '/r2', repo_default_branch = 'dev' WHERE id = ?`).run(b);
    const plan = planCloneMerge(db);
    expect(plan.merges).toEqual([]);
    expect(plan.skipped[0]).toMatchObject({ base: 'Foo', reason: 'settings-differ', differing: ['repoDefaultBranch', 'repoPath'] });
  });

  it('renumbers Engineer 1,3,4 to indexes 1,2,3 with position names', () => {
    const ids = [1, 3, 4].map((i) => agent('p1', `Engineer ${i}`));
    applyCloneMerge(db, planCloneMerge(db));
    expect(row(ids[0]!)).toEqual({ name: 'Engineer', clone_of: null, clone_index: 1 });
    expect(row(ids[1]!)).toEqual({ name: 'Engineer 2', clone_of: ids[0], clone_index: 2 });
    expect(row(ids[2]!)).toEqual({ name: 'Engineer 3', clone_of: ids[0], clone_index: 3 });
  });

  it('renumbers when the head is Engineer 2 without a unique-name clash', () => {
    const ids = [2, 3].map((i) => agent('p1', `Engineer ${i}`));
    applyCloneMerge(db, planCloneMerge(db));
    expect(row(ids[0]!).name).toBe('Engineer');
    expect(row(ids[1]!)).toEqual({ name: 'Engineer 2', clone_of: ids[0], clone_index: 2 });
  });

  it('is idempotent', () => {
    [1, 2].forEach((i) => agent('p1', `Engineer ${i}`));
    mergeNumberedAgents(db);
    const snap = db.prepare(`SELECT id, name, clone_of, clone_index FROM agent_instances ORDER BY id`).all();
    const plan = mergeNumberedAgents(db);
    expect(plan).toEqual({ merges: [], skipped: [], proposals: [] });
    expect(db.prepare(`SELECT id, name, clone_of, clone_index FROM agent_instances ORDER BY id`).all()).toEqual(snap);
  });

  it('renumbers duplicate or low numbers and refuses a taken group name', () => {
    const a = agent('p1', 'Bot 2'), b = agent('p1', 'Bot 02'), c = agent('p1', 'Bot 1');
    const plan = planCloneMerge(db);
    expect(plan.merges[0]!.headId).toBe(c);
    expect(plan.merges[0]!.members.map((m) => m.cloneIndex)).toEqual([1, 2, 3]);
    expect(new Set(plan.merges[0]!.members.map((m) => m.id))).toEqual(new Set([a, b, c]));
    agent('p1', 'Cat 1'); agent('p1', 'Cat 2'); agent('p1', 'Cat');
    expect(planCloneMerge(db).skipped.map((s) => [s.base, s.reason])).toEqual([['Cat', 'name-taken']]);
  });
});
