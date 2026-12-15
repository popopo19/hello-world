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

describe('agent identity: origin', () => {
  it('a library agent is linked to its template, and says so', async () => {
    const w = await world();
    const v = w.ids.get(w.agent.id);
    expect(v).toMatchObject({ origin: 'library', linked: true, sourceName: 'Worker', sourceVersion: 1, canReset: false, running: false });
    expect(v.notes.join(' ')).toMatch(/Uses the library agent “Worker” v1 directly/);
    expect(v.resetBlockedReason).toMatch(/already uses/);
  });

  it('team-only and blank agents say so and cannot reset', async () => {
    const w = await world();
    w.app.teams.save({ id: null, name: 'T', members: [{ ...template(), id: null as never, name: 'Member' }] });
    const team = (await w.app.addTeam(w.project.id, w.app.teams.list()[0]!.id))[0]!;
    expect(w.ids.get(team.id)).toMatchObject({ origin: 'team', canReset: false });
    expect(w.ids.get(team.id).notes[0]).toMatch(/^Starter-pack-only/);
    const blank = (await w.app.addStandalone(null, 'Blanky', 'private', async () => null))!;
    expect(w.ids.get(blank.id)).toMatchObject({ origin: 'blank', canReset: false });
    expect(w.ids.get(blank.id).notes[0]).toMatch(/^Blank/);
    expect(w.app.listStandalone().find((a) => a.id === blank.id)!.blank).toBe(true);
  });

  it('an agent with no recorded origin says "origin unknown"', async () => {
    const w = await world();
    w.app.store.db.prepare('UPDATE agent_instances SET origin_kind = NULL, source_template_id = NULL WHERE id = ?').run(w.agent.id);
    const v = w.ids.get(w.agent.id);
    expect(v.origin).toBe('unknown');
    expect(v.notes[0]).toMatch(/^Origin unknown/);
    expect(v.canReset).toBe(false);
  });

  it('migration: existing library agents are library-linked, standalone hidden ones blank, other hidden ones unknown', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN origin_kind')))); // found by content, so later migrations do not break it
    const t = (id: string, hidden: number) => db.prepare('INSERT INTO agent_templates (id, current_version, hidden) VALUES (?,1,?)').run(id, hidden);
    t('lib', 0); t('hid1', 1); t('hid2', 1);
    db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p','p','p','/x','main',1)`).run();
    const a = (id: string, tpl: string, kind: string | null) => db.prepare(
      `INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at, folder_kind) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(id, 'p', tpl, id, '', '', '', '{}', 1, kind);
    a('a-lib', 'lib', null); a('a-team', 'hid1', null); a('a-blank', 'hid2', 'private');
    migrate(db);
    const o = (id: string) => db.prepare('SELECT origin_kind k, source_template_id s FROM agent_instances WHERE id = ?').get(id);
    expect(o('a-lib')).toEqual({ k: 'library', s: 'lib' });
    expect(o('a-team')).toEqual({ k: null, s: null });
    expect(o('a-blank')).toEqual({ k: 'blank', s: null });
  });
});

describe('agent identity: edit', () => {
  it('saves on this agent only: the library template and a sibling agent are untouched, and the edit is audited', async () => {
    const w = await world();
    const sibling = await w.app.addAgent(w.project.id, w.t.id, 'Sibling');
    const before = w.app.store.getTemplate(w.t.id);
    const secret = 'x'.repeat(5000);
    const v = w.ids.save(w.agent.id, { ...v0(w), systemPrompt: secret, model: 'other', budget: { perTaskUsd: 2 } });
    expect(v).toMatchObject({ linked: false, configVersion: 1, canReset: true });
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
    expect(w.ids.save(w.agent.id, { ...v.config, name: 'Renamed' }).configVersion).toBe(2);
    expect(w.app.store.getTemplate(w.t.id)).toEqual(before);
  });

  it('refuses an invalid or unchanged config, changing nothing', async () => {
    const w = await world();
    expect(() => w.ids.save(w.agent.id, { ...v0(w), name: '' })).toThrow();
    expect(() => w.ids.save(w.agent.id, { ...v0(w), extra: 1 })).toThrow();
    expect(() => w.ids.save(w.agent.id, v0(w))).toThrow(/Nothing has changed/);
    expect(w.ids.get(w.agent.id).linked).toBe(true);
    expect(w.audit()).toHaveLength(0);
  });

  it('says so when the agent is running, and a running run keeps what it started with', async () => {
    const w = await world();
    const { run } = w.app.startRun(w.agent.id, 'go');
    expect(w.ids.get(w.agent.id).running).toBe(true);
    w.ids.save(w.agent.id, { ...v0(w), model: 'later' });
    expect(w.audit()[0]!.detail).toMatch(/was running; permission changes apply at once, other settings from its next run/);
    expect(w.app.store.getRun(run.id).templateVersion).toBe(1);
    expect(w.app.store.getRun(run.id).templateId).toBe(w.t.id);
    await w.app.cancelRun(w.agent.id);
  });

  it('standalone agents are covered the same way', async () => {
    const w = await world();
    const s = (await w.app.addStandalone(w.t.id, 'Solo', 'private', async () => null))!;
    expect(w.ids.get(s.id)).toMatchObject({ origin: 'library', linked: true });
    w.ids.save(s.id, { ...v0(w), model: 'solo-model' });
    expect(w.app.store.getInstance(s.id).templateConfig.model).toBe('solo-model');
    expect(w.app.store.getTemplate(w.t.id).model).toBe('fake');
    expect(w.app.listStandalone().find((a) => a.id === s.id)!.blank).toBe(false);
  });
});

describe('agent identity: reset to template', () => {
  const edited = async () => {
    const w = await world();
    w.ids.save(w.agent.id, { ...v0(w), model: 'mine', description: 'my own', permissions: perms({ network: 'allow' }) });
    return w;
  };

  it('lists what will change, then copies the template current settings and audits it; the template is never written', async () => {
    const w = await edited();
    w.app.store.updateTemplate(w.t.id, { systemPrompt: 'New library instructions', name: 'Worker 2' });
    const view = w.ids.get(w.agent.id);
    expect(view).toMatchObject({ canReset: true, sourceName: 'Worker', sourceVersion: 1, library: { name: 'Worker 2', version: 2 } });
    expect(view.notes.join(' ')).toMatch(/renamed to “Worker 2”/);
    expect(view.notes.join(' ')).toMatch(/v1 when this agent was made and is v2 now/);
    const changes = w.ids.previewReset(w.agent.id);
    expect(changes.map((c) => c.field)).toEqual(expect.arrayContaining(['Name', 'Description', 'Instructions', 'Model', 'Permissions']));
    expect(changes.find((c) => c.field === 'Model')).toEqual({ field: 'Model', before: 'mine', after: 'fake' });
    const libBefore = w.app.store.getTemplate(w.t.id);
    const after = w.ids.reset(w.agent.id);
    expect(after.config).toEqual((({ id: _i, version: _v, ...c }) => c)(libBefore));
    expect(after).toMatchObject({ canReset: false, sourceVersion: 2, sourceName: 'Worker 2' });
    expect(w.app.store.getTemplate(w.t.id)).toEqual(libBefore);
    expect(w.audit().map((a) => a.action)).toEqual(['identity edited', 'identity reset to template']);
    expect(w.audit()[1]!.detail).toMatch(/Reset to “Worker 2” v2/);
    expect(() => w.ids.reset(w.agent.id)).toThrow(/already match/);
  });

  it('resets permissions and allowed commands too: they become the library agent\'s', async () => {
    const w = await edited();
    w.ids.save(w.agent.id, { ...w.ids.get(w.agent.id).config, permissions: perms({ run_commands: 'allow', read_files: 'deny' }, ['npm test']) });
    expect(w.ids.previewReset(w.agent.id).map((c) => c.field)).toEqual(expect.arrayContaining(['Permissions', 'Allowed commands']));
    w.ids.reset(w.agent.id);
    expect(w.app.store.getInstance(w.agent.id).templatePermissions).toEqual(perms({ read_files: 'allow' }));
  });

  it('keeps Extra read access (agent_read_paths)', async () => {
    const w = await edited();
    w.app.store.db.prepare(`INSERT INTO agent_read_paths (instance_id, path, kind, added_at) VALUES (?,?,?,?)`).run(w.agent.id, '/tmp/readable', 'folder', 1);
    const paths = () => w.app.store.db.prepare('SELECT path FROM agent_read_paths WHERE instance_id = ?').all(w.agent.id);
    w.ids.reset(w.agent.id);
    expect(paths()).toEqual([{ path: '/tmp/readable' }]);
  });

  it('save refuses the built-in runtime with a local model that has no tools; allows unknown, tool-capable and non-local', async () => {
    const w = await world();
    const cfg = (o: object) => ({ ...v0(w), runtime: 'builtin', provider: 'ollama', ...o });
    const no = async () => false as boolean | null;
    await expect(w.ids.saveChecked(w.agent.id, cfg({ model: 'notools' }), no)).rejects.toThrow(/does not support tools/);
    await expect(w.ids.saveChecked(w.agent.id, cfg({ provider: 'anthropic', model: 'notools' }), no)).resolves.toBeTruthy();
    await expect(w.ids.saveChecked(w.agent.id, cfg({ model: 'a' }), async () => null)).resolves.toBeTruthy();
    await expect(w.ids.saveChecked(w.agent.id, cfg({ model: 'b' }), async () => true)).resolves.toBeTruthy();
  });

  it('is refused, saying why, once the template is deleted; nothing changes', async () => {
    const w = await edited();
    w.app.deleteTemplate(w.t.id); // allowed: the agent has its own copy now
    const v = w.ids.get(w.agent.id);
    expect(v).toMatchObject({ canReset: false, library: null, origin: 'library' });
    expect(v.notes.join(' ')).toMatch(/no longer in the library/);
    expect(v.resetBlockedReason).toMatch(/deleted/);
    expect(() => w.ids.reset(w.agent.id)).toThrow(/deleted/);
    expect(() => w.ids.previewReset(w.agent.id)).toThrow(/deleted/);
    expect(v.config.model).toBe('mine');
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
    expect(await call('agentIdentityReset', { agentId: w.agent.id })).toMatchObject({ ok: false });
    expect(await call('agentIdentityReset', { agentId: w.agent.id, confirm: false })).toMatchObject({ ok: false });
    expect(await call('agentIdentityReset', { agentId: w.agent.id, confirm: true })).toMatchObject({ ok: true });
    expect(w.app.store.getInstance(w.agent.id).templateConfig.model).toBe('fake');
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
