import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import { OrgTeams, normalisePath } from '../src/core/org-teams';
import { makeRepo, setup } from './helpers';

async function world() {
  const s = await setup({ loop: async () => 'done' });
  const removed: string[] = [];
  const teams = new OrgTeams(s.app.store, {
    removeAgent: async (id) => { removed.push(id); s.app.store.deleteInstance(id); },
    isBusy: (id) => s.app.isBusy(id),
  });
  const root = teams.list(s.project.id)[0]!;
  const repo = (n: string) => makeRepo(path.join(s.dir, n));
  return { ...s, teams, root, removed, repo };
}

describe('root team', () => {
  it('a team named at project creation is the root team; agents join it', async () => {
    const w = await world();
    const list = w.teams.list(w.project.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Demo', parentTeamId: null, repoPath: w.project.repoPath, defaultBranch: 'main', doc: '', budget: { usd: null } });
    expect(w.app.store.rootTeamId(w.project.id)).toBe(list[0]!.id);
    const row = w.app.store.db.prepare('SELECT team_id FROM agent_instances WHERE id = ?').get(w.agent.id) as { team_id: string };
    expect(row.team_id).toBe(list[0]!.id);
    const later = await w.app.addAgent(w.project.id, w.t.id, 'Second');
    expect((w.app.store.db.prepare('SELECT team_id FROM agent_instances WHERE id = ?').get(later.id) as any).team_id).toBe(list[0]!.id);
  });
  it('a project starts with no team unless one is named at creation', async () => {
    const w = await world();
    const named = await w.app.createProject('Named', w.repo('n'), 'main', '  Core crew ');
    expect(w.teams.list(named.id).map((t) => t.name)).toEqual(['Core crew']);
    const plain = await w.app.createProject('Plain', w.repo('p'), 'main');
    expect(w.teams.list(plain.id)).toEqual([]);
    await expect(w.app.addAgent(plain.id, w.t.id, 'Early')).rejects.toThrow(/no teams yet/);
    const blank = await w.app.createProject('Blank', w.repo('b'), 'main', '   ');
    expect(w.teams.list(blank.id)).toEqual([]);
  });
  it('the first team on the project folder becomes the root and keeps the branch settings made before it', async () => {
    const w = await world();
    const p = await w.app.createProject('Later', w.repo('later'), 'main');
    w.app.setProjectBranchSettings(p.id, { protectedBranches: ['stable'], mergeTargets: [] });
    // A team elsewhere is not the root: it has its own repository and settings.
    const side = await w.app.createOrgTeam({ projectId: p.id, parentTeamId: null, name: 'Side', repoPath: w.repo('side') });
    expect(w.app.store.rootTeamId(p.id)).toBeNull();
    expect(w.app.store.repoForTeam(side.id).protectedBranches).toEqual([]);
    const first = await w.app.createOrgTeam({ projectId: p.id, parentTeamId: null, name: 'Core', repoPath: p.repoPath });
    expect(w.app.store.rootTeamId(p.id)).toBe(first.id);
    expect(w.app.store.repoForTeam(first.id)).toMatchObject({ repoPath: p.repoPath, protectedBranches: ['stable'] });
    const agent = await w.app.addAgent(p.id, w.t.id, 'One');
    expect(agent).toMatchObject({ teamId: first.id, branch: 'agents/later/one' });
    await expect(w.app.createOrgTeam({ projectId: p.id, parentTeamId: null, name: 'Again', repoPath: p.repoPath })).rejects.toThrow(/already used by the team Core/);
  }, 30000);
  it('after creation the team row, not projects.repo_path, decides an agent\'s repository (no mirroring any more)', async () => {
    const w = await world();
    w.app.store.db.prepare('UPDATE projects SET repo_path = ?, default_branch = ? WHERE id = ?').run('/elsewhere', 'dev', w.project.id);
    expect(w.app.store.repoFor(w.agent)).toMatchObject({ repoPath: w.project.repoPath, defaultBranch: 'main', teamId: w.root.id });
  });
});

describe('create, rename, move', () => {
  it('creates under a parent, with the same name allowed under different parents', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: ' Alpha ', repoPath: w.repo('a'), defaultBranch: 'main' });
    expect(a.name).toBe('Alpha');
    const b = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'Beta', repoPath: w.repo('b') });
    await w.teams.create({ projectId: w.project.id, parentTeamId: a.id, name: 'Core', repoPath: w.repo('c1') });
    await w.teams.create({ projectId: w.project.id, parentTeamId: b.id, name: 'core', repoPath: w.repo('c2') });
    await expect(w.teams.create({ projectId: w.project.id, parentTeamId: b.id, name: 'CORE', repoPath: w.repo('c3') })).rejects.toThrow(/already a team named/);
    await expect(w.teams.create({ projectId: w.project.id, parentTeamId: null, name: 'demo', repoPath: w.repo('c4') })).rejects.toThrow(/already a team named/);
    await expect(w.teams.create({ projectId: w.project.id, parentTeamId: null, name: '  ', repoPath: w.repo('c5') })).rejects.toThrow(/needs a name/);
    await expect(w.teams.create({ projectId: w.project.id, parentTeamId: null, name: 'x'.repeat(101), repoPath: w.repo('c6') })).rejects.toThrow(/100/);
    await expect(w.teams.create({ projectId: w.project.id, parentTeamId: 'missing', name: 'Z', repoPath: w.repo('c7') })).rejects.toThrow(/does not exist/);
    expect(() => w.teams.rename(b.id, 'alpha')).toThrow(/already a team named/);
    expect(w.teams.rename(b.id, 'Gamma').name).toBe('Gamma');
  });
  it('rejects a parent from another project', async () => {
    const w = await world();
    const other = await w.app.createProject('Other', w.repo('o'), 'main', 'Other');
    const otherRoot = w.teams.list(other.id)[0]!;
    await expect(w.teams.create({ projectId: w.project.id, parentTeamId: otherRoot.id, name: 'X', repoPath: w.repo('x') })).rejects.toThrow(/different project/);
  });
  it('rejects cycles', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'A', repoPath: w.repo('a') });
    const b = await w.teams.create({ projectId: w.project.id, parentTeamId: a.id, name: 'B', repoPath: w.repo('b') });
    expect(() => w.teams.move(a.id, a.id)).toThrow(/under itself/);
    expect(() => w.teams.move(a.id, b.id)).toThrow(/under itself/);
    expect(() => w.teams.move(w.root.id, b.id)).toThrow(/under itself/);
    const moved = w.teams.move(b.id, null);
    expect(moved.parentTeamId).toBeNull();
    expect(moved.repoPath).toBe(b.repoPath);
    expect(() => w.teams.move(a.id, 'nope')).toThrow(/does not exist/);
  });
  it('move keeps folder and agents, checks sibling names', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'A', repoPath: w.repo('a') });
    const b = await w.teams.create({ projectId: w.project.id, parentTeamId: null, name: 'B', repoPath: w.repo('b') });
    const a2 = await w.teams.create({ projectId: w.project.id, parentTeamId: b.id, name: 'A', repoPath: w.repo('a2') });
    expect(() => w.teams.move(a2.id, w.root.id)).toThrow(/already a team named/);
    await w.teams.moveAgent(w.agent.id, a.id);
    expect(() => w.teams.move(a.id, b.id)).toThrow(/already a team named/); // "A" under B clashes with a2
    w.teams.rename(a2.id, 'A2');
    const moved = w.teams.move(a.id, b.id);
    expect(moved).toMatchObject({ parentTeamId: b.id, repoPath: a.repoPath });
    expect((w.app.store.db.prepare('SELECT team_id FROM agent_instances WHERE id = ?').get(w.agent.id) as any).team_id).toBe(a.id);
  }, 20000);
});

describe('folders', () => {
  it('rejects the same folder however it is spelled, and agents\' own folders', async () => {
    const w = await world();
    const mk = (p: string) => makeRepo(path.join(w.dir, p));
    const add = (name: string, repoPath: string) => w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name, repoPath });
    const base = mk('base');
    await add('Base', base);
    await expect(add('Same', base)).rejects.toThrow(/already used by the team Base/);
    await expect(add('Slash', base + '/')).rejects.toThrow(/already used/);
    await expect(add('Dots', path.join(base, 'sub', '..'))).rejects.toThrow(/already used/);
    const link = path.join(w.dir, 'link');
    fs.symlinkSync(base, link);
    await expect(add('Link', link)).rejects.toThrow(/already used/);
    await expect(add('Own', w.project.repoPath)).rejects.toThrow(/already used/);
    // another project's folder, whether or not that project has a team
    const other = await w.app.createProject('Other', mk('other'), 'main');
    await expect(add('Theirs', other.repoPath)).rejects.toThrow(/already used by the project Other/);
    // a standalone agent writes straight into its folder, so nothing may be around it either
    await w.app.addStandalone(w.t.id, 'Solo', 'private', async () => null);
    await expect(add('Solo', path.join(w.dir, 'data', 'standalone'))).rejects.toThrow(/overlaps/);
  }, 30000);
  it('a team folder may be inside or around another team\'s or project\'s folder, and its agents work in its own repository', async () => {
    const w = await setup();
    const root = w.app.listOrgTeams(w.project.id)[0]!;
    const add = (name: string, repoPath: string) => w.app.createOrgTeam({ projectId: w.project.id, parentTeamId: root.id, name, repoPath });
    const inner = makeRepo(path.join(w.repo, 'apps', 'inner'));
    expect(await w.app.inspectTeamFolder(inner)).toMatchObject({ kind: 'repo', repo: { path: inner } });
    const team = await add('Inner', inner);
    const deeper = await add('Deeper', makeRepo(path.join(inner, 'libs', 'deeper')));
    const other = await w.app.createProject('Other', makeRepo(path.join(w.dir, 'wide', 'other')), 'main');
    expect(other.id).toBeTruthy();
    await add('Around', makeRepo(path.join(w.dir, 'wide')));

    const a = await w.app.addAgent(w.project.id, w.t.id, 'InInner', { teamId: team.id });
    expect(w.app.store.repoFor(a)).toMatchObject({ repoPath: inner, teamId: team.id });
    const top = (cwd: string) => fs.realpathSync(execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim());
    expect(top(a.worktreePath)).toBe(fs.realpathSync(path.join(inner, '.git')));
    expect(deeper.parentTeamId).toBe(root.id);

    // A plain subfolder belongs to the repository around it, which a team already has.
    const plain = path.join(w.repo, 'docs');
    fs.mkdirSync(plain);
    await expect(w.app.inspectTeamFolder(plain)).rejects.toThrow(/already used by the team Demo/);
    await expect(add('Docs', plain)).rejects.toThrow(/already used by the team Demo.*git repository of its own/);
    // An agent's own folder still may not nest with a team's.
    await expect(w.app.addAgent(w.project.id, w.t.id, 'Floater', { teamId: null, repoPath: makeRepo(path.join(inner, 'solo')) })).rejects.toThrow(/overlaps/);
  }, 30000);
  it('normalisePath resolves links, trailing slashes and missing tails', async () => {
    const w = await world();
    const real = fs.realpathSync(w.repo('r'));
    const link = path.join(w.dir, 'l');
    fs.symlinkSync(real, link);
    expect(normalisePath(link + '/')).toBe(real);
    expect(normalisePath(path.join(link, 'x', 'y'))).toBe(path.join(real, 'x', 'y'));
  });
  it('uses the inspectRepo dependency for default branch and top folder', async () => {
    const w = await world();
    const t = new OrgTeams(w.app.store, {
      removeAgent: () => {}, inspectRepo: async (p) => ({ path: p, defaultBranch: 'trunk' }),
    });
    const x = await t.create({ projectId: w.project.id, parentTeamId: null, name: 'Auto', repoPath: w.repo('auto') });
    expect(x.defaultBranch).toBe('trunk');
  });
});

describe('delete', () => {
  it('previews every team, sub-team and agent with run counts, needs confirm, and never removes folders', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'A', repoPath: w.repo('a') });
    const b = await w.teams.create({ projectId: w.project.id, parentTeamId: a.id, name: 'B', repoPath: w.repo('b') });
    const keep = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'Keep', repoPath: w.repo('keep') });
    const x = await w.app.addAgent(w.project.id, w.t.id, 'X');
    const y = await w.app.addAgent(w.project.id, w.t.id, 'Y');
    const z = await w.app.addAgent(w.project.id, w.t.id, 'Z');
    await w.teams.moveAgent(x.id, a.id);
    await w.teams.moveAgent(y.id, b.id);
    await w.teams.moveAgent(z.id, keep.id);
    await w.app.startRun(y.id, 'go').finished;
    await w.app.startRun(y.id, 'again').finished;

    const p = w.teams.deletePreview(a.id);
    expect(p.teams).toEqual([{ id: a.id, name: 'A', depth: 0 }, { id: b.id, name: 'B', depth: 1 }]);
    expect(p.agents).toEqual([
      { instanceId: x.id, name: 'X', teamId: a.id, teamName: 'A', runCount: 0 },
      { instanceId: y.id, name: 'Y', teamId: b.id, teamName: 'B', runCount: 2 },
    ]);
    await expect(w.teams.delete(a.id, {} as never)).rejects.toThrow(/confirm/);
    await expect(w.teams.delete(a.id, { confirm: 'yes' } as never)).rejects.toThrow(/confirm/);
    expect(w.teams.list(w.project.id)).toHaveLength(4);
    expect(w.removed).toEqual([]);

    const done = await w.teams.delete(a.id, { confirm: true });
    expect(done).toEqual(p);
    expect(w.removed.sort()).toEqual([x.id, y.id].sort());
    expect(w.teams.list(w.project.id).map((t) => t.name).sort()).toEqual(['Demo', 'Keep']);
    expect(fs.existsSync(path.join(w.dir, 'a', 'a.txt'))).toBe(true);
    expect(fs.existsSync(path.join(w.dir, 'b', 'a.txt'))).toBe(true);
    expect(w.app.store.getInstance(z.id).name).toBe('Z');
  }, 30000);
  it('refuses while an agent is running; the last top-level team may be deleted', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: null, name: 'A', repoPath: w.repo('a') });
    const x = await w.app.addAgent(w.project.id, w.t.id, 'X');
    await w.teams.moveAgent(x.id, a.id);
    w.app.store.setInstanceStatus(x.id, 'running');
    await expect(w.teams.delete(a.id, { confirm: true })).rejects.toThrow(/running/);
    expect(w.removed).toEqual([]);
    w.app.store.setInstanceStatus(x.id, 'idle');
    await w.teams.delete(a.id, { confirm: true });
    await w.teams.delete(w.root.id, { confirm: true });
    expect(w.teams.list(w.project.id)).toEqual([]);
  }, 30000);
  it('removes an agent that appears during the deletion, and refuses moves and sub-teams meanwhile', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'A', repoPath: w.repo('a') });
    const x = await w.app.addAgent(w.project.id, w.t.id, 'X');
    await w.teams.moveAgent(x.id, a.id);
    const late = await w.app.addAgent(w.project.id, w.t.id, 'Late');
    const seen: unknown[] = [];
    const teams = new OrgTeams(w.app.store, {
      removeAgent: async (id) => {
        w.app.store.deleteInstance(id);
        if (id === x.id) {
          seen.push(teams.isDeleting(w.project.id), teams.isTeamDeleting(a.id));
          await teams.moveAgent(late.id, a.id).catch((e) => seen.push(String(e.message)));
          await teams.create({ projectId: w.project.id, parentTeamId: a.id, name: 'Sub', repoPath: w.repo('sub') }).catch((e) => seen.push(String(e.message)));
          w.app.store.db.prepare('UPDATE agent_instances SET team_id = ? WHERE id = ?').run(a.id, late.id); // slipped in some other way
        }
      },
    });
    const done = await teams.delete(a.id, { confirm: true });
    expect(seen).toEqual([true, true, 'That team is being deleted.', 'That team is being deleted.']);
    expect(done.agents.map((g) => g.instanceId)).toEqual([x.id, late.id]);
    expect(w.app.store.db.prepare('SELECT deleted_at FROM agent_instances WHERE id = ?').get(late.id)).not.toEqual({ deleted_at: null });
    expect(teams.list(w.project.id).map((t) => t.name)).toEqual(['Demo']);
    expect(teams.isDeleting(w.project.id)).toBe(false);
  }, 30000);
  it('an agent that starts running mid-delete is not soft-deleted: the delete stops with a busy error', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'A', repoPath: w.repo('a') });
    const x = await w.app.addAgent(w.project.id, w.t.id, 'X');
    await w.teams.moveAgent(x.id, a.id);
    const teams = new OrgTeams(w.app.store, {
      removeAgent: async () => { throw new Error('Stop this agent before deleting it'); },
    });
    await expect(teams.delete(a.id, { confirm: true })).rejects.toThrow(/running or waiting/);
    expect((w.app.store.db.prepare('SELECT deleted_at FROM agent_instances WHERE id = ?').get(x.id) as any).deleted_at).toBeNull();
    expect(teams.list(w.project.id).map((t) => t.name).sort()).toEqual(['A', 'Demo']);
  }, 30000);
  it('launch() refuses to run an agent whose team is being deleted', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'A', repoPath: w.repo('a') });
    const x = await w.app.addAgent(w.project.id, w.t.id, 'X');
    await w.teams.moveAgent(x.id, a.id);
    const spy = vi.spyOn(w.app.orgTeams, 'isTeamDeleting').mockImplementation((id) => id === a.id);
    expect(() => w.app.startRun(x.id, 'go')).toThrow(/X's team is being deleted/);
    spy.mockRestore();
    await w.app.startRun(x.id, 'go').finished; // the same agent runs once the delete is over
  }, 30000);
  it('a failing worktree cleanup does not make the team undeletable; it is reported as skipped', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'A', repoPath: w.repo('a') });
    const x = await w.app.addAgent(w.project.id, w.t.id, 'X');
    const y = await w.app.addAgent(w.project.id, w.t.id, 'Y');
    await w.teams.moveAgent(x.id, a.id);
    await w.teams.moveAgent(y.id, a.id);
    const teams = new OrgTeams(w.app.store, {
      removeAgent: async (id) => { if (id === x.id) throw new Error('repo folder is gone'); w.app.store.deleteInstance(id); },
    });
    const done = await teams.delete(a.id, { confirm: true });
    expect(done.skipped).toEqual(['X: repo folder is gone']);
    expect(done.agents).toHaveLength(2);
    expect(teams.list(w.project.id).map((t) => t.name)).toEqual(['Demo']);
    for (const id of [x.id, y.id]) expect((w.app.store.db.prepare('SELECT deleted_at FROM agent_instances WHERE id = ?').get(id) as any).deleted_at).not.toBeNull();
    expect(fs.existsSync(path.join(w.dir, 'a', 'a.txt'))).toBe(true);
  }, 30000);
});

describe('moveAgent', () => {
  it('moves between teams and to floating with its own folder, with no sharing', async () => {
    const w = await world();
    const a = await w.teams.create({ projectId: w.project.id, parentTeamId: w.root.id, name: 'A', repoPath: w.repo('a') });
    const other = await w.app.createProject('Other', w.repo('o'), 'main', 'Other');
    const otherAgent = await w.app.addAgent(other.id, w.t.id, 'Out');
    const second = await w.app.addAgent(w.project.id, w.t.id, 'Second');
    const row = (id: string) => w.app.store.db.prepare('SELECT team_id, repo_path FROM agent_instances WHERE id = ?').get(id) as { team_id: string | null; repo_path: string | null };

    expect((await w.teams.moveAgent(w.agent.id, a.id))).toMatchObject({ teamId: a.id, repoPath: null });
    expect(row(w.agent.id).team_id).toBe(a.id);
    await expect(w.teams.moveAgent(w.agent.id, w.teams.list(other.id)[0]!.id)).rejects.toThrow(/own project/);
    await expect(w.teams.moveAgent(otherAgent.id, a.id)).rejects.toThrow(/own project/);

    await expect(w.teams.moveAgent(w.agent.id, null)).rejects.toThrow(/own repository/);
    const f1 = w.repo('f1');
    const moved = await w.teams.moveAgent(w.agent.id, null, f1 + '/');
    expect(moved).toMatchObject({ teamId: null, repoPath: fs.realpathSync(f1) });
    expect(row(w.agent.id)).toEqual({ team_id: null, repo_path: fs.realpathSync(f1) });
    // same agent may re-pick its own folder; nobody else may share, nest or contain it
    await w.teams.moveAgent(w.agent.id, null, f1);
    await expect(w.teams.moveAgent(second.id, null, f1)).rejects.toThrow(/overlaps/);
    await expect(w.teams.moveAgent(second.id, null, path.join(f1, 'sub'))).rejects.toThrow(/overlaps/);
    await expect(w.teams.moveAgent(second.id, null, w.dir)).rejects.toThrow(/overlaps/);
    // not a team folder, not a project folder
    await expect(w.teams.moveAgent(second.id, null, a.repoPath)).rejects.toThrow(/overlaps/);
    await expect(w.teams.moveAgent(second.id, null, w.project.repoPath)).rejects.toThrow(/overlaps/);
    // a team can't take a floating agent's folder either
    await expect(w.teams.create({ projectId: w.project.id, parentTeamId: null, name: 'F', repoPath: f1 })).rejects.toThrow(/overlaps/);
    // back into a team clears the folder
    await w.teams.moveAgent(w.agent.id, w.root.id);
    expect(row(w.agent.id)).toEqual({ team_id: w.root.id, repo_path: null });
  }, 30000);
  it('refuses a running agent', async () => {
    const w = await world();
    w.app.store.setInstanceStatus(w.agent.id, 'running');
    await expect(w.teams.moveAgent(w.agent.id, w.root.id)).rejects.toThrow(/running/);
    await expect(w.teams.moveAgent(w.agent.id, null, w.repo('f'))).rejects.toThrow(/running/);
  });
});

describe('migration', () => {
  it('documents: two projects on one folder get two root teams on that folder (left as is)', () => {
    const db = new Database(':memory:');
    const at = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE IF NOT EXISTS org_teams'));
    migrate(db, MIGRATIONS.slice(0, at));
    db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p1','One','one','/same','main',1)`).run();
    db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p2','Two','two','/same','main',2)`).run();
    migrate(db);
    const rows = db.prepare('SELECT project_id, repo_path FROM org_teams ORDER BY project_id').all();
    expect(rows).toEqual([{ project_id: 'p1', repo_path: '/same' }, { project_id: 'p2', repo_path: '/same' }]);
  });
  it('creates one root team per real project, assigns agents, leaves standalone alone, and is safe twice', () => {
    const db = new Database(':memory:');
    const at = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE IF NOT EXISTS org_teams'));
    expect(at).toBe(MIGRATIONS.length - 11); // Phase 2's two migrations and the usage-snapshot, independent-copies, task-subcategory, clone, team-name, last-changed, standalone-link and usage-agent migrations follow it
    migrate(db, MIGRATIONS.slice(0, at));
    db.prepare(`INSERT INTO agent_templates (id, current_version, hidden) VALUES ('t',1,0)`).run();
    db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p1','One','one','/r1','main',1)`).run();
    db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p2','Two','two','/r2','dev',2)`).run();
    db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, standalone, created_at) VALUES ('s1','Solo','standalone-s1','','',1,3)`).run();
    const ins = (id: string, p: string, kind: string | null) => db.prepare(
      `INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, folder_kind, created_at) VALUES (?,?, 't', ?, '/w','','b','{}',?,1)`).run(id, p, id, kind);
    ins('a1', 'p1', null); ins('a2', 'p1', null); ins('a3', 'p2', null); ins('sa', 's1', 'private');
    migrate(db);
    migrate(db);
    const teams = db.prepare('SELECT * FROM org_teams ORDER BY project_id').all() as any[];
    expect(teams.map((t) => [t.project_id, t.name, t.repo_path, t.default_branch, t.parent_team_id, t.doc, t.budget])).toEqual([
      ['p1', 'One', '/r1', 'main', null, '', '{}'], ['p2', 'Two', '/r2', 'dev', null, '', '{}']]);
    const team = (p: string) => teams.find((t) => t.project_id === p).id;
    const get = (id: string) => (db.prepare('SELECT team_id FROM agent_instances WHERE id = ?').get(id) as any).team_id;
    expect([get('a1'), get('a2'), get('a3'), get('sa')]).toEqual([team('p1'), team('p1'), team('p2'), null]);
    // the data part of the migration run again changes nothing
    db.exec(MIGRATIONS[at]!.slice(MIGRATIONS[at]!.indexOf('INSERT INTO org_teams')));
    expect((db.prepare('SELECT COUNT(*) n FROM org_teams').get() as any).n).toBe(2);
  });
});
