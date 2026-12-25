import { describe, expect, it } from 'vitest';
import { listGroup } from '../src/core/clones';
import { createHandlers } from '../src/main/handlers';
import { perms, setup, template } from './helpers';

const config = () => ({ ...template(perms({ list_agents: 'allow' }, ['ls'])), name: 'Fresh', systemPrompt: 'Only here.' });

describe('adding a new agent without a library template', () => {
  const make = async () => {
    const s = await setup();
    const h = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;
    return { ...s, h };
  };

  it('has the given settings and clones, is not in the library, and has nothing extra granted', async () => {
    const s = await make();
    const library = s.app.store.listTemplates();
    const added = await s.h.addNewAgent(s.project.id, config(), { teamId: s.agent.teamId }, 3);

    expect(added.name).toBe('Fresh');
    expect(added.teamId).toBe(s.agent.teamId);
    expect(added.templateConfig).toMatchObject(config());
    expect(added.templatePermissions).toEqual(config().permissions);
    expect(added.overrides).toEqual({ modes: {}, commands: [] });
    const group = listGroup(added.id);
    expect(group).toHaveLength(3);
    for (const a of group) expect(s.app.store.getInstance(a.id).templatePermissions).toEqual(config().permissions);
    expect(s.app.store.listTemplates()).toEqual(library);
  });

  it('refuses a name already used, clone names included, adding nothing', async () => {
    const s = await make();
    const count = () => s.app.store.listInstances().length;
    await expect(s.h.addNewAgent(s.project.id, { ...config(), name: 'Worker' })).rejects.toThrow(/Worker/);
    await s.h.addNewAgent(s.project.id, { ...config(), name: 'Fresh 2' });
    const before = count();
    await expect(s.h.addNewAgent(s.project.id, config(), undefined, 2)).rejects.toThrow(/Fresh 2/);
    expect(count()).toBe(before);
  });

  it('rejects bad input in the handler', async () => {
    const s = await make();
    const before = s.app.store.listInstances().length;
    const add = (c: unknown, where?: unknown, clones?: unknown) => s.h.addNewAgent(s.project.id, c, where, clones);
    await expect(add({ ...config(), name: '   ' })).rejects.toThrow();
    await expect(add({ ...config(), extra: 1 })).rejects.toThrow();
    await expect(add({ ...config(), permissions: { modes: { everything: 'allow' }, commands: [] } })).rejects.toThrow();
    await expect(add(config(), { teamId: 1 })).rejects.toThrow();
    for (const n of [0, 1001, 1.5, '2']) await expect(add(config(), undefined, n)).rejects.toThrow();
    expect(s.app.store.listInstances()).toHaveLength(before);
  });
});
