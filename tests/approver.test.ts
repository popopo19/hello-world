import { describe, expect, it, vi } from 'vitest';
import type { Judge } from '../src/core/approver';
import { Orchestrator } from '../src/core/orchestrator';
import type { Action, Verdict } from '../src/core/permissions/gate';
import { createHandlers, dispatch } from '../src/main/handlers';
import type { ApprovalReview, PermissionSet, Usage } from '../src/shared/types';
import path from 'node:path';
import fs from 'node:fs';
import { onTestFinished } from 'vitest';
import type { RuntimeContext } from '../src/core/runtime/types';
import { FakeRuntime, makeRepo, perms, tempDir, template, withTools } from './helpers';

const boss = perms({ approve_requests: 'allow' });
const usage: Usage = { model: 'fake', inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0.5 };
const say = (decision: string, reason = 'because'): Judge => async () => ({ text: JSON.stringify({ decision, reason }), usage: [usage] });
/** A judge that answers only when told to, and ignores being aborted. */
function held() {
  let answer!: (text: string) => void;
  const judge = vi.fn<Judge>(() => new Promise((done) => { answer = (text) => done({ text, usage: [usage] }); }));
  return { judge, answer: (d: string) => answer(JSON.stringify({ decision: d, reason: 'r' })) };
}
const command: Action = { kind: 'command', command: 'make deploy', network: false, reason: 'ship it' };

/** "Worker" asks; "Boss" may approve. Both stay running-free unless started. */
async function world(judge: Judge, o: { boss?: PermissionSet; worker?: PermissionSet; timeoutMs?: number; loop?: (app: Orchestrator) => (c: RuntimeContext) => Promise<string> } = {}) {
  const dir = tempDir();
  const app: Orchestrator = new Orchestrator({
    dataDir: path.join(dir, 'data'), judge, judgeTimeoutMs: o.timeoutMs,
    complete: async () => { throw new Error('none'); },
    runtimes: { fake: () => new FakeRuntime(async (c, self) => { if (o.loop) return o.loop(app)(c); await self.stopped; return 'ok'; }) },
  });
  onTestFinished(() => app.shutdown());
  const project = await app.createProject('Demo', makeRepo(path.join(dir, 'repo')), 'main', 'Demo');
  const add = async (name: string, p: PermissionSet, prompt = 'Be useful.') =>
    app.addAgent(project.id, app.store.createTemplate({ ...template(p), name, systemPrompt: prompt }).id, name);
  const worker = await add('Worker', o.worker ?? perms());
  const chief = await add('Boss', o.boss ?? boss, 'Approve builds.');
  const run = app.startRun(worker.id, 'go').run;
  const stop = new AbortController();
  const ask = (action: Action = command, runId = run.id) => app.gate.authorize(runId, action, stop.signal);
  const pending = () => app.approvals.list();
  const review = () => pending()[0]?.payload.review as ApprovalReview | undefined;
  const passed = async () => { await vi.waitFor(() => expect(review()?.state).toBe('passed')); return review()!; };
  /** Answers as the user, so the waiting gate call ends. */
  const user = async (verdict: Promise<Verdict>) => { app.approvals.resolve(pending()[0]!.id, { approved: false }); return verdict; };
  const audit = () => app.store.listAudit(run.id);
  return { app, project, add, worker, chief, run, stop, ask, pending, review, passed, user, audit };
}

/** The request is nobody's but the user's: no judgement was even started. */
async function staysWithUser(w: Awaited<ReturnType<typeof world>>, judge: ReturnType<typeof vi.fn>, verdict: Promise<Verdict>) {
  await vi.waitFor(() => expect(w.pending()).toHaveLength(1));
  expect(w.review()).toBeUndefined();
  expect(judge).not.toHaveBeenCalled();
  await w.user(verdict);
}

describe('approval agent', () => {
  it('approves once: no grant or command is saved, and it is audited and listed', async () => {
    const judge = vi.fn(say('approve', 'a build'));
    const w = await world(judge);
    expect(await w.ask()).toEqual({ ok: true });
    const [t, system, prompt] = judge.mock.calls[0]!;
    expect(t.name).toBe('Boss');
    expect(system).toContain('Approve builds.');
    expect(prompt).toMatch(/<request-([\w-]+)>[\s\S]*"make deploy"[\s\S]*<\/request-\1>/);
    expect(prompt).toContain('ship it');
    expect(w.app.store.getInstance(w.worker.id).overrides).toEqual({ modes: {}, commands: [] });
    expect(w.audit().at(-1)).toMatchObject({ outcome: 'approved', detail: 'approved by agent Boss: a build' });
    const handlers = createHandlers(w.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
    const state = await dispatch(handlers, 'getState', []);
    expect(state).toMatchObject({ value: { agentDecisions: [{ approved: true, instanceId: w.worker.id, by: { agentId: w.chief.id, name: 'Boss', reason: 'a build' } }] } });
  });

  it('denies with its reason, says it was not the user, and gives up after three denials in a run', async () => {
    const judge = vi.fn(say('deny', 'not today'));
    const w = await world(judge);
    for (let n = 0; n < 3; n++) {
      expect(await w.ask()).toEqual({ ok: false, message: 'Denied by the agent Boss (not the user): run: make deploy. not today' });
    }
    expect(w.audit().at(-1)).toMatchObject({ outcome: 'denied', detail: 'denied by agent Boss: not today' });
    const fourth = w.ask();
    await vi.waitFor(() => expect(w.pending()).toHaveLength(1));
    expect(judge).toHaveBeenCalledTimes(3);
    await w.user(fourth);
  });

  it('keeps a late approval with the user once three requests of the run were denied', async () => {
    const answers: ((d: string) => void)[] = [];
    let holding = false;
    const w = await world((...args) => (holding
      ? new Promise((done) => { answers.push((d) => done({ text: JSON.stringify({ decision: d, reason: 'r' }), usage: [] })); })
      : say('deny')(...args)));
    for (let n = 0; n < 2; n++) expect((await w.ask()).ok).toBe(false);
    holding = true;
    await w.add('Deputy', boss);
    const first = w.ask();
    const second = w.ask({ ...command, command: 'make other' });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0]!('deny');
    expect((await first).ok).toBe(false);
    answers[1]!('approve');
    expect((await w.passed()).note).toBe('Agents have denied too many requests of this run.');
    expect(w.pending()).toHaveLength(1);
    await w.user(second);
  });

  it('is shown all of what it approves: a whole reorder, a written file, and that a merge is a squash', async () => {
    const judge = vi.fn(say('deny'));
    const titles = Array.from({ length: 12 }, (_, i) => `task-${i}`);
    let done!: () => void;
    const finished = new Promise<void>((r) => { done = r; });
    const w = await world(judge, {
      loop: (app) => async (c) => {
        const projectId = app.store.listInstances()[0]!.projectId;
        const ids = titles.map((t) => app.store.addTodo(projectId, t, '', { id: 'u', name: 'u' }).id);
        await withTools(c.mcpSocket, async (call) => {
          await call('reorder_todos', { status: 'open', ids });
          await call('write_project_file', { name: 'plan.md', content: 'the whole plan' });
          await call('merge_branch', { squash: true, reason: 'r' });
        });
        done();
        return 'ok';
      },
    });
    await finished;
    const [reorder, write, merge] = judge.mock.calls.map((c) => c[2]);
    for (const t of titles) expect(reorder).toContain(t);
    expect(write).toContain('the whole plan');
    expect(merge).toContain('squash merge ');
  });

  it('audits granting and removing approve_requests in the Identity tab', async () => {
    const w = await world(say('user'));
    const set = (mode: 'allow' | 'deny') => {
      const c = w.app.identities.get(w.worker.id).config;
      w.app.identities.save(w.worker.id, { ...c, permissions: { ...c.permissions, modes: { ...c.permissions.modes, approve_requests: mode } } });
    };
    set('allow');
    set('deny');
    const actions = w.app.store.db.prepare('SELECT action FROM audit_log').all().map((r) => (r as { action: string }).action);
    expect(actions).toEqual(expect.arrayContaining(["approve other agents' requests: ask → allow", "approve other agents' requests: allow → deny"]));
  });

  it('accepts a fenced answer',async () => {
    const w = await world(async () => ({ text: '```json\n{"decision":"approve","reason":"ok"}\n```', usage: [] }));
    expect(await w.ask()).toEqual({ ok: true });
  });

  it.each([
    ['passes it on', say('user', 'not sure'), 'not sure'],
    ['answers garbage', async () => ({ text: 'Sure, approve!', usage: [] }), 'It gave no usable answer.'],
    ['adds other keys', async () => ({ text: '{"decision":"approve","reason":"x","scope":"always"}', usage: [] }), 'It gave no usable answer.'],
    ['fails', async () => { throw new Error('boom'); }, 'It could not decide: boom'],
    ['hangs', () => new Promise<never>(() => {}), 'It did not answer in time.'],
  ] as [string, Judge, string][])('leaves it to the user when it %s', async (_n, judge, note) => {
    const w = await world(judge, { timeoutMs: 50 });
    const verdict = w.ask();
    expect(await w.passed()).toMatchObject({ name: 'Boss', note });
    expect(await w.user(verdict)).toMatchObject({ ok: false, message: expect.stringContaining('Denied by the user') });
  });

  it('lets the user decide first, and drops a late answer', async () => {
    const h = held();
    const w = await world(h.judge);
    const verdict = w.ask();
    await vi.waitFor(() => expect(h.judge).toHaveBeenCalled());
    expect(w.review()?.state).toBe('deciding');
    await w.user(verdict);
    expect(h.judge.mock.calls[0]![3].aborted).toBe(true);
    h.answer('approve');
    await vi.waitFor(() => expect(w.app.store.agentUsageSum(w.chief.id)).toMatchObject({ costUsd: 0.5 }));
    expect(w.app.store.listAgentDecisions()).toEqual([]);
  });

  it('is not asked while busy, and stopping it ends its judgement', async () => {
    const h = held();
    const w = await world(h.judge);
    w.app.startRun(w.chief.id, 'work');
    await staysWithUser(w, h.judge, w.ask());
    await w.app.cancelRun(w.chief.id);
    const verdict = w.ask();
    await vi.waitFor(() => expect(h.judge).toHaveBeenCalled());
    await w.app.cancelRun(w.chief.id);
    expect((await w.passed()).note).toBe('It was stopped.');
    await w.user(verdict);
  });

  it('judges one request at a time, and a second approver takes the next', async () => {
    const h = held();
    const w = await world(h.judge);
    const first = w.ask();
    const second = w.ask({ ...command, command: 'make other' });
    await vi.waitFor(() => expect(w.pending()).toHaveLength(2));
    expect(w.pending().map((r) => !!r.payload.review)).toEqual([true, false]);
    await w.add('Deputy', boss);
    const third = w.ask({ ...command, command: 'make third' });
    await vi.waitFor(() => expect(h.judge).toHaveBeenCalledTimes(2));
    expect((w.pending()[2]!.payload.review as ApprovalReview).name).toBe('Deputy');
    w.stop.abort();
    await Promise.all([first, second, third]);
  });

  it('refuses an approval whose permission was removed while it thought', async () => {
    const h = held();
    const w = await world(h.judge);
    const verdict = w.ask();
    await vi.waitFor(() => expect(h.judge).toHaveBeenCalled());
    w.app.store.updateOwnPermissions(w.chief.id, (p) => { p.modes.approve_requests = 'ask'; });
    h.answer('approve');
    expect((await w.passed()).note).toBe('It may no longer decide this.');
    await w.user(verdict);
  });

  it('never decides for itself, its clones or another approver', async () => {
    const judge = vi.fn(say('approve'));
    const w = await world(judge);
    await w.app.setCloneCount(w.chief.id, 2);
    const clone = w.app.store.listInstances().find((a) => a.cloneOf === w.chief.id)!;
    for (const id of [w.chief.id, clone.id]) {
      const { run } = w.app.startRun(id, 'go');
      await staysWithUser(w, judge, w.ask(command, run.id));
      await w.app.cancelRun(id);
    }
    w.app.store.updateOwnPermissions(w.worker.id, (p) => { p.modes.approve_requests = 'allow'; });
    await staysWithUser(w, judge, w.ask());
  });

  it('only decides for agents within its reach', async () => {
    const judge = vi.fn(say('approve'));
    const w = await world(judge);
    const other = w.app.orgTeams.list(w.project.id)[0]!;
    fs.mkdirSync(path.join(path.dirname(w.project.repoPath), 'two'));
    const team = await w.app.orgTeams.create({ projectId: w.project.id, parentTeamId: null, name: 'Two', repoPath: makeRepo(path.join(path.dirname(w.project.repoPath), 'two')), defaultBranch: 'main' });
    expect(team.id).not.toBe(other.id);
    const far = await w.app.addAgent(w.project.id, w.app.store.createTemplate(template()).id, 'Far', { teamId: team.id });
    const { run } = w.app.startRun(far.id, 'go');
    await staysWithUser(w, judge, w.ask(command, run.id));
    w.app.store.updateOwnPermissions(w.chief.id, (p) => { p.reach = 'org'; });
    expect(await w.ask(command, run.id)).toEqual({ ok: true });
  });

  it('leaves access requests and calls across a connection to the user', async () => {
    const judge = vi.fn(say('approve'));
    const w = await world(judge);
    await staysWithUser(w, judge, w.ask({ kind: 'access', path: tempDir(), write: false, reason: 'r' }));
    const across: Action = { kind: 'capability', capability: 'ask_agent', summary: 'ask X: hi', reason: 'r', across: { standaloneId: 's', projectId: w.project.id, caller: 'a', callee: 'b' } };
    const verdict = w.ask(across);
    await vi.waitFor(() => expect(w.pending()).toHaveLength(1));
    const by = { agentId: w.chief.id, name: 'Boss', reason: 'x' };
    expect(() => w.app.approvals.resolve(w.pending()[0]!.id, { approved: true, scope: 'once', by })).toThrow('Only the user');
    await staysWithUser(w, judge, verdict);
  });

  it('never leaves a grant behind, whatever an agent decision claims', async () => {
    const w = await world(say('user'));
    const verdict = w.ask();
    await w.passed();
    w.app.approvals.resolve(w.pending()[0]!.id, { approved: true, scope: 'always', addCommand: 'make *', by: { agentId: w.chief.id, name: 'Boss', reason: 'x' } });
    expect(await verdict).toEqual({ ok: true });
    expect(w.app.store.getInstance(w.worker.id).overrides).toEqual({ modes: {}, commands: [] });
  });

  it('cannot be given an agent decision by the window', async () => {
    const w = await world(say('user'));
    const verdict = w.ask();
    await w.passed();
    const handlers = createHandlers(w.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
    const sent = await dispatch(handlers, 'resolveApproval', [w.pending()[0]!.id, { approved: true, scope: 'once', by: { agentId: w.chief.id, name: 'Boss', reason: 'x' } }]);
    expect(sent.ok).toBe(false);
    await w.user(verdict);
  });

  it('cannot get past a permission that is turned off', async () => {
    const judge = vi.fn(say('approve'));
    const w = await world(judge, { worker: perms({ run_commands: 'deny' }) });
    expect(await w.ask()).toMatchObject({ ok: false, message: expect.stringContaining('turned off') });
    expect(judge).not.toHaveBeenCalled();
  });

  it('does not cut a long request', async () => {
    const judge = vi.fn(say('approve'));
    const w = await world(judge);
    await staysWithUser(w, judge, w.ask({ ...command, command: 'x'.repeat(20_001) }));
  });

  it('pays for judging from its own account and the project budget, outside any run', async () => {
    const judge = vi.fn(say('approve'));
    const w = await world(judge);
    w.app.store.setProjectBudget(w.project.id, 0.5);
    expect(await w.ask()).toEqual({ ok: true });
    expect(w.app.store.agentUsageSum(w.chief.id)).toMatchObject({ costUsd: 0.5 });
    expect(w.app.store.agentUsageSum(w.worker.id)).toBeNull();
    expect(w.app.store.projectCost(w.project.id)).toBe(0.5);
    expect(w.app.store.usageRows()).toMatchObject([{ agentId: w.chief.id, costUsd: 0.5 }]);
    expect(w.app.store.listRuns(w.chief.id)).toEqual([]);
    expect(w.app.agentUsage(w.chief.id)).toMatchObject({ run: null, total: { costUsd: 0.5, tokens: 15 } });
    const verdict = w.ask(); // the budget is used up
    await vi.waitFor(() => expect(w.pending()).toHaveLength(1));
    expect(w.review()).toBeUndefined();
    expect(judge).toHaveBeenCalledTimes(1);
    await w.user(verdict);
  });

  it('stops at its task budget for one asking run', async () => {
    const judge = vi.fn(say('approve'));
    const w = await world(judge);
    w.app.settings.set({ ...w.app.settings.get(), taskBudgetUsd: 0.5 });
    expect(await w.ask()).toEqual({ ok: true });
    const verdict = w.ask();
    await vi.waitFor(() => expect(w.pending()).toHaveLength(1));
    expect(judge).toHaveBeenCalledTimes(1);
    await w.user(verdict);
  });
});
