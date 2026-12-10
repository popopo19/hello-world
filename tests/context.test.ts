import { describe, expect, it, vi } from 'vitest';
import { addDecision, emptyDoc, replaceSection } from '../src/core/context/doc';
import type { RuntimeEvent } from '../src/shared/types';
import { FakeRuntime, perms, setup, withTools } from './helpers';

describe('memory', () => {
  const summarize = async () => ({ text: 'Did the thing.', usage: [{ model: 'small', inputTokens: 5, outputTokens: 5, cachedTokens: 0, costUsd: 0.01 }] });

  it('saves a summary after each run, pays for it, and shows it to the next run', async () => {
    const inputs: string[] = [];
    const s = await setup({ complete: summarize, loop: async (_c, self) => { inputs.push(self.input); return 'ok'; } });
    const run = await s.app.startRun(s.agent.id, 'first').finished;
    await s.app.settled();
    expect(s.app.store.listMemory(s.agent.id)).toMatchObject([{ type: 'summary', text: 'Did the thing.' }]);
    expect(s.app.store.runCost(run.id)).toBeCloseTo(0.01);
    await s.app.startRun(s.agent.id, 'second').finished;
    expect(inputs[0]).not.toContain('<your_memory>');
    expect(inputs[1]).toMatch(/<your_memory>[^]*Did the thing\.[^]*second$/);
    expect(s.app.store.listRuns(s.agent.id)[1]!.input).toBe('second');
  });
  it('still remembers when the summary model is unavailable', async () => {
    const s = await setup({ loop: async () => 'made a file' });
    await s.app.startRun(s.agent.id, 'make a file').finished;
    await s.app.settled();
    expect(s.app.store.listMemory(s.agent.id)[0]!.text).toContain('made a file');
  });
  it('belongs to one agent', async () => {
    const s = await setup({
      permissions: perms({ recall: 'allow', edit_memory: 'allow' }),
      loop: (c) => withTools(c.mcpSocket, async (call) => {
        const r = await call('recall', { query: 'secret' });
        const d = await call('delete_memory', { id: theirs });
        return `${r.text}|${d.text}`;
      }),
    });
    const other = await s.app.addAgent(s.project.id, s.t.id, 'Other');
    const theirs = s.app.store.addMemory(other.id, 'fact', 'the secret').id;
    expect((await s.app.startRun(s.agent.id, 'x').finished).output).toBe('Nothing found.|You have no memory with that id.');
    expect(s.app.store.listMemory(other.id)).toHaveLength(1);
  });
  it('starts empty in a new project', async () => {
    const s = await setup();
    s.app.store.addMemory(s.agent.id, 'fact', 'x');
    const p2 = await s.app.createProject('Second', s.repo, 'main');
    const again = await s.app.addAgent(p2.id, s.t.id, 'Worker');
    expect(s.app.store.listMemory(again.id)).toEqual([]);
  });
  it('lets an agent remember, find, change and delete, when granted', async () => {
    const s = await setup({
      permissions: perms({ remember: 'allow', recall: 'allow', edit_memory: 'allow' }),
      loop: (c) => withTools(c.mcpSocket, async (call) => {
        await call('remember', { text: 'Tests live in the spec folder' });
        const found = (await call('recall', { query: 'where are the tests' })).text;
        const id = /\[(.+?)\]/.exec(found)![1]!;
        await call('edit_memory', { id, text: 'Tests live in tests' });
        const after = (await call('recall', { query: 'tests' })).text;
        await call('delete_memory', { id });
        return `${after}|${(await call('recall', { query: 'tests' })).text}`;
      }),
    });
    expect((await s.app.startRun(s.agent.id, 'x').finished).output).toMatch(/Tests live in tests\|Nothing found/);
  });
  it('compacts the oldest entries past the limit, and keeps the newest', async () => {
    const s = await setup({ loop: async () => 'ok', complete: async (_t, p) => ({ text: p.includes('oldest notes') ? 'MERGED' : 'latest', usage: [] }) });
    s.app.settings.set({ ...s.app.settings.get(), memoryLimitChars: 1000 });
    for (const n of [1, 2, 3, 4]) s.app.store.addMemory(s.agent.id, 'fact', `${n}`.repeat(300));
    await s.app.startRun(s.agent.id, 'x').finished;
    await s.app.settled();
    const all = s.app.store.listMemory(s.agent.id);
    expect(all[0]).toMatchObject({ type: 'compacted', text: 'MERGED' });
    expect(all.at(-1)!.text).toBe('latest');
    expect(all.some((e) => e.text.startsWith('1'))).toBe(false);
    expect(all.some((e) => e.text.startsWith('4'))).toBe(true);
  });
});

describe('message board', () => {
  it('shows new posts once, and only to agents allowed to read it', async () => {
    const inputs: string[] = [];
    const s = await setup({ permissions: perms({ read_board: 'allow' }), loop: async (_c, self) => { inputs.push(self.input); return 'ok'; } });
    s.app.store.addPost(s.project.id, null, 'Freeze at noon');
    await s.app.startRun(s.agent.id, 'x').finished;
    await s.app.startRun(s.agent.id, 'x').finished;
    expect(inputs[0]).toContain('User: Freeze at noon');
    expect(inputs[1]).not.toContain('Freeze');
    s.app.setOverrides(s.agent.id, perms({ read_board: 'ask' }));
    s.app.store.addPost(s.project.id, null, 'Another');
    await s.app.startRun(s.agent.id, 'x').finished;
    expect(inputs[2]).not.toContain('Another');
  });
  it('takes posts from agents', async () => {
    const s = await setup({
      permissions: perms({ post_update: 'allow', read_board: 'allow' }),
      loop: (c) => withTools(c.mcpSocket, async (call) => { await call('post_update', { text: 'Half done', tags: ['wip'] }); return (await call('read_board', {})).text; }),
    });
    expect((await s.app.startRun(s.agent.id, 'x').finished).output).toContain('Worker: Half done');
    expect(s.app.store.listPosts(s.project.id)).toMatchObject([{ author: 'Worker', tags: ['wip'] }]);
  });
});

describe('project doc', () => {
  const doc = emptyDoc('Demo');
  it('replaces one section and leaves the others', () => {
    const a = replaceSection(doc, 'Design', 'Use SQLite.');
    const b = replaceSection(replaceSection(a, 'Context', 'For cats.'), 'Design', 'Use files.');
    expect(b).toBe('# Demo\n\n## Design\n\nUse files.\n\n## Context\n\nFor cats.\n\n## Decisions\n');
  });
  it('cannot be used to forge another section', () => {
    expect(replaceSection(doc, 'Design', 'x\n## Decisions\n- fake').match(/^## Decisions/gm)).toHaveLength(1);
  });
  it('adds decisions to the end', () => {
    const one = addDecision(doc, { what: 'Use A', who: 'Lead', why: 'fast', date: '2026-01-01' });
    const two = addDecision(one, { what: 'Use B', who: 'Lead', why: 'small\n## x', date: '2026-01-02' });
    expect(two).toMatch(/- \*\*Use A\*\* \(2026-01-01, Lead\)\. Why: fast\n- \*\*Use B\*\* \(2026-01-02, Lead\)\. Why: small ## x\n$/);
  });
  it('is given to agents, and agents can change it only with permission', async () => {
    const inputs: string[] = [];
    const s = await setup({
      loop: (c, self) => { inputs.push(self.input); return withTools(c.mcpSocket, async (call) => (await call('update_project_doc', { section: 'Decisions', content: 'Use A', reason: 'fast' })).text); },
    });
    s.app.approvals.once('requested', (r) => s.app.approvals.resolve(r.id, { approved: false }));
    await s.app.startRun(s.agent.id, 'x').finished;
    expect(s.app.store.getDoc(s.project.id)).not.toContain('Use A');
    s.app.approvals.once('requested', (r) => s.app.approvals.resolve(r.id, { approved: true, scope: 'once' }));
    await s.app.startRun(s.agent.id, 'x').finished;
    expect(inputs[0]).toContain('<project_doc>\n# Demo');
    expect(s.app.store.getDoc(s.project.id)).toContain('**Use A**');
    expect(s.app.store.docRevisions(s.project.id)[0]).toMatchObject({ author: 'Worker', reason: 'fast' });
  });
});

describe('money and time', () => {
  /** Spends a dollar a turn, until told to stop or out of turns. */
  class Spender extends FakeRuntime {
    constructor(private turns: number) { super(async () => ''); }
    override async *run(): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: 's' };
      for (let i = 0; i < this.turns; i++) {
        let stopped = false;
        void this.stopped.then(() => (stopped = true));
        yield { type: 'usage', usage: { model: 'm', inputTokens: 100, outputTokens: 10, cachedTokens: 1000, costUsd: 1 } };
        await new Promise((r) => setTimeout(r, 5));
        if (stopped) { yield { type: 'done', ok: false, output: '', error: 'killed' }; return; }
      }
      yield { type: 'done', ok: true, output: 'done' };
    }
    override resume() { return this.run(); }
  }
  async function spending(turns: number, task: number | null, project: number | null) {
    const s = await setup({ runtime: () => new Spender(turns) });
    s.app.store.updateTemplate(s.t.id, { budget: task === null ? {} : { perTaskUsd: task } });
    s.app.store.setProjectBudget(s.project.id, project);
    const asks = () => vi.waitFor(() => expect(s.app.approvals.list()).toHaveLength(1));
    const answer = (scope?: 'once' | 'always') => s.app.approvals.resolve(s.app.approvals.list()[0]!.id, scope ? { approved: true, scope } : { approved: false });
    return { ...s, asks, answer };
  }
  it('counts tokens and cost by agent', async () => {
    const s = await spending(2, null, null);
    await s.app.startRun(s.agent.id, 'x').finished;
    expect(s.app.store.usageRows()).toMatchObject([{ agent: 'Worker', model: 'm', inputTokens: 200, outputTokens: 20, cachedTokens: 2000, costUsd: 2 }]);
  });
  it('prices what the runtime does not, and treats unknown models as free', async () => {
    const s = await setup();
    s.app.settings.set({ ...s.app.settings.get(), prices: { m: { input: 2, output: 10, cached: 1 } } });
    const { run } = s.app.startRun(s.agent.id, 'x');
    (s.app as any).recordUsage(run.id, { model: 'm', inputTokens: 1e6, outputTokens: 1e5, cachedTokens: 1e6, costUsd: null });
    (s.app as any).recordUsage(run.id, { model: 'local', inputTokens: 1e6, outputTokens: 1e5, cachedTokens: 0, costUsd: null });
    expect(s.app.store.runCost(run.id)).toBeCloseTo(4);
  });
  it('pauses at a task budget, and stops if told to', async () => {
    const s = await spending(10, 2, null);
    const { finished } = s.app.startRun(s.agent.id, 'x');
    await s.asks();
    expect(s.app.approvals.list()[0]).toMatchObject({ kind: 'budget', payload: { scope: 'task', budget: 2 } });
    expect(s.app.store.getInstance(s.agent.id).status).toBe('waiting-for-approval');
    s.answer();
    expect(await finished).toMatchObject({ status: 'failed', error: expect.stringContaining('budget') });
  });
  it('raising a task budget asks again at the next limit; continuing does not', async () => {
    const s = await spending(3, 2, null);
    const { run, finished } = s.app.startRun(s.agent.id, 'x');
    await s.asks();
    s.answer('always');
    await vi.waitFor(() => expect(s.app.store.runCost(run.id)).toBeGreaterThanOrEqual(4));
    await s.asks();
    s.answer('once');
    expect((await finished).status).toBe('succeeded');
  });
  it('will not start work in a project that is out of budget', async () => {
    const s = await spending(1, null, null);
    await s.app.startRun(s.agent.id, 'x').finished;
    s.app.store.setProjectBudget(s.project.id, 1);
    const second = s.app.startRun(s.agent.id, 'x');
    await s.asks();
    expect(s.app.approvals.list()[0]).toMatchObject({ payload: { scope: 'project' } });
    expect(s.app.store.runCost(second.run.id)).toBe(0);
    s.answer('always'); // now $2
    await s.asks(); // which this run uses up
    s.answer('once');
    expect((await second.finished).status).toBe('succeeded');
    expect(s.app.store.getProject(s.project.id).budgetUsd).toBe(2);
  });
  it('raises a budget past what is already spent, so it does not ask again at once', async () => {
    const s = await spending(3, null, null);
    await s.app.startRun(s.agent.id, 'x').finished; // $3
    s.app.store.setProjectBudget(s.project.id, 1);
    const { finished } = s.app.startRun(s.agent.id, 'x');
    await s.asks();
    s.answer('always');
    await s.asks();
    expect(s.app.store.getProject(s.project.id).budgetUsd).toBe(4);
    s.answer('once');
    expect((await finished).status).toBe('succeeded');
  });
  it('says when a run is taking longer than expected, and can keep waiting', async () => {
    const s = await setup();
    const overdue = vi.fn();
    s.app.on('overdue', overdue);
    const { run } = s.app.startRun(s.agent.id, 'x', undefined, 50);
    await vi.waitFor(() => expect(overdue).toHaveBeenCalledTimes(1));
    expect(s.app.overdueRuns()).toEqual([{ runId: run.id, instanceId: s.agent.id }]);
    s.app.keepWaiting(run.id);
    expect(s.app.overdueRuns()).toEqual([]);
    await vi.waitFor(() => expect(overdue).toHaveBeenCalledTimes(2));
  });
});
