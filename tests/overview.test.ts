import { describe, expect, it } from 'vitest';
import type { AppState } from '../src/shared/api';
import type { AgentInstance, InstanceStatus, Project, StandaloneAgent, UsageRow } from '../src/shared/types';
import { localDay, overview } from '../src/renderer/overview';

const project = (id: string, budgetUsd: number | null = null): Project => ({ id, name: id.toUpperCase(), slug: id, repoPath: '/r', defaultBranch: 'main', budgetUsd, protectedBranches: [], mergeTargets: [] });
const agent = (id: string, projectId: string, status: InstanceStatus): AgentInstance =>
  ({ id, projectId, templateId: 't', name: id, status, worktreePath: '', gitDir: '', branch: '', overrides: { modes: {}, commands: [] },
    templatePermissions: { modes: {}, commands: [] },
    templateConfig: { name: id, description: '', systemPrompt: '', runtime: 'fake', provider: 'x', model: 'm', permissions: { modes: {}, commands: [] }, budget: {} as never, expectedDurationMs: 0 } });
const solo = (id: string, status: InstanceStatus): StandaloneAgent =>
  ({ id, name: id, templateId: 't', status, blank: false, folderKind: 'private', folderLabel: 'x', createdAt: 0, overrides: { modes: {}, commands: [] }, templatePermissions: { modes: {}, commands: [] } });
const row = (projectId: string, day: string, costUsd: number, standalone?: true): UsageRow =>
  ({ projectId, agentId: 'a', agent: 'a', day, model: 'm', inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd, ...(standalone ? { standalone } : {}) });
const state = (projects: Project[], agents: AgentInstance[]): AppState => ({ templates: [], teams: [], projects, orgTeams: [], agents, clones: [], approvals: [], agentDecisions: [], overdue: [] });

describe('home overview', () => {
  it('shows a group of clones as one row with its count, and counts every member in the project', () => {
    const head: AgentInstance = { ...agent('e', 'p', 'running'), name: 'Engineer', cloneCount: 4, groupStatus: { total: 4, working: 1, waiting: 1, idle: 2 } };
    const o = overview(state([project('p')], [head]), [], [], '2026-12-10');
    expect(o.agentsUp.map((a) => [a.name, a.state, a.words])).toEqual([['Engineer (1/4)', 'working', 'Working, 1 needs you']]);
    expect(o.runningProjects).toEqual([{ id: 'p', name: 'P', working: 1, waiting: 1, dot: 'waiting' }]);
  });

  it('tells agents of the same name in different teams apart', () => {
    const team = (id: string, name: string) => ({ id, name, projectId: 'p', parentTeamId: null }) as AppState['orgTeams'][number];
    const engineer = (id: string, teamId: string): AgentInstance => ({ ...agent(id, 'p', 'running'), name: 'Engineer', teamId });
    const head: AgentInstance = { ...engineer('b', 't2'), cloneCount: 4, groupStatus: { total: 4, working: 1, waiting: 0, idle: 3 } };
    const o = overview({ ...state([project('p')], [engineer('a', 't1'), head]), orgTeams: [team('t1', 'Red'), team('t2', 'Blue')] }, [], [], 'd');
    expect(o.agentsUp.map((a) => a.name)).toEqual(['Engineer (Blue) (1/4)', 'Engineer (Red)']);
  });

  it('is empty when nothing runs and nothing was used', () => {
    const o = overview(state([project('p')], [agent('a', 'p', 'idle')]), [solo('s', 'idle')], [], '2026-12-10');
    expect(o.agentsUp).toEqual([]);
    expect(o.runningProjects).toEqual([]);
    expect(o.usage).toEqual({ today: 0, allTime: 0, lines: [], moreLines: 0, warnings: [] });
  });

  it('lists working and waiting agents (project and standalone), waiting first, and never idle or paused ones', () => {
    const o = overview(state([project('p'), project('q')], [agent('w', 'p', 'running'), agent('i', 'p', 'idle'), agent('z', 'q', 'waiting-for-approval'), agent('pa', 'q', 'paused')]),
      [solo('s1', 'running'), solo('s2', 'waiting-for-approval'), solo('s3', 'idle')], [], '2026-12-10');
    expect(o.agentsUp.map((a) => [a.name, a.state, a.place, a.standalone])).toEqual([
      ['s2', 'waiting', 'Standalone', true], ['z', 'waiting', 'Q', false], ['s1', 'working', 'Standalone', true], ['w', 'working', 'P', false],
    ]);
    expect(o.runningProjects).toEqual([{ id: 'q', name: 'Q', working: 0, waiting: 1, dot: 'waiting' }, { id: 'p', name: 'P', working: 1, waiting: 0, dot: 'working' }]);
  });

  it('counts several agents of one project once, and standalone agents never make a project', () => {
    const o = overview(state([project('p')], [agent('a', 'p', 'running'), agent('b', 'p', 'running'), agent('c', 'p', 'waiting-for-approval')]), [solo('s', 'running')], [], 'd');
    expect(o.runningProjects).toEqual([{ id: 'p', name: 'P', working: 2, waiting: 1, dot: 'waiting' }]);
    expect(o.agentsUp).toHaveLength(4);
  });

  it('totals today and all time, by project and standalone, largest first', () => {
    const rows = [row('p', '2026-12-10', 1), row('p', '2026-12-09', 2), row('q', '2026-12-10', 0.5), row('', '2026-12-10', 4, true), row('', '2026-12-01', 1, true)];
    const o = overview(state([project('p'), project('q')], []), [], rows, '2026-12-10');
    expect(o.usage.today).toBeCloseTo(5.5);
    expect(o.usage.allTime).toBeCloseTo(8.5);
    expect(o.usage.lines.map((l) => [l.label, l.cost, l.standalone])).toEqual([['Standalone agents', 5, true], ['P', 3, false], ['Q', 0.5, false]]);
  });

  it('keeps a short breakdown', () => {
    const projects = ['a', 'b', 'c', 'd', 'e', 'f'].map((i) => project(i));
    const o = overview(state(projects, []), [], projects.map((p, i) => row(p.id, 'd', i + 1)), 'd');
    expect(o.usage.lines).toHaveLength(4);
    expect(o.usage.moreLines).toBe(2);
  });

  it('warns near and over a project budget, ignoring standalone spend and unlimited projects', () => {
    const rows = [row('p', 'd', 8.5), row('q', 'd', 10), row('r', 'd', 1), row('', 'd', 99, true)];
    const o = overview(state([project('p', 10), project('q', 10), project('r', 10), project('u')], []), [], rows, 'd');
    expect(o.usage.warnings).toEqual([
      { projectId: 'p', name: 'P', spent: 8.5, budget: 10, over: false },
      { projectId: 'q', name: 'Q', spent: 10, budget: 10, over: true },
    ]);
  });

  it('warns at exactly 80% of a budget, not just below it', () => {
    const at = overview(state([project('p', 10)], []), [], [row('p', 'd', 8)], 'd');
    expect(at.usage.warnings).toEqual([{ projectId: 'p', name: 'P', spent: 8, budget: 10, over: false }]);
    const below = overview(state([project('p', 10)], []), [], [row('p', 'd', 7.99)], 'd');
    expect(below.usage.warnings).toEqual([]);
  });

  it('names an agent whose project is missing "Unknown project", without making a running project', () => {
    const o = overview(state([project('p')], [agent('x', 'gone', 'running')]), [], [], 'd');
    expect(o.agentsUp.map((a) => [a.name, a.place])).toEqual([['x', 'Unknown project']]);
    expect(o.runningProjects).toEqual([]);
  });

  it('formats the local day like the usage rows', () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });
});
