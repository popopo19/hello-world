import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentInstance } from '../src/shared/types';
import type { CloneApi } from '../src/core/calls';
import type { RuntimeContext } from '../src/core/runtime/types';
import { FakeRuntime, makeRepo, perms, setup, withTools } from './helpers';

const talk = perms({ list_agents: 'allow', ask_agent: 'allow', get_task_status: 'allow' });
type Loop = (s: FakeRuntime, c: RuntimeContext) => Promise<string>;
type Call = (tool: string, a: object) => Promise<{ text: string; isError: boolean }>;

/**
 * `a` and `eng` float. Root teams Alpha (with sub-team Alpha/Squad) and Beta (with sub-team Beta/Squad). Same-named agents:
 * `eng` floating, in Alpha and in Beta; `dev` in both Squads.
 */
async function world(permissions = talk) {
  const agents: Record<string, Loop> = {};
  const s = await setup({
    permissions,
    loop: (c, self) => agents[path.basename(c.worktree)]?.(self, c) ?? Promise.resolve(`answered by ${path.basename(c.worktree)}`),
  });
  s.app.store.db.exec('DROP INDEX instance_name');
  const teams: Record<string, string> = {};
  for (const [key, name, parent] of [['alpha', 'Alpha', null], ['beta', 'Beta', null], ['squadA', 'Squad', 'alpha'], ['squadB', 'Squad', 'beta']] as const) {
    teams[key] = (await s.app.orgTeams.create({ projectId: s.project.id, parentTeamId: parent ? teams[parent]! : null, name, repoPath: makeRepo(path.join(s.dir, key)) })).id;
  }
  const ids: Record<string, string> = {};
  const add = async (key: string, name: string, team?: string) => {
    ids[key] = (await s.app.addAgent(s.project.id, s.t.id, key)).id;
    if (team) await s.app.orgTeams.moveAgent(ids[key]!, teams[team]!);
    else s.app.store.db.prepare('UPDATE agent_instances SET team_id = NULL WHERE id = ?').run(ids[key]);
    s.app.store.db.prepare('UPDATE agent_instances SET name = ? WHERE id = ?').run(name, ids[key]);
  };
  await add('a', 'a');
  await add('floatEng', 'eng');
  await add('alphaEng', 'eng', 'alpha');
  await add('betaEng', 'eng', 'beta');
  await add('lead', 'lead', 'alpha');
  await add('devA', 'dev', 'squadA');
  await add('devB', 'dev', 'squadB');
  // the whole project is in reach unless a test narrows it
  const reach = (key: string, value: 'team' | 'siblings' | 'org') => s.app.store.updateOwnPermissions(ids[key]!, (p) => { p.reach = value; });
  for (const key of Object.keys(ids)) reach(key, 'org');
  const me = (key: string): AgentInstance => s.app.store.getInstance(ids[key]!);
  const who = (from: string, name: string) => {
    const found = s.app.calls.resolve(me(from), name);
    return found && Object.keys(ids).find((k) => ids[k] === found.agent.id);
  };
  /** Runs `from` once, making tool calls as that agent. */
  const as = async (from: string, fn: (call: Call) => Promise<string>) => {
    agents[path.basename(me(from).worktreePath)] = (_s, c) => withTools(c.mcpSocket, fn);
    return (await s.app.startRun(ids[from]!, 'go').finished).output!;
  };
  return { ...s, ids, teams, me, who, as, reach, agents };
}

describe('a name never picks the wrong agent', () => {
  it('a plain name means the agent in the own team first, else the only one', async () => {
    const t = await world();
    expect(t.who('lead', 'eng')).toBe('alphaEng');
    expect(t.who('a', 'eng')).toBe('floatEng');
    expect(t.who('a', 'lead')).toBe('lead');
    expect(t.who('lead', 'ENG')).toBe('alphaEng');
  });

  it('refuses an ambiguous name, listing qualified forms and ids', async () => {
    const t = await world();
    expect(() => t.who('a', 'dev')).toThrow(/more than one agent/);
    const why = (() => { try { t.who('a', 'dev'); return ''; } catch (e) { return (e as Error).message; } })();
    expect(why).toContain(`Alpha/Squad/dev, id ${t.ids.devA}`);
    expect(why).toContain(`Beta/Squad/dev, id ${t.ids.devB}`);
    expect(() => t.who('a', 'Squad/dev')).toThrow(/more than one agent/);
  });

  it('takes Team/Name, a parent path, floating/Name and the id; never drops a qualifier', async () => {
    const t = await world();
    expect(t.who('a', 'Beta/eng')).toBe('betaEng');
    expect(t.who('lead', 'floating/eng')).toBe('floatEng');
    expect(t.who('a', 'Beta/Squad/dev')).toBe('devB');
    expect(t.who('a', 'alpha / squad / DEV')).toBe('devA');
    expect(t.who('a', t.ids.betaEng!)).toBe('betaEng');
    for (const wrong of ['Gamma/eng', 'Squad/eng', 'Beta/lead', 'Gamma/Squad/dev', '/eng']) expect(t.who('a', wrong)).toBeUndefined();
  });

  it('does not widen reach: hidden agents are neither picked nor named', async () => {
    const t = await world();
    t.reach('lead', 'team');
    expect(t.who('lead', 'Beta/eng')).toBeUndefined();
    expect(t.who('lead', t.ids.betaEng!)).toBeUndefined();
    expect(t.who('lead', 'dev')).toBeUndefined();
    expect(t.app.calls.listAgents(t.project.id, t.ids.lead!).map((x) => x.name)).toEqual(['eng']);
  });

  it('list_agents gives the id and the name that reaches each agent', async () => {
    const t = await world();
    const list = t.app.calls.listAgents(t.project.id, t.ids.lead!);
    const name = (key: string) => list.find((x) => x.id === t.ids[key])!.name;
    expect(name('alphaEng')).toBe('eng');
    expect(name('betaEng')).toBe('Beta/eng');
    expect(name('floatEng')).toBe('floating/eng');
    expect(name('devA')).toBe('Alpha/Squad/dev');
    for (const x of list) expect(t.app.calls.resolve(t.me('lead'), x.name)!.agent.id).toBe(x.id);
    expect(t.app.calls.displayName(t.ids.betaEng!)).toBe('Beta/eng');
    expect(t.app.calls.displayName(t.ids.lead!)).toBe('lead');
  });

  it('a same-named agent in another team can be called; the own name cannot', async () => {
    const t = await world();
    const ask = (name: string) => t.as('alphaEng', async (call) => (await call('ask_agent', { name, message: 'hi', reason: 'r' })).text);
    expect(await ask('eng')).toContain('cannot call yourself');
    expect(await ask('Alpha/eng')).toContain('cannot call yourself');
    expect(await ask('Beta/eng')).toContain('answered by betaeng');
    expect(await ask(t.ids.floatEng!)).toContain('answered by floateng');
  });

  it('two same-named groups: own team first, qualified for the other', async () => {
    const t = await world();
    const add = async (key: string, team: string) => {
      t.ids[key] = (await t.app.addAgent(t.project.id, t.t.id, key)).id;
      await t.app.orgTeams.moveAgent(t.ids[key]!, t.teams[team]!);
      t.app.store.db.prepare('UPDATE agent_instances SET name = ?, clone_index = 2 WHERE id = ?').run('eng 2', t.ids[key]);
    };
    await add('alphaTwo', 'alpha');
    await add('betaTwo', 'beta');
    const groups = [[t.ids.alphaEng!, t.ids.alphaTwo!], [t.ids.betaEng!, t.ids.betaTwo!]];
    const get = (id: string) => t.app.store.getInstance(id);
    const groupOf = (id: string) => groups.find((g) => g.includes(id)) ?? [id];
    const api: CloneApi = {
      headOf: (id) => get(groupOf(id)[0]!),
      listGroup: (id) => groupOf(id).map(get),
      pickIdleClone: (id) => get(groupOf(id)[0]!),
      cloneName: (head, i) => `${head.name} ${i}`,
    };
    t.app.clones = api;
    expect(t.app.calls.resolve(t.me('lead'), 'eng')).toMatchObject({ group: true, agent: { id: t.ids.alphaEng } });
    expect(t.app.calls.resolve(t.me('lead'), 'Beta/eng')).toMatchObject({ group: true, agent: { id: t.ids.betaEng } });
    expect(t.app.calls.resolve(t.me('lead'), 'eng 2')).toMatchObject({ group: false, agent: { id: t.ids.alphaTwo } });
    expect(t.app.calls.resolve(t.me('lead'), t.ids.betaEng!)).toMatchObject({ group: false });
    const beta = t.app.calls.listAgents(t.project.id, t.ids.lead!).find((x) => x.id === t.ids.betaTwo)!;
    expect(beta).toMatchObject({ name: 'Beta/eng 2', group: 'Beta/eng' });
  });

  it('keeps non-Latin and long names apart', async () => {
    const t = await world();
    const team = (id: string, name: string) => t.app.store.db.prepare('UPDATE org_teams SET name = ? WHERE id = ?').run(name, id);
    const rename = (key: string, name: string) => t.app.store.db.prepare('UPDATE agent_instances SET name = ? WHERE id = ?').run(name, t.ids[key]);
    team(t.teams.alpha!, 'Альфа');
    team(t.teams.beta!, 'Бета');
    expect(t.who('a', 'бета / ENG')).toBe('betaEng');
    expect(t.who('a', 'Бета!/eng')).toBe('betaEng');
    expect(t.who('a', 'Гамма/eng')).toBeUndefined();
    rename('devA', '设计');
    rename('devB', 'テスト 2');
    expect(t.who('a', '设计!')).toBe('devA');
    for (const wrong of ['开发', '设计 2', '!!!', '!!!/eng']) expect(t.who('a', wrong)).toBeUndefined();
    rename('devA', `${'x'.repeat(40)} one`);
    expect(t.who('a', `${'x'.repeat(40)} two`)).toBeUndefined();
  });

  it('refuses a string that is both a literal name with "/" and a qualified form', async () => {
    const t = await world();
    t.app.store.db.prepare('UPDATE agent_instances SET name = ? WHERE id = ?').run('Beta/eng', t.ids.lead);
    const why = (() => { try { t.who('alphaEng', 'Beta/eng'); return ''; } catch (e) { return (e as Error).message; } })();
    expect(why).toContain('more than one agent');
    expect(why).toContain(`id ${t.ids.lead}`);
    expect(why).toContain(`id ${t.ids.betaEng}`);
    expect(t.app.calls.displayName(t.ids.betaEng!)).toBe('/Beta/eng');
    for (const x of t.app.calls.listAgents(t.project.id, t.ids.alphaEng!)) expect(t.app.calls.resolve(t.me('alphaEng'), x.name)!.agent.id).toBe(x.id);
  });

  it('"/Team/Name" means the root team only, so its group stays addressable', async () => {
    const t = await world();
    // Root "Alpha" and "Beta/Alpha" both hold the group "eng"; the caller floats.
    t.app.store.db.prepare('UPDATE org_teams SET name = ? WHERE id = ?').run('Alpha', t.teams.squadB);
    await t.app.orgTeams.moveAgent(t.ids.betaEng!, t.teams.squadB!);
    for (const [key, team] of [['rootTwo', 'alpha'], ['nestedTwo', 'squadB']] as const) {
      t.ids[key] = (await t.app.addAgent(t.project.id, t.t.id, key)).id;
      await t.app.orgTeams.moveAgent(t.ids[key]!, t.teams[team]!);
      t.app.store.db.prepare('UPDATE agent_instances SET name = ?, clone_index = 2 WHERE id = ?').run('eng 2', t.ids[key]);
    }
    const groups = [[t.ids.alphaEng!, t.ids.rootTwo!], [t.ids.betaEng!, t.ids.nestedTwo!]];
    const get = (id: string) => t.app.store.getInstance(id);
    const groupOf = (id: string) => groups.find((g) => g.includes(id)) ?? [id];
    t.app.clones = {
      headOf: (id) => get(groupOf(id)[0]!),
      listGroup: (id) => groupOf(id).map(get),
      pickIdleClone: (id) => get(groupOf(id)[0]!),
      cloneName: (head, i) => `${head.name} ${i}`,
    };
    expect(() => t.who('a', 'Alpha/eng')).toThrow(/\/Alpha\/eng \(group\)/);
    expect(t.app.calls.resolve(t.me('a'), '/Alpha/eng')).toMatchObject({ group: true, agent: { id: t.ids.alphaEng } });
    expect(t.app.calls.resolve(t.me('a'), 'Beta/Alpha/eng')).toMatchObject({ group: true, agent: { id: t.ids.betaEng } });
    const list = t.app.calls.listAgents(t.project.id, t.ids.a!);
    expect(list.find((x) => x.id === t.ids.rootTwo)).toMatchObject({ name: '/Alpha/eng 2', group: '/Alpha/eng' });
  });

  it('after a rename while the prompt is open, the agent shown is the one called', async () => {
    const t = await world(perms({ list_agents: 'allow', ask_agent: 'ask' }));
    const run = t.as('a', async (call) => (await call('ask_agent', { name: 'lead', message: 'hi', reason: 'r' })).text);
    await vi.waitFor(() => expect(t.app.approvals.list()).toHaveLength(1));
    expect(t.app.approvals.list()[0]!.summary).toBe('ask lead: hi');
    const rename = (key: string, name: string) => t.app.store.db.prepare('UPDATE agent_instances SET name = ? WHERE id = ?').run(name, t.ids[key]);
    rename('lead', 'boss');
    rename('devA', 'lead');
    t.app.approvals.resolve(t.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    expect(await run).toContain('answered by lead'); // the worktree of the agent first meant, not devA's
  });

  it('refuses when the agent shown is gone or out of reach by the time it is approved', async () => {
    const t = await world(perms({ list_agents: 'allow', ask_agent: 'ask' }));
    const run = t.as('a', async (call) => (await call('ask_agent', { name: 'Beta/eng', message: 'hi', reason: 'r' })).text);
    await vi.waitFor(() => expect(t.app.approvals.list()).toHaveLength(1));
    expect(t.app.approvals.list()[0]!.summary).toBe('ask Beta/eng: hi');
    t.reach('a', 'team');
    t.app.approvals.resolve(t.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    expect(await run).toContain('no agent named "Beta/eng"');
  });
});
