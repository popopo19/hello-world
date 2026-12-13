import { describe, expect, it } from 'vitest';
import { setup } from './helpers';

const usage = (cost: number, input = 100, output = 50) => ({ model: 'm', inputTokens: input, outputTokens: output, cachedTokens: 9_000, costUsd: cost });

describe('agent usage (for the agent page header)', () => {
  it('a new agent has spent nothing; no run yet', async () => {
    const w = await setup();
    expect(w.app.agentUsage(w.agent.id)).toEqual({ run: null, total: { costUsd: 0, tokens: 0 }, budgetUsd: null, budgetPercent: null });
  });

  it('says n/a (null) where the runtime reported no usage, not zero', async () => {
    const w = await setup();
    const run = w.app.store.createRun(w.agent.id, w.app.store.getTemplate(w.t.id), 'go');
    w.app.store.finishRun(run.id, 'succeeded', 'ok', null);
    expect(w.app.agentUsage(w.agent.id)).toMatchObject({ run: { running: false, costUsd: null, tokens: null }, total: { costUsd: null, tokens: null } });
  });

  it('sums the latest run and all runs; cached tokens are not counted', async () => {
    const w = await setup();
    const t = w.app.store.getTemplate(w.t.id);
    const first = w.app.store.createRun(w.agent.id, t, 'one');
    w.app.store.addUsage(first.id, usage(0.5));
    w.app.store.finishRun(first.id, 'succeeded', 'ok', null);
    const second = w.app.store.createRun(w.agent.id, t, 'two');
    w.app.store.addUsage(second.id, usage(0.25, 10, 5));
    w.app.store.addUsage(second.id, usage(0.25, 10, 5));
    const u = w.app.agentUsage(w.agent.id);
    expect(u.run).toEqual({ running: false, costUsd: 0.5, tokens: 30 });
    expect(u.total).toEqual({ costUsd: 1, tokens: 180 });
    // another agent's spend is not counted
    const other = await w.app.addAgent(w.project.id, w.t.id, 'Other');
    expect(w.app.agentUsage(other.id).total).toEqual({ costUsd: 0, tokens: 0 });
  });

  it('shows the percent of the agent\'s task budget used by its latest run', async () => {
    const w = await setup();
    w.app.identities.save(w.agent.id, { ...w.app.identities.get(w.agent.id).config, budget: { perTaskUsd: 2 } });
    const run = w.app.store.createRun(w.agent.id, w.app.store.getTemplate(w.app.store.getInstance(w.agent.id).templateId), 'go');
    w.app.store.addUsage(run.id, usage(1.7));
    const u = w.app.agentUsage(w.agent.id);
    expect(u.budgetUsd).toBe(2);
    expect(u.budgetPercent).toBeCloseTo(85);
  });
});
