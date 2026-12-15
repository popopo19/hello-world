import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeEvent } from '../src/shared/types';
import { setOrgTeamBudget } from '../src/core/team-budget';
import { FakeRuntime, makeRepo, setup } from './helpers';

/** The first segment ends "out of budget" without having spent anything; the next one succeeds. */
class TripsFirst extends FakeRuntime {
  private n = 0;
  constructor() { super(async () => ''); }
  override async *run(): AsyncGenerator<RuntimeEvent> {
    yield { type: 'session', sessionId: 's' };
    if (this.n++ === 0) { yield { type: 'done', ok: false, output: '', error: 'budget', outOfBudget: true }; return; }
    yield { type: 'done', ok: true, output: 'done' };
  }
  override resume() { return this.run(); }
}

async function teamWorld(runtime: () => TripsFirst) {
  const s = await setup({ runtime });
  const root = s.app.orgTeams.list(s.project.id)[0]!;
  const A = await s.app.orgTeams.create({ projectId: s.project.id, parentTeamId: root.id, name: 'A', repoPath: makeRepo(path.join(s.dir, 'A')) });
  await s.app.orgTeams.moveAgent(s.agent.id, A.id);
  setOrgTeamBudget(s.app.store, A.id, 10); // nothing spent, project has no budget, no task budget
  return s;
}

describe('runtime trips over budget before any level is used up', () => {
  it('only a team budget applies: asks about the tightest level and does not throw', async () => {
    const rt = new TripsFirst(); // one instance: the runtime factory is called for every segment
    const s = await teamWorld(() => rt);
    const { finished } = s.app.startRun(s.agent.id, 'x');
    await vi.waitFor(() => expect(s.app.approvals.list()).toHaveLength(1));
    expect(s.app.approvals.list()[0]).toMatchObject({ kind: 'budget', payload: { scope: 'team', teamName: 'A', spent: 0, budget: 10 } });
    s.app.approvals.resolve(s.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    expect((await finished).status).toBe('succeeded');
  });
});

describe('a runtime that always reports "out of budget" without spending', () => {
  it('is stopped after a few segments instead of looping forever', async () => {
    const s = await teamWorld(() => new TripsFirst()); // a fresh runtime per segment, so every segment trips
    const { finished } = s.app.startRun(s.agent.id, 'x');
    await vi.waitFor(() => expect(s.app.approvals.list()).toHaveLength(1));
    s.app.approvals.resolve(s.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    const run = await finished;
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/kept reporting/);
  }, 20000);
});
