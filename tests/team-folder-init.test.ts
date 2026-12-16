import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initEmpty } from '../src/core/workspace/new-project';
import { makeRepo, setup } from './helpers';

const gitOut = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

describe('a team on a folder that is not a git repository', () => {
  it('runs git init with an empty first commit and leaves the user files uncommitted', async () => {
    const s = await setup({ loop: async () => 'done' });
    const dir = path.join(s.dir, 'plain-team');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
    const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Fresh', repoPath: dir });
    expect(team.defaultBranch).toBe('main');
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
    expect(gitOut(dir, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(gitOut(dir, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('');
    expect(gitOut(dir, 'status', '--porcelain')).toContain('notes.txt');
    // Worktrees work from it.
    const a = await s.app.addAgent(s.project.id, s.t.id, 'InFresh', { teamId: team.id });
    expect(a).toBeTruthy();
  });

  it('leaves a folder that is already a repository untouched', async () => {
    const s = await setup({ loop: async () => 'done' });
    const dir = makeRepo(path.join(s.dir, 'has-git'));
    const before = gitOut(dir, 'rev-parse', 'HEAD');
    await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Existing', repoPath: dir });
    expect(gitOut(dir, 'rev-parse', 'HEAD')).toBe(before);
    expect(gitOut(dir, 'rev-list', '--count', 'HEAD')).toBe(gitOut(dir, 'rev-list', '--count', before));
  });

  it('refuses home, the root, a path inside .git and a folder inside another repository', async () => {
    await expect(initEmpty(os.homedir(), 'x')).rejects.toThrow(/home folder/);
    await expect(initEmpty('/', 'x')).rejects.toThrow(/system folder/);
    const s = await setup({ loop: async () => 'done' });
    const repo = makeRepo(path.join(s.dir, 'outer'));
    const inGit = path.join(repo, '.git', 'sub');
    fs.mkdirSync(inGit);
    await expect(initEmpty(inGit, 'x')).rejects.toThrow(/inside a \.git folder/);
    const inner = path.join(repo, 'inner');
    fs.mkdirSync(inner);
    await expect(initEmpty(inner, 'x')).rejects.toThrow(/already inside the git repository/);
    expect(fs.existsSync(path.join(inner, '.git'))).toBe(false);
  });

  it('leaves no .git behind when a later check refuses the plain folder (a floating agent holds it)', async () => {
    const s = await setup({ loop: async () => 'done' });
    const outer = path.join(s.dir, 'plain-outer');
    fs.mkdirSync(outer);
    const own = makeRepo(path.join(outer, 'float-own'));
    await s.app.addAgent(s.project.id, s.t.id, 'Float', { teamId: null, repoPath: own });
    await expect(s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Over', repoPath: outer })).rejects.toThrow();
    expect(fs.existsSync(path.join(outer, '.git'))).toBe(false);
  });

  it('refuses a folder another team already has, before running git init', async () => {
    const s = await setup({ loop: async () => 'done' });
    const dir = path.join(s.dir, 'once');
    fs.mkdirSync(dir);
    await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'One', repoPath: dir });
    await expect(s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Two', repoPath: dir })).rejects.toThrow(/already used by the team One/);
  });
});
