import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeRepo, setup } from './helpers';

const gitOut = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

/** A repository with no commits, one staged file, one untracked file and a subfolder. */
function unborn(dir: string): string {
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  gitOut(dir, 'init', '--quiet', '--initial-branch=trunk');
  fs.writeFileSync(path.join(dir, 'staged.txt'), 'staged');
  fs.writeFileSync(path.join(dir, 'loose.txt'), 'loose');
  gitOut(dir, 'add', 'staged.txt');
  return fs.realpathSync(dir);
}
const status = (dir: string) => gitOut(dir, 'status', '--porcelain');
const untouched = (dir: string) => {
  expect(gitOut(dir, 'for-each-ref')).toBe('');
  expect(status(dir)).toBe('A  staged.txt\n?? loose.txt');
};
const emptyCommitOnly = (dir: string) => {
  expect(gitOut(dir, 'rev-list', '--count', 'trunk')).toBe('1');
  expect(gitOut(dir, 'ls-tree', '-r', '--name-only', 'trunk')).toBe('');
  expect(status(dir)).toBe('A  staged.txt\n?? loose.txt');
};
const start = () => setup({ loop: async () => 'done' });

describe('a team or floating agent on a repository with no commits', () => {
  it('picking changes nothing; creating the team makes an empty commit and leaves the files as they were', async () => {
    const s = await start();
    const dir = unborn(path.join(s.dir, 'unborn'));
    const pick = await s.app.inspectTeamFolder(dir);
    expect(pick).toEqual({ kind: 'repo', repo: { path: dir, branches: ['trunk'], current: 'trunk' }, emptyCommit: true });
    untouched(dir);
    const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'New', repoPath: dir, defaultBranch: 'trunk' });
    expect(team.defaultBranch).toBe('trunk');
    emptyCommitOnly(dir);
    await s.app.addAgent(s.project.id, s.t.id, 'InNew', { teamId: team.id });
  });

  it('takes the top folder for a subfolder, and says which folder was picked', async () => {
    const s = await start();
    const dir = unborn(path.join(s.dir, 'unborn'));
    const sub = path.join(dir, 'sub');
    expect(await s.app.inspectTeamFolder(sub)).toMatchObject({ repo: { path: dir }, picked: sub, emptyCommit: true });
    untouched(dir);
    const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Sub', repoPath: sub });
    expect(team.repoPath).toBe(dir);
    emptyCommitOnly(dir);
    expect(fs.existsSync(path.join(sub, '.git'))).toBe(false);
  });

  it('notes a subfolder of a repository with commits', async () => {
    const s = await start();
    const repo = fs.realpathSync(makeRepo(path.join(s.dir, 'full')));
    fs.mkdirSync(path.join(repo, 'sub'));
    const pick = await s.app.inspectTeamFolder(path.join(repo, 'sub'));
    expect(pick).toMatchObject({ kind: 'repo', repo: { path: repo }, picked: path.join(repo, 'sub') });
    expect(pick).not.toHaveProperty('emptyCommit');
    expect(await s.app.inspectTeamFolder(repo)).not.toHaveProperty('picked');
  });

  it('adds no commit when HEAD is unborn but other branches exist', async () => {
    const s = await start();
    const repo = makeRepo(path.join(s.dir, 'orphan'));
    gitOut(repo, 'switch', '--quiet', '--orphan', 'empty');
    const refs = gitOut(repo, 'for-each-ref');
    expect(await s.app.inspectTeamFolder(repo)).not.toHaveProperty('emptyCommit');
    await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Orphan', repoPath: repo });
    expect(gitOut(repo, 'for-each-ref')).toBe(refs);
  });

  it('a refused team leaves the repository untouched, from the top or a subfolder', async () => {
    const s = await start();
    const dir = unborn(path.join(s.dir, 'unborn'));
    const own = makeRepo(path.join(dir, 'sub', 'float-own'));
    const req = { projectId: s.project.id, parentTeamId: null, repoPath: path.join(dir, 'sub') };
    await expect(s.app.createOrgTeam({ ...req, name: ' ' })).rejects.toThrow(/needs a name/);
    await s.app.addAgent(s.project.id, s.t.id, 'Float', { teamId: null, repoPath: own });
    await s.app.createOrgTeam({ ...req, name: 'Taken', repoPath: makeRepo(path.join(s.dir, 'other')) });
    await expect(s.app.createOrgTeam({ ...req, name: 'Taken' })).rejects.toThrow(/already a team/);
    expect(gitOut(dir, 'for-each-ref')).toBe('');
  });

  it('a floating agent gets the empty commit when added, not when refused', async () => {
    const s = await start();
    const dir = unborn(path.join(s.dir, 'unborn'));
    const outer = unborn(path.join(s.dir, 'outer'));
    // A team inside it: only the floating agent's own overlap rule refuses this one.
    await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Within', repoPath: makeRepo(path.join(outer, 'sub', 'own')) });
    await expect(s.app.addAgent(s.project.id, s.t.id, 'Over', { teamId: null, repoPath: outer })).rejects.toThrow(/overlaps/);
    expect(gitOut(outer, 'for-each-ref')).toBe('');
    await s.app.addAgent(s.project.id, s.t.id, 'Own', { teamId: null, repoPath: dir });
    expect(gitOut(dir, 'ls-tree', '-r', '--name-only', 'trunk')).toBe('');
    expect(status(dir)).toBe('A  staged.txt\n?? loose.txt');
  });

  it('moving an agent to floating commits only once the move is not refused', async () => {
    const s = await start();
    const dir = unborn(path.join(s.dir, 'unborn'));
    const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Home', repoPath: makeRepo(path.join(s.dir, 'home-team')) });
    const a = await s.app.addAgent(s.project.id, s.t.id, 'Mover', { teamId: team.id });
    fs.writeFileSync(path.join(a.worktreePath, 'work.txt'), 'unsaved');
    const move = { instanceId: a.id, teamId: null, repoPath: dir };
    await expect(s.app.moveAgentToTeam(move)).rejects.toThrow(/lose work/);
    untouched(dir);
    await s.app.moveAgentToTeam({ ...move, confirmLoss: true });
    emptyCommitOnly(dir);
  });
});
