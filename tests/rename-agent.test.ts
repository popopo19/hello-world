import { describe, expect, it } from 'vitest';
import { initClones, listGroup, setCloneCount } from '../src/core/clones';
import { setup } from './helpers';

async function world() {
  const s = await setup();
  initClones({ store: s.app.store, workspaces: s.app.workspaces, isBusy: (id) => s.app.isBusy(id) });
  const rename = (id: string, name: string) => s.app.identities.save(id, { ...s.app.identities.get(id).config, name });
  return { ...s, rename };
}
const names = (id: string) => listGroup(id).map((a) => a.name);

describe('renaming an agent in the Identity tab', () => {
  it('changes the name everywhere it is read (instance, identity view, state)', async () => {
    const s = await world();
    const view = s.rename(s.agent.id, 'Writer');
    expect(view.agentName).toBe('Writer');
    expect(s.app.store.getInstance(s.agent.id).name).toBe('Writer');
    expect(s.app.store.instanceName(s.agent.id)).toBe('Writer');
    expect(s.app.store.listInstances().map((i) => i.name)).toContain('Writer');
  });

  it('renaming the head renames the clones after it; a clone keeps its number', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    s.rename(s.agent.id, 'Writer');
    expect(names(s.agent.id)).toEqual(['Writer', 'Writer 2', 'Writer 3']);
  });

  it('saving the name from a clone renames the whole group', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 2);
    const clone = listGroup(s.agent.id)[1]!;
    s.rename(clone.id, 'Writer');
    expect(names(s.agent.id)).toEqual(['Writer', 'Writer 2']);
  });

  it('refuses a name another agent in the project already has', async () => {
    const s = await world();
    const other = await s.app.addAgent(s.project.id, s.t.id, 'Editor');
    expect(() => s.rename(s.agent.id, 'Editor')).toThrow('Another agent in this project is already called Editor.');
    expect(() => s.rename(s.agent.id, 'editor')).toThrow(/already called Editor/);
    expect(s.app.store.getInstance(s.agent.id).name).toBe('Worker');
    expect(other.name).toBe('Editor');
  });

  it('refuses a name whose clone names would clash, and changes nothing', async () => {
    const s = await world();
    await s.app.addAgent(s.project.id, s.t.id, 'Writer 2');
    await setCloneCount(s.agent.id, 2);
    expect(() => s.rename(s.agent.id, 'Writer')).toThrow('Another agent in this project is already called Writer 2.');
    expect(names(s.agent.id)).toEqual(['Worker', 'Worker 2']);
    expect(s.app.identities.get(s.agent.id).config.name).toBe('Worker');
  });

  it('keeps the name when only other settings change', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 2);
    s.app.identities.save(s.agent.id, { ...s.app.identities.get(s.agent.id).config, description: 'x' });
    expect(names(s.agent.id)).toEqual(['Worker', 'Worker 2']);
  });
});
