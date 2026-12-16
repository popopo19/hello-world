import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeContext } from '../src/core/runtime/types';
import { REPORT_PREFIX, type ApprovalDecision } from '../src/shared/types';
import { FakeRuntime, perms, setup, sh, withTools } from './helpers';

const talk = perms({ list_agents: 'allow', ask_agent: 'allow', assign_task: 'allow', get_task_status: 'allow' });

/** A project where each agent behaves as the test says, by name. */
async function team(agents: Record<string, (self: FakeRuntime, c: RuntimeContext) => Promise<string>>, permissions = talk) {
  const s = await setup({
    permissions,
    loop: (c, self) => agents[path.basename(c.worktree)]!(self, c),
  });
  const ids: Record<string, string> = {};
  for (const name of Object.keys(agents)) ids[name] = (await s.app.addAgent(s.project.id, s.t.id, name)).id;
  const pending = () => s.app.approvals.list();
  const answer = (d: ApprovalDecision) => s.app.approvals.resolve(pending()[0]!.id, d);
  const asks = (n = 1) => vi.waitFor(() => expect(pending()).toHaveLength(n));
  const calls = () => s.app.store.listCalls(s.project.id);
  const start = (name: string, input = 'go') => s.app.startRun(ids[name]!, input);
  const status = (name: string) => s.app.store.getInstance(ids[name]!).status;
  return { ...s, ids, pending, answer, asks, calls, start, status };
}
/** What an agent does when it calls another, through the real tools. */
const ask = (name: string, message = 'hello?') => (_self: FakeRuntime, c: RuntimeContext) =>
  withTools(c.mcpSocket, async (call) => (await call('ask_agent', { name, message, reason: 'need to know' })).text);
/** Gives out a task, then does something else when told how it went. */
const assign = (name: string, then: (self: FakeRuntime, c: RuntimeContext) => Promise<string>, task = 'build it') => (self: FakeRuntime, c: RuntimeContext) =>
  self.input.includes(REPORT_PREFIX) ? then(self, c) : withTools(c.mcpSocket, async (call) => (await call('assign_task', { name, task, reason: 'r' })).text);
/** Busy until stopped; a stopped process does not succeed. */
const busy = async (self: FakeRuntime) => { await self.stopped; throw new Error('killed'); };
const isCall = (self: FakeRuntime) => self.input.includes('another agent on this project');

describe('asking another agent', () => {
  it('delivers the question and returns the reply', async () => {
    let heard = '';
    const t = await team({ a: ask('b', 'what is up?'), b: async (self) => { heard = self.input; return 'all good'; } });
    expect((await t.start('a').finished).output).toBe('all good');
    expect(heard).toContain('what is up?');
    expect(heard).toContain('from a');
    expect(t.calls()).toMatchObject([{ status: 'done', reply: 'all good', reason: 'need to know', depth: 1, kind: 'ask' }]);
  });
  it('tells the caller which branch has the work', async () => {
    const t = await team({ a: ask('b'), b: async (_s, c) => { fs.writeFileSync(path.join(c.worktree, 'x'), ''); return 'done'; } });
    expect((await t.start('a').finished).output).toContain("b's branch agents/demo/b has uncommitted changes");
  });
  it('passes on a failure', async () => {
    const t = await team({ a: ask('b'), b: async () => { throw new Error('boom'); } });
    expect((await t.start('a').finished).output).toContain('b failed: boom');
    expect(t.calls()[0]).toMatchObject({ status: 'failed' });
  });
  it('needs permission like anything else', async () => {
    const t = await team({ a: ask('b'), b: async () => 'hi' }, perms());
    const { finished } = t.start('a');
    await t.asks();
    expect(t.pending()[0]).toMatchObject({ kind: 'permission', payload: { missing: ['ask_agent'] } });
    t.answer({ approved: false });
    expect((await finished).output).toContain('Denied');
    expect(t.calls()).toHaveLength(0);
  });
  it('hides the tool when turned off', async () => {
    const t = await team({ a: ask('b'), b: async () => 'hi' }, perms({ ask_agent: 'deny' }));
    expect((await t.start('a').finished).output).toMatch(/not found/i);
  });
  it('stops the work when the caller is stopped', async () => {
    const t = await team({ a: ask('b'), b: busy });
    t.start('a');
    await vi.waitFor(() => expect(t.status('b')).toBe('running'));
    await t.app.cancelRun(t.ids.a!);
    await vi.waitFor(() => expect(t.status('b')).toBe('idle'));
  });
});

describe('guards', () => {
  it('refuses unknown agents and itself', async () => {
    const t = await team({ a: ask('nobody'), b: ask('b') });
    expect((await t.start('a').finished).output).toContain('no agent named');
    expect((await t.start('b').finished).output).toContain('cannot call yourself');
  });
  it('refuses a loop: A asks B asks A', async () => {
    const t = await team({ a: ask('b'), b: ask('a') });
    expect((await t.start('a').finished).output).toContain('would loop');
    expect(t.calls().find((c) => c.depth === 2)).toMatchObject({ status: 'failed', error: expect.stringContaining('loop') });
  });
  it('refuses a longer loop: A asks B asks C asks A', async () => {
    const t = await team({ a: ask('b'), b: ask('c'), c: ask('a') });
    expect((await t.start('a').finished).output).toContain('would loop');
  });
  it('refuses calls that are too deep', async () => {
    const t = await team({ a: ask('b'), b: ask('c'), c: ask('d'), d: async () => 'bottom' });
    t.app.settings.set({ ...t.app.settings.get(), maxCallDepth: 2 });
    expect((await t.start('a').finished).output).toContain('only be 2 deep');
  });
  it('refuses to wait on an agent that is waiting on you', async () => {
    const t = await team({ a: ask('b'), b: async (self) => (isCall(self) ? 'hi' : busy(self)) });
    t.start('b');
    t.start('a');
    await t.asks(); // a is now waiting for b
    const [bRun] = t.app.store.listRuns(t.ids.b!);
    await expect(t.app.calls.ask(bRun!.id, 'a', 'x', 'y', new AbortController().signal)).rejects.toThrow(/deadlock/);
  });
  it('times out, stops the other agent, and does not count time waiting on the user', async () => {
    const t = await team({ a: ask('b'), b: busy });
    t.app.settings.set({ ...t.app.settings.get(), callTimeoutMin: 1 / 60 });
    const started = Date.now();
    expect((await t.start('a').finished).output).toContain('Timed out');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(t.status('b')).toBe('idle');

    t.start('b');
    const second = t.start('a');
    await t.asks();
    await new Promise((r) => setTimeout(r, 2500));
    expect(t.pending()).toHaveLength(1); // still patiently asking
    t.answer({ approved: false });
    expect((await second.finished).output).toContain('declined');
  }, 15_000);
});

describe('a busy agent', () => {
  const working = { a: ask('b'), b: async (self: FakeRuntime) => (isCall(self) ? 'the answer' : busy(self)) };

  it('is not disturbed until the user says so', async () => {
    const t = await team(working);
    t.start('b');
    const { finished } = t.start('a');
    await t.asks();
    expect(t.pending()[0]).toMatchObject({ kind: 'interrupt', reason: 'need to know', summary: 'a wants to interrupt b', payload: { message: 'hello?' } });
    expect(t.status('a')).toBe('waiting-for-approval');
    expect(t.app.store.listRuns(t.ids.b!)).toHaveLength(1);
    t.answer({ approved: false, message: 'Later.' });
    expect((await finished).output).toContain('Later.');
    expect(t.status('b')).toBe('running');
  });
  it('can be interrupted: it answers, then carries on with its own run', async () => {
    let resumed = '';
    const t = await team({
      a: ask('b'),
      b: async (self) => {
        if (isCall(self)) return 'the answer';
        if (self.input.includes('interrupted')) { resumed = self.input; return 'finished my own work'; }
        return busy(self);
      },
    });
    const own = t.start('b');
    const { finished } = t.start('a');
    await t.asks();
    t.answer({ approved: true, scope: 'once' });
    expect((await finished).output).toBe('the answer');
    expect(await own.finished).toMatchObject({ status: 'succeeded', output: 'finished my own work' });
    expect(resumed).toContain('Carry on');
    expect(t.status('b')).toBe('idle');
  });
  it('can be queued for, and gets the question when free', async () => {
    let finish!: () => void;
    const work = new Promise<void>((r) => (finish = r));
    const t = await team({ a: ask('b'), b: async (self) => { if (isCall(self)) return 'the answer'; await work; return 'own work'; } });
    const own = t.start('b');
    const { finished } = t.start('a');
    await t.asks();
    t.answer({ approved: true, scope: 'queue' });
    await vi.waitFor(() => expect(t.calls()[0]!.status).toBe('queued'));
    expect(t.app.store.listApprovals('queued')).toHaveLength(1);
    finish();
    expect((await own.finished).output).toBe('own work');
    expect((await finished).output).toBe('the answer');
  });
  it('becoming free delivers the question without the user', async () => {
    let finish!: () => void;
    const work = new Promise<void>((r) => (finish = r));
    const t = await team({ a: ask('b'), b: async (self) => { if (!isCall(self)) await work; return 'the answer'; } });
    t.start('b');
    const { finished } = t.start('a');
    await t.asks();
    finish();
    expect((await finished).output).toBe('the answer');
    expect(t.pending()).toHaveLength(0);
  });
  it('stopping the interrupted agent stops both of its runs', async () => {
    const t = await team({ a: ask('b'), b: busy });
    const own = t.start('b');
    const { finished } = t.start('a');
    await t.asks();
    t.answer({ approved: true, scope: 'once' });
    await vi.waitFor(() => expect(t.app.store.listRuns(t.ids.b!)).toHaveLength(2));
    await t.app.cancelRun(t.ids.b!);
    expect((await own.finished).status).toBe('cancelled');
    expect((await finished).output).toContain('was stopped');
    expect(t.status('b')).toBe('idle');
  });
  it('answers several interruptions in order', async () => {
    const t = await team({ a: ask('b'), c: ask('b'), b: async (self) => (isCall(self) ? 'yes' : self.input.includes('interrupted') ? 'own' : busy(self)) });
    const own = t.start('b');
    const one = t.start('a'), two = t.start('c');
    await t.asks(2);
    t.answer({ approved: true, scope: 'once' });
    t.answer({ approved: true, scope: 'once' });
    expect((await one.finished).output).toBe('yes');
    expect((await two.finished).output).toBe('yes');
    expect((await own.finished).output).toBe('own');
  });
});

describe('background tasks', () => {
  it('run on after the caller finishes, and report status', async () => {
    let finish!: () => void;
    const work = new Promise<void>((r) => (finish = r));
    const t = await team({
      a: assign('b', async () => 'thanks'),
      b: async () => { await work; return 'built'; },
    });
    const id = (await t.start('a').finished).output!.match(/Task id: (\S+)/)![1]!;
    await vi.waitFor(() => expect(t.app.calls.taskStatus(t.ids.a!, id).status).toBe('running'));
    expect(() => t.app.calls.taskStatus(t.ids.b!, id)).toThrow();
    finish();
    await vi.waitFor(() => expect(t.app.calls.taskStatus(t.ids.a!, id)).toMatchObject({ status: 'done', reply: 'built' }));
  });
});

describe('too much talking', () => {
  async function chatty() {
    const t = await team({ a: ask('b'), b: async () => 'ok' });
    t.app.settings.set({ ...t.app.settings.get(), commMaxMessages: 2 });
    await t.start('a').finished;
    await t.start('a').finished;
    const third = t.start('a');
    await t.asks();
    expect(t.pending()[0]).toMatchObject({ kind: 'communication', payload: { messages: 3 } });
    return { ...t, third };
  }
  it('asks, and stop ends the conversation', async () => {
    const t = await chatty();
    t.answer({ approved: false });
    expect((await t.third.finished).output).toContain('stopped this conversation');
  });
  it('continue starts the count again', async () => {
    const t = await chatty();
    t.answer({ approved: true, scope: 'once' });
    await t.asks(1); // now b, which has also had three
    t.answer({ approved: true, scope: 'once' });
    expect((await t.third.finished).output).toBe('ok');
    expect((await t.start('a').finished).output).toBe('ok');
  });
  it('raising the limit lasts', async () => {
    const t = await chatty();
    t.answer({ approved: true, scope: 'always' });
    await t.asks(1);
    t.answer({ approved: true, scope: 'always' });
    await t.third.finished;
    expect(t.app.store.getSetting(`commLimit:${t.ids.a}`)).toBe(2);
  });
});

describe('merging', () => {
  const merger = perms({ merge: 'allow' });
  const merge = (args: object) => (_s: FakeRuntime, c: RuntimeContext) => withTools(c.mcpSocket, async (call) => (await call('merge_branch', { reason: 'ready', ...args })).text);
  const commit = async (t: Awaited<ReturnType<typeof team>>, name: string, file: string, text: string) => {
    const agent = t.app.store.getInstance(t.ids[name]!);
    fs.writeFileSync(path.join(agent.worktreePath, file), text);
    await t.app.commitAsUser(agent.id, 'change');
  };
  it('by an agent asks unless granted', async () => {
    const t = await team({ a: merge({}) }, perms());
    await commit(t, 'a', 'n.txt', 'n');
    const { finished } = t.start('a');
    await t.asks();
    t.answer({ approved: false });
    await finished;
    expect(sh(t.repo, 'ls-tree', '--name-only', 'main')).not.toContain('n.txt');
  });
  it('by a granted agent updates main and the checkout', async () => {
    const t = await team({ a: merge({ agent: 'b' }), b: async () => '' }, merger);
    await commit(t, 'b', 'n.txt', 'n');
    expect((await t.start('a').finished).output).toContain('Merged');
    expect(fs.readFileSync(path.join(t.repo, 'n.txt'), 'utf8')).toBe('n');
    expect(sh(t.repo, 'status', '--porcelain', '--', '.', ':!.hello')).toBe('');
  });
  it('leaves everything alone on a conflict', async () => {
    const t = await team({ a: async () => '', b: async () => '' });
    await commit(t, 'a', 'a.txt', 'one');
    await commit(t, 'b', 'a.txt', 'two');
    await t.app.mergeAsUser(t.ids.a!);
    const before = sh(t.repo, 'rev-parse', 'main');
    await expect(t.app.mergeAsUser(t.ids.b!)).rejects.toThrow(/conflicts with main in: a.txt/);
    await expect(t.app.rebaseAsUser(t.ids.b!)).rejects.toThrow(/nothing was changed/);
    expect(sh(t.repo, 'rev-parse', 'main')).toBe(before);
    expect(sh(t.repo, 'status', '--porcelain', '--', '.', ':!.hello')).toBe('');
    expect(sh(t.app.store.getInstance(t.ids.b!).worktreePath, 'status', '--porcelain')).toBe('');
  });
  it('is not stopped by uncommitted work in files it does not change', async () => {
    const t = await team({ a: async () => '' });
    await commit(t, 'a', 'new.txt', 'one');
    fs.writeFileSync(path.join(t.repo, 'a.txt'), 'mine');
    await t.app.mergeAsUser(t.ids.a!);
    expect(fs.readFileSync(path.join(t.repo, 'a.txt'), 'utf8')).toBe('mine');
    expect(sh(t.repo, 'ls-tree', '--name-only', 'main')).toContain('new.txt');
  });
  it('an agent brings main into its branch, resolves the conflict, and it then merges', async () => {
    const t = await team({ a: async () => '', b: async () => '' });
    const { workspaces: w } = t.app, who = { name: 'b', email: 'b@x' };
    const b = t.app.store.getInstance(t.ids.b!);
    await commit(t, 'a', 'a.txt', 'one');
    await commit(t, 'b', 'a.txt', 'two');
    await t.app.mergeAsUser(t.ids.a!);
    const project = t.app.store.getProject(b.projectId);
    expect((await w.update(project, b, who)).conflicts).toEqual(['a.txt']);
    await expect(w.commit(b, who, 'x')).rejects.toThrow(/conflicts are still marked in a.txt/);
    await w.cancelUpdate(b);
    expect(sh(b.worktreePath, 'status', '--porcelain')).toBe('');
    await w.update(project, b, who);
    fs.writeFileSync(path.join(b.worktreePath, 'a.txt'), 'both');
    await w.commit(b, who, 'resolve');
    await t.app.mergeAsUser(t.ids.b!);
    expect(fs.readFileSync(path.join(t.repo, 'a.txt'), 'utf8')).toBe('both');
  });
  it('finds an agent by the name in its branch', async () => {
    const t = await team({ a: merge({ agent: 'agents/demo/b', squash: true }), b: async () => '' }, merger);
    await commit(t, 'b', 'n.txt', 'n');
    expect((await t.start('a').finished).output).toContain('Merged');
    expect(sh(t.repo, 'log', '-1', '--format=%P').split(' ')).toHaveLength(1);
  });
  it('will not touch uncommitted work in the checkout', async () => {
    const t = await team({ a: async () => '' });
    await commit(t, 'a', 'a.txt', 'one');
    fs.writeFileSync(path.join(t.repo, 'a.txt'), 'mine');
    await expect(t.app.mergeAsUser(t.ids.a!)).rejects.toThrow(/uncommitted changes/);
    expect(fs.readFileSync(path.join(t.repo, 'a.txt'), 'utf8')).toBe('mine');
  });
  it('works when main is not checked out', async () => {
    const t = await team({ a: async () => '' });
    sh(t.repo, 'checkout', '-q', '-b', 'other');
    await commit(t, 'a', 'n.txt', 'n');
    await t.app.mergeAsUser(t.ids.a!);
    expect(sh(t.repo, 'show', 'main:n.txt')).toBe('n');
    expect(fs.existsSync(path.join(t.repo, 'n.txt'))).toBe(false);
  });
  it('updating from main brings in other work', async () => {
    const t = await team({ a: async () => '', b: async () => '' });
    await commit(t, 'a', 'n.txt', 'n');
    await commit(t, 'b', 'm.txt', 'm');
    await t.app.mergeAsUser(t.ids.a!);
    await t.app.rebaseAsUser(t.ids.b!);
    const b = t.app.store.getInstance(t.ids.b!).worktreePath;
    expect(fs.existsSync(path.join(b, 'n.txt')) && fs.existsSync(path.join(b, 'm.txt'))).toBe(true);
  });
});

describe('what the user sees', () => {
  it('lists calls and counts them by agent and by pair, in both directions', async () => {
    const mine = (self: FakeRuntime) => self.input.endsWith('go'); // memory can mention earlier calls
    const t = await team({
      a: async (self, c) => (mine(self) ? ask('b')(self, c) : 'hi'), b: async (self, c) => (mine(self) ? ask('a')(self, c) : 'hi'), c: async () => 'idle',
    });
    await t.start('a').finished;
    await t.start('b').finished;
    const seen = t.app.calls.timeline(t.project.id);
    expect(seen.calls).toMatchObject([{ caller: 'b', callee: 'a', status: 'done' }, { caller: 'a', callee: 'b', status: 'done' }]);
    expect(seen.pairs).toMatchObject([{ messages: 2 }]);
    expect(seen.pairs[0]!.names.toSorted()).toEqual(['a', 'b']);
    const of = (name: string) => seen.agents.find((x) => x.name === name);
    expect(of('a')).toMatchObject({ messages: 2, maxMessages: 30 });
    expect(of('c')).toMatchObject({ messages: 0 });
  });
  it('still names an agent that has been removed', async () => {
    const t = await team({ a: ask('b'), b: async () => 'hi' });
    await t.start('a').finished;
    await t.app.deleteAgent(t.ids.b!, { discardUncommitted: true });
    const seen = t.app.calls.timeline(t.project.id);
    expect(seen.calls).toMatchObject([{ caller: 'a', callee: 'b' }]);
    expect(seen.agents.map((x) => x.name)).not.toContain('b');
  });
  it('rejects an answer that does not fit the request', async () => {
    const t = await team({ a: ask('b'), b: async () => 'hi' }, perms());
    const { finished } = t.start('a');
    await t.asks();
    expect(() => t.answer({ approved: true, scope: 'queue' })).toThrow(/does not fit/);
    expect(t.pending()).toHaveLength(1);
    t.answer({ approved: false });
    await finished;
  });
});

describe("reading another agent's work", () => {
  const read = (args: object) => (_s: FakeRuntime, c: RuntimeContext) =>
    withTools(c.mcpSocket, async (call) => (await call('read_agent_work', { agent: 'b', ...args })).text);
  // As a reviewer is often set up: may read history, may not run anything.
  const reviewer = perms({ read_default_branch: 'allow', run_commands: 'deny' });
  async function reviewing(args: object, permissions = reviewer) {
    const t = await team({ a: read(args), b: async () => '' }, permissions);
    const b = t.app.store.getInstance(t.ids.b!);
    fs.writeFileSync(path.join(b.worktreePath, 'new.txt'), 'one\ntwo\nthree');
    await t.app.commitAsUser(t.ids.b!, 'Add new');
    fs.writeFileSync(path.join(b.worktreePath, 'draft.txt'), 'unfinished');
    return { ...t, b, out: async () => (await t.start('a').finished).output! };
  }
  it('shows commits, files and the diff, and mentions what is not committed', async () => {
    const out = await (await reviewing({})).out();
    for (const s of ['Add new', 'a.txt\nnew.txt', '+two', 'uncommitted changes']) expect(out).toContain(s);
    expect(out).not.toContain('unfinished');
  });
  it('shows one file, or part of it', async () => {
    expect(await (await reviewing({ path: 'new.txt' })).out()).toBe('one\ntwo\nthree');
    expect(await (await reviewing({ path: './new.txt', offset: 2, limit: 1 })).out()).toMatch(/^two\n\[1 more lines; continue with offset 3\]$/);
  });
  it('accepts a path in the other worktree, which is how agents tell each other', async () => {
    const t = await reviewing({ path: 'PLACEHOLDER' });
    expect(await t.app.workspaces.fileAt(t.project, t.b, path.join(t.b.worktreePath, 'new.txt'))).toContain('one');
  });
  it.each(['draft.txt', '../x', '/etc/passwd', '.git/config', '.'])('does not show %s', async (p) => {
    expect(await (await reviewing({ path: p })).out()).toMatch(/no file|is not in/);
  });
  it('needs permission', async () => {
    const t = await reviewing({}, perms());
    const { finished } = t.start('a');
    await t.asks();
    expect(t.pending()[0]).toMatchObject({ payload: { missing: ['read_default_branch'] } });
    t.answer({ approved: false });
    expect((await finished).output).toContain('Denied');
    expect(await (await reviewing({}, perms({ read_default_branch: 'deny' }))).out()).toMatch(/not found/i);
  });
});

describe('reporting back', () => {
  const runs = (t: Awaited<ReturnType<typeof team>>, name: string) => t.app.store.listRuns(t.ids[name]!);
  const settle = (t: Awaited<ReturnType<typeof team>>) => vi.waitFor(() => {
    expect(t.calls().every((c) => c.endedAt !== null)).toBe(true);
    expect(Object.keys(t.ids).every((n) => t.status(n) === 'idle')).toBe(true);
  });

  it('wakes the agent that gave a task, in the same conversation, so it can answer the user', async () => {
    let heard = '', session: string | undefined;
    const t = await team({ a: assign('b', async (self) => { heard = self.input; return 'All built.'; }), b: async () => 'built' });
    const done = vi.fn();
    t.app.on('finished', done);
    await t.start('a').finished;
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    session = runs(t, 'a')[0]!.sessionId!;
    expect(runs(t, 'a').map((r) => [r.status, r.sessionId])).toEqual([['succeeded', session], ['succeeded', session]]);
    expect(heard).toContain('build it');
    expect(heard).toContain('built');
    expect(heard).toContain('report for the user');
    expect(done.mock.calls[0]![0]).toMatchObject({ output: 'All built.' }); // not for the run that only handed it out
  });
  it('tells it once, and not if it already checked', async () => {
    const t = await team({
      a: (self, c) => withTools(c.mcpSocket, async (call) => {
        if (self.input.includes(REPORT_PREFIX)) return 'woken';
        const id = (await call('assign_task', { name: 'b', task: 'x', reason: 'r' })).text.match(/Task id: (\S+)/)![1]!;
        for (;;) if ((await call('get_task_status', { taskId: id })).text.includes('"done"')) return 'saw it';
      }), b: async () => 'built',
    });
    await t.start('a').finished;
    await new Promise((r) => setTimeout(r, 200));
    expect(runs(t, 'a')).toHaveLength(1);
  });
  it('waits for a busy agent instead of interrupting it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = await team({
      a: async (self, c) => {
        if (self.input.includes(REPORT_PREFIX)) return 'woken';
        const text = await assign('b', async () => '')(self, c);
        await gate;
        return text;
      }, b: async () => 'built',
    });
    const first = t.start('a');
    await vi.waitFor(() => expect(t.calls()[0]?.status).toBe('done'));
    expect(runs(t, 'a')).toHaveLength(1);
    release();
    await first.finished;
    await vi.waitFor(() => expect(runs(t, 'a').at(-1)).toMatchObject({ status: 'succeeded', output: 'woken' }));
  });
  it('a task that was handed on is done only when that work is', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const heard: string[] = [];
    const t = await team({
      pm: assign('lead', async (self) => { heard.push(self.input); return 'told the user'; }),
      lead: assign('dev', async () => 'Reviewed: it is built.'),
      dev: async () => { await gate; return 'built'; },
    });
    await t.start('pm').finished;
    await vi.waitFor(() => expect(t.calls()).toHaveLength(2));
    await vi.waitFor(() => expect(t.status('lead')).toBe('idle'));
    const task = () => t.calls().find((c) => c.depth === 1)!;
    expect(task().status).toBe('running'); // lead only handed it on
    release();
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    await settle(t);
    expect(heard[0]).toContain('Reviewed: it is built.');
    expect(heard[0]!.split(REPORT_PREFIX)[1]).not.toContain('Task id');
    expect(task()).toMatchObject({ status: 'done', reply: expect.stringContaining('Reviewed: it is built.') });
  });
  it('follows up on a question that was answered before the work was done', async () => {
    const heard: string[] = [];
    const t = await team({
      a: async (self, c) => { if (!self.input.includes(REPORT_PREFIX)) return ask('lead')(self, c); heard.push(self.input); return 'ok'; },
      lead: assign('dev', async () => 'Now it is built.'), dev: async () => 'built',
    });
    expect((await t.start('a').finished).output).toContain('Task id');
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    expect(heard[0]).toContain('Now it is built.');
    await settle(t);
  });
  it('never lets a late first answer overwrite a reply that was already passed up', async () => {
    const t = await team({
      a: async (self, c) => { if (!self.input.includes(REPORT_PREFIX)) return ask('lead')(self, c); return 'ok'; },
      lead: assign('dev', async () => 'Now it is built.'), dev: async () => 'built',
    });
    const calls = t.app.calls as unknown as { workNote: (callee: { id: string }) => Promise<string> };
    const real = calls.workNote.bind(calls);
    let first = true;
    vi.spyOn(calls, 'workNote').mockImplementation(async (callee) => {
      if (callee.id !== t.ids.lead || !first) return real(callee);
      first = false; // the answer's own note: hold it until the real answer has been passed up
      await vi.waitFor(() => expect(t.calls().find((c) => c.kind === 'ask' && c.calleeId === t.ids.lead)?.reply).toContain('Now it is built.'), { timeout: 5000 });
      return real(callee);
    });
    expect((await t.start('a').finished).output).toContain('Task id');
    await settle(t);
    const ask1 = t.calls().find((c) => c.kind === 'ask' && c.calleeId === t.ids.lead)!;
    expect(ask1.reply).toContain('Now it is built.');
    expect(ask1.status).toBe('done');
    expect(ask1.endedAt).not.toBeNull();
  });
  it('reports failure too', async () => {
    const heard: string[] = [];
    const t = await team({ a: assign('b', async (self) => { heard.push(self.input); return 'ok'; }), b: async () => { throw new Error('boom'); } });
    await t.start('a').finished;
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    expect(heard[0]).toContain('did not finish: b failed: boom');
    await settle(t);
  });
  it('does not wake anyone to work around the user stopping it, but says so next time', async () => {
    const heard: string[] = [];
    const t = await team({ a: assign('b', async (self) => { heard.push(self.input); return 'ok'; }), b: busy });
    await t.start('a').finished;
    await vi.waitFor(() => expect(t.status('b')).toBe('running'));
    await t.app.cancelRun(t.ids.b!);
    await settle(t);
    await new Promise((r) => setTimeout(r, 100));
    expect(runs(t, 'a')).toHaveLength(1);
    await t.start('a', 'how did it go?').finished;
    expect(heard[0]).toContain('b was stopped');
    expect(heard[0]).toContain('how did it go?');
    expect(runs(t, 'a').at(-1)!.input).toBe('how did it go?');
  });
});
