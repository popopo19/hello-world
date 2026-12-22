import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { planCloneMerge } from '../src/core/clone-merge';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import { makeRepo, setup, template } from './helpers';

/** The setup project with its root team (where "Worker" is) and two more, whose names slugify alike. */
async function world() {
  const s = await setup();
  const team = (name: string, dir: string) => s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name, repoPath: makeRepo(path.join(s.dir, dir)) });
  const second = await team('QA team', 'second');
  const third = await team('qa-team', 'third');
  const root = s.agent.teamId!;
  const all = () => s.app.store.listInstances();
  const inTeam = (id: string) => all().filter((a) => a.teamId === id).map((a) => a.name).sort();
  const add = (teamId: string, name: string, clones?: number) => s.app.addAgent(s.project.id, s.t.id, name, { teamId }, clones);
  const rename = (id: string, name: string) => {
    const { config } = s.app.identities.get(id);
    return s.app.identities.save(id, { ...config, name });
  };
  return { ...s, root, second, third, all, inTeam, add, rename };
}

describe('the same names in different teams', () => {
  it('adds a starter pack with clones to three teams, each complete and separate', async () => {
    const s = await world();
    const pack = s.app.teams.save({ id: null, name: 'Pack', members: [
      { ...template(), name: 'Engineer', id: null, clones: 3 },
      { ...template(), name: 'Reviewer', id: null },
    ] });
    for (const teamId of [s.root, s.second.id, s.third.id]) {
      await s.app.addTeam(s.project.id, pack.id, { teamId });
      expect(s.inTeam(teamId).filter((n) => n !== 'Worker')).toEqual(['Engineer', 'Engineer 2', 'Engineer 3', 'Reviewer']);
    }
    const added = s.all().filter((a) => a.name !== 'Worker');
    expect(added).toHaveLength(12);
    for (const key of ['id', 'worktreePath', 'branch', 'gitDir'] as const) expect(new Set(added.map((a) => a[key])).size).toBe(12);
    for (const a of added) expect(fs.existsSync(a.worktreePath)).toBe(true);
    await expect(s.app.addTeam(s.project.id, pack.id, { teamId: s.second.id })).rejects.toThrow('This team already has every agent');
  });

  it('refuses a starter pack whose clone names are taken before creating anything', async () => {
    const s = await world();
    await s.add(s.second.id, 'engineer 2');
    const pack = s.app.teams.save({ id: null, name: 'Pack', members: [
      { ...template(), name: 'Reviewer', id: null },
      { ...template(), name: 'Engineer', id: null, clones: 2 },
    ] });
    await expect(s.app.addTeam(s.project.id, pack.id, { teamId: s.second.id })).rejects.toThrow('already has an agent named "engineer 2"');
    expect(s.inTeam(s.second.id)).toEqual(['engineer 2']);
  });

  it('allows add, rename and clone across teams and refuses them within one', async () => {
    const s = await world();
    const other = await s.add(s.second.id, 'worker');
    await expect(s.add(s.second.id, 'WORKER')).rejects.toThrow('This team already has an agent named');
    const editor = await s.add(s.second.id, 'Editor');
    expect(() => s.rename(editor.id, 'WORKER')).toThrow('Another agent in this team is already called worker.');
    s.rename(s.agent.id, 'Editor');
    expect(s.app.store.getInstance(s.agent.id).name).toBe('Editor');

    await s.app.setCloneCount(other.id, 2);
    await s.app.setCloneCount(s.agent.id, 2);
    expect(s.inTeam(s.root)).toEqual(['Editor', 'Editor 2']);

    await s.add(s.third.id, 'Writer 2');
    const writer = await s.add(s.third.id, 'Writer');
    const before = s.all().length;
    await expect(s.app.setCloneCount(writer.id, 3)).rejects.toThrow('already has an agent named "Writer 2"');
    await expect(s.add(s.third.id, 'Fresh', 1001)).rejects.toThrow('whole number');
    expect(s.all().filter((a) => a.name.startsWith('Writer'))).toHaveLength(2);
    expect(s.all().length).toBe(before + 1); // "Fresh" itself, as before this change: only its bad clone count is refused
  });

  it('refuses a move into a team that has the name, clones included, leaving everything in place', async () => {
    const s = await world();
    await s.app.setCloneCount(s.agent.id, 2);
    await s.add(s.second.id, 'worker 2');
    const before = s.app.clones.listGroup(s.agent.id);
    await expect(s.app.moveAgentToTeam({ instanceId: s.agent.id, teamId: s.second.id })).rejects.toThrow('Team QA team already has an agent named worker 2. Rename one of them first.');
    expect(s.app.clones.listGroup(s.agent.id)).toEqual(before);
    for (const a of before) expect(fs.existsSync(a.worktreePath)).toBe(true);
    await s.app.moveAgentToTeam({ instanceId: s.agent.id, teamId: s.third.id });
    expect(s.inTeam(s.third.id)).toEqual(['Worker', 'Worker 2']);
  });

  it('refuses a move to floating when a floating agent has the name', async () => {
    const s = await world();
    await s.app.addAgent(s.project.id, s.t.id, 'Worker', { teamId: null, repoPath: makeRepo(path.join(s.dir, 'float')) });
    const repoPath = makeRepo(path.join(s.dir, 'float2'));
    await expect(s.app.moveAgentToTeam({ instanceId: s.agent.id, teamId: null, repoPath })).rejects.toThrow('without a team named Worker. Rename one of them first.');
    expect(s.app.store.getInstance(s.agent.id)).toMatchObject({ teamId: s.root, worktreePath: s.agent.worktreePath });
  });

  it('never merges numbered agents of different teams', async () => {
    const s = await world();
    await s.add(s.root, 'Dev 1');
    await s.add(s.second.id, 'Dev 2');
    await s.add(s.third.id, 'Dev'); // the merged name, taken only in another team
    expect(planCloneMerge(s.app.store.db)).toEqual({ merges: [], skipped: [], proposals: [] });
    await s.add(s.root, 'Dev 2');
    const plan = planCloneMerge(s.app.store.db);
    expect(plan.skipped).toEqual([]);
    expect(plan.merges).toHaveLength(1);
    expect(plan.merges[0]).toMatchObject({ teamId: s.root, base: 'Dev' });
  });

  it('migrates an existing database, keeping its rows', () => {
    const at = MIGRATIONS.findIndex((m) => m.includes('COALESCE(team_id'));
    const db = new Database(':memory:');
    migrate(db, MIGRATIONS.slice(0, at));
    const add = (id: string, team: string | null, name: string) => db.prepare(
      `INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at, team_id) VALUES (?, 'p', 't', ?, '', '', '', '{}', 0, ?)`,
    ).run(id, name, team);
    db.pragma('foreign_keys = OFF');
    add('a', 'one', 'Worker');
    add('b', null, 'Editor');
    expect(() => add('c', 'two', 'Worker')).toThrow(/UNIQUE/);
    migrate(db);
    add('c', 'two', 'Worker');
    expect(() => add('d', 'two', 'Worker')).toThrow(/UNIQUE/);
    expect(() => add('e', null, 'Editor')).toThrow(/UNIQUE/);
    expect((db.prepare('SELECT COUNT(*) n FROM agent_instances').get() as { n: number }).n).toBe(3);
  });
});
