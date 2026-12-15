import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { inReach } from '../src/core/calls';
import { effectivePermissions, parsePermissions } from '../src/core/permissions/capabilities';
import type { RuntimeContext } from '../src/core/runtime/types';
import { reachOf, type PermissionSet, type Reach } from '../src/shared/types';
import { makeRepo, perms, setup, withTools } from './helpers';

const tools = perms({ list_agents: 'allow', ask_agent: 'allow', assign_task: 'allow', get_task_status: 'allow', read_default_branch: 'allow', merge: 'allow', git_commit: 'allow' });

/**
 * Teams:  R (root) -> A -> A1 -> A1x ; R -> B -> B1 ; R2 (another root). Floating: f1, f2.
 * Agents: r (R), a and a2 (A), a1 (A1), a1x (A1x), b (B), b1 (B1), r2 (R2), f1, f2.
 */
async function world() {
  const behaviour: Record<string, (c: RuntimeContext) => Promise<string>> = {};
  const seen: Record<string, RuntimeContext[]> = {};
  const s = await setup({
    permissions: tools,
    loop: async (c) => {
      const name = s.app.store.listInstances().find((i) => i.worktreePath === c.worktree)!.name;
      (seen[name] ??= []).push(c);
      return behaviour[name] ? behaviour[name]!(c) : `${name} here`;
    },
  });
  const repo = (n: string) => makeRepo(path.join(s.dir, n));
  const team = (name: string, parent: string | null) =>
    s.app.orgTeams.create({ projectId: s.project.id, parentTeamId: parent, name, repoPath: repo(name) });
  const R = s.app.orgTeams.list(s.project.id)[0]!;
  const A = await team('A', R.id), A1 = await team('A1', A.id), A1x = await team('A1x', A1.id), B = await team('B', R.id), B1 = await team('B1', B.id);
  const R2 = await team('R2', null);
  const ids: Record<string, string> = { r: s.agent.id };
  s.app.store.db.prepare('UPDATE agent_instances SET name = ? WHERE id = ?').run('r', s.agent.id);
  const add = async (name: string, t: { id: string } | null) => {
    ids[name] = (await s.app.addAgent(s.project.id, s.t.id, name)).id;
    if (t) await s.app.orgTeams.moveAgent(ids[name]!, t.id);
    else await s.app.orgTeams.moveAgent(ids[name]!, null, repo(`own-${name}`));
  };
  for (const [n, t] of [['a', A], ['a2', A], ['a1', A1], ['a1x', A1x], ['b', B], ['b1', B1], ['r2', R2], ['f1', null], ['f2', null]] as const) await add(n, t);
  const setReach = (name: string, reach: Reach | undefined) => {
    const i = s.app.store.getInstance(ids[name]!);
    s.app.store.setOverrides(i.id, { ...i.overrides, reach });
  };
  const names = (who: string) => s.app.calls.reachable(s.app.store.getInstance(ids[who]!)).map((i) => i.name).sort();
  const run = async (who: string, fn: (call: (n: string, a: object) => Promise<{ text: string; isError: boolean }>) => Promise<string>) => {
    behaviour[who] = (c) => withTools(c.mcpSocket, fn);
    return (await s.app.startRun(ids[who]!, 'go').finished).output ?? '';
  };
  return { ...s, ids, setReach, names, run, seen, behaviour, teams: { R, A, A1, A1x, B, B1, R2 } };
}

describe('inReach (pure table)', () => {
  const teams = [
    { id: 'R', parentTeamId: null }, { id: 'A', parentTeamId: 'R' }, { id: 'A1', parentTeamId: 'A' }, { id: 'A1x', parentTeamId: 'A1' },
    { id: 'B', parentTeamId: 'R' }, { id: 'B1', parentTeamId: 'B' }, { id: 'R2', parentTeamId: null },
  ];
  const can = (from: string | null, to: string | null, reach: Reach) => inReach(teams, { teamId: from }, { teamId: to }, reach);
  it('team: own team only; floating reaches floating only', () => {
    expect(can('A', 'A', 'team')).toBe(true);
    for (const t of ['R', 'A1', 'B', 'B1', 'R2', null]) expect(can('A', t, 'team')).toBe(false);
    expect(can(null, null, 'team')).toBe(true);
    expect(can(null, 'A', 'team')).toBe(false);
    expect(can('A', null, 'team')).toBe(false);
  });
  it('siblings: own team, sub-teams at any depth, sibling teams but not their descendants', () => {
    for (const t of ['A', 'A1', 'A1x', 'B']) expect(can('A', t, 'siblings')).toBe(true);
    for (const t of ['R', 'B1', 'R2', null]) expect(can('A', t, 'siblings')).toBe(false);
    for (const t of ['R', 'A', 'A1', 'A1x', 'B', 'B1', 'R2']) expect(can('R', t, 'siblings')).toBe(true); // sub-teams at any depth and the other root
    expect(can('R', null, 'siblings')).toBe(false);
    expect(can('A1x', 'A1', 'siblings')).toBe(false); // a parent is not a sibling
    expect(can('B1', 'A', 'siblings')).toBe(false); // an uncle is not a sibling
  });
  it('siblings for a floating agent is the same as team', () => {
    expect(can(null, null, 'siblings')).toBe(true);
    expect(can(null, 'R', 'siblings')).toBe(false);
    expect(can('R', null, 'siblings')).toBe(false);
  });
  it('org: everyone', () => {
    for (const t of ['R', 'A', 'A1x', 'B1', 'R2', null]) expect(can('A', t, 'org')).toBe(true);
    expect(can(null, 'A', 'org')).toBe(true);
  });
  it('survives a broken team tree', () => {
    const loop = [{ id: 'X', parentTeamId: 'Y' }, { id: 'Y', parentTeamId: 'X' }, { id: 'Z', parentTeamId: null }];
    expect(inReach(loop, { teamId: 'Z' }, { teamId: 'X' }, 'siblings')).toBe(false);
    expect(inReach([], { teamId: 'Q' }, { teamId: 'P' }, 'siblings')).toBe(false);
  });
});

describe('permissions carry reach', () => {
  it('old data without reach parses and means team', () => {
    const p = parsePermissions({ modes: { ask_agent: 'allow' }, commands: [] });
    expect(p).not.toHaveProperty('reach');
    expect(reachOf(p)).toBe('team');
  });
  it('is strict', () => {
    expect(() => parsePermissions({ modes: {}, commands: [], reach: 'everyone' })).toThrow();
    expect(parsePermissions({ modes: {}, commands: [], reach: 'org' }).reach).toBe('org');
  });
  it('an override wins over the template, and absence falls back', () => {
    const t: PermissionSet = { modes: {}, commands: [], reach: 'siblings' };
    expect(effectivePermissions(t, { modes: {}, commands: [], reach: 'org' }).reach).toBe('org');
    expect(effectivePermissions(t, { modes: {}, commands: [] }).reach).toBe('siblings');
    expect(effectivePermissions({ modes: {}, commands: [] }, { modes: {}, commands: [] })).not.toHaveProperty('reach');
  });
});

describe('who an agent can reach', () => {
  it('team (the default)', async () => {
    const w = await world();
    expect(w.names('a')).toEqual(['a2']);
    expect(w.names('r')).toEqual([]);
    expect(w.names('f1')).toEqual(['f2']);
    expect(w.names('r2')).toEqual([]);
  });
  it('siblings', async () => {
    const w = await world();
    w.setReach('a', 'siblings');
    expect(w.names('a')).toEqual(['a1', 'a1x', 'a2', 'b']); // b1 is a sibling team's descendant: not reached
    w.setReach('r', 'siblings');
    expect(w.names('r')).toEqual(['a', 'a1', 'a1x', 'a2', 'b', 'b1', 'r2']);
    w.setReach('r2', 'siblings');
    expect(w.names('r2')).toEqual(['r']); // other root teams' own agents only
    w.setReach('f1', 'siblings');
    expect(w.names('f1')).toEqual(['f2']);
    w.setReach('a1x', 'siblings');
    expect(w.names('a1x')).toEqual([]);
  });
  it('org', async () => {
    const w = await world();
    w.setReach('a1x', 'org');
    expect(w.names('a1x')).toEqual(['a', 'a1', 'a2', 'b', 'b1', 'f1', 'f2', 'r', 'r2']);
    w.setReach('f1', 'org');
    expect(w.names('f1')).toContain('a1x');
  });
  it('the callee reach never blocks', async () => {
    const w = await world();
    w.setReach('a', 'org');
    expect(w.names('a')).toContain('f1');
    expect(w.names('f1')).toEqual(['f2']); // f1 still on team reach: a is out of its reach, but a can call f1
    expect(await w.run('a', async (call) => (await call('ask_agent', { name: 'f1', message: 'hi', reason: 'r' })).text)).toContain('f1 here');
  });
  it('moving an agent changes what it reaches at once', async () => {
    const w = await world();
    expect(w.names('b1')).toEqual([]);
    await w.app.orgTeams.moveAgent(w.ids.b1!, w.teams.A.id);
    expect(w.names('b1')).toEqual(['a', 'a2']);
  });
});

describe('what the tools show and refuse', () => {
  it('list_agents, the teammates prompt and the descriptions show exactly the callable agents with their team', async () => {
    const w = await world();
    w.setReach('a', 'siblings');
    let prompt = '';
    w.behaviour.a = async (c) => { prompt = c.systemPrompt; return withTools(c.mcpSocket, async (call) => (await call('list_agents', {})).text); };
    const out = await w.app.startRun(w.ids.a!, 'go').finished;
    const listed = JSON.parse(out.output!) as { name: string; team: string | null }[];
    expect(listed.map((l) => `${l.name}@${l.team}`).sort()).toEqual(['a1@A1', 'a1x@A1x', 'a2@A', 'b@B']);
    for (const hidden of ['b1', 'r2', 'f1', 'f2']) {
      expect(out.output).not.toContain(`"${hidden}"`);
      expect(prompt).not.toMatch(new RegExp(`- ${hidden} `));
    }
    expect(prompt).toContain('- a1x (team A1x)');
    expect(prompt).toContain('- b (team B)');
  });
  it('a refused ask names nobody, and looks the same as a missing agent', async () => {
    const w = await world();
    const refused = await w.run('a', async (call) => (await call('ask_agent', { name: 'b1', message: 'hi', reason: 'r' })).text);
    const missing = await w.run('a2', async (call) => (await call('ask_agent', { name: 'nobody', message: 'hi', reason: 'r' })).text);
    expect(refused).toContain('no agent named "b1" that you can call');
    expect(refused.replace('b1', 'X')).toBe(missing.replace('nobody', 'X'));
    for (const other of ['r2', 'f1', 'a2', '"b"']) expect(refused).not.toContain(other);
    expect(w.seen.b1).toBeUndefined();
  });
  it('assign_task, read_agent_work, update_branch and merge_branch cannot name an agent out of reach', async () => {
    const w = await world();
    const out = await w.run('a', async (call) => {
      const r = [
        await call('assign_task', { name: 'b1', task: 't', reason: 'r' }),
        await call('read_agent_work', { agent: 'b', path: 'README.md' }),
        await call('update_branch', { agent: 'f1', reason: 'r' }),
        await call('merge_branch', { agent: 'r', reason: 'r' }),
        await call('merge_branch', { agent: 'b1', target: 'x', reason: 'r' }),
      ];
      return JSON.stringify(r);
    });
    const r = JSON.parse(out) as { text: string; isError: boolean }[];
    for (const x of r) { expect(x.isError).toBe(true); expect(x.text).toContain('that you can'); }
    expect(w.app.store.listCalls(w.project.id)).toHaveLength(0);
  });
  it('the same tools work inside reach, including for itself', async () => {
    const w = await world();
    const out = await w.run('a', async (call) => (await call('read_agent_work', { agent: 'a2' })).text + (await call('read_agent_work', { agent: 'a' })).text);
    expect(out).toContain('Branch');
    expect(out).not.toContain('that you can reach');
  });
  it('get_task_status only answers for tasks the caller assigned, across teams too', async () => {
    const w = await world();
    w.setReach('a', 'org');
    const id = (await w.run('a', async (call) => (await call('assign_task', { name: 'b1', task: 't', reason: 'r' })).text)).match(/Task id: (\S+)/)![1]!;
    const other = await w.run('a2', async (call) => (await call('get_task_status', { taskId: id })).text);
    expect(other).toContain('You have not assigned a task');
  });
  it('a cross-team call is text only: the callee gets none of the caller\'s files', async () => {
    const w = await world();
    w.setReach('a', 'org');
    const callerFolder = w.app.store.getInstance(w.ids.a!).worktreePath;
    await w.run('a', async (call) => (await call('ask_agent', { name: 'f1', message: 'hi', reason: 'r' })).text);
    const c = w.seen.f1!.at(-1)!;
    expect(c.worktree).not.toBe(callerFolder);
    expect(JSON.stringify(c.readPaths ?? [])).not.toContain(callerFolder);
    expect(c.systemPrompt).not.toContain(callerFolder);
  });
  it('cross-team calls use the same limits: depth applies', async () => {
    const w = await world();
    w.setReach('a', 'org'); w.setReach('f1', 'org');
    w.behaviour.f1 = (c) => withTools(c.mcpSocket, async (call) => (await call('ask_agent', { name: 'r2', message: 'x', reason: 'r' })).text);
    w.app.settings.set({ maxCallDepth: 1 } as any);
    const out = await w.run('a', async (call) => (await call('ask_agent', { name: 'f1', message: 'hi', reason: 'r' })).text);
    expect(out).toContain('calls can only be 1 deep');
  });
});
