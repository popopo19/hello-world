import { describe, expect, it, vi } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { parsePermissions } from '../src/core/permissions/capabilities';
import { setup } from './helpers';

// Phase 4 window calls: team doc, budget, usage, per-team spending, and the reach field of a permission set.
async function world() {
  const s = await setup({ loop: async () => 'done' });
  const h = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: vi.fn() }) as unknown as Record<string, (...a: unknown[]) => any>;
  return { ...s, h };
}

describe('team doc, budget and usage calls', () => {
  it('reject bad shapes', async () => {
    const w = await world();
    const root = w.app.listOrgTeams(w.project.id)[0]!;
    for (const [name, args] of [
      ['setOrgTeamBudget', [root.id]], ['setOrgTeamBudget', [root.id, 0]], ['setOrgTeamBudget', [root.id, -1]], ['setOrgTeamBudget', [root.id, '5']],
      ['setOrgTeamBudget', [root.id, 5, 'x']], ['setOrgTeamBudget', ['', 5]], ['setOrgTeamDoc', [root.id]], ['setOrgTeamDoc', [root.id, 5]],
      ['setOrgTeamDoc', [root.id, 'x'.repeat(100_001)]], ['orgTeamUsage', [{}]], ['projectUsageByTeam', [7]], ['projectUsageByTeam', ['no-such-project']],
    ] as [string, unknown[]][]) expect(() => w.h[name]!(...args), `${name} ${JSON.stringify(args).slice(0, 60)}`).toThrow();
  });

  it('save a doc and a budget, and warn (only) when a slice is above the parent', async () => {
    const w = await world();
    const root = w.app.listOrgTeams(w.project.id)[0]!;
    expect(w.h.setOrgTeamDoc!(root.id, '# Rules').doc).toBe('# Rules');
    expect(w.h.setOrgTeamBudget!(root.id, 4)).toMatchObject({ team: { budget: { usd: 4 } }, warning: null });
    expect(w.h.orgTeamUsage!(root.id)).toMatchObject({ spentUsd: 0, budgetUsd: 4, remainingUsd: 4, percent: 0 });
    expect(w.h.setOrgTeamBudget!(root.id, null)).toMatchObject({ team: { budget: { usd: null } } });
    expect(w.h.projectUsageByTeam!(w.project.id)).toEqual([expect.objectContaining({ teamId: root.id, spentUsd: 0, budgetUsd: null })]);
    const log = w.app.store.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'team %'").all() as { action: string }[];
    expect(log.map((r) => r.action)).toEqual(expect.arrayContaining(['team doc changed', 'team budget changed']));
  });
});

describe('reach in a permission set', () => {
  it('is optional and only team, siblings or org', () => {
    expect(parsePermissions({ modes: {}, commands: [] })).toEqual({ modes: {}, commands: [] });
    expect(parsePermissions({ modes: {}, commands: [], reach: 'org' }).reach).toBe('org');
    expect(() => parsePermissions({ modes: {}, commands: [], reach: 'everyone' })).toThrow();
  });
});
