import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { userIdentity } from '../src/core/workspace/git';
import { makeRepo, setup, sh } from './helpers';

const LOST = /is no longer a git repository \(its \.git is missing or damaged\)\. hello world will not use a repository above it\. Restore \.git \(for a team, you can instead use "Change folder…"\)\./;

const damage = {
  'removed': (git: string) => fs.rmSync(git, { recursive: true }),
  'an empty folder': (git: string) => { fs.rmSync(git, { recursive: true }); fs.mkdirSync(git); },
  'without HEAD': (git: string) => fs.rmSync(path.join(git, 'HEAD')),
  'with a garbage HEAD': (git: string) => fs.writeFileSync(path.join(git, 'HEAD'), 'garbage\n'),
};

/** A team whose folder is a repository inside another repository, which has a branch of the same name as the agent's. */
const world = async (clones = 1) => {
  const s = await setup();
  const parent = makeRepo(path.join(s.dir, 'parent'));
  fs.writeFileSync(path.join(parent, '.git', 'info', 'exclude'), 'child/\n');
  const child = makeRepo(path.join(parent, 'child'));
  const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Nested', repoPath: child });
  const agent = await s.app.addAgent(s.project.id, s.t.id, 'Eng', { teamId: team.id }, clones);
  // What the app would find if it looked upwards: the agent's branch, one commit ahead of main.
  sh(parent, 'checkout', '-qb', agent.branch);
  fs.writeFileSync(path.join(parent, 'parent-secret.txt'), 'parent history\n');
  sh(parent, 'add', '-A');
  sh(parent, 'commit', '-qm', 'parent work');
  sh(parent, 'checkout', '-q', 'main');
  const snapshot = () => sh(parent, 'for-each-ref') + sh(parent, 'worktree', 'list') + sh(parent, 'status', '--porcelain')
    + fs.readdirSync(parent).sort().join();
  return { ...s, parent, child, team, agent, snapshot };
};

describe.each(Object.entries(damage))('a team folder whose .git is %s', (_name, break_) => {
  it('never uses the repository above it, and says so', async () => {
    const w = await world();
    const view = w.app.store.repoFor(w.agent);
    const before = w.snapshot();
    break_(path.join(w.child, '.git'));
    const ws = w.app.workspaces;
    await expect(ws.commonDir(view)).rejects.toThrow(LOST);
    await expect(ws.diff(view, w.agent)).rejects.toThrow(LOST);
    await expect(ws.fileAt(view, w.agent, 'parent-secret.txt')).rejects.toThrow(LOST);
    await expect(ws.overview(view, w.agent)).rejects.toThrow(LOST);
    await expect(ws.status(w.agent)).rejects.toThrow(LOST);
    await expect(ws.deleteBranch(view, w.agent.branch)).rejects.toThrow(LOST);
    await expect(ws.create(view, 'Other')).rejects.toThrow(LOST);
    await expect((async () => w.app.mergeAsUser(w.agent.id))()).rejects.toThrow(LOST);
    await expect(ws.mergeInto(view, w.agent.branch, 'dev', { name: 'a', email: 'a@b.invalid' })).rejects.toThrow(LOST);
    await expect(ws.publishFile(view, 'x.md', 'x', { name: 'a', email: 'a@b.invalid' })).rejects.toThrow(LOST);
    await expect((async () => w.app.startRun(w.agent.id, 'go'))()).rejects.toThrow(LOST);
    await expect(w.app.addAgent(w.project.id, w.t.id, 'Late', { teamId: w.team.id })).rejects.toThrow(LOST);
    await expect(w.app.previewMoveAgent(w.agent.id)).rejects.toThrow(LOST);
    expect(w.snapshot()).toBe(before);
  });
});

describe('a lost repository', () => {
  it('does not lend the parent its identity', async () => {
    const w = await world();
    sh(w.parent, 'config', 'user.name', 'Parent Only');
    fs.rmSync(path.join(w.child, '.git'), { recursive: true });
    expect(userIdentity(w.child).name).not.toBe('Parent Only');
  });

  it.each([1, 2])('still lets a group of %i be deleted, leaving disk and the parent alone', async (clones) => {
    const w = await world(clones);
    const trees = w.app.clones.listGroup(w.agent.id).map((a) => a.worktreePath);
    const before = w.snapshot();
    fs.rmSync(path.join(w.child, '.git'), { recursive: true });
    await w.app.deleteAgent(w.agent.id, { discardUncommitted: false });
    expect(w.app.store.listInstances().filter((a) => a.teamId === w.team.id)).toEqual([]);
    for (const t of trees) expect(fs.existsSync(t)).toBe(true);
    expect(w.snapshot()).toBe(before);
  });

  it('still lets the project be deleted without touching the parent', async () => {
    const w = await world();
    const before = w.snapshot();
    fs.rmSync(path.join(w.child, '.git'), { recursive: true });
    fs.mkdirSync(path.join(w.child, '.git'));
    const r = await w.app.deleteProject(w.project.id, true);
    expect(r.skipped.join()).toMatch(/\.git is damaged/);
    expect(w.snapshot()).toBe(before);
  });

  it('recovers with "Change folder…" after the repository is moved', async () => {
    const w = await world();
    const moved = path.join(w.dir, 'moved');
    fs.renameSync(w.child, moved);
    await w.app.setOrgTeamFolder({ id: w.team.id, repoPath: moved });
    expect(await w.app.workspaces.status(w.app.store.getInstance(w.agent.id))).toBe('');
  });
});
