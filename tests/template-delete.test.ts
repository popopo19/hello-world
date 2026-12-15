import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { AGENT_TOOLS } from '../src/core/mcp/tools';
import { perms, setup, template } from './helpers';

const world = async () => {
  const s = await setup({ permissions: perms({ read_files: 'allow' }) });
  const handlers = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
  const cfg = () => { const { id: _i, version: _v, ...c } = s.app.store.getTemplate(s.t.id); return c; };
  const audit = (like: string) => s.app.store.db.prepare('SELECT action, outcome, detail FROM audit_log WHERE action LIKE ? ORDER BY id').all(like) as { action: string; outcome: string; detail: string }[];
  return { ...s, handlers, cfg, audit };
};

describe('deleting a library agent', () => {
  it('is never blocked by agents made from it: they are independent copies', async () => {
    const w = await world();
    w.app.deleteTemplate(w.t.id);
    expect(w.app.store.listTemplates().map((t) => t.id)).not.toContain(w.t.id);
  });

  it('never deletes or changes project agents, standalone agents or starter pack members', async () => {
    const w = await world();
    await w.app.addStandalone(w.t.id, 'Solo', 'private', async () => null);
    w.app.teams.save({ id: null, name: 'T', members: [{ ...w.cfg(), id: null as never, name: 'Member' }] });
    const team = w.app.teams.list()[0]!;
    const beforeAgents = JSON.stringify(w.app.store.listInstances());
    const beforeSolo = JSON.stringify(w.app.store.listStandalone());
    const beforeIdentity = JSON.stringify(w.app.identities.get(w.agent.id).config);

    w.app.deleteTemplate(w.t.id);

    expect(JSON.stringify(w.app.store.listInstances())).toBe(beforeAgents);
    expect(JSON.stringify(w.app.store.listStandalone())).toBe(beforeSolo);
    expect(w.app.teams.list()).toEqual([team]);
    expect(JSON.stringify(w.app.identities.get(w.agent.id).config)).toBe(beforeIdentity);
    // The starter pack can still be added to a project.
    expect((await w.app.addTeam(w.project.id, team.id)).map((a) => a.name)).toEqual(['Member']);
  });

  it('is audit-logged, naming the agent', async () => {
    const w = await world();
    w.app.deleteTemplate(w.t.id);
    const rows = w.audit('delete library agent%');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'delete library agent: Worker', outcome: 'allowed' });
    expect(rows[0]!.detail).toMatch(/By the user\. Agents already added/);
  });

  it('deleting twice is refused and leaves one audit entry', async () => {
    const w = await world();
    w.app.deleteTemplate(w.t.id);
    expect(() => w.app.deleteTemplate(w.t.id)).toThrow(/no longer in the library/);
    expect(w.audit('delete library agent%')).toHaveLength(1);
  });

  it('default (seeded) agents are ordinary library agents: a deleted one is not re-created', async () => {
    const { seedTemplates } = await import('../src/main/seed');
    const w = await world();
    const first = w.app.store.listTemplates().length;
    w.app.store.archiveTemplate(w.t.id);
    seedTemplates(w.app.store); // the library has had agents, so nothing is seeded
    expect(w.app.store.listTemplates().length).toBe(first - 1);
  });
});

describe('deleting a team', () => {
  it('leaves library agents and project agents alone, and is audit-logged', async () => {
    const w = await world();
    w.app.teams.save({ id: null, name: 'Crew', members: [{ ...w.cfg(), id: null as never, name: 'Member' }] });
    const team = w.app.teams.list()[0]!;
    const added = await w.app.addTeam(w.project.id, team.id);
    const before = JSON.stringify(w.app.store.listInstances());
    const templates = JSON.stringify(w.app.store.listTemplates());

    w.app.teams.delete(team.id);

    expect(w.app.teams.list()).toEqual([]);
    expect(JSON.stringify(w.app.store.listInstances())).toBe(before);
    expect(JSON.stringify(w.app.store.listTemplates())).toBe(templates);
    expect(w.app.store.getInstance(added[0]!.id).name).toBe('Member');
    const rows = w.audit('delete starter pack%');
    expect(rows).toEqual([expect.objectContaining({ action: 'delete starter pack: Crew', outcome: 'allowed' })]);
    w.app.teams.delete(team.id); // already gone: nothing more is logged
    expect(w.audit('delete starter pack%')).toHaveLength(1);
  });
});

describe('window-only', () => {
  it('has no agent tool or MCP path to delete a template or team', () => {
    expect(AGENT_TOOLS.filter((t) => /template|team|library/i.test(t))).toEqual([]);
    const dir = path.resolve('src/core/mcp');
    for (const f of fs.readdirSync(dir).filter((n) => /\.(ts|mjs)$/.test(n))) {
      expect(fs.readFileSync(path.join(dir, f), 'utf8'), f).not.toMatch(/deleteTemplate|archiveTemplate|teams\.(delete|save)/);
    }
  });

  it('deleteTemplate takes exactly one string id, and templateUsage no longer exists', async () => {
    const w = await world();
    const h = w.handlers as unknown as Record<string, (...a: unknown[]) => unknown>;
    expect(h.templateUsage).toBeUndefined();
    expect(() => h.deleteTemplate!(undefined)).toThrow();
    expect(() => h.deleteTemplate!({ id: w.t.id })).toThrow();
    void template;
  });
});
