import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cloneInfo, cloneOne, deleteClone } from '../src/core/clone-actions';
import { initClones, isValidCloneCount, listGroup, setCloneCount } from '../src/core/clones';
import { createHandlers } from '../src/main/handlers';
import { editAgent, setup, sh } from './helpers';

async function world() {
  const s = await setup();
  initClones({ store: s.app.store, workspaces: s.app.workspaces, isBusy: (id) => s.app.isBusy(id) });
  return s;
}
const names = (id: string) => listGroup(id).map((a) => a.name);

describe('clone one more', () => {
  it('turns a single agent into a group of 2, then adds from a clone', async () => {
    const s = await world();
    const r = await cloneOne(s.agent.id);
    expect(r.ok).toBe(true);
    expect(names(s.agent.id)).toEqual(['Worker', 'Worker 2']);
    expect(listGroup(s.agent.id)[0]!.id).toBe(s.agent.id);
    const from = (r as { cloneId: string }).cloneId;
    const r2 = await cloneOne(from);
    expect(r2.ok).toBe(true);
    expect(names(s.agent.id)).toEqual(['Worker', 'Worker 2', 'Worker 3']);
  });

  it('has no cap: cloning a group of 8 works; 0, -1, 1.5 and 1001 are refused', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 8);
    expect((await cloneOne(s.agent.id)).ok).toBe(true);
    expect(await cloneInfo(s.agent.id)).toMatchObject({ canClone: true, groupSize: 9 });
    expect(listGroup(s.agent.id)).toHaveLength(9);
    for (const n of [0, -1, 1.5, 1001, NaN]) {
      await expect(setCloneCount(s.agent.id, n)).rejects.toThrow(/whole number/);
      expect(isValidCloneCount(n)).toBe(false);
    }
    expect(isValidCloneCount(1000)).toBe(true);
    expect(listGroup(s.agent.id)).toHaveLength(9);
  });

  it('refuses a standalone agent and a guarded one', async () => {
    const s = await world();
    const solo = (await s.app.addStandalone(s.t.id, 'Solo', 'private', async () => null))!;
    expect(await cloneOne(solo.id)).toMatchObject({ ok: false });
    expect((await cloneInfo(solo.id)).standalone).toBe(true);
    expect(await cloneOne(s.agent.id, () => 'Its team is being deleted.')).toEqual({ ok: false, reason: 'Its team is being deleted.' });
    expect(listGroup(s.agent.id)).toHaveLength(1);
  });

  it('reports info for single, head and clone', async () => {
    const s = await world();
    expect(await cloneInfo(s.agent.id)).toMatchObject({ standalone: false, isGroup: false, isHead: true, canClone: true, canDeleteOne: false, groupSize: 1 });
    await setCloneCount(s.agent.id, 3);
    const [, c2] = listGroup(s.agent.id);
    expect(await cloneInfo(c2!.id)).toMatchObject({ isGroup: true, isHead: false, canDeleteOne: true, deleteOneBlockers: [], groupCloneCount: 2 });
  });
});

describe('clone handlers', () => {
  it('validate the id argument and use the orchestrator guard', async () => {
    const s = await world();
    const h = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;
    for (const m of ['cloneInfo', 'cloneAgent', 'deleteClone']) {
      expect(() => h[m](42)).toThrow();
      expect(() => h[m]('x'.repeat(201))).toThrow();
      expect(() => h[m]()).toThrow();
      expect(() => h[m]('a', 'b')).toThrow();
    }
    expect(listGroup(s.agent.id)).toHaveLength(1);
    expect(await h.cloneAgent(s.agent.id)).toMatchObject({ ok: true });
    expect(await h.cloneInfo(s.agent.id)).toMatchObject({ isGroup: true });
  });

  it('cloneGuard refuses clone and info while the project is being deleted', async () => {
    const s = await world();
    (s.app as any).deletingProjects.add(s.project.id);
    expect(await s.app.cloneAgent(s.agent.id)).toMatchObject({ ok: false, reason: expect.stringMatching(/being deleted/) });
    expect(await s.app.cloneInfo(s.agent.id)).toMatchObject({ canClone: false });
    expect(await s.app.deleteClone(s.agent.id)).toMatchObject({ ok: false });
    expect(listGroup(s.agent.id)).toHaveLength(1);
  });
});

describe('delete one clone', () => {
  it('deletes a middle clone without renumbering and keeps its branch and history', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    const [, c2, c3] = listGroup(s.agent.id);
    s.app.store.addMemory(c2!.id, 'fact', 'remember me');
    expect(await deleteClone(c2!.id)).toEqual({ ok: true });
    expect(names(s.agent.id)).toEqual(['Worker', 'Worker 3']);
    expect(listGroup(s.agent.id)[1]!.id).toBe(c3!.id);
    expect(fs.existsSync(c2!.worktreePath)).toBe(false);
    expect(sh(s.agent.worktreePath, 'branch', '--list', c2!.branch)).toContain(c2!.branch);
    expect(s.app.store.instanceName(c2!.id)).toBe('Worker 2');
    // The next clone continues after the highest number.
    await cloneOne(s.agent.id);
    expect(names(s.agent.id)).toEqual(['Worker', 'Worker 3', 'Worker 4']);
  });

  it('refuses a clone with unmerged commits or uncommitted changes, listing each', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 2);
    const [, c2] = listGroup(s.agent.id);
    fs.writeFileSync(path.join(c2!.worktreePath, 'a.txt'), 'x');
    const dirty = await deleteClone(c2!.id);
    expect(dirty).toMatchObject({ ok: false });
    expect((dirty as { reasons: string[] }).reasons.join(' ')).toMatch(/Worker 2 has uncommitted changes/);
    sh(c2!.worktreePath, 'add', '-A');
    sh(c2!.worktreePath, 'commit', '-qm', 'work');
    fs.writeFileSync(path.join(c2!.worktreePath, 'b.txt'), 'y');
    const both = (await deleteClone(c2!.id)) as { reasons: string[] };
    expect(both.reasons).toHaveLength(2);
    expect(both.reasons.join(' ')).toMatch(/1 unmerged commit/);
    expect((await cloneInfo(c2!.id)).canDeleteOne).toBe(false);
    expect((await cloneInfo(s.agent.id)).groupBlockers).toHaveLength(2);
    expect(listGroup(s.agent.id)).toHaveLength(2);
    expect(fs.existsSync(c2!.worktreePath)).toBe(true);
  });

  it('refuses a running or waiting clone', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    const [, c2, c3] = listGroup(s.agent.id);
    s.app.store.setInstanceStatus(c2!.id, 'running');
    s.app.store.setInstanceStatus(c3!.id, 'waiting-for-approval');
    expect(((await deleteClone(c2!.id)) as { reasons: string[] }).reasons[0]).toMatch(/Worker 2 is running/);
    expect(((await deleteClone(c3!.id)) as { reasons: string[] }).reasons[0]).toMatch(/Worker 3 is waiting/);
    expect(listGroup(s.agent.id)).toHaveLength(3);
  });

  it('the last remaining clone becomes a normal single agent', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 2);
    const [, c2] = listGroup(s.agent.id);
    expect(await deleteClone(c2!.id)).toEqual({ ok: true });
    expect(names(s.agent.id)).toEqual(['Worker']);
    expect(await cloneInfo(s.agent.id)).toMatchObject({ isGroup: false, canDeleteOne: false });
    expect(await deleteClone(s.agent.id)).toMatchObject({ ok: false });
  });

  it('deleting the head promotes the lowest-numbered clone, keeping the group settings', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    editAgent(s.app, s.agent.id, { model: 'shared-model' });
    s.app.setOverrides(s.agent.id, { modes: { network: 'allow' } as never, commands: ['ls'] });
    s.app.store.addReadPath(s.agent.id, '/tmp/shared', 'folder');
    const [h, c2, c3] = listGroup(s.agent.id);
    expect(await deleteClone(h!.id)).toEqual({ ok: true });
    const g = listGroup(c2!.id);
    expect(g.map((a) => a.id)).toEqual([c2!.id, c3!.id]);
    expect(g.map((a) => a.name)).toEqual(['Worker', 'Worker 3']);
    expect(g[0]!.cloneOf).toBeNull();
    expect(g[1]!.cloneOf).toBe(c2!.id);
    for (const a of g) {
      expect(a.templateConfig.model).toBe('shared-model');
      expect(a.overrides.commands).toEqual(['ls']);
      expect(s.app.store.listReadPaths(a.id).map((p) => p.path)).toEqual(['/tmp/shared']);
    }
    expect(fs.existsSync(h!.worktreePath)).toBe(false);
    // Edits through the new head still reach the clone.
    editAgent(s.app, c2!.id, { model: 'm2' });
    expect(listGroup(c2!.id).map((a) => a.templateConfig.model)).toEqual(['m2', 'm2']);
    // And the old head's work blocks as for any clone.
    expect(await deleteClone(c3!.id)).toEqual({ ok: true });
    expect(names(c2!.id)).toEqual(['Worker']);
  });

  it('the promoted head keeps the old head\'s place in the agent list', async () => {
    const s = await world();
    const other = await s.app.addAgent(s.project.id, s.t.id, 'Other');
    await setCloneCount(s.agent.id, 2);
    const [h, c2] = listGroup(s.agent.id);
    const pos = (id: string) => s.app.store.listInstances().filter((a) => a.projectId === s.project.id).findIndex((a) => a.id === id);
    const before = pos(h!.id);
    expect(await deleteClone(h!.id)).toEqual({ ok: true });
    expect(pos(c2!.id)).toBe(before);
    expect(pos(other.id)).toBeGreaterThan(before);
  });

  it('promotes first: if promotion throws, the head keeps its worktree', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 2);
    const [h] = listGroup(s.agent.id);
    s.app.store.promoteClone = () => { throw new Error('db broke'); };
    expect(await deleteClone(h!.id)).toEqual({ ok: false, reasons: ['db broke'] });
    expect(fs.existsSync(h!.worktreePath)).toBe(true);
  });

  it('refusing a group delete from the head: nothing removed if any clone has work, even with discard', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    const [, c2, c3] = listGroup(s.agent.id);
    fs.writeFileSync(path.join(c3!.worktreePath, 'w.txt'), 'precious');
    await expect(s.app.deleteAgent(s.agent.id, { discardUncommitted: true })).rejects.toThrow(/Worker 3 has uncommitted changes/);
    expect(listGroup(s.agent.id)).toHaveLength(3);
    expect(fs.existsSync(c2!.worktreePath)).toBe(true);
    expect(fs.readFileSync(path.join(c3!.worktreePath, 'w.txt'), 'utf8')).toBe('precious');
    // The head's own work also blocks.
    fs.rmSync(path.join(c3!.worktreePath, 'w.txt'));
    fs.writeFileSync(path.join(s.agent.worktreePath, 'h.txt'), 'x');
    await expect(s.app.deleteAgent(s.agent.id, { discardUncommitted: true })).rejects.toThrow(/Worker has uncommitted changes/);
    expect(listGroup(s.agent.id)).toHaveLength(3);
  });

  it('deleting a clean group from the head works; deleting a clone through deleteAgent points to Delete clone', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 2);
    const [, c2] = listGroup(s.agent.id);
    await expect(s.app.deleteAgent(c2!.id, { discardUncommitted: false })).rejects.toThrow(/Delete clone/);
    await s.app.deleteAgent(s.agent.id, { discardUncommitted: false });
    expect(listGroup(s.agent.id)).toHaveLength(0);
  });

  it('refuses a head that has unmerged work', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 2);
    fs.writeFileSync(path.join(s.agent.worktreePath, 'h.txt'), 'x');
    const r = (await deleteClone(s.agent.id)) as { reasons: string[] };
    expect(r.reasons[0]).toMatch(/Worker has uncommitted changes/);
    expect(listGroup(s.agent.id)).toHaveLength(2);
  });
});
