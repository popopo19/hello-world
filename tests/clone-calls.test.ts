import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentInstance } from '../src/shared/types';
import type { CloneApi } from '../src/core/calls';
import type { RuntimeContext } from '../src/core/runtime/types';
import { FakeRuntime, makeRepo, perms, setup, withTools } from './helpers';

// A group `eng` (head, shown "eng 1/2") + `eng2` ("eng 2/2"), a caller `a`, a separate agent called "eng 2/2" (a name collision), and `far` in another team.
const talk = perms({ list_agents: 'allow', ask_agent: 'allow', assign_task: 'allow', get_task_status: 'allow' });
const isCall = (self: FakeRuntime) => self.input.includes('another agent on this project');
type Loop = (s: FakeRuntime, c: RuntimeContext) => Promise<string>;
const caller = (fn: (call: (n: string, a: object) => Promise<{ text: string; isError: boolean }>) => Promise<string>): Loop => (_s, c) => withTools(c.mcpSocket, fn);
const clone = (me: string, heard: string[]): Loop => async (self) => {
  if (isCall(self)) { heard.push(me); return `answered by ${me}`; }
  await self.stopped;
  throw new Error('killed');
};

async function world(extra: Record<string, Loop> = {}) {
  const heard: string[] = [];
  const agents: Record<string, Loop> = { eng: clone('eng', heard), eng2: clone('eng2', heard), a: clone('a', heard), twin: clone('twin', heard), far: clone('far', heard), ...extra };
  const s = await setup({ permissions: talk, loop: (c, self) => agents[path.basename(c.worktree)]!(self, c) });
  const ids: Record<string, string> = {};
  for (const name of Object.keys(agents)) ids[name] = (await s.app.addAgent(s.project.id, s.t.id, name)).id;
  s.app.store.db.prepare('UPDATE agent_instances SET clone_index = 2 WHERE id = ?').run(ids.eng2); // the mocked group's second member
  const other = await s.app.orgTeams.create({ projectId: s.project.id, parentTeamId: null, name: 'Other', repoPath: makeRepo(path.join(s.dir, 'other')) });
  await s.app.orgTeams.moveAgent(ids.far!, other.id);
  const members = () => [s.app.store.getInstance(ids.eng!), s.app.store.getInstance(ids.eng2!)];
  const api: CloneApi = {
    headOf: (id) => (id === ids.eng2 ? s.app.store.getInstance(ids.eng!) : s.app.store.getInstance(id)),
    listGroup: (id) => (id === ids.eng ? members() : [s.app.store.getInstance(id)]),
    pickIdleClone: (id) => (id === ids.eng ? members().find((m) => !s.app.isBusy(m.id)) ?? null : null),
    cloneName: (head: AgentInstance, i, n) => `${head.name} ${i}/${n}`,
  };
  s.app.clones = api;
  const me = (n: string) => s.app.store.getInstance(ids[n]!);
  const status = (n: string) => me(n).status;
  const names = (n: string) => s.app.calls.reachable(me(n)).map((i) => s.app.calls.displayName(i.id)).sort();
  return { ...s, ids, heard, me, status, names, setAgent: (n: string, fn: Loop) => { agents[n] = fn; } };
}
const busy = async (t: Awaited<ReturnType<typeof world>>, n: string) => {
  t.app.startRun(t.ids[n]!, 'go');
  await vi.waitFor(() => expect(t.status(n)).toBe('running'));
};

describe('clones are separate agents to call', () => {
  it('list_agents shows every clone with its own name and status', async () => {
    const t = await world();
    await busy(t, 'eng2');
    const list = t.app.calls.listAgents(t.project.id, t.ids.a!);
    const by = Object.fromEntries(list.map((x) => [x.name, x]));
    expect(by['eng 1/2']).toMatchObject({ status: 'idle', group: 'eng' });
    expect(by['eng 2/2']).toMatchObject({ status: 'running', group: 'eng' });
    expect(by['eng 2/2']).toBeDefined();
    expect(by.a).toBeUndefined(); // not itself
  });

  it('a clone sees its sibling, not itself, and not its own group name', async () => {
    const t = await world();
    expect(t.names('eng2')).toContain('eng 1/2');
    expect(t.names('eng2')).not.toContain('eng 2/2');
    expect(t.names('eng')).toContain('eng 2/2');
    expect(t.names('eng')).not.toContain('eng 1/2');
  });

  it('a clone is out of reach when its group is', async () => {
    const t = await world();
    expect(t.names('far')).toEqual([]); // far is in another team and sees no clone
    expect(t.names('a')).not.toContain('far');
    const list = t.app.calls.listAgents(t.project.id, t.ids.far!);
    expect(list).toEqual([]);
    // and the other way: far's clones-or-not, nothing of a team it cannot reach is callable
    t.setAgent('far', caller(async (call) => (await call('ask_agent', { name: 'eng 2/2', message: 'hi', reason: 'r' })).text));
    expect((await t.app.startRun(t.ids.far!, 'go').finished).output).toContain('no agent named');
    expect(t.heard).toEqual([]);
  });

  it('calling a clone by its own name goes to that clone, even when the other is idle', async () => {
    const t = await world();
    t.app.store.db.prepare('UPDATE agent_instances SET name = ? WHERE id = ?').run('eng 2/2', t.ids.twin); // a separate agent with the clone's name
    const asker = (name: string) => caller(async (call) => (await call('ask_agent', { name, message: 'hello?', reason: 'need to know' })).text);
    t.setAgent('a', asker('eng 1/2'));
    expect((await t.app.startRun(t.ids.a!, 'go').finished).output).toBe('answered by eng');
    t.setAgent('a', asker('eng 2/2'));
    // the name collides with the separate agent "eng 2/2": refused, not guessed
    expect((await t.app.startRun(t.ids.a!, 'go').finished).output).toContain('more than one agent');
    expect(t.heard).toEqual(['eng']);
  });

  it('an unambiguous clone name reaches that clone; a busy clone is not swapped for its sibling', async () => {
    const t = await world();
    await busy(t, 'eng2');
    t.setAgent('a', caller(async (call) => (await call('assign_task', { name: 'eng 2/2', task: 'do it', reason: 'r' })).text));
    await t.app.startRun(t.ids.a!, 'go').finished;
    await vi.waitFor(() => expect(t.app.approvals.list()).toHaveLength(1)); // eng2 is busy: the usual interrupt question, not eng
    expect(t.app.approvals.list()[0]!.summary).toContain('eng 2/2');
    expect(t.heard).toEqual([]);
  });

  it('the group name still goes to the first idle clone', async () => {
    const t = await world();
    await busy(t, 'eng');
    t.setAgent('a', caller(async (call) => (await call('ask_agent', { name: 'eng', message: 'hello?', reason: 'need to know' })).text));
    expect((await t.app.startRun(t.ids.a!, 'go').finished).output).toBe('answered by eng2');
  });

  it('Team/Name tells apart two agents with the same name', async () => {
    const t = await world();
    const team = t.app.orgTeams.list(t.project.id).find((x) => x.name === 'Other')!;
    await t.app.orgTeams.moveAgent(t.ids.a!, team.id);
    t.app.store.db.prepare('UPDATE agent_instances SET name = ? WHERE id = ?').run('eng 2/2', t.ids.far);
    t.setAgent('a', caller(async (call) => (await call('ask_agent', { name: 'Other/eng 2/2', message: 'hi', reason: 'r' })).text));
    expect((await t.app.startRun(t.ids.a!, 'go').finished).output).toBe('answered by far');
  });

  it('a clone can call its sibling by name, and its own group name is still itself', async () => {
    const t = await world();
    t.setAgent('eng', caller(async (call) => (await call('ask_agent', { name: 'eng 2/2', message: 'hi', reason: 'r' })).text));
    expect((await t.app.startRun(t.ids.eng!, 'go').finished).output).toBe('answered by eng2');
    t.setAgent('eng', caller(async (call) => (await call('ask_agent', { name: 'eng', message: 'hi', reason: 'r' })).text));
    expect((await t.app.startRun(t.ids.eng!, 'go').finished).output).toContain('cannot call yourself');
  });
});
