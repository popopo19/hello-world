import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import { MoveNeedsConfirmation } from '../src/core/org-teams';
import { makeRepo, setup, sh } from './helpers';

// Phase 2: every agent works against its own team's repository (or, floating, its own). Real git repositories, no mocks.

async function world() {
  const s = await setup({ loop: async () => 'done' });
  const repo = (n: string) => makeRepo(path.join(s.dir, n));
  const root = s.app.orgTeams.list(s.project.id)[0]!;
  const team = (name: string, n = name.toLowerCase()) => s.app.orgTeams.create({ projectId: s.project.id, parentTeamId: null, name, repoPath: repo(n) });
  const branches = (dir: string) => sh(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n').filter(Boolean);
  const commitFile = async (agentId: string, file: string) => {
    const i = s.app.store.getInstance(agentId);
    fs.writeFileSync(path.join(i.worktreePath, file), `${file}\n`);
    await s.app.workspaces.commit(i, { name: 't', email: 't@t.invalid' }, `add ${file}`);
  };
  return { ...s, repo, root, team, branches, commitFile };
}

describe('agents work in their team\'s repository', () => {
  it('two teams with separate repos run side by side; merges go to the right repo; branch names say the team', async () => {
    const w = await world();
    const b = await w.team('Beta');
    const c = await w.team('Gamma');
    const inRoot = w.agent;
    const inB = await w.app.addAgent(w.project.id, w.t.id, 'Worker B', { teamId: b.id });
    const inC = await w.app.addAgent(w.project.id, w.t.id, 'Worker C', { teamId: c.id });
    expect(inRoot.branch).toBe('agents/demo/worker'); // unchanged for the first team
    expect(inB.branch).toBe('agents/demo/beta.t/worker-b');
    expect(inC.branch).toBe('agents/demo/gamma.t/worker-c');
    expect(w.app.store.repoFor(inB).repoPath).toBe(b.repoPath);
    expect(w.branches(b.repoPath)).toContain(inB.branch);
    expect(w.branches(w.repo('x'))).not.toContain(inB.branch);
    expect(w.branches(w.project.repoPath)).not.toContain(inB.branch);
    // The same name in two teams: different repos, so both get their own branch.
    const dup = await w.app.addAgent(w.project.id, w.t.id, 'Other', { teamId: c.id });
    expect(w.branches(c.repoPath)).toContain(dup.branch);

    await w.commitFile(inB.id, 'beta.txt');
    await w.commitFile(inC.id, 'gamma.txt');
    await w.commitFile(inRoot.id, 'root.txt');
    await w.app.mergeAsUser(inB.id);
    expect(sh(b.repoPath, 'ls-tree', '-r', '--name-only', 'main')).toContain('beta.txt');
    expect(sh(c.repoPath, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('beta.txt');
    expect(sh(w.project.repoPath, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('beta.txt');
    await w.app.mergeAsUser(inC.id);
    expect(sh(c.repoPath, 'ls-tree', '-r', '--name-only', 'main')).toContain('gamma.txt');
    await w.app.mergeAsUser(inRoot.id);
    expect(sh(w.project.repoPath, 'ls-tree', '-r', '--name-only', 'main')).toContain('root.txt');
    expect(sh(w.project.repoPath, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('gamma.txt');
  }, 60000);

  it('the work note on a call reads the callee\'s own team repository', async () => {
    const w = await world();
    const b = await w.team('Beta');
    const inB = await w.app.addAgent(w.project.id, w.t.id, 'Worker B', { teamId: b.id });
    await w.commitFile(inB.id, 'beta.txt');
    const note: string = await (w.app.calls as any).workNote(w.app.store.getInstance(inB.id));
    expect(note).toContain('1 commit not yet in main');
    expect(note).toContain(inB.branch);
  }, 60000);

  it('uses the team\'s default branch and its own branch settings', async () => {
    const w = await world();
    const dir = w.repo('dev');
    sh(dir, 'branch', '-m', 'trunk');
    const t = await w.app.orgTeams.create({ projectId: w.project.id, parentTeamId: null, name: 'Dev', repoPath: dir, defaultBranch: 'trunk' });
    const a = await w.app.addAgent(w.project.id, w.t.id, 'Dev agent', { teamId: t.id });
    const view = w.app.store.repoFor(a);
    expect(view).toMatchObject({ defaultBranch: 'trunk', repoPath: dir, teamId: t.id });
    w.app.setProjectBranchSettings(w.project.id, { protectedBranches: ['release'], mergeTargets: [] }, t.id);
    expect(w.app.store.repoFor(a).protectedBranches).toEqual(['release']);
    expect(w.app.store.repoFor(w.agent).protectedBranches).toEqual([]); // the root team is unaffected
    w.app.setProjectBranchSettings(w.project.id, { protectedBranches: ['keep'], mergeTargets: ['stage'] }); // project-level call: root team
    expect(w.app.store.getProject(w.project.id)).toMatchObject({ protectedBranches: ['keep'], mergeTargets: ['stage'] });
    expect(w.app.store.repoFor(a).mergeTargets).toEqual([]);
    expect((await w.app.projectBranchSettings(w.project.id, t.id)).protectedBranches).toEqual(['release']);
    await expect(w.app.projectBranchSettings('other', t.id)).rejects.toThrow();
  });

  it('a floating agent has its own repository, never shared', async () => {
    const w = await world();
    const own = w.repo('own');
    const f = await w.app.addAgent(w.project.id, w.t.id, 'Float', { teamId: null, repoPath: own });
    expect(f.teamId).toBeNull();
    expect(w.app.store.repoFor(f)).toMatchObject({ repoPath: own, defaultBranch: 'main', teamId: null });
    expect(w.branches(own)).toContain(f.branch);
    await w.commitFile(f.id, 'f.txt');
    await w.app.mergeAsUser(f.id);
    expect(sh(own, 'ls-tree', '-r', '--name-only', 'main')).toContain('f.txt');
    expect(sh(w.project.repoPath, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('f.txt');
    await expect(w.app.addAgent(w.project.id, w.t.id, 'Nope', { teamId: null })).rejects.toThrow(/own repository/);
    await expect(w.app.addAgent(w.project.id, w.t.id, 'Same', { teamId: null, repoPath: w.project.repoPath })).rejects.toThrow(/overlaps|not shared/);
    await expect(w.app.addAgent(w.project.id, w.t.id, 'Twice', { teamId: null, repoPath: own })).rejects.toThrow(/overlaps|not shared/);
    const b = await w.team('Beta');
    await expect(w.app.addAgent(w.project.id, w.t.id, 'Inside', { teamId: null, repoPath: b.repoPath })).rejects.toThrow(/overlaps|not shared/);
  }, 60000);

  it('delete agent, team and project clean the right repository', async () => {
    const w = await world();
    const b = await w.team('Beta');
    const inB = await w.app.addAgent(w.project.id, w.t.id, 'Worker B', { teamId: b.id });
    const f = await w.app.addAgent(w.project.id, w.t.id, 'Float', { teamId: null, repoPath: w.repo('own') });
    await w.commitFile(inB.id, 'b.txt');
    await w.app.deleteAgent(inB.id, { discardUncommitted: true });
    expect(fs.existsSync(inB.worktreePath)).toBe(false);
    expect(sh(b.repoPath, 'worktree', 'list')).not.toContain('worker-b');
    expect(fs.existsSync(path.join(b.repoPath, 'a.txt'))).toBe(true); // the repository itself stays
    const again = await w.app.addAgent(w.project.id, w.t.id, 'Worker B', { teamId: b.id });
    const r = await w.app.deleteProject(w.project.id, true);
    expect(r.skipped).toEqual([]);
    expect(r.branchesDeleted.sort()).toEqual([again.branch, f.branch, inB.branch, w.agent.branch].sort());
    expect(w.branches(b.repoPath)).toEqual(['main']);
    expect(w.branches(w.project.repoPath)).toEqual(['main']);
    expect(w.branches(f.repoPath ?? w.app.store.repoFor(f).repoPath)).toEqual(['main']);
  }, 60000);
});

describe('projects with no teams', () => {
  it('the last top-level team can be deleted; adding an agent then needs a team or its own repo; a new team works', async () => {
    const w = await world();
    const done = await w.app.deleteOrgTeam({ id: w.root.id, confirm: true });
    expect(done.agents.map((a) => a.name)).toEqual(['Worker']);
    expect(w.app.listOrgTeams(w.project.id)).toEqual([]);
    expect(w.app.store.getRealProject(w.project.id).id).toBe(w.project.id);
    await expect(w.app.addAgent(w.project.id, w.t.id, 'Lonely')).rejects.toThrow(/no teams/);
    const fresh = await w.app.orgTeams.create({ projectId: w.project.id, parentTeamId: null, name: 'Fresh', repoPath: w.repo('fresh') });
    const a = await w.app.addAgent(w.project.id, w.t.id, 'Lonely');
    expect(a.teamId).toBe(fresh.id);
    expect(w.app.store.repoFor(a).repoPath).toBe(fresh.repoPath);
  }, 60000);
  it('the project can still be deleted with no teams', async () => {
    const w = await world();
    await w.app.deleteOrgTeam({ id: w.root.id, confirm: true });
    const r = await w.app.deleteProject(w.project.id, true);
    expect(r.name).toBe('Demo');
    expect(w.app.store.listProjects()).toEqual([]);
  }, 60000);
});

describe('move agent to team', () => {
  it('clean: a fresh worktree on the new repo, old worktree and branch gone, old repo kept', async () => {
    const w = await world();
    const b = await w.team('Beta');
    const old = w.app.store.getInstance(w.agent.id);
    const moved = await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id });
    expect(moved.teamId).toBe(b.id);
    expect(moved.branch).toBe('agents/demo/beta.t/worker');
    expect(moved.worktreePath).not.toBe(old.worktreePath);
    expect(fs.existsSync(old.worktreePath)).toBe(false);
    expect(fs.existsSync(moved.worktreePath)).toBe(true);
    expect(w.branches(w.project.repoPath)).toEqual(['main']);
    expect(w.branches(b.repoPath)).toContain(moved.branch);
    expect(fs.existsSync(path.join(w.project.repoPath, 'a.txt'))).toBe(true);
    // and it works there
    await w.commitFile(moved.id, 'm.txt');
    await w.app.mergeAsUser(moved.id);
    expect(sh(b.repoPath, 'ls-tree', '-r', '--name-only', 'main')).toContain('m.txt');
  }, 60000);
  it('dirty or unmerged work needs confirmLoss', async () => {
    const w = await world();
    const b = await w.team('Beta');
    fs.writeFileSync(path.join(w.agent.worktreePath, 'wip.txt'), 'x');
    expect(await w.app.previewMoveAgent(w.agent.id)).toEqual({ ahead: 0, dirty: true });
    const err = await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id }).catch((e) => e);
    expect(err).toBeInstanceOf(MoveNeedsConfirmation);
    expect(err.loss).toEqual({ ahead: 0, dirty: true });
    expect(err.message).toMatch(/uncommitted changes/);
    expect(w.app.store.getInstance(w.agent.id).teamId).toBe(w.root.id); // nothing changed
    expect(fs.existsSync(path.join(w.agent.worktreePath, 'wip.txt'))).toBe(true);
    await w.commitFile(w.agent.id, 'c.txt');
    expect(await w.app.previewMoveAgent(w.agent.id)).toEqual({ ahead: 1, dirty: false });
    await expect(w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id })).rejects.toThrow(/not yet merged/);
    const moved = await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id, confirmLoss: true });
    expect(moved.teamId).toBe(b.id);
    expect(w.branches(w.project.repoPath)).toEqual(['main']);
  }, 60000);
  it('gitignored files in the worktree also need confirmLoss', async () => {
    const w = await world();
    const b = await w.team('Beta');
    fs.writeFileSync(path.join(w.agent.worktreePath, '.gitignore'), '.env\n');
    await w.commitFile(w.agent.id, 'c.txt');
    await w.app.mergeAsUser(w.agent.id);
    fs.writeFileSync(path.join(w.agent.worktreePath, '.env'), 'SECRET=1');
    expect(await w.app.previewMoveAgent(w.agent.id)).toEqual({ ahead: 0, dirty: true });
    await expect(w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id })).rejects.toBeInstanceOf(MoveNeedsConfirmation);
    expect(fs.existsSync(path.join(w.agent.worktreePath, '.env'))).toBe(true);
  }, 60000);
  it('merged work moves without asking', async () => {
    const w = await world();
    const b = await w.team('Beta');
    await w.commitFile(w.agent.id, 'c.txt');
    await w.app.mergeAsUser(w.agent.id);
    expect(await w.app.previewMoveAgent(w.agent.id)).toEqual({ ahead: 0, dirty: false });
    await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id });
  }, 60000);
  it('is refused while the agent runs or is paused, and for another project\'s team', async () => {
    const w = await world();
    const b = await w.team('Beta');
    w.app.store.setInstanceStatus(w.agent.id, 'running');
    await expect(w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id })).rejects.toThrow(/running|waiting|Stop/);
    w.app.store.setInstanceStatus(w.agent.id, 'paused');
    await expect(w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id })).rejects.toThrow();
    w.app.store.setInstanceStatus(w.agent.id, 'idle');
    const other = await w.app.createProject('Other', w.repo('o'), 'main', 'Other');
    const ot = w.app.orgTeams.list(other.id)[0]!;
    await expect(w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: ot.id })).rejects.toThrow(/own project/);
    expect(w.app.store.getInstance(w.agent.id).teamId).toBe(w.root.id);
  }, 60000);
  it('to floating needs its own repo; back to a team removes the old worktree and branch', async () => {
    const w = await world();
    const b = await w.team('Beta');
    await expect(w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: null })).rejects.toThrow(/own repository/);
    const own = w.repo('own');
    const f = await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: null, repoPath: own });
    expect(f.teamId).toBeNull();
    expect(w.app.store.repoFor(f).repoPath).toBe(own);
    expect(w.branches(own)).toContain(f.branch);
    const back = await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id });
    expect(back.teamId).toBe(b.id);
    expect(w.branches(own)).toEqual(['main']);
    expect(w.app.store.getInstance(back.id).repoPath).toBeUndefined();
  }, 60000);
});

describe('review fixes', () => {
  it('a move is refused, and nothing is deleted, when git cannot tell what would be lost (default branch gone)', async () => {
    const w = await world();
    const b = await w.team('Beta');
    await w.commitFile(w.agent.id, 'c.txt');
    sh(w.project.repoPath, 'branch', '-m', 'main', 'renamed');
    const err = await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id, confirmLoss: true }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/not moved/);
    expect(w.app.store.getInstance(w.agent.id).teamId).toBe(w.root.id);
    expect(fs.existsSync(w.agent.worktreePath)).toBe(true);
    expect(w.branches(w.project.repoPath)).toContain(w.agent.branch);
  }, 60000);
  it('a move whose branch and worktree are really gone has nothing to lose', async () => {
    const w = await world();
    const b = await w.team('Beta');
    await w.app.workspaces.remove(w.app.store.repoFor(w.agent), w.agent, { discardUncommitted: true });
    sh(w.project.repoPath, 'branch', '-D', w.agent.branch);
    expect(await w.app.previewMoveAgent(w.agent.id)).toEqual({ ahead: 0, dirty: false });
    await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id });
  }, 60000);
  it('the confirmation error says "lose" and carries the loss', async () => {
    const w = await world();
    const b = await w.team('Beta');
    await w.commitFile(w.agent.id, 'c.txt');
    const err = await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: b.id }).catch((e) => e);
    expect(err.message).toMatch(/lose/);
    expect(err.loss).toEqual({ ahead: 1, dirty: false });
  }, 60000);
  it('two concurrent adds on one floating folder: only one wins', async () => {
    const w = await world();
    const own = w.repo('own');
    const r = await Promise.allSettled([
      w.app.addAgent(w.project.id, w.t.id, 'F1', { teamId: null, repoPath: own }),
      w.app.addAgent(w.project.id, w.t.id, 'F2', { teamId: null, repoPath: own }),
    ]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    // and the reservation is released afterwards
    await expect(w.app.addAgent(w.project.id, w.t.id, 'F3', { teamId: null, repoPath: w.repo('own2') })).resolves.toBeTruthy();
  }, 60000);
  it('two concurrent moves to one floating folder: only one wins', async () => {
    const w = await world();
    const second = await w.app.addAgent(w.project.id, w.t.id, 'Second');
    const own = w.repo('own');
    const r = await Promise.allSettled([
      w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: null, repoPath: own }),
      w.app.moveAgentToTeam({ instanceId: second.id, teamId: null, repoPath: own }),
    ]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  }, 60000);
  it('the root team stays the root when another team is deleted or moved', async () => {
    const w = await world();
    const b = await w.team('Beta');
    expect(w.app.store.rootTeamId(w.project.id)).toBe(w.root.id);
    w.app.orgTeams.move(w.root.id, b.id);
    expect(w.app.store.rootTeamId(w.project.id)).toBe(w.root.id);
    expect(w.app.store.repoFor(w.agent).teamSlug).toBeUndefined();
    await w.app.deleteOrgTeam({ id: w.root.id, confirm: true });
    expect(w.app.store.rootTeamId(w.project.id)).toBeNull();
    expect(w.app.store.defaultTeamId(w.project.id)).toBe(b.id);
  }, 60000);
});

describe('folder rules for agents\' own folders and new projects', () => {
  const pickExisting = (w: Awaited<ReturnType<typeof world>>, folder: string) => w.app.addStandalone(w.t.id, 'Solo', 'existing', async () => folder);

  it('a standalone agent folder is refused when it is, is inside, or contains a team folder', async () => {
    const w = await world();
    const b = await w.team('Beta');
    const sub = path.join(b.repoPath, 'sub');
    fs.mkdirSync(sub);
    await expect(pickExisting(w, b.repoPath)).rejects.toThrow(/Refused/);
    await expect(pickExisting(w, sub)).rejects.toThrow(/Refused/);
    const parent = path.join(w.dir, 'par');
    await w.team('Child', 'par/child');
    await expect(pickExisting(w, parent)).rejects.toThrow(/Refused/);
  }, 60000);

  it('a standalone agent folder is refused when it overlaps a floating agent\'s repo', async () => {
    const w = await world();
    const own = w.repo('own');
    await w.app.addAgent(w.project.id, w.t.id, 'Floater', { teamId: null, repoPath: own });
    fs.mkdirSync(path.join(own, 'sub'));
    await expect(pickExisting(w, own)).rejects.toThrow(/Refused/);
    await expect(pickExisting(w, path.join(own, 'sub'))).rejects.toThrow(/Refused/);
  }, 60000);

  it('a new project is refused inside, or around, another project\'s root team folder, but the same repo may be added again', async () => {
    const w = await world();
    const inner = makeRepo(path.join(w.project.repoPath, 'inner'));
    await expect(w.app.createProject('Inner', inner, 'main')).rejects.toThrow(/Refused/);
    // around: a project whose folder contains an existing project's folder
    const around = makeRepo(path.join(w.dir, 'around'));
    const nested = await w.app.createProject('Nested', makeRepo(path.join(around, 'nested')), 'main');
    expect(nested.id).toBeTruthy();
    await expect(w.app.createProject('Around', around, 'main')).rejects.toThrow(/Refused/);
    // the very same repository, added again, is still allowed
    const again = await w.app.createProject('Same again', w.project.repoPath, 'main');
    expect(again.id).not.toBe(w.project.id);
  }, 60000);
});

describe('migration: branch settings per team', () => {
  it('copies each project\'s settings to its root team, and runs safely twice', () => {
    const db = new Database(':memory:');
    const at = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN repo_default_branch'));
    expect(at).toBe(MIGRATIONS.length - 10); // is_root and the usage-snapshot, independent-copies, task-subcategory, clone, team-name and later migrations follow it
    const phase1 = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE IF NOT EXISTS org_teams'));
    migrate(db, MIGRATIONS.slice(0, phase1));
    db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at, protected_branches, merge_targets) VALUES ('p1','One','one','/r1','main',1,'["rel"]','["stage"]')`).run();
    db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p2','Two','two','/r2','main',2)`).run();
    migrate(db, MIGRATIONS.slice(0, at)); // Phase 1: one root team per project
    db.prepare(`INSERT INTO org_teams (id, project_id, parent_team_id, name, repo_path, default_branch, created_at) VALUES ('t2','p1',(SELECT id FROM org_teams WHERE name = 'One'),'Sub','/r1b','main',5)`).run();
    migrate(db);
    migrate(db);
    const row = (p: string, name: string) => db.prepare('SELECT protected_branches pb, merge_targets mt FROM org_teams WHERE project_id = ? AND name = ?').get(p, name);
    expect(row('p1', 'One')).toEqual({ pb: '["rel"]', mt: '["stage"]' });
    expect(row('p1', 'Sub')).toEqual({ pb: '[]', mt: '[]' }); // only the root team gets them
    expect(row('p2', 'Two')).toEqual({ pb: '[]', mt: '[]' });
  });
});
