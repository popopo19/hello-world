import { describe, expect, it } from 'vitest';
import { initClones, listGroup } from '../src/core/clones';
import { setup } from './helpers';
import type { TemplateConfig } from '../src/shared/types';

const cfg = (name: string): TemplateConfig => ({
  name, description: 'd', systemPrompt: 'p', runtime: 'claude-code', provider: 'anthropic', model: 'sonnet',
  permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 60_000,
});
async function world() {
  const s = await setup();
  initClones({ store: s.app.store, workspaces: s.app.workspaces, isBusy: (id) => s.app.isBusy(id) });
  return s;
}
const exportOf = (members: object[]) => JSON.stringify({ format: 'hello-world-export', version: 1, kind: 'team', team: { name: 'Crew', members } });

describe('starter packs with clones', () => {
  it('adding a pack creates each agent with its clone count', async () => {
    const s = await world();
    const team = s.app.teams.save({ id: null, name: 'Crew', members: [{ ...cfg('Alpha'), id: null, clones: 3 }, { ...cfg('Beta'), id: null }] });
    expect(team.members.map((m) => m.clones)).toEqual([3, undefined]);
    const added = await s.app.addTeam(s.project.id, team.id);
    expect(added.map((a) => a.name)).toEqual(['Alpha', 'Beta']);
    expect(listGroup(added[0]!.id)).toHaveLength(3);
    expect(listGroup(added[1]!.id)).toHaveLength(1);
  });

  it('refuses bad counts on save', () => {
    return world().then((s) => {
      for (const clones of [0, -1, 1.5, 1001, '2' as unknown as number]) {
        expect(() => s.app.teams.save({ id: null, name: `T${String(clones)}`, members: [{ ...cfg('A'), id: null, clones }] })).toThrow(/whole number from 1 to 1000/);
      }
    });
  });

  it('refuses a pack whose clone names would collide', async () => {
    const s = await world();
    const save = (members: object[]) => () => s.app.teams.save({ id: null, name: 'Clash', members: members as never });
    expect(save([{ ...cfg('Alpha'), id: null, clones: 3 }, { ...cfg('Alpha 2'), id: null }])).toThrow(/"Alpha 2".*already/);
    expect(save([{ ...cfg('Alpha'), id: null, clones: 2 }, { ...cfg('Alpha 1'), id: null, clones: 2 }])).toThrow(/Alpha 1/);
    expect(save([{ ...cfg('Alpha'), id: null, clones: 2 }, { ...cfg('Beta'), id: null, clones: 2 }])).not.toThrow();
  });

  it('export includes the count and import keeps it', async () => {
    const s = await world();
    const team = s.app.teams.save({ id: null, name: 'Crew', members: [{ ...cfg('Alpha'), id: null, clones: 4 }, { ...cfg('Beta'), id: null }] });
    const json = new (await import('../src/core/transfer')).Transfer(s.app.store, s.app.teams).exportTeam(team.id).json;
    expect(JSON.parse(json).team.members.map((m: { clones: number }) => m.clones)).toEqual([4, 1]);
    const s2 = await world();
    const t2 = new (await import('../src/core/transfer')).Transfer(s2.app.store, s2.app.teams);
    const p = t2.preview(json);
    expect(p.items.map((i) => i.clones)).toEqual([4, undefined]);
    t2.commit(p.token, { action: 'import' });
    expect(s2.app.teams.list()[0]!.members.map((m) => m.clones)).toEqual([4, undefined]);
  });

  it('an old pack with no count imports as 1', async () => {
    const s = await world();
    const { Transfer } = await import('../src/core/transfer');
    const t = new Transfer(s.app.store, s.app.teams);
    const p = t.preview(exportOf([cfg('Old')]));
    t.commit(p.token, { action: 'import' });
    const saved = s.app.teams.list()[0]!.members[0]!;
    expect(saved.clones).toBeUndefined();
    const added = await s.app.addTeam(s.project.id, s.app.teams.list()[0]!.id);
    expect(listGroup(added[0]!.id)).toHaveLength(1);
  });

  it('refuses bad counts on import with a plain message', async () => {
    const s = await world();
    const { Transfer } = await import('../src/core/transfer');
    const t = new Transfer(s.app.store, s.app.teams);
    for (const clones of [0, -2, 'x', 1001, 2.5, null]) {
      expect(() => t.preview(exportOf([{ ...cfg('Bad'), clones }]))).toThrow(/number of clones for Bad must be a whole number from 1 to 1000/);
    }
  });
});
