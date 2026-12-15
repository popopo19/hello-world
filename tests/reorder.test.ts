import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import { Store } from '../src/core/store';
import { createHandlers } from '../src/main/handlers';
import { tempDir, template } from './helpers';

function fresh() {
  const raw = new Database(path.join(tempDir(), 'r.db'));
  raw.pragma('foreign_keys = ON');
  migrate(raw);
  const store = new Store(raw);
  const t = store.createTemplate(template());
  const project = (name: string) => store.createProject({ name, slug: name.toLowerCase(), repoPath: '/r', defaultBranch: 'main', rootTeamName: name });
  const agent = (projectId: string, name: string) =>
    store.createInstance({ projectId, templateId: t.id, name, worktreePath: `/w/${name}`, gitDir: '/g', branch: `agents/${name}` });
  const order = (projectId: string) => store.listInstances().filter((i) => i.projectId === projectId).map((i) => i.name);
  return { raw, store, t, project, agent, order };
}

describe('reorder agents: store', () => {
  it('new agents go last, and reordering is kept', () => {
    const f = fresh();
    const p = f.project('P');
    const [a, b, c] = ['A', 'B', 'C'].map((n) => f.agent(p.id, n));
    expect(f.order(p.id)).toEqual(['A', 'B', 'C']);
    f.store.reorderInstances(p.id, [c!.id, a!.id, b!.id]);
    expect(f.order(p.id)).toEqual(['C', 'A', 'B']);
    f.agent(p.id, 'D');
    expect(f.order(p.id)).toEqual(['C', 'A', 'B', 'D']);
  });

  it('deleting closes the gap, so the next new agent is still last', () => {
    const f = fresh();
    const p = f.project('P');
    const [a, b, c] = ['A', 'B', 'C'].map((n) => f.agent(p.id, n));
    f.store.reorderInstances(p.id, [c!.id, b!.id, a!.id]);
    f.store.deleteInstance(b!.id);
    expect(f.order(p.id)).toEqual(['C', 'A']);
    const pos = f.raw.prepare('SELECT name, position FROM agent_instances WHERE deleted_at IS NULL ORDER BY position').all();
    expect(pos).toEqual([{ name: 'C', position: 0 }, { name: 'A', position: 1 }]);
    f.agent(p.id, 'D');
    expect(f.order(p.id)).toEqual(['C', 'A', 'D']);
  });

  it('refuses sets that are not exactly the project agents, and changes nothing', () => {
    const f = fresh();
    const p = f.project('P');
    const q = f.project('Q');
    const [a, b] = ['A', 'B'].map((n) => f.agent(p.id, n));
    const x = f.agent(q.id, 'X');
    const gone = f.agent(p.id, 'G');
    f.store.deleteInstance(gone.id);
    const s = f.store.createStandalone({ id: 's', templateId: f.t.id, name: 'S', folder: '/f', folderKind: 'private' });
    const bad: string[][] = [
      [a!.id], [], [a!.id, a!.id], [a!.id, b!.id, a!.id], [a!.id, b!.id, x.id], [a!.id, x.id],
      [a!.id, b!.id, s.id], [a!.id, b!.id, gone.id], [a!.id, b!.id, 'nope'], [b!.id, 'nope'],
    ];
    for (const ids of bad) expect(() => f.store.reorderInstances(p.id, ids)).toThrow();
    expect(() => f.store.reorderInstances(s.projectId, [s.id])).toThrow();
    expect(f.order(p.id)).toEqual(['A', 'B']);
  });

  it("one project's order does not affect another's, and standalone is unchanged", () => {
    const f = fresh();
    const p = f.project('P');
    const q = f.project('Q');
    const [a, b] = ['A', 'B'].map((n) => f.agent(p.id, n));
    ['X', 'Y'].forEach((n) => f.agent(q.id, n));
    const s1 = f.store.createStandalone({ id: 's1', templateId: f.t.id, name: 'S1', folder: '/f1', folderKind: 'private' });
    const s2 = f.store.createStandalone({ id: 's2', templateId: f.t.id, name: 'S2', folder: '/f2', folderKind: 'private' });
    const standaloneBefore = f.store.listStandalone().map((i) => i.id);
    expect(standaloneBefore.sort()).toEqual([s1.id, s2.id]);
    f.store.reorderInstances(p.id, [b!.id, a!.id]);
    expect(f.order(p.id)).toEqual(['B', 'A']);
    expect(f.order(q.id)).toEqual(['X', 'Y']);
    f.store.deleteInstance(a!.id);
    expect(f.order(q.id)).toEqual(['X', 'Y']);
    expect(f.store.listStandalone().map((i) => i.id).sort()).toEqual(standaloneBefore);
    expect(f.store.listInstances().every((i) => !i.folderKind)).toBe(true);
  });
});

describe('reorder agents: migration', () => {
  it('keeps creation order for existing agents, per project, deleted ones included harmlessly', () => {
    const raw = new Database(path.join(tempDir(), 'before.db'));
    raw.pragma('foreign_keys = ON');
    migrate(raw, MIGRATIONS.slice(0, MIGRATIONS.length - 1));
    const cfg = JSON.stringify({ name: 'W', description: '', systemPrompt: '', runtime: 'fake', provider: 'p', model: 'm', permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 1000 });
    raw.exec(`
      INSERT INTO agent_templates (id, current_version) VALUES ('t', 1);
      INSERT INTO template_versions VALUES ('t', 1, '${cfg}', 1);
      INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p', 'P', 'p', '/r', 'main', 1), ('q', 'Q', 'q', '/r', 'main', 1);
    `);
    const ins = raw.prepare(`INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at, deleted_at)
      VALUES (?, ?, 't', ?, '/w', '/g', ?, '{"modes":{},"commands":[]}', ?, ?)`);
    ins.run('z', 'p', 'First', 'b1', 10, null);
    ins.run('y', 'p', 'Second', 'b2', 20, null);
    ins.run('x', 'p', 'Gone', 'b3', 25, 99);
    ins.run('b', 'p', 'Tie2', 'b4', 30, null);
    ins.run('a', 'p', 'Tie1', 'b5', 30, null);
    ins.run('w', 'q', 'Other', 'b6', 5, null);
    migrate(raw);
    const store = new Store(raw);
    expect(store.listInstances().filter((i) => i.projectId === 'p').map((i) => i.name)).toEqual(['First', 'Second', 'Tie1', 'Tie2']);
    expect(store.listInstances().filter((i) => i.projectId === 'q').map((i) => i.name)).toEqual(['Other']);
    store.reorderInstances('p', ['a', 'b', 'y', 'z']);
    expect(store.listInstances().filter((i) => i.projectId === 'p').map((i) => i.id)).toEqual(['a', 'b', 'y', 'z']);
    raw.close();
  });
});

describe('reorder agents: handler', () => {
  it('validates what the window sends and announces the change', async () => {
    const f = fresh();
    const p = f.project('P');
    const [a, b] = ['A', 'B'].map((n) => f.agent(p.id, n));
    let changed = 0;
    const h = createHandlers({ store: f.store } as never, { keys: {} as never, pickFolder: async () => null, changed: () => { changed++; } });
    await h.reorderAgents(p.id, [b!.id, a!.id]);
    expect(changed).toBe(1);
    expect(f.order(p.id)).toEqual(['B', 'A']);
    for (const args of [[p.id, [a!.id, a!.id]], [p.id, [a!.id]], ['', [a!.id, b!.id]], [p.id, 'x'], [p.id, [1, 2]], ['nope', [a!.id, b!.id]], [p.id, Array(501).fill('a')]]) {
      await expect((h.reorderAgents as any)(...args)).rejects.toThrow();
    }
    expect(changed).toBe(1);
    expect(f.order(p.id)).toEqual(['B', 'A']);
  });
});
