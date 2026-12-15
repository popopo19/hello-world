import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import { effectivePermissions } from '../src/core/permissions/capabilities';
import { Store } from '../src/core/store';

const FOLD = MIGRATIONS.findIndex((m) => m.includes('fold_overrides'));
const cfg = (modes: object, commands: string[]) => JSON.stringify({
  name: 'W', description: '', systemPrompt: 'x', runtime: 'fake', provider: 'p', model: 'm', permissions: { modes, commands }, budget: {}, expectedDurationMs: 1000,
});

/** An old database (before the permissions were folded) with agents of every shape. */
function oldDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS.slice(0, FOLD));
  db.exec(`
    INSERT INTO agent_templates (id, current_version, hidden) VALUES ('lib', 2, 0), ('own', 3, 1), ('shared', 1, 1);
    INSERT INTO template_versions VALUES ('lib', 1, '${cfg({}, [])}', 1), ('lib', 2, '${cfg({ read_files: 'allow', network: 'deny' }, ['git status'])}', 2);
    INSERT INTO template_versions VALUES ('own', 3, '${cfg({ read_files: 'ask' }, ['ls *'])}', 3);
    INSERT INTO template_versions VALUES ('shared', 1, '${cfg({ read_files: 'allow' }, [])}', 1);
    INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p', 'P', 'p', '/r', 'main', 1);
  `);
  const agent = (id: string, tpl: string, overrides: object) => db.prepare(
    `INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at) VALUES (?,?,?,?,?,?,?,?,1)`)
    .run(id, 'p', tpl, id, '/w', '/g', 'b', JSON.stringify(overrides));
  agent('linked-with', 'lib', { modes: { network: 'allow', run_commands: 'allow' }, commands: ['npm test *', 'git status'] });
  agent('linked-without', 'lib', { modes: {}, commands: [] });
  agent('own-with', 'own', { modes: { read_files: 'deny' }, commands: ['cat *'] });
  agent('shared-a', 'shared', { modes: { write_files: 'allow' }, commands: [] });
  agent('shared-b', 'shared', { modes: { git_commit: 'allow' }, commands: ['make'] });
  agent('old-key', 'lib', { modes: { read_board: 'allow', merge: 'allow' }, commands: [] });
  return db;
}

describe('permissions in one place: the migration', () => {
  it('keeps every agent\'s effective permissions exactly the same', () => {
    const db = oldDb();
    const before = new Map<string, unknown>();
    const old = new Store(db);
    for (const i of old.listInstances()) before.set(i.id, effectivePermissions(i.templatePermissions, i.overrides));
    expect(before.size).toBe(6);
    migrate(db);
    const store = new Store(db);
    for (const i of store.listInstances()) {
      expect(i.overrides, i.id).toEqual({ modes: {}, commands: [] });
      expect(effectivePermissions(i.templatePermissions, i.overrides), i.id).toEqual(before.get(i.id));
    }
    expect(store.getInstance('linked-with').templatePermissions).toEqual({
      modes: { read_files: 'allow', network: 'allow', run_commands: 'allow' }, commands: ['git status', 'npm test *', 'git status'],
    });
    // the removed capability is dropped (it granted nothing); the real one is kept
    expect(store.getInstance('old-key').templatePermissions.modes).toEqual({ read_files: 'allow', network: 'deny', merge: 'allow' });
  });

  it('gives a library-linked agent a hidden copy of its own, and never touches the library template', () => {
    const db = oldDb();
    migrate(db);
    const store = new Store(db);
    expect(store.getInstance('linked-with').templateId).not.toBe('lib');
    expect(store.isHiddenTemplate(store.getInstance('linked-with').templateId)).toBe(true);
    expect(store.getInstance('linked-without').templateId).not.toBe('lib'); // no exceptions: it still gets a copy of its own (independent copies)
    expect(store.getTemplate('lib').version).toBe(2);
    expect(store.getTemplate('lib').permissions).toEqual({ modes: { read_files: 'allow', network: 'deny' }, commands: ['git status'] });
    expect(store.listTemplates().map((t) => t.id)).toEqual(['lib']);
  });

  it('adds a version to an agent\'s own copy (past versions stay) and gives agents sharing one copy a copy each', () => {
    const db = oldDb();
    migrate(db);
    const store = new Store(db);
    const own = store.getInstance('own-with');
    expect(own.templateId).toBe('own');
    expect(store.getTemplate('own').version).toBe(4);
    expect(store.getTemplate('own', 3).permissions).toEqual({ modes: { read_files: 'ask' }, commands: ['ls *'] });
    expect(own.templatePermissions).toEqual({ modes: { read_files: 'deny' }, commands: ['ls *', 'cat *'] });
    const [a, b] = [store.getInstance('shared-a'), store.getInstance('shared-b')];
    expect(new Set([a.templateId, b.templateId, 'shared']).size).toBe(3);
    expect(a.templatePermissions.modes).toEqual({ read_files: 'allow', write_files: 'allow' });
    expect(b.templatePermissions).toEqual({ modes: { read_files: 'allow', git_commit: 'allow' }, commands: ['make'] });
  });

  it('is harmless on a database with no exceptions, and the agents keep working', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(db.prepare(`SELECT name FROM sqlite_temp_master WHERE name = 'fold_overrides'`).all()).toEqual([]);
  });
});

describe('permissions in one place: approvals write to the agent\'s own settings', () => {
  it('an "Always allow" on a library-linked agent copies it first and leaves the library alone', async () => {
    const { setup, perms } = await import('./helpers');
    const w = await setup({ permissions: perms({ read_files: 'allow' }) });
    w.app.store.updateOwnPermissions(w.agent.id, (p) => { p.modes.git_commit = 'allow'; p.commands.push('ls *'); });
    const own = w.app.store.getInstance(w.agent.id);
    expect(own.templateId).not.toBe(w.t.id);
    expect(own.templatePermissions).toEqual(perms({ read_files: 'allow', git_commit: 'allow' }, ['ls *']));
    expect(own.overrides).toEqual(perms());
    expect(w.app.store.getTemplate(w.t.id).permissions).toEqual(perms({ read_files: 'allow' }));
    // no change, no new version
    const version = w.app.store.getTemplate(own.templateId).version;
    w.app.store.updateOwnPermissions(w.agent.id, () => {});
    expect(w.app.store.getTemplate(own.templateId).version).toBe(version);
  });
});
