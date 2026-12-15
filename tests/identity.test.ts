import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import { createHandlers, dispatch } from '../src/main/handlers';
import { describeChanges } from '../src/core/identity';
import { perms, setup, template } from './helpers';

const world = async () => {
  const s = await setup({ permissions: perms({ read_files: 'allow' }) });
  const handlers = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
  const audit = () => s.app.store.db.prepare(`SELECT action, outcome, detail FROM audit_log WHERE action LIKE 'identity%' ORDER BY id`).all() as { action: string; outcome: string; detail: string }[];
  return { ...s, handlers, audit, ids: s.app.identities };
};

describe('agent identity: independent copies', () => {
  it('an agent added from the library owns a hidden copy; later library edits and a library delete never reach it', async () => {
    const w = await world();
    const inst = w.app.store.getInstance(w.agent.id);
    expect(inst.templateId).not.toBe(w.t.id);
    expect(w.app.store.isHiddenTemplate(inst.templateId)).toBe(true);
    expect(w.ids.get(w.agent.id)).toMatchObject({ configVersion: 1, running: false });
    w.app.store.updateTemplate(w.t.id, { systemPrompt: 'New library instructions', name: 'Worker 2', permissions: perms({ network: 'allow' }) });
    const after = w.app.store.getInstance(w.agent.id);
    expect(after.templateConfig).toEqual(inst.templateConfig);
    expect(after.templatePermissions).toEqual(perms({ read_files: 'allow' }));
    w.app.deleteTemplate(w.t.id); // never blocked: nothing uses the library agent
    expect(w.ids.get(w.agent.id).config.name).toBe('Worker');
  });

  it('two agents from one library agent, a starter pack member and a standalone agent are independent of each other', async () => {
    const w = await world();
    const a2 = await w.app.addAgent(w.project.id, w.t.id, 'Second');
    const s = (await w.app.addStandalone(w.t.id, 'Solo', 'private', async () => null))!;
    const tpls = [w.agent.id, a2.id, s.id].map((id) => w.app.store.getInstance(id).templateId);
    expect(new Set(tpls).size).toBe(3);
    w.ids.save(s.id, { ...v0(w), model: 'solo-model' });
    expect(w.app.store.getInstance(s.id).templateConfig.model).toBe('solo-model');
    expect(w.app.store.getInstance(a2.id).templateConfig.model).toBe('fake');
    expect(w.app.store.getTemplate(w.t.id).model).toBe('fake');
    expect(w.app.listStandalone().find((a) => a.id === s.id)!.blank).toBe(false);
    w.app.teams.save({ id: null, name: 'T', members: [{ ...template(), id: null as never, name: 'Member' }] });
    const team = (await w.app.addTeam(w.project.id, w.app.teams.list()[0]!.id))[0]!;
    expect(w.app.store.isHiddenTemplate(w.app.store.getInstance(team.id).templateId)).toBe(true);
    const blank = (await w.app.addStandalone(null, 'Blanky', 'private', async () => null))!;
    expect(w.app.listStandalone().find((a) => a.id === blank.id)!.blank).toBe(true);
  });

  it('"Always allow" on an agent changes only that agent', async () => {
    const w = await world();
    const a2 = await w.app.addAgent(w.project.id, w.t.id, 'Second');
    w.app.store.updateOwnPermissions(w.agent.id, (p) => { p.modes.network = 'allow'; });
    expect(w.app.store.getInstance(w.agent.id).templatePermissions.modes.network).toBe('allow');
    expect(w.app.store.getInstance(a2.id).templatePermissions.modes.network).toBeUndefined();
    expect(w.app.store.getTemplate(w.t.id).permissions.modes.network).toBeUndefined();
  });

  it('migration: agents still following a template get their own copy; identity and permissions come out identical', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    const at = MIGRATIONS.findIndex((m) => m.includes('CREATE TEMP TABLE own_copy'));
    expect(at).toBeGreaterThan(0);
    migrate(db, MIGRATIONS.slice(0, at));
    const cfg = (name: string, modes: object, commands: string[]) => JSON.stringify({ name, description: 'd', systemPrompt: 'sys ' + name, runtime: 'r', provider: 'p', model: 'm',
      permissions: { modes, commands }, budget: {}, expectedDurationMs: 60000 });
    const tpl = (id: string, hidden: number, versions: string[]) => {
      db.prepare('INSERT INTO agent_templates (id, current_version, hidden) VALUES (?,?,?)').run(id, versions.length, hidden);
      versions.forEach((c, n) => db.prepare('INSERT INTO template_versions VALUES (?,?,?,?)').run(id, n + 1, c, 1));
    };
    tpl('lib', 0, [cfg('old', {}, []), cfg('Lib', { read_files: 'allow' }, ['npm test'])]);
    tpl('gone', 0, [cfg('Gone', { network: 'deny' }, [])]);
    db.prepare(`UPDATE agent_templates SET archived = 1 WHERE id = 'gone'`).run();
    tpl('own', 1, [cfg('Own', { run_commands: 'allow' }, ['ls'])]);
    db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p','p','p','/x','main',1)`).run();
    const a = (id: string, tplId: string, overrides: string, kind: string | null, at: number) => db.prepare(
      `INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at, folder_kind) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(id, 'p', tplId, id, '', '', '', overrides, at, kind);
    a('a1', 'lib', '{"modes":{},"commands":[]}', null, 1);
    a('a2', 'lib', '{"modes":{"network":"allow"},"commands":["git status"]}', null, 2);
    a('a3', 'gone', '{"modes":{},"commands":[]}', 'private', 3);
    a('a4', 'own', '{"modes":{},"commands":[]}', null, 4);
    a('a5', 'own', '{"modes":{},"commands":[]}', null, 5); // shares a hidden copy with a4
    const effective = () => db.prepare(
      `SELECT i.id id, v.config config, i.overrides overrides FROM agent_instances i JOIN agent_templates t ON t.id = i.template_id
       JOIN template_versions v ON v.template_id = t.id AND v.version = t.current_version ORDER BY i.id`).all() as { id: string; config: string; overrides: string }[];
    const before = effective();
    const tid = () => Object.fromEntries((db.prepare('SELECT id, template_id t FROM agent_instances').all() as { id: string; t: string }[]).map((r) => [r.id, r.t]));
    const libBefore = db.prepare(`SELECT * FROM template_versions WHERE template_id IN ('lib','gone','own') ORDER BY template_id, version`).all();
    migrate(db);
    expect(effective()).toEqual(before);
    const t = tid();
    expect(t.a1).not.toBe('lib');
    expect(t.a2).not.toBe('lib');
    expect(t.a3).not.toBe('gone');
    expect(t.a4).toBe('own'); // the first agent on a hidden copy keeps it
    expect(t.a5).not.toBe('own');
    expect(new Set(Object.values(t)).size).toBe(5);
    expect((db.prepare('SELECT hidden h FROM agent_templates WHERE id IN (?,?,?)').all(t.a1, t.a2, t.a3) as { h: number }[]).every((r) => r.h === 1)).toBe(true);
    expect(db.prepare(`SELECT * FROM template_versions WHERE template_id IN ('lib','gone','own') ORDER BY template_id, version`).all()).toEqual(libBefore); // library untouched
    expect(db.prepare(`SELECT count(*) n FROM agent_templates WHERE hidden = 0`).get()).toEqual({ n: 2 });
  });
});

describe('agent identity: edit', () => {
  it('saves on this agent only: the library template and a sibling agent are untouched, and the edit is audited', async () => {
    const w = await world();
    const sibling = await w.app.addAgent(w.project.id, w.t.id, 'Sibling');
    const before = w.app.store.getTemplate(w.t.id);
    const secret = 'x'.repeat(5000);
    const v = w.ids.save(w.agent.id, { ...v0(w), systemPrompt: secret, model: 'other', budget: { perTaskUsd: 2 } });
    expect(v).toMatchObject({ configVersion: 2 });
    expect(v.config).toMatchObject({ systemPrompt: secret, model: 'other', budget: { perTaskUsd: 2 } });
    expect(w.app.store.getInstance(w.agent.id).templateConfig.model).toBe('other');
    expect(w.app.store.getTemplate(w.t.id)).toEqual(before);
    expect(w.app.store.getInstance(sibling.id).templateConfig.model).toBe('fake');
    expect(w.app.store.listTemplates().map((t) => t.id)).toEqual([w.t.id]); // the copy is hidden
    const log = w.audit();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'identity edited', outcome: 'allowed' });
    expect(log[0]!.detail).toMatch(/Instructions: 10 characters → 5000 characters/);
    expect(log[0]!.detail).toMatch(/Model: fake → other/);
    expect(log[0]!.detail).not.toContain('xxxxx'); // never the prompt text itself
    // a second save adds a version to the agent's own copy
    expect(w.ids.save(w.agent.id, { ...v.config, name: 'Renamed' }).configVersion).toBe(3);
    expect(w.app.store.getTemplate(w.t.id)).toEqual(before);
  });

  it('refuses an invalid or unchanged config, changing nothing', async () => {
    const w = await world();
    expect(() => w.ids.save(w.agent.id, { ...v0(w), name: '' })).toThrow();
    expect(() => w.ids.save(w.agent.id, { ...v0(w), extra: 1 })).toThrow();
    expect(() => w.ids.save(w.agent.id, v0(w))).toThrow(/Nothing has changed/);
    expect(w.audit()).toHaveLength(0);
  });

  it('says so when the agent is running, and a running run keeps what it started with', async () => {
    const w = await world();
    const { run } = w.app.startRun(w.agent.id, 'go');
    expect(w.ids.get(w.agent.id).running).toBe(true);
    w.ids.save(w.agent.id, { ...v0(w), model: 'later' });
    expect(w.audit()[0]!.detail).toMatch(/was running; permission changes apply at once, other settings from its next run/);
    expect(w.app.store.getRun(run.id).templateVersion).toBe(1);
    expect(w.app.store.getRun(run.id).templateId).toBe(w.app.store.getInstance(w.agent.id).templateId);
    await w.app.cancelRun(w.agent.id);
  });

});

describe('agent identity: save checks', () => {
  it('save refuses the built-in runtime with a local model that has no tools; allows unknown, tool-capable and non-local', async () => {
    const w = await world();
    const cfg = (o: object) => ({ ...v0(w), runtime: 'builtin', provider: 'ollama', ...o });
    const no = async () => false as boolean | null;
    await expect(w.ids.saveChecked(w.agent.id, cfg({ model: 'notools' }), no)).rejects.toThrow(/does not support tools/);
    await expect(w.ids.saveChecked(w.agent.id, cfg({ provider: 'anthropic', model: 'notools' }), no)).resolves.toBeTruthy();
    await expect(w.ids.saveChecked(w.agent.id, cfg({ model: 'a' }), async () => null)).resolves.toBeTruthy();
    await expect(w.ids.saveChecked(w.agent.id, cfg({ model: 'b' }), async () => true)).resolves.toBeTruthy();
  });

  it('has no reset: the window call and the core function are gone', async () => {
    const w = await world();
    expect((w.ids as unknown as Record<string, unknown>).reset).toBeUndefined();
    expect((w.ids as unknown as Record<string, unknown>).previewReset).toBeUndefined();
    expect(await dispatch(w.handlers, 'agentIdentityReset', [{ agentId: w.agent.id, confirm: true }])).toMatchObject({ ok: false });
  });
});

describe('agent identity: window-only', () => {
  it('has strict handlers: unknown keys, a missing confirm and a bad id are refused', async () => {
    const w = await world();
    const call = (m: string, ...a: unknown[]) => dispatch(w.handlers, m, a);
    expect(await call('agentIdentity', { agentId: w.agent.id })).toMatchObject({ ok: true });
    expect(await call('agentIdentity', { agentId: w.agent.id, extra: 1 })).toMatchObject({ ok: false });
    expect(await call('agentIdentity', { agentId: 'nope' })).toMatchObject({ ok: false });
    expect(await call('agentIdentitySave', { agentId: w.agent.id, config: { ...v0(w), name: '' } })).toMatchObject({ ok: false });
    expect(await call('agentIdentitySave', { agentId: w.agent.id, config: { ...v0(w), model: 'm' }, extra: 1 })).toMatchObject({ ok: false });
    expect(await call('agentIdentitySave', { agentId: w.agent.id, config: { ...v0(w), model: 'm' } })).toMatchObject({ ok: true });
    expect(w.app.store.getInstance(w.agent.id).templateConfig.model).toBe('m');
  });

  it('YOLO makes no difference to them', async () => {
    const w = await world();
    w.app.setYolo(w.project.id, true);
    expect(await dispatch(w.handlers, 'agentIdentitySave', [{ agentId: w.agent.id, config: { ...v0(w), model: 'm' } }])).toMatchObject({ ok: true });
    expect(w.audit()[0]!.detail).toMatch(/^By the user/);
    expect((w.app.store.db.prepare(`SELECT auto_allowed a FROM audit_log WHERE action = 'identity edited'`).get() as { a: number }).a).toBe(0);
  });

  it('nothing an agent can reach (mcp tools, runtimes, gate) mentions identities or the store calls behind them', () => {
    const banned = /agentIdentity(Save|Reset)|app\.identities|setInstanceConfig|setOrigin|getOrigin|AgentIdentities|core\/identity'/;
    const files: string[] = [];
    for (const d of ['mcp', 'runtime', 'permissions', 'sandbox']) {
      const dir = path.join('src/core', d);
      for (const f of fs.readdirSync(dir)) if (/\.(ts|mjs)$/.test(f)) files.push(path.join(dir, f));
    }
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) expect([f, banned.test(fs.readFileSync(f, 'utf8'))]).toEqual([f, false]);
  });
});

describe('describeChanges', () => {
  it('shows long text by length only', () => {
    const a = template();
    const c = describeChanges(a, { ...a, systemPrompt: 'y'.repeat(900) });
    expect(c).toEqual([{ field: 'Instructions', before: '10 characters', after: '900 characters' }]);
  });
});

function v0(w: { app: { store: { getInstance(id: string): { templateConfig: unknown } } }; agent: { id: string } }) {
  return structuredClone(w.app.store.getInstance(w.agent.id).templateConfig) as ReturnType<typeof template>;
}
