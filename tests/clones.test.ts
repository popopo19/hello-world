import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cloneName, groupStatus, headOf, initClones, listGroup, pickIdleClone, setCloneCount, syncSharedSettings } from '../src/core/clones';
import { editAgent, setup, sh } from './helpers';

async function world() {
  const s = await setup();
  const cols = (s.app.store.db.prepare('PRAGMA table_info(agent_instances)').all() as { name: string }[]).map((c) => c.name);
  // Stub for a base without the clone migration; harmless once it exists.
  if (!cols.includes('clone_of')) {
    s.app.store.db.exec('ALTER TABLE agent_instances ADD COLUMN clone_of TEXT; ALTER TABLE agent_instances ADD COLUMN clone_index INTEGER NOT NULL DEFAULT 1;');
  }
  initClones({ store: s.app.store, workspaces: s.app.workspaces });
  return s;
}

describe('clones', () => {
  it('names clones after the head only when the group has more than one', () => {
    expect(cloneName({ name: 'Engineer' }, 1, 1)).toBe('Engineer');
    expect(cloneName({ name: 'Engineer' }, 3, 4)).toBe('Engineer 3');
  });

  it('grows with own worktree and branch, shares settings, and orders head first', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    const g = listGroup(s.agent.id);
    expect(g.map((a) => a.name)).toEqual(['Worker', 'Worker 2', 'Worker 3']);
    expect(new Set(g.map((a) => a.branch)).size).toBe(3);
    expect(new Set(g.map((a) => a.worktreePath)).size).toBe(3);
    for (const a of g.slice(1)) {
      expect(fs.existsSync(a.worktreePath)).toBe(true);
      expect(a.cloneOf).toBe(s.agent.id);
      expect(headOf(a.id).id).toBe(s.agent.id);
      expect(a.templateConfig).toEqual(g[0]!.templateConfig);
    }
    expect(headOf(s.agent.id).id).toBe(s.agent.id);
    s.app.store.addMemory(g[1]!.id, 'fact', 'only mine');
    expect(s.app.store.listMemory(g[2]!.id)).toEqual([]);
  });

  it('applies edits to the head or any clone to every member', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    const [h, c2, c3] = listGroup(s.agent.id);
    editAgent(s.app, h!.id, { model: 'm1', description: 'shared' });
    expect(listGroup(h!.id).map((a) => a.templateConfig.model)).toEqual(['m1', 'm1', 'm1']);
    editAgent(s.app, c3!.id, { model: 'm2' });
    expect(listGroup(h!.id).map((a) => a.templateConfig.model)).toEqual(['m2', 'm2', 'm2']);
    s.app.setOverrides(c2!.id, { modes: { network: 'allow' } as never, commands: ['ls'] });
    expect(listGroup(h!.id).map((a) => a.overrides.commands)).toEqual([['ls'], ['ls'], ['ls']]);
    s.app.store.addReadPath(c2!.id, '/tmp/x', 'folder');
    for (const a of listGroup(h!.id)) expect(s.app.store.listReadPaths(a.id).map((p) => p.path)).toEqual(['/tmp/x']);
    s.app.store.removeReadPath(c3!.id, '/tmp/x');
    for (const a of listGroup(h!.id)) expect(s.app.store.listReadPaths(a.id)).toEqual([]);
    // Explicit sync is idempotent.
    syncSharedSettings(h!.id);
    expect(listGroup(h!.id)[1]!.name).toBe('Worker 2');
  });

  it('shrinks from the highest index and keeps the rest', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 4);
    const removed: string[] = [];
    initClones({ store: s.app.store, workspaces: s.app.workspaces, onRemoved: (id) => removed.push(id) });
    const before = listGroup(s.agent.id);
    await setCloneCount(s.agent.id, 2);
    expect(listGroup(s.agent.id).map((a) => a.id)).toEqual(before.slice(0, 2).map((a) => a.id));
    expect(removed).toEqual([before[3]!.id, before[2]!.id]);
    expect(fs.existsSync(before[2]!.worktreePath)).toBe(false);
    await setCloneCount(s.agent.id, 1);
    expect(listGroup(s.agent.id)).toHaveLength(1);
  });

  it('refuses counts that are not whole numbers of 1 or more', async () => {
    const s = await world();
    for (const n of [0, -1, 1001, 1.5, NaN]) await expect(setCloneCount(s.agent.id, n)).rejects.toThrow(/whole number/);
    await setCloneCount(s.agent.id, 8);
    expect(listGroup(s.agent.id)).toHaveLength(8);
  });

  it('refuses to remove a clone that is running, changing nothing', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    const g = listGroup(s.agent.id);
    s.app.store.setInstanceStatus(g[2]!.id, 'running');
    await expect(setCloneCount(s.agent.id, 2)).rejects.toThrow(/Worker 3 is running/);
    expect(listGroup(s.agent.id)).toHaveLength(3);
  });

  it('refuses to remove a clone with unmerged commits or uncommitted changes', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    const [, c2, c3] = listGroup(s.agent.id);
    fs.writeFileSync(path.join(c3!.worktreePath, 'new.txt'), 'x');
    await expect(setCloneCount(s.agent.id, 2)).rejects.toThrow(/Worker 3 has uncommitted changes/);
    sh(c3!.worktreePath, 'add', '-A');
    sh(c3!.worktreePath, 'commit', '-qm', 'work');
    await expect(setCloneCount(s.agent.id, 2)).rejects.toThrow(/Worker 3 has 1 unmerged commit/);
    // Naming every blocker: both clones being removed.
    fs.writeFileSync(path.join(c2!.worktreePath, 'n.txt'), 'x');
    await expect(setCloneCount(s.agent.id, 1)).rejects.toThrow(/Worker 2 has uncommitted[\s\S]*Worker 3 has 1 unmerged/);
    expect(listGroup(s.agent.id)).toHaveLength(3);
    expect(fs.existsSync(c3!.worktreePath)).toBe(true);
  });

  it('picks the first idle clone and reports group status', async () => {
    const s = await world();
    await setCloneCount(s.agent.id, 3);
    const [h, c2, c3] = listGroup(s.agent.id);
    expect(pickIdleClone(h!.id)!.id).toBe(h!.id);
    expect(groupStatus(h!.id)).toEqual({ total: 3, working: 0, waiting: 0, idle: 3 });
    s.app.store.setInstanceStatus(h!.id, 'running');
    expect(pickIdleClone(h!.id)!.id).toBe(c2!.id);
    s.app.store.setInstanceStatus(c2!.id, 'waiting-for-approval');
    expect(pickIdleClone(h!.id)!.id).toBe(c3!.id);
    expect(groupStatus(h!.id)).toEqual({ total: 3, working: 1, waiting: 1, idle: 1 });
    // A running call keeps a clone busy even when its status says idle.
    const call = s.app.store.createCall({ projectId: s.project.id, callerId: c2!.id, calleeId: c3!.id, kind: 'task', message: 'm', reason: 'r', depth: 1, parentCallId: null, callerRunId: null });
    s.app.store.updateCall(call.id, { status: 'running' });
    expect(pickIdleClone(h!.id)).toBeNull();
  });
});
