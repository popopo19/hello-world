import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { Orchestrator } from '../src/core/orchestrator';
import { FakeRuntime, makeRepo, setup } from './helpers';

describe('clone wiring', () => {
  it('addAgent with clones=3 makes a group of 3', async () => {
    const s = await setup();
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', undefined, 3);
    const group = s.app.clones.listGroup(head.id);
    expect(group.map((a) => a.cloneIndex)).toEqual([1, 2, 3]);
    expect(group.slice(1).every((a) => a.cloneOf === head.id)).toBe(true);
    // the window's list carries cloneOf and cloneIndex
    expect(s.app.store.listInstances().filter((i) => i.cloneOf === head.id)).toHaveLength(2);
  });

  it('mergeCloneGroup handler rejects confirm:false, missing confirm and extra keys', async () => {
    const s = await setup();
    const h = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;
    await expect(h.mergeCloneGroup({ headId: 'x', confirm: false })).rejects.toThrow();
    await expect(h.mergeCloneGroup({ headId: 'x' })).rejects.toThrow();
    await expect(h.mergeCloneGroup({ headId: 'x', confirm: true, extra: 1 })).rejects.toThrow();
    await expect(h.mergeCloneGroup({ headId: 'x', confirm: true })).rejects.toThrow(/changed/); // valid shape reaches the core
  });

  it('sendToGroup picks the first idle clone', async () => {
    const s = await setup();
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', undefined, 2);
    const [, second] = s.app.clones.listGroup(head.id);
    const first = await s.app.sendToGroup(head.id, 'go');
    expect(first.run.instanceId).toBe(head.id);
    const next = await s.app.sendToGroup(head.id, 'go');
    expect(next.run.instanceId).toBe(second!.id);
    await s.app.cancelRun(head.id);
    await s.app.cancelRun(second!.id);
  });

  it('a file attached to the head goes with the message to a non-head clone', async () => {
    const s = await setup();
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', undefined, 2);
    const [, second] = s.app.clones.listGroup(head.id);
    const file = path.join(s.dir, 'note.txt');
    fs.writeFileSync(file, 'hi');
    const staged = s.app.attachments.addPaths(head.id, [file]);
    expect(staged.errors).toEqual([]);
    await s.app.sendToGroup(head.id, 'busy'); // the head is now busy
    const next = await s.app.sendToGroup(head.id, 'read it', undefined, staged.staged.map((f) => f.id));
    expect(next.run.instanceId).toBe(second!.id);
    await s.app.cancelRun(head.id);
    await s.app.cancelRun(second!.id);
  });

  it('deleting a head deletes its clones; a single clone cannot be deleted', async () => {
    const s = await setup();
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', undefined, 3);
    const [, c2, c3] = s.app.clones.listGroup(head.id);
    await expect(s.app.deleteAgent(c2!.id, { discardUncommitted: false })).rejects.toThrow(/shrink the group/);
    await s.app.deleteAgent(head.id, { discardUncommitted: false });
    const left = s.app.store.listInstances().map((i) => i.id);
    expect(left).not.toContain(head.id);
    expect(left).not.toContain(c2!.id);
    expect(left).not.toContain(c3!.id);
  });

  it('deleting a head is refused, removing nothing, while a clone runs', async () => {
    const s = await setup();
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', undefined, 2);
    const [, second] = s.app.clones.listGroup(head.id);
    await s.app.startRun(second!.id, 'go');
    await expect(s.app.deleteAgent(head.id, { discardUncommitted: true })).rejects.toThrow(/running/);
    expect(s.app.clones.listGroup(head.id)).toHaveLength(2);
    await s.app.cancelRun(second!.id);
  });

  it('moving a head moves every member; a clone alone cannot move', async () => {
    const s = await setup();
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', undefined, 2);
    const [, second] = s.app.clones.listGroup(head.id);
    const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Second', repoPath: makeRepo(path.join(s.dir, 'second')) });
    await expect(s.app.moveAgentToTeam({ instanceId: second!.id, teamId: team.id })).rejects.toThrow(/clone/);
    await s.app.moveAgentToTeam({ instanceId: head.id, teamId: team.id });
    for (const a of s.app.clones.listGroup(head.id)) expect(a.teamId).toBe(team.id);
    expect(s.app.clones.listGroup(head.id)).toHaveLength(2);
  });

  it('deleting a team removes its groups whole', async () => {
    const s = await setup();
    const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Second', repoPath: makeRepo(path.join(s.dir, 'second')) });
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', { teamId: team.id }, 3);
    const ids = s.app.clones.listGroup(head.id).map((a) => a.id);
    expect(ids).toHaveLength(3);
    await s.app.deleteOrgTeam({ id: team.id, confirm: true });
    const left = s.app.store.listInstances().map((i) => i.id);
    for (const id of ids) expect(left).not.toContain(id);
  });

  it('merges Engineer 1..3 into one group at start', async () => {
    const s = await setup();
    for (const n of [1, 2, 3]) await s.app.addAgent(s.project.id, s.t.id, `Engineer ${n}`);
    await s.app.shutdown();
    const again = new Orchestrator({
      dataDir: path.join(s.dir, 'data'),
      defaultAgent: { runtime: 'fake', provider: 'anthropic', model: 'fake' },
      runtimes: { fake: () => new FakeRuntime(async () => 'ok') },
    });
    try {
      const report = again.cloneMergeReport();
      expect(report.merges).toHaveLength(1);
      const head = again.store.listInstances().find((i) => i.name === 'Engineer')!;
      expect(again.clones.listGroup(head.id).map((a) => a.cloneIndex)).toEqual([1, 2, 3]);
    } finally { await again.shutdown(); }
  });
});
