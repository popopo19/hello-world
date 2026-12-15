import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/core/db';
import { Store } from '../src/core/store';
import { Teams } from '../src/core/teams';
import { Transfer, MAX_IMPORT_BYTES, readLimited } from '../src/core/transfer';
import type { TemplateConfig } from '../src/shared/types';

const cfg = (name: string, extra: Partial<TemplateConfig> = {}): TemplateConfig => ({
  name, description: 'd', systemPrompt: 'be careful', runtime: 'claude-code', provider: 'anthropic', model: 'sonnet',
  permissions: { modes: { read_files: 'allow', network: 'deny' }, commands: ['npm test'] }, budget: { perTaskUsd: 2 }, expectedDurationMs: 60_000, ...extra,
});
function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  const store = new Store(db);
  const teams = new Teams(store);
  return { store, teams, t: new Transfer(store, teams) };
}
const file = (o: object) => JSON.stringify({ format: 'hello-world-export', version: 1, ...o });
const agentFile = (a: object) => file({ kind: 'agent', agent: a });

describe('export', () => {
  it('writes only the allow-listed fields, pretty-printed', () => {
    const { store, t } = setup();
    const a = store.createTemplate(cfg('Alpha'));
    const out = t.exportAgent(a.id).json;
    expect(out).toContain('\n  ');
    const j = JSON.parse(out);
    expect(Object.keys(j).sort()).toEqual(['agent', 'format', 'kind', 'version']);
    expect(Object.keys(j.agent).sort()).toEqual(['budget', 'description', 'expectedDurationMs', 'model', 'name', 'permissions', 'provider', 'runtime', 'systemPrompt']);
    expect(out).not.toContain(a.id);
  });
  it('refuses unknown ids', () => {
    const { t } = setup();
    expect(() => t.exportAgent('nope')).toThrow();
    expect(() => t.exportTeam('nope')).toThrow();
  });
  it('audits counts only', () => {
    const { store, t } = setup();
    const a = store.createTemplate(cfg('Alpha', { systemPrompt: 'SECRET-TEXT' }));
    t.exportAgent(a.id);
    const row = store.db.prepare('SELECT action, detail FROM audit_log').get() as { action: string; detail: string };
    expect(row.action).toContain('export');
    expect(JSON.stringify(row)).not.toContain('SECRET-TEXT');
  });
});

describe('round trip', () => {
  it('agent: export then import gives an equal new agent', () => {
    const a = setup();
    const src = a.store.createTemplate(cfg('Alpha'));
    const json = a.t.exportAgent(src.id).json;
    const b = setup();
    const p = b.t.preview(json);
    expect(p).toMatchObject({ kind: 'agent', name: 'Alpha', clash: false });
    expect(p.items[0]!.systemPromptLength).toBe('be careful'.length);
    expect(b.store.listTemplates()).toHaveLength(0); // preview saves nothing
    b.t.commit(p.token, { action: 'import' });
    const { id: _i, version: _v, ...got } = b.store.listTemplates()[0]!;
    expect(got).toEqual(cfg('Alpha'));
  });
  it('team: members come back as independent copies, no library agents made', () => {
    const a = setup();
    const team = a.teams.save({ id: null, name: 'Crew', members: [{ ...cfg('One'), id: null }, { ...cfg('Two', { permissions: { modes: {}, commands: [] } }), id: null }] });
    const json = a.t.exportTeam(team.id).json;
    const b = setup();
    const r = b.t.commit(b.t.preview(json).token, { action: 'import' });
    expect(r).toMatchObject({ agents: 2, teams: 1 });
    const [got] = b.teams.list();
    expect(got!.name).toBe('Crew');
    expect(got!.members.map(({ id: _id, ...m }) => m)).toEqual(team.members.map(({ id: _id, ...m }) => m));
    expect(got!.members[0]!.id).not.toBe(team.members[0]!.id);
    expect(b.store.listTemplates()).toHaveLength(0);
  });
  it('keeps reach through export and import; old data without reach still imports', () => {
    const a = setup();
    const src = a.store.createTemplate(cfg('Reachy', { permissions: { modes: {}, commands: [], reach: 'org' } }));
    const json = a.t.exportAgent(src.id).json;
    expect(JSON.parse(json).agent.permissions.reach).toBe('org');
    const b = setup();
    b.t.commit(b.t.preview(json).token, { action: 'import' });
    expect(b.store.listTemplates()[0]!.permissions.reach).toBe('org');
    const old = setup();
    old.t.commit(old.t.preview(agentFile(cfg('Old'))).token, { action: 'import' });
    expect(old.store.listTemplates()[0]!.permissions.reach).toBeUndefined();
    expect(() => old.t.preview(agentFile(cfg('Bad', { permissions: { modes: {}, commands: [], reach: 'everyone' as never } })))).toThrow();
  });
  it('missing permissions stay ungranted', () => {
    const { store, t } = setup();
    const c: Record<string, unknown> = { ...cfg('Bare'), permissions: { modes: {}, commands: [] } };
    t.commit(t.preview(agentFile(c)).token, { action: 'import' });
    expect(store.listTemplates()[0]!.permissions).toEqual({ modes: {}, commands: [] });
  });
});

describe('import is untrusted', () => {
  const reject = (raw: string) => { const { t } = setup(); expect(() => t.preview(raw)).toThrow(/hello-world export|too large/); };
  it('rejects bad JSON, format, version and kind', () => {
    reject('not json');
    reject(JSON.stringify({ format: 'other', version: 1, kind: 'agent', agent: cfg('A') }));
    reject(JSON.stringify({ format: 'hello-world-export', version: 2, kind: 'agent', agent: cfg('A') }));
    reject(file({ kind: 'nope', agent: cfg('A') }));
    reject('[]');
  });
  it('rejects unknown keys anywhere, including secret-looking ones', () => {
    reject(file({ kind: 'agent', agent: cfg('A'), apiKey: 'sk-123' }));
    reject(agentFile({ ...cfg('A'), apiKey: 'sk-123' }));
    reject(agentFile({ ...cfg('A'), id: 'x' }));
    reject(agentFile({ ...cfg('A'), permissions: { modes: {}, commands: [], extraReadPaths: ['/home'] } }));
    reject(agentFile({ ...cfg('A'), budget: { perTaskUsd: 1, secret: 1 } }));
    reject(file({ kind: 'team', team: { name: 'T', members: [cfg('A')], path: '/x' } }));
  });
  it('rejects unknown permissions and bad values', () => {
    reject(agentFile({ ...cfg('A'), permissions: { modes: { read_secrets: 'allow' }, commands: [] } }));
    reject(agentFile({ ...cfg('A'), permissions: { modes: { read_files: 'yes' }, commands: [] } }));
    reject(agentFile({ ...cfg('A'), name: '   ' }));
    reject(agentFile({ ...cfg('A'), budget: { perTaskUsd: -1 } }));
  });
  it('rejects oversized strings, too many members, duplicate member names, empty team', () => {
    reject(agentFile({ ...cfg('A'), name: 'x'.repeat(201) }));
    reject(agentFile({ ...cfg('A'), systemPrompt: 'x'.repeat(100_001) }));
    reject(file({ kind: 'team', team: { name: 'T', members: Array.from({ length: 21 }, (_, i) => cfg(`A${i}`)) } }));
    reject(file({ kind: 'team', team: { name: 'T', members: [cfg('A'), cfg('a')] } }));
    reject(file({ kind: 'team', team: { name: 'T', members: [] } }));
    reject('x'.repeat(MAX_IMPORT_BYTES + 1));
  });
  it('accepts exactly 20 members', () => {
    const { t } = setup();
    expect(t.preview(file({ kind: 'team', team: { name: 'T', members: Array.from({ length: 20 }, (_, i) => cfg(`A${i}`)) } })).items).toHaveLength(20);
  });
  it('drops old removed permissions like a normal save', () => {
    const { t, store } = setup();
    t.commit(t.preview(agentFile({ ...cfg('A'), permissions: { modes: { read_board: 'allow', merge: 'ask' }, commands: [] } })).token, { action: 'import' });
    expect(store.listTemplates()[0]!.permissions.modes).toEqual({ merge: 'ask' });
  });
  it('readLimited refuses large files and links', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-'));
    const big = path.join(dir, 'big.json');
    fs.writeFileSync(big, 'x'.repeat(MAX_IMPORT_BYTES + 1));
    expect(() => readLimited(big)).toThrow(/too large/);
    const ok = path.join(dir, 'ok.json');
    fs.writeFileSync(ok, '{}');
    expect(readLimited(ok)).toBe('{}');
    fs.symlinkSync(ok, path.join(dir, 'l.json'));
    expect(() => readLimited(path.join(dir, 'l.json'))).toThrow();
  });
});

describe('name clashes and tokens', () => {
  it('flags a clash, suggests "<name> imported", never overwrites', () => {
    const { store, teams, t } = setup();
    store.createTemplate(cfg('Alpha', { description: 'mine' }));
    store.createTemplate(cfg('Alpha imported'));
    const p = t.preview(agentFile(cfg('Alpha')));
    expect(p.clash).toBe(true);
    expect(p.suggestedName).toBe('Alpha imported 2');
    expect(() => t.commit(p.token, { action: 'import' })).toThrow(/already an agent/);
    expect(() => t.commit(p.token, { action: 'import', name: 'ALPHA' })).toThrow(/already/);
    t.commit(p.token, { action: 'import', name: p.suggestedName });
    expect(store.listTemplates().map((x) => x.name).sort()).toEqual(['Alpha', 'Alpha imported', 'Alpha imported 2']);
    expect(store.listTemplates().find((x) => x.name === 'Alpha')!.description).toBe('mine');
    teams.save({ id: null, name: 'Crew', members: [{ ...cfg('One'), id: null }] });
    const tp = t.preview(file({ kind: 'team', team: { name: 'Crew', members: [cfg('X')] } }));
    expect(tp.clash).toBe(true);
    expect(() => t.commit(tp.token, { action: 'import' })).toThrow(/already a starter pack/);
    expect(teams.list()).toHaveLength(1);
  });
  it('skip creates nothing; a token works once and unknown tokens fail', () => {
    const { store, t } = setup();
    const p = t.preview(agentFile(cfg('A')));
    expect(t.commit(p.token, { action: 'skip' }).skipped).toBe(true);
    expect(store.listTemplates()).toHaveLength(0);
    expect(() => t.commit(p.token, { action: 'import' })).toThrow(/expired/);
    expect(() => t.commit('forged', { action: 'import' })).toThrow(/expired/);
    const q = t.preview(agentFile(cfg('B')));
    t.commit(q.token, { action: 'import' });
    expect(() => t.commit(q.token, { action: 'import' })).toThrow();
    expect(store.listTemplates()).toHaveLength(1);
  });
  it('keeps at most 5 previews', () => {
    const { t } = setup();
    const first = t.preview(agentFile(cfg('A0')));
    for (let i = 1; i <= 5; i++) t.preview(agentFile(cfg(`A${i}`)));
    expect(() => t.commit(first.token, { action: 'import' })).toThrow(/expired/);
  });
});
