import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Orchestrator } from '../src/core/orchestrator';
import { FakeRuntime, setup } from './helpers';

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
