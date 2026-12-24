import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentInstance } from '../src/shared/types';
import type { CloneApi } from '../src/core/calls';
import type { RuntimeContext } from '../src/core/runtime/types';
import { FakeRuntime, perms, setup, withTools } from './helpers';

// src/core/clones.ts (Engineer 1) is not merged yet: this stub is the same interface, with one group, `eng` (head) + `eng2`.
const talk = perms({ list_agents: 'allow', ask_agent: 'allow', assign_task: 'allow', get_task_status: 'allow' });
const isCall = (self: FakeRuntime) => self.input.includes('another agent on this project');
const asker = (name: string) => (_s: FakeRuntime, c: RuntimeContext) =>
  withTools(c.mcpSocket, async (call) => (await call('ask_agent', { name, message: 'hello?', reason: 'need to know' })).text);
/** Busy with the user's work until stopped; answers a call at once, saying who it is. */
const clone = (me: string, heard?: string[]) => async (self: FakeRuntime) => {
  if (isCall(self)) { heard?.push(me); return `answered by ${me}`; }
  await self.stopped;
  throw new Error('killed');
};

async function group(extra: Record<string, (s: FakeRuntime, c: RuntimeContext) => Promise<string>> = {}) {
  const heard: string[] = [];
  const agents = { a: asker('eng'), eng: clone('eng', heard), eng2: clone('eng2', heard), ...extra };
  const s = await setup({ permissions: talk, loop: (c, self) => agents[path.basename(c.worktree) as keyof typeof agents]!(self, c) });
  const ids: Record<string, string> = {};
  for (const name of Object.keys(agents)) ids[name] = (await s.app.addAgent(s.project.id, s.t.id, name)).id;
  s.app.store.db.prepare('UPDATE agent_instances SET clone_index = 2 WHERE id = ?').run(ids.eng2); // the mocked group's second member
  const members = () => [s.app.store.getInstance(ids.eng!), s.app.store.getInstance(ids.eng2!)];
  const api: CloneApi = {
    headOf: (id) => (id === ids.eng2 ? s.app.store.getInstance(ids.eng!) : s.app.store.getInstance(id)),
    listGroup: (id) => (id === ids.eng ? members() : [s.app.store.getInstance(id)]),
    pickIdleClone: (id) => (id === ids.eng ? members().find((m) => !s.app.isBusy(m.id)) ?? null : null),
    cloneName: (head: AgentInstance, i, n) => `${head.name} ${i}/${n}`,
  };
  s.app.clones = api;
  const calls = () => s.app.store.listCalls(s.project.id);
  const status = (n: string) => s.app.store.getInstance(ids[n]!).status;
  return { ...s, ids, heard, calls, status };
}

describe('clone routing', () => {
  it('gives a call to the first idle clone', async () => {
    const t = await group();
    t.app.startRun(t.ids.eng!, 'go'); // the head is busy
    await vi.waitFor(() => expect(t.status('eng')).toBe('running'));
    expect((await t.app.startRun(t.ids.a!, 'go').finished).output).toBe('answered by eng2');
    expect(t.heard).toEqual(['eng2']);
  });

  it('waits when every clone is busy, then runs on the first to free, in order', async () => {
    const t = await group();
    t.app.startRun(t.ids.eng!, 'go');
    t.app.startRun(t.ids.eng2!, 'go');
    await vi.waitFor(() => expect([t.status('eng'), t.status('eng2')]).toEqual(['running', 'running']));
    const asked = t.app.startRun(t.ids.a!, 'go');
    await vi.waitFor(() => expect(t.calls()).toMatchObject([{ status: 'queued' }]));
    expect(t.app.approvals.list()).toHaveLength(0); // it waits, it does not ask to interrupt
    await t.app.cancelRun(t.ids.eng2!);
    expect((await asked.finished).output).toBe('answered by eng2');
    expect(t.calls()[0]).toMatchObject({ status: 'done' });
  });

  it('does not count the waiting against the call timeout', async () => {
    const t = await group();
    t.app.settings.set({ ...t.app.settings.get(), callTimeoutMin: 1 / 60 });
    t.app.startRun(t.ids.eng!, 'go');
    t.app.startRun(t.ids.eng2!, 'go');
    await vi.waitFor(() => expect([t.status('eng'), t.status('eng2')]).toEqual(['running', 'running']));
    const asked = t.app.startRun(t.ids.a!, 'go');
    await new Promise((r) => setTimeout(r, 2500)); // longer than the 1 s timeout
    expect(t.calls()[0]).toMatchObject({ status: 'queued' });
    await t.app.cancelRun(t.ids.eng!);
    expect((await asked.finished).output).toBe('answered by eng');
  }, 15_000);

  it('serves waiting calls first in first out', async () => {
    const t = await group({ b: asker('eng') });
    t.app.startRun(t.ids.eng!, 'go');
    t.app.startRun(t.ids.eng2!, 'go');
    await vi.waitFor(() => expect([t.status('eng'), t.status('eng2')]).toEqual(['running', 'running']));
    const first = t.app.startRun(t.ids.a!, 'go');
    await vi.waitFor(() => expect(t.calls()).toHaveLength(1));
    const second = t.app.startRun(t.ids.b!, 'go');
    await vi.waitFor(() => expect(t.calls()).toHaveLength(2));
    await t.app.cancelRun(t.ids.eng!);
    await Promise.all([first.finished, second.finished]);
    expect(t.heard).toEqual(['eng', 'eng']);
    const [c1, c2] = [t.ids.a, t.ids.b].map((id) => t.calls().find((c) => c.callerId === id)!);
    // The earlier asker was served first: its run on the clone started first. (Not endedAt: that is written after an async git
    // check of the clone's work, so two back-to-back calls can finish that check in either order.)
    const runs = (t.app.store.db.prepare('SELECT id FROM runs ORDER BY rowid').all() as { id: string }[]).map((r) => r.id);
    expect(runs.indexOf(c1!.runId!)).toBeGreaterThanOrEqual(0);
    expect(runs.indexOf(c1!.runId!)).toBeLessThan(runs.indexOf(c2!.runId!));
  });

  it('sends to one clone directly by its own id, and to the group through sendToGroup', async () => {
    const t = await group();
    const direct = t.app.startRun(t.ids.eng2!, 'go');
    await vi.waitFor(() => expect(t.status('eng2')).toBe('running'));
    expect(t.status('eng')).toBe('idle');
    expect(direct.run.instanceId).toBe(t.ids.eng2);
    const viaGroup = await t.app.sendToGroup(t.ids.eng!, 'go'); // eng2 is busy, so the head takes it
    expect(viaGroup.run.instanceId).toBe(t.ids.eng);
    const waiting = t.app.sendToGroup(t.ids.eng!, 'again'); // both busy: waits
    let started = false;
    void waiting.then(() => { started = true; });
    await new Promise((r) => setTimeout(r, 200));
    expect(started).toBe(false);
    await t.app.cancelRun(t.ids.eng!);
    expect((await waiting).run.instanceId).toBe(t.ids.eng);
  });

  it('keeps the self guard: a clone calling its own group is refused', async () => {
    const t = await group({ eng2: asker('eng') });
    const run = t.app.startRun(t.ids.eng2!, 'go');
    expect((await run.finished).output).toContain('cannot call yourself');
  });

  it('names the clone in the call record', async () => {
    const t = await group();
    t.app.startRun(t.ids.eng!, 'go');
    await vi.waitFor(() => expect(t.status('eng')).toBe('running'));
    await t.app.startRun(t.ids.a!, 'go').finished;
    const tl = t.app.calls.timeline(t.project.id);
    expect(tl.calls[0]).toMatchObject({ caller: 'a', callee: 'eng 2/2' });
    expect(tl.agents.map((x) => x.name)).toContain('eng 1/2');
  });
});
