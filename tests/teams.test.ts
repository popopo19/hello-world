import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import { Store } from '../src/core/store';
import { Teams } from '../src/core/teams';
import { perms, setup, template, tempDir } from './helpers';

const cfgOf = (t: { id: string; version: number } & ReturnType<typeof template>) => { const { id: _i, version: _v, ...c } = t; return c; };
const member = (name: string, over: Partial<ReturnType<typeof template>> = {}) => ({ id: null, ...template(), name, ...over });

describe('teams', () => {
  it('add their agents to a project, skipping any already there', async () => {
    const { app, project } = await setup(); // the project has a Worker
    const team = app.teams.save({ id: null, name: 'Crew', members: [member('worker'), member('Worker 2'), member('Other')] });
    expect((await app.addTeam(project.id, team.id)).map((a) => a.name)).toEqual(['Worker 2', 'Other']);
    expect(app.store.listInstances().map((i) => i.name)).toEqual(['Worker', 'Worker 2', 'Other']);
    await expect(app.addTeam(project.id, team.id)).rejects.toThrow(/already has every agent/);
  });
  it('are edited and deleted without touching agents', async () => {
    const { app } = await setup();
    const team = app.teams.save({ id: null, name: 'Crew', members: [member('A')] });
    const saved = app.teams.save({ id: team.id, name: 'Squad', members: [member('B')] });
    expect(app.teams.list()).toEqual([saved]);
    expect(saved.members[0]).toMatchObject({ name: 'B', id: expect.any(String) });
    app.teams.delete(team.id);
    expect(app.teams.list()).toEqual([]);
    expect(app.store.listInstances()).toHaveLength(1);
  });
  it('refuse what makes no sense', async () => {
    const { app } = await setup();
    const save = (name: string, members: ReturnType<typeof member>[]) => () => app.teams.save({ id: null, name, members });
    save('Crew', [member('A')])();
    expect(save('crew', [member('A')])).toThrow(/already a starter pack/);
    expect(save(' ', [member('A')])).toThrow(/name/);
    expect(save('X', [])).toThrow(/at least one/);
    expect(save('X', [member('A'), member('a')])).toThrow(/different name/);
    expect(save('X', [member('A', { model: '' })])).toThrow();
    expect(save('X', [{ ...member('A'), permissions: { modes: { nope: 'allow' } as never, commands: [] } }])).toThrow();
  });
  it('can hold a brand-new member that never enters the library, with nothing granted', async () => {
    const { app } = await setup();
    const before = app.store.listTemplates().map((t) => t.name);
    const team = app.teams.save({ id: null, name: 'Crew', members: [member('Fresh', { permissions: { modes: {}, commands: [] } })] });
    expect(team.members[0]).toMatchObject({ name: 'Fresh', permissions: { modes: {}, commands: [] } });
    expect(app.store.listTemplates().map((t) => t.name)).toEqual(before);
  });
  it('keep each member\'s permissions exactly as given, and keep member ids', async () => {
    const { app } = await setup();
    const p = perms({ run_commands: 'ask', network: 'deny', write_files: 'allow' }, ['npm test']);
    const team = app.teams.save({ id: null, name: 'Crew', members: [member('A', { permissions: p }), member('B')] });
    expect(team.members[0]!.permissions).toEqual(p);
    expect(team.members[1]!.permissions).toEqual(perms());
    const again = app.teams.save({ id: team.id, name: 'Crew', members: team.members });
    expect(again.members.map((m) => m.id)).toEqual(team.members.map((m) => m.id));
  });
  it('two members can come from one template and be set up differently', async () => {
    const { app, project, t } = await setup();
    const copy = { ...template(), name: 'x' };
    const team = app.teams.save({ id: null, name: 'Crew', members: [
      { ...copy, id: null, name: 'Reader', permissions: perms({ write_files: 'deny' }) },
      { ...copy, id: null, name: 'Writer', permissions: perms({ write_files: 'allow' }), systemPrompt: 'Write.' },
    ] });
    const [a, b] = await app.addTeam(project.id, team.id);
    expect(app.store.getTemplate(a!.templateId).permissions.modes).toEqual({ write_files: 'deny' });
    expect(app.store.getTemplate(b!.templateId)).toMatchObject({ systemPrompt: 'Write.', permissions: perms({ write_files: 'allow' }) });
    expect(a!.templateId).not.toBe(b!.templateId);
    expect(app.store.getTemplate(t.id).permissions).toEqual(perms());
  });
  it('give a team-created agent its member\'s config, though the template is hidden', async () => {
    const { app, project } = await setup();
    const p = perms({ write_files: 'allow', network: 'deny' }, ['npm test']);
    const team = app.teams.save({ id: null, name: 'Crew', members: [member('Solo', { permissions: p, systemPrompt: 'Solo prompt.', description: 'd', model: 'm1', expectedDurationMs: 1234 })] });
    const [a] = await app.addTeam(project.id, team.id);
    const listed = app.store.listInstances().find((i) => i.id === a!.id)!;
    expect(app.store.listTemplates().some((t) => t.id === a!.templateId)).toBe(false);
    for (const x of [a!, listed]) {
      expect(x.templatePermissions).toEqual(p);
      expect(x.templateConfig).toMatchObject({ runtime: 'fake', systemPrompt: 'Solo prompt.', description: 'd', model: 'm1', expectedDurationMs: 1234, permissions: p });
      expect(x.templateConfig.budget).toEqual(expect.anything());
    }
  });
  it('are independent of the library: editing either never changes the other', async () => {
    const { app, project, t } = await setup();
    const team = app.teams.save({ id: null, name: 'Crew', members: [{ ...cfgOf(app.store.getTemplate(t.id)), id: null, name: 'Mine' }] });
    app.store.updateTemplate(t.id, { systemPrompt: 'Library changed.', model: 'other' });
    expect(app.teams.list()[0]!.members[0]).toMatchObject({ systemPrompt: 'Be useful.', model: 'fake' });
    const edited = app.teams.save({ id: team.id, name: 'Crew', members: [{ ...team.members[0]!, description: 'team only' }] });
    expect(app.store.getTemplate(t.id).description).toBe('');
    expect(edited.members[0]!.description).toBe('team only');
    // an agent added from the team has the member's config, not the library's current one
    const [a] = await app.addTeam(project.id, team.id);
    expect(app.store.getTemplate(a!.templateId)).toMatchObject({ name: 'Mine', systemPrompt: 'Be useful.', model: 'fake', description: 'team only' });
    // and library edits made afterwards do not reach it
    app.store.updateTemplate(t.id, { systemPrompt: 'Again.' });
    expect(app.store.getTemplate(a!.templateId).systemPrompt).toBe('Be useful.');
    expect(app.store.listTemplates().map((x) => x.id)).toEqual([t.id]); // no extra rows in the library
  });
  it('are not changed by deleting a template from the library', async () => {
    const { app, project } = await setup();
    const gone = app.store.createTemplate({ ...template(), name: 'Gone' });
    const team = app.teams.save({ id: null, name: 'Crew', members: [{ ...cfgOf(app.store.getTemplate(gone.id)), id: null }, member('B')] });
    app.deleteTemplate(gone.id);
    expect(app.teams.list()).toEqual([team]);
    expect((await app.addTeam(project.id, team.id)).map((a) => a.name)).toEqual(['Gone', 'B']);
  });
});

describe('teams: migration', () => {
  it('turns linked members into copies, with the same permissions, and drops missing templates', () => {
    const raw = new Database(path.join(tempDir(), 'old.db'));
    raw.pragma('foreign_keys = ON');
    const at = MIGRATIONS.findIndex((m) => m.includes("WHERE key = 'teams'"));
    migrate(raw, MIGRATIONS.slice(0, at));
    const cfg = (name: string, permissions: unknown) => ({ name, description: 'd', systemPrompt: 'p', runtime: 'fake', provider: 'x', model: 'm', permissions, budget: { perTaskUsd: 2 }, expectedDurationMs: 5000 });
    const p1 = { modes: { run_commands: 'ask', network: 'deny', write_files: 'allow' }, commands: ['npm test'] };
    const ins = raw.prepare('INSERT INTO template_versions VALUES (?, ?, ?, 1)');
    raw.prepare('INSERT INTO agent_templates (id, current_version) VALUES (?, ?)').run('t1', 2);
    ins.run('t1', 1, JSON.stringify(cfg('Old', { modes: {}, commands: [] })));
    ins.run('t1', 2, JSON.stringify(cfg('Template', p1)));
    raw.prepare('INSERT INTO agent_templates (id, current_version, archived) VALUES (?, 1, 1)').run('t2');
    ins.run('t2', 1, JSON.stringify(cfg('Archived', p1)));
    const teams = [
      { id: 'team1', name: 'Crew', members: [{ templateId: 't1', name: 'A' }, { templateId: 't2', name: 'B' }, { templateId: 'missing', name: 'C' }, { templateId: 't1', name: 'D' }] },
      { id: 'team2', name: 'Empty', members: [{ templateId: 'missing', name: 'E' }] },
    ];
    raw.prepare('INSERT INTO settings VALUES (?, ?)').run('teams', JSON.stringify(teams));
    migrate(raw);
    const store = new Store(raw);
    const out = new Teams(store).list();
    expect(out.map((t) => t.id)).toEqual(['team1', 'team2']);
    expect(out[0]!.members.map((m) => m.name)).toEqual(['A', 'D']);
    expect(out[0]!.members[0]).toEqual({ ...cfg('A', p1), id: expect.any(String) });
    expect(out[0]!.members[0]!.id).not.toBe(out[0]!.members[1]!.id);
    expect(out[1]!.members).toEqual([]);
    // running it again over migrated data changes nothing
    const before = raw.prepare("SELECT value FROM settings WHERE key = 'teams'").get();
    raw.exec(MIGRATIONS[at]!);
    expect(raw.prepare("SELECT value FROM settings WHERE key = 'teams'").get()).toEqual(before);
  });
  it('does nothing when there are no teams', () => {
    const raw = new Database(path.join(tempDir(), 'none.db'));
    migrate(raw);
    expect(new Store(raw).getSetting('teams')).toBeUndefined();
  });
});
