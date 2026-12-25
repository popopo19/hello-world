import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeContext } from '../src/core/runtime/types';
import { REPORT_PREFIX, type ApprovalDecision } from '../src/shared/types';
import { createHandlers, dispatch } from '../src/main/handlers';
import { type FakeRuntime, makeRepo, perms, setup, withTools } from './helpers';

const talk = perms({ list_agents: 'allow', ask_agent: 'allow', assign_task: 'allow', get_task_status: 'allow' });
type Call = (name: string, args: object) => Promise<{ text: string; isError: boolean }>;
type Behave = (self: FakeRuntime, c: RuntimeContext, sessionId?: string) => Promise<string>;

/** Two projects (Demo with "Worker", Other with "Far") and a standalone agent "Solo". Each agent behaves as `does` says, by name. */
async function world(permissions = talk) {
  const does: Record<string, Behave> = {};
  const names = new Map<string, string>();
  const s = await setup({
    permissions,
    loop: (c, self, sessionId) => {
      const at = names.get(c.worktree)!;
      return does[at]?.(self, c, sessionId) ?? Promise.resolve(`${at} says hi`);
    },
  });
  const other = await s.app.createProject('Other', makeRepo(path.join(s.dir, 'other')), 'main', 'Other');
  const far = await s.app.addAgent(other.id, s.t.id, 'Far');
  const soloId = (await s.app.addStandalone(s.t.id, 'Solo', 'private', async () => null))!.id;
  const solo = s.app.store.getInstance(soloId);
  const note = (id: string, name: string) => names.set(s.app.store.getInstance(id).worktreePath, name);
  note(s.agent.id, 'Worker'); note(far.id, 'Far'); note(solo.id, 'Solo');
  const link = (...projects: string[]) => s.app.standaloneSetLinks(solo.id, projects);
  const pending = () => s.app.approvals.list();
  const asks = () => vi.waitFor(() => expect(pending()).toHaveLength(1));
  const answer = (d: ApprovalDecision) => s.app.approvals.resolve(pending()[0]!.id, d);
  const yes = async () => { await asks(); answer({ approved: true, scope: 'once' }); };
  const start = (id: string) => s.app.startRun(id, 'go').finished;
  return { ...s, other, far, solo, does, note, link, pending, asks, answer, yes, start };
}

/** Uses the real tools and returns what they said. */
const use = (fn: (call: Call) => Promise<string>): Behave => (_self, c) => withTools(c.mcpSocket, fn);
const ask = (name: string) => use(async (call) => (await call('ask_agent', { name, message: 'hello?', reason: 'r' })).text);
const list = use(async (call) => (await call('list_agents', {})).text);
const listed = (out: string) => (JSON.parse(out) as { name: string }[]).map((a) => a.name).sort();

describe('standalone connections', () => {
  it('are off by default: nobody sees the other, and it looks the same as missing', async () => {
    const w = await world();
    expect(w.app.standaloneLinks(w.solo.id)).toEqual([]);
    w.does.Worker = list;
    expect(listed((await w.start(w.agent.id)).output!)).toEqual([]);
    w.does.Worker = ask('Solo');
    const unconnected = (await w.start(w.agent.id)).output!;
    w.does.Worker = ask('Nobody');
    expect((await w.start(w.agent.id)).output).toBe(unconnected.replace('Solo', 'Nobody'));
    // no agent tools at all
    w.does.Solo = ask('Worker');
    expect((await w.start(w.solo.id)).output).toMatch(/not found/i);
    expect(w.app.store.listCalls(w.project.id)).toEqual([]);
  });

  it('are set only by the window, for a standalone agent and real projects, and audit-logged', async () => {
    const w = await world();
    const handlers = createHandlers(w.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
    const send = (method: string, ...args: unknown[]) => dispatch(handlers, method, args);
    expect(await send('standaloneSetLinks', w.solo.id, [w.project.id, w.project.id])).toMatchObject({ ok: true, value: [w.project.id] });
    expect(await send('standaloneLinks', w.solo.id)).toMatchObject({ ok: true, value: [w.project.id] });
    for (const bad of [[w.agent.id, []], [w.solo.id, ['nope']], [w.solo.id, [w.solo.projectId]], [w.solo.id, w.project.id], [w.solo.id], [w.solo.id, [], 1]]) {
      expect((await send('standaloneSetLinks', ...bad)).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(w.app.standaloneLinks(w.solo.id)).toEqual([w.project.id]);
    expect(w.app.store.db.prepare("SELECT detail FROM audit_log WHERE action = 'standalone agent connections changed'").all()).toEqual([{ detail: 'By the user. Connected to: Demo.' }]);
  });

  it('let both sides list and call each other, naming where each belongs, with no branch note', async () => {
    const w = await world();
    w.link(w.project.id);
    w.does.Solo = list;
    expect(listed((await w.start(w.solo.id)).output!)).toEqual(['Worker (project Demo)']);
    w.does.Worker = list;
    expect(listed((await w.start(w.agent.id)).output!)).toEqual(['Solo (standalone)']);

    let prompt = '';
    w.does.Worker = async (self, c) => {
      prompt = self.input;
      fs.writeFileSync(path.join(c.worktree, 'x'), ''); // uncommitted work: no note about it crosses
      return 'done';
    };
    w.does.Solo = ask('Worker (project Demo)');
    const run = w.start(w.solo.id);
    await w.asks();
    expect(w.pending()[0]).toMatchObject({ summary: 'ask Worker (project Demo): hello?', payload: { caller: 'Solo (standalone)', callee: 'Worker (project Demo)' } });
    w.answer({ approved: true, scope: 'once' });
    expect((await run).output).toBe('done');
    expect(prompt).toContain('from Solo (standalone)');
    expect(w.app.calls.timeline(w.project.id).calls).toMatchObject([{ caller: 'Solo (standalone)', callee: 'Worker (project Demo)', reply: 'done' }]);
    expect(w.app.store.db.prepare("SELECT action FROM audit_log WHERE action LIKE '% asks %'").all()).toEqual([{ action: 'Solo (standalone) asks Worker (project Demo)' }]);

    w.does.Solo = async () => 'from solo';
    w.does.Worker = ask('Solo');
    const back = w.start(w.agent.id);
    await w.yes();
    expect((await back).output).toBe('from solo');
  });

  it('give no file, branch or worktree access', async () => {
    const w = await world(perms({ ...talk.modes, read_worktrees: 'allow', read_default_branch: 'allow' }));
    w.link(w.project.id);
    expect(w.app.calls.reachable(w.solo)).toEqual([]);
    expect(w.app.calls.reachable(w.agent)).toEqual([]);
    expect(w.app.readGrants.peers(w.solo.id)).toEqual([]);
    expect(w.app.readGrants.peers(w.agent.id)).toEqual([]);
    w.does.Solo = use(async (call) => {
      const out: string[] = [];
      for (const [tool, args] of [['read_agent_work', { agent: 'Worker' }], ['update_branch', { agent: 'Worker', reason: 'r' }], ['merge_branch', { agent: 'Worker', reason: 'r' }]] as const) out.push((await call(tool, args)).text);
      out.push((await call('read_file', { path: path.join(w.agent.worktreePath, 'a.txt') })).text);
      return out.join('\n');
    });
    const solo = (await w.start(w.solo.id)).output!;
    expect(solo.match(/not found/gi)!.length).toBeGreaterThanOrEqual(3);
    expect(solo).not.toContain('original');
    w.does.Worker = use(async (call) => (await call('read_agent_work', { agent: 'Solo' })).text);
    expect((await w.start(w.agent.id)).output).toContain('no agent named "Solo" that you can reach');
  });

  it('ask the user every time, even with Allow and YOLO, with no "always"; Never still blocks', async () => {
    const w = await world();
    w.link(w.project.id);
    w.app.setStandaloneYolo(w.solo.id, true);
    w.app.setYolo(w.project.id, true);
    for (const [from, to] of [[w.solo.id, 'Worker'], [w.agent.id, 'Solo']] as const) {
      w.does[from === w.solo.id ? 'Solo' : 'Worker'] = use(async (call) => {
        for (let i = 0; i < 2; i++) await call('ask_agent', { name: to, message: 'm', reason: 'r' });
        return 'ok';
      });
      w.does[to] = async () => 'hi';
      const run = w.start(from);
      await w.asks();
      w.app.gate.recheckPending();
      w.app.gate.releaseYolo(w.project.id);
      w.app.gate.releaseYolo(w.solo.projectId);
      expect(w.pending()).toHaveLength(1);
      w.answer({ approved: true, scope: 'always' });
      await w.asks(); // the second call asks again
      w.answer({ approved: false });
      await run;
      delete w.does.Worker; delete w.does.Solo;
    }
    const never = await world(perms({ ...talk.modes, ask_agent: 'deny' }));
    never.link(never.project.id);
    never.does.Solo = ask('Worker');
    expect((await never.start(never.solo.id)).output).toMatch(/not found/i);
    expect(never.pending()).toEqual([]);
  });

  it('never chain one project to another', async () => {
    const w = await world();
    w.link(w.project.id, w.other.id);
    w.does.Far = async () => 'reached Far';
    let seen: string[] = [];
    let refused = '';
    w.does.Solo = use(async (call) => {
      seen = listed((await call('list_agents', {})).text);
      refused = (await call('ask_agent', { name: 'Far', message: 'm', reason: 'r' })).text + (await call('assign_task', { name: w.far.id, task: 't', reason: 'r' })).text;
      return 'answered';
    });
    w.does.Worker = ask('Solo');
    const run = w.start(w.agent.id);
    await w.yes();
    expect((await run).output).toBe('answered');
    expect(seen).toEqual(['Worker (project Demo)']);
    expect(refused).toContain('no agent named "Far"');
    expect(refused).toContain(`no agent named "${w.far.id}"`);
    // A run the user starts has every connection.
    w.does.Solo = list;
    expect(listed((await w.start(w.solo.id)).output!)).toEqual(['Far (project Other)', 'Worker (project Demo)']);
  });

  it('keep a report-back run to the project the reply came from', async () => {
    const w = await world();
    w.link(w.project.id, w.other.id);
    w.does.Worker = async () => 'built';
    let seen: string[] = [];
    let report = '';
    w.does.Solo = (self, c) => (self.input.includes(REPORT_PREFIX) ? use(async (call) => {
      report = self.input;
      seen = listed((await call('list_agents', {})).text);
      return 'noted';
    })(self, c) : use(async (call) => (await call('assign_task', { name: 'Worker', task: 'build', reason: 'r' })).text)(self, c));
    const run = w.start(w.solo.id);
    await w.yes();
    await run;
    await vi.waitFor(() => expect(seen).toEqual(['Worker (project Demo)']));
    expect(report).toContain('Worker (project Demo) finished');
  });

  it('refuse a name that fits a standalone and a project agent, or agents of two projects', async () => {
    const w = await world();
    const solo = await w.app.addAgent(w.project.id, w.t.id, 'Solo');
    const twin = await w.app.addAgent(w.other.id, w.t.id, 'Worker');
    w.link(w.project.id, w.other.id);
    expect(() => w.app.calls.target(w.agent, 'Solo')).toThrow(new RegExp(`fits more than one.*${solo.id}|fits more than one.*${w.solo.id}`));
    expect(w.app.calls.target(w.agent, w.solo.id).id).toBe(w.solo.id);
    expect(w.app.calls.target(w.agent, 'Solo (standalone)').id).toBe(w.solo.id);
    expect(() => w.app.calls.target(w.solo, 'Worker')).toThrow(/fits more than one.*Worker \(project Demo\).*Worker \(project Other\)/s);
    expect(w.app.calls.target(w.solo, 'Worker (project Other)').id).toBe(twin.id);
    expect(w.app.calls.target(w.solo, w.agent.id).id).toBe(w.agent.id);
  });

  it('cancel what is under way when removed', async () => {
    const w = await world();
    w.link(w.project.id);
    w.does.Worker = async (self) => { await self.stopped; throw new Error('killed'); };
    w.does.Solo = ask('Worker');
    // waiting for the user
    const first = w.start(w.solo.id);
    await w.asks();
    w.link();
    expect((await first).output).toContain('removed the connection');
    expect(w.pending()).toEqual([]);
    // running
    w.link(w.project.id);
    const second = w.start(w.solo.id);
    await w.yes();
    await vi.waitFor(() => expect(w.app.store.getInstance(w.agent.id).status).toBe('running'));
    w.link();
    expect((await second).output).toContain('removed the connection');
    await vi.waitFor(() => expect(w.app.store.getInstance(w.agent.id).status).toBe('idle'));
    expect(w.app.store.listCalls(w.project.id)).toMatchObject([{ status: 'failed' }]);
  });

  it('do not hand over a finished reply once removed', async () => {
    const w = await world();
    w.link(w.project.id);
    w.does.Worker = async () => 'built';
    let finish!: () => void;
    const held = new Promise<void>((r) => (finish = r));
    let next = '';
    w.does.Solo = use(async (call) => {
      await call('assign_task', { name: 'Worker', task: 'build', reason: 'r' });
      await held; // still busy, so the reply cannot wake it
      return 'ok';
    });
    const run = w.start(w.solo.id);
    await w.yes();
    await vi.waitFor(() => expect(w.app.store.listCalls(w.project.id)).toMatchObject([{ status: 'done' }]));
    w.link();
    finish();
    await run;
    w.does.Solo = async (self) => { next = self.input; return 'ok'; };
    await w.start(w.solo.id);
    expect(next).toContain('go');
    expect(next).not.toContain(REPORT_PREFIX);
    expect(next).not.toContain('built');
  });

  it('do not resume the other project\'s session when a call interrupts a busy standalone agent', async () => {
    const w = await world();
    w.link(w.project.id, w.other.id);
    const resumed: { from: string; sessionId: string | undefined }[] = [];
    w.does.Solo = async (self, _c, sessionId) => {
      const from = ['Far (project Other)', 'Worker (project Demo)'].find((n) => self.input.includes(`from ${n}, `));
      if (from) resumed.push({ from, sessionId });
      if (from === 'Worker (project Demo)') return 'for Demo';
      if (self.input.includes('interrupted')) return 'for Other';
      await self.stopped;
      throw new Error('killed');
    };
    w.does.Far = ask('Solo');
    w.does.Worker = ask('Solo');
    const theirs = w.start(w.far.id);
    await w.yes();
    await vi.waitFor(() => expect(resumed).toHaveLength(1));
    const mine = w.start(w.agent.id);
    await w.yes();
    await w.asks();
    expect(w.pending()[0]).toMatchObject({ kind: 'interrupt' });
    w.answer({ approved: true, scope: 'once' });
    expect((await mine).output).toBe('for Demo');
    expect((await theirs).output).toBe('for Other');
    expect(resumed).toEqual([{ from: 'Far (project Other)', sessionId: undefined }, { from: 'Worker (project Demo)', sessionId: undefined }]);
  });

  it('tell a linked agent who it can call, and keep the loop guard', async () => {
    const w = await world();
    const prompts: Record<string, string> = {};
    w.does.Solo = async (_self, c) => { prompts.before = c.systemPrompt; return 'ok'; };
    await w.start(w.solo.id);
    expect(prompts.before).toContain('no git branches or other agents');
    w.link(w.project.id);
    w.does.Solo = (self, c) => { prompts.after = c.systemPrompt; return ask('Worker')(self, c); };
    w.does.Worker = ask('Solo');
    const run = w.start(w.solo.id);
    await w.yes();
    await w.yes();
    expect((await run).output).toContain('would loop');
    expect(prompts.after).toContain('Worker (project Demo)');
    expect(prompts.after).not.toContain('or other agents');
    expect(prompts.after).not.toContain('Far');
  });

  it('are removed with the agent or the project, ending calls cleanly', async () => {
    const w = await world();
    w.link(w.project.id, w.other.id);
    w.does.Solo = async (self) => { await self.stopped; throw new Error('killed'); };
    w.does.Far = ask('Solo');
    const run = w.start(w.far.id);
    await w.yes();
    await vi.waitFor(() => expect(w.app.store.getInstance(w.solo.id).status).toBe('running'));
    await w.app.cancelRun(w.far.id);
    await run;
    await vi.waitFor(() => expect(w.app.store.getInstance(w.solo.id).status).toBe('idle'));
    // a task still running for a project that is deleted
    w.does.Far = use(async (call) => (await call('assign_task', { name: 'Solo', task: 't', reason: 'r' })).text);
    const giving = w.start(w.far.id);
    await w.yes();
    await giving;
    await vi.waitFor(() => expect(w.app.store.getInstance(w.solo.id).status).toBe('running'));
    await w.app.deleteProject(w.other.id, true);
    await vi.waitFor(() => expect(w.app.store.getInstance(w.solo.id).status).toBe('idle'));
    expect(w.app.standaloneLinks(w.solo.id)).toEqual([w.project.id]);
    await w.app.deleteAgent(w.agent.id, { discardUncommitted: true });
    w.app.deleteStandalone(w.solo.id, false);
    expect(w.app.store.db.prepare('SELECT * FROM standalone_links').all()).toEqual([]);
  });
});
