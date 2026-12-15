import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeEvent } from '../src/shared/types';
import { MAX_TEAM_DOC, orgTeamSpentUsd, orgTeamUsage, projectUsageByTeam, setOrgTeamBudget, setOrgTeamDoc, teamBudgetLevels } from '../src/core/team-budget';
import { FakeRuntime, makeRepo, setup } from './helpers';

/** Spends a dollar a turn, until told to stop or out of turns. */
class Spender extends FakeRuntime {
  constructor(private turns: number) { super(async () => ''); }
  override async *run(): AsyncGenerator<RuntimeEvent> {
    yield { type: 'session', sessionId: 's' };
    for (let i = 0; i < this.turns; i++) {
      let stopped = false;
      void this.stopped.then(() => (stopped = true));
      yield { type: 'usage', usage: { model: 'm', inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: 1 } };
      await new Promise((r) => setTimeout(r, 5));
      if (stopped) { yield { type: 'done', ok: false, output: '', error: 'killed' }; return; }
    }
    yield { type: 'done', ok: true, output: 'done' };
  }
  override resume() { return this.run(); }
}

/** root > A > B (3 levels), plus A > C, with one agent in each of root, A, B, C and one floating-free setup. */
async function world() {
  const state = { turns: 0 };
  const s = await setup({ runtime: () => new Spender(state.turns) });
  const store = s.app.store;
  const root = s.app.orgTeams.list(s.project.id)[0]!;
  const mk = (n: string, parent: string) => s.app.orgTeams.create({ projectId: s.project.id, parentTeamId: parent, name: n, repoPath: makeRepo(path.join(s.dir, n)) });
  const A = await mk('A', root.id);
  const B = await mk('B', A.id);
  const C = await mk('C', A.id);
  const agentIn = async (team: string, name: string) => {
    const a = await s.app.addAgent(s.project.id, s.t.id, name);
    await s.app.orgTeams.moveAgent(a.id, team);
    return a;
  };
  const inB = s.agent; // starts in root; move to B
  await s.app.orgTeams.moveAgent(inB.id, B.id);
  const inC = await agentIn(C.id, 'InC');
  const inA = await agentIn(A.id, 'InA');
  /** Records a cost against the agent through a real (instant) run. */
  const spend = async (agentId: string, cost: number) => {
    state.turns = 0;
    const { run, finished } = s.app.startRun(agentId, 'x');
    await finished;
    store.addUsage(run.id, { model: 'm', inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: cost });
  };
  const asks = (n: number) => vi.waitFor(() => expect(s.app.approvals.list()).toHaveLength(n));
  return { ...s, state, root, A, B, C, inA, inB, inC, spend, asks, store };
}

describe('moving a team moves its past spend', () => {
  it('old ancestors lose it, new ones gain it, sub-teams come along, and the new cap applies', async () => {
    const w = await world();
    const D = await w.app.orgTeams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'D', repoPath: makeRepo(path.join(w.dir, 'D')) });
    await w.spend(w.inB.id, 1); // under A > B
    await w.spend(w.inA.id, 4); // under A only
    expect(orgTeamSpentUsd(w.store, w.A.id)).toBe(5);
    w.app.orgTeams.move(w.B.id, D.id);
    expect(orgTeamSpentUsd(w.store, w.A.id)).toBe(4);
    expect(orgTeamSpentUsd(w.store, D.id)).toBe(1);
    expect(orgTeamSpentUsd(w.store, w.B.id)).toBe(1);
    expect(orgTeamSpentUsd(w.store, w.root.id)).toBe(5);
    setOrgTeamBudget(w.store, D.id, 1);
    expect(teamBudgetLevels(w.store, w.B.id, w.project.id).find((l) => l.id === D.id)).toMatchObject({ budgetUsd: 1, spentUsd: 1 });
    // Moving a team with sub-teams carries their spend too.
    w.app.orgTeams.move(w.A.id, D.id);
    expect(orgTeamSpentUsd(w.store, D.id)).toBe(5);
    expect(orgTeamSpentUsd(w.store, w.root.id)).toBe(5);
  });
});

describe('spend and usage roll up', () => {
  it('counts a team and everything below it', async () => {
    const w = await world();
    await w.spend(w.inB.id, 1);
    await w.spend(w.inC.id, 2);
    await w.spend(w.inA.id, 4);
    expect(orgTeamSpentUsd(w.store, w.B.id)).toBe(1);
    expect(orgTeamSpentUsd(w.store, w.C.id)).toBe(2);
    expect(orgTeamSpentUsd(w.store, w.A.id)).toBe(7);
    expect(orgTeamSpentUsd(w.store, w.root.id)).toBe(7);
    expect(w.app.orgTeamSpentUsd(w.A.id)).toBe(7);
    expect(() => orgTeamSpentUsd(w.store, 'nope')).toThrow(/does not exist/);
  });
  it('projectUsageByTeam rolls sub-teams up', async () => {
    const w = await world();
    await w.spend(w.inB.id, 1);
    await w.spend(w.inA.id, 4);
    const by = Object.fromEntries(projectUsageByTeam(w.store, w.project.id).map((t) => [t.name, t.spentUsd]));
    expect(by).toMatchObject({ Demo: 5, A: 5, B: 1, C: 0 });
  });
  it('usage: percent, parent budget and remaining capped by the tightest level', async () => {
    const w = await world();
    await w.spend(w.inB.id, 3);
    expect(orgTeamUsage(w.store, w.B.id)).toEqual({ spentUsd: 3, budgetUsd: null, remainingUsd: null, parentBudgetUsd: null, percent: null });
    setOrgTeamBudget(w.store, w.B.id, 10);
    setOrgTeamBudget(w.store, w.A.id, 5);
    w.store.setProjectBudget(w.project.id, 100);
    const u = orgTeamUsage(w.store, w.B.id);
    expect(u).toMatchObject({ spentUsd: 3, budgetUsd: 10, parentBudgetUsd: 5, percent: 30, remainingUsd: 2 }); // A's 5 - 3 is the tightest
    expect(w.app.orgTeamUsage(w.B.id)).toEqual(u);
    expect(orgTeamUsage(w.store, w.A.id)).toMatchObject({ parentBudgetUsd: null, remainingUsd: 2 });
    expect(orgTeamUsage(w.store, w.root.id)).toMatchObject({ parentBudgetUsd: 100, budgetUsd: null, remainingUsd: 97 });
    await w.spend(w.inA.id, 5);
    expect(orgTeamUsage(w.store, w.B.id).remainingUsd).toBe(0); // never negative
  });
});

describe('setting a budget', () => {
  it('warns, but saves, when the slice is bigger than the parent budget', async () => {
    const w = await world();
    expect(setOrgTeamBudget(w.store, w.A.id, 5)).toMatchObject({ warning: null, team: { budget: { usd: 5 } } });
    const r = setOrgTeamBudget(w.store, w.B.id, 8);
    expect(r.warning).toMatch(/more than the \$5\.00 budget of its parent team A/);
    expect(r.team.budget.usd).toBe(8);
    expect(setOrgTeamBudget(w.store, w.B.id, 5).warning).toBeNull();
    // a root team is compared with the project's budget
    w.store.setProjectBudget(w.project.id, 20);
    expect(setOrgTeamBudget(w.store, w.root.id, 30).warning).toMatch(/the project Demo/);
    expect(setOrgTeamBudget(w.store, w.root.id, null)).toMatchObject({ warning: null, team: { budget: { usd: null } } });
  });
  it('rejects nonsense amounts', async () => {
    const w = await world();
    for (const bad of [0, -1, NaN, Infinity, '3' as unknown as number]) expect(() => setOrgTeamBudget(w.store, w.A.id, bad)).toThrow(/more than \$0/);
  });
  it('the orchestrator wrapper audit-logs both setters', async () => {
    const w = await world();
    const r = w.app.setOrgTeamBudget(w.A.id, 4);
    expect(r.team.budget.usd).toBe(4);
    w.app.setOrgTeamDoc(w.A.id, 'Hello');
    const actions = w.store.db.prepare('SELECT action FROM audit_log').all().map((x: any) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['team budget changed', 'team doc changed']));
  });
  it('setOrgTeamDoc caps the length', async () => {
    const w = await world();
    expect(setOrgTeamDoc(w.store, w.A.id, 'x'.repeat(MAX_TEAM_DOC)).doc).toHaveLength(MAX_TEAM_DOC);
    expect(() => setOrgTeamDoc(w.store, w.A.id, 'x'.repeat(MAX_TEAM_DOC + 1))).toThrow(/at most/);
    expect(w.app.orgTeams.get(w.A.id).doc).toHaveLength(MAX_TEAM_DOC);
  });
});

describe('spend is attributed when it happens', () => {
  it('deleting a sub-team keeps its spend in the parent', async () => {
    const w = await world();
    await w.spend(w.inB.id, 3);
    await w.spend(w.inA.id, 1);
    await w.app.orgTeams.delete(w.B.id, { confirm: true });
    expect(w.app.orgTeams.list(w.project.id).some((t) => t.id === w.B.id)).toBe(false);
    expect(orgTeamSpentUsd(w.store, w.A.id)).toBe(4);
    expect(orgTeamSpentUsd(w.store, w.root.id)).toBe(4);
    expect(projectUsageByTeam(w.store, w.project.id).find((t) => t.teamId === w.A.id)!.spentUsd).toBe(4);
  });
  it("a moved agent's past spend stays with the team it was spent in", async () => {
    const w = await world();
    await w.spend(w.inB.id, 3);
    await w.app.orgTeams.moveAgent(w.inB.id, w.C.id);
    expect(orgTeamSpentUsd(w.store, w.B.id)).toBe(3);
    expect(orgTeamSpentUsd(w.store, w.C.id)).toBe(0);
    await w.spend(w.inB.id, 1);
    expect(orgTeamSpentUsd(w.store, w.B.id)).toBe(3);
    expect(orgTeamSpentUsd(w.store, w.C.id)).toBe(1);
    expect(orgTeamSpentUsd(w.store, w.A.id)).toBe(4);
  });
  it('approving a team level once does not waive the project', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.B.id, 1);
    w.store.setProjectBudget(w.project.id, 2);
    w.state.turns = 5;
    const { finished } = w.app.startRun(w.inB.id, 'x');
    await w.asks(1);
    expect(w.app.approvals.list()[0]).toMatchObject({ payload: { scope: 'team', teamName: 'B' } });
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    await w.asks(1);
    expect(w.app.approvals.list()[0]).toMatchObject({ payload: { scope: 'project' } });
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: false });
    expect((await finished).status).toBe('failed');
  });
  it('always-raising a team budget is audit-logged', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.A.id, 1);
    w.state.turns = 2;
    const { finished } = w.app.startRun(w.inB.id, 'x');
    await w.asks(1);
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: true, scope: 'always' });
    await w.asks(1);
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: false });
    await finished;
    const rows = w.store.db.prepare("SELECT detail FROM audit_log WHERE action = 'team budget changed'").all() as { detail: string }[];
    expect(rows.some((r) => /Raised on your approval/.test(r.detail))).toBe(true);
  });
});

describe('spending is capped at every level', () => {
  it('an exhausted grandparent blocks a child with no budget of its own, naming the level', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.A.id, 1);
    w.state.turns = 5;
    const { finished } = w.app.startRun(w.inB.id, 'x');
    await w.asks(1);
    expect(w.app.approvals.list()[0]).toMatchObject({ kind: 'budget', payload: { scope: 'team', teamName: 'A', budget: 1 }, summary: expect.stringContaining('The team A') });
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: false });
    expect((await finished).status).toBe('failed');
  });
  it('the root team and the project block too, and the outermost level is asked first', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.B.id, 1);
    w.store.setProjectBudget(w.project.id, 1);
    w.state.turns = 5;
    const { finished } = w.app.startRun(w.inB.id, 'x');
    await w.asks(1);
    expect(w.app.approvals.list()[0]).toMatchObject({ payload: { scope: 'project' } });
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: false });
    await finished;
  });
  it('approving "always" raises only the level that was used up; the run then asks at the next limit', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.A.id, 1);
    w.state.turns = 3;
    const { finished } = w.app.startRun(w.inB.id, 'x');
    await w.asks(1);
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: true, scope: 'always' });
    await vi.waitFor(() => expect(w.app.orgTeams.get(w.A.id).budget.usd).toBe(2)); // max(1, spent) + 1
    await vi.waitFor(() => expect(orgTeamSpentUsd(w.store, w.A.id)).toBeGreaterThanOrEqual(2));
    await w.asks(1);
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    expect((await finished).status).toBe('succeeded');
  });
  it('a sibling team under an exhausted parent is blocked even though its own budget is fresh', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.A.id, 3);
    setOrgTeamBudget(w.store, w.C.id, 3);
    await w.spend(w.inB.id, 3); // B spent all of A's slice
    w.state.turns = 2;
    const { finished } = w.app.startRun(w.inC.id, 'x');
    await w.asks(1);
    expect(w.app.approvals.list()[0]).toMatchObject({ payload: { scope: 'team', teamName: 'A' } });
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: false });
    await finished;
  });
  it('race: two agents in different teams spending at once under one parent both stop at the parent', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.A.id, 2);
    w.state.turns = 6;
    const r1 = w.app.startRun(w.inB.id, 'x');
    const r2 = w.app.startRun(w.inC.id, 'x');
    await w.asks(2);
    for (const a of w.app.approvals.list()) expect(a).toMatchObject({ payload: { scope: 'team', teamName: 'A' } });
    // Neither run got past the used-up parent: at most what was in flight when the total crossed the limit.
    expect(orgTeamSpentUsd(w.store, w.A.id)).toBeLessThanOrEqual(2 + 2);
    for (const a of w.app.approvals.list()) w.app.approvals.resolve(a.id, { approved: false });
    await Promise.all([r1.finished, r2.finished]);
  });
  it('at the moment of the check the database totals decide (levels are read fresh)', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.A.id, 2);
    await w.spend(w.inB.id, 1);
    expect(teamBudgetLevels(w.store, w.C.id, w.project.id)).toMatchObject([{ name: 'A', spentUsd: 1 }]);
    await w.spend(w.inC.id, 1);
    expect(teamBudgetLevels(w.store, w.B.id, w.project.id)).toMatchObject([{ name: 'A', spentUsd: 2, budgetUsd: 2 }]);
  });
  it('writes a budget warning per level at 80%, once', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.A.id, 5);
    setOrgTeamBudget(w.store, w.B.id, 10);
    w.store.setProjectBudget(w.project.id, 100);
    await w.spend(w.inA.id, 4.2);
    w.state.turns = 0;
    await w.app.startRun(w.inB.id, 'x').finished;    const rows = w.store.db.prepare("SELECT detail FROM audit_log WHERE action = 'budget warning'").all() as { detail: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toMatch(/team A/);
  });
});

describe('floating agents and unbudgeted teams', () => {
  it('a floating agent has the project budget only', async () => {
    const w = await world();
    setOrgTeamBudget(w.store, w.A.id, 1);
    expect(teamBudgetLevels(w.store, null, w.project.id)).toEqual([]);
    w.store.setProjectBudget(w.project.id, 50);
    expect(teamBudgetLevels(w.store, null, w.project.id)).toMatchObject([{ kind: 'project', budgetUsd: 50 }]);
    // a run by a floating agent is not stopped by the team budget
    await w.spend(w.inB.id, 5);
    const floating = await w.app.addAgent(w.project.id, w.t.id, 'Float');
    w.store.db.prepare('UPDATE agent_instances SET team_id = NULL WHERE id = ?').run(floating.id);
    w.state.turns = 2;
    expect((await w.app.startRun(floating.id, 'x').finished).status).toBe('succeeded');
    expect(w.app.approvals.list()).toHaveLength(0);
  });
  it('with no team budgets nothing changes: one run finishes without asking', async () => {
    const w = await world();
    w.state.turns = 3;
    expect((await w.app.startRun(w.inB.id, 'x').finished).status).toBe('succeeded');
  });
});
