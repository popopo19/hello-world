import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentIdentity, checkMergeTarget, protectedBranches, Workspaces } from '../src/core/workspace/git';
import type { Project } from '../src/shared/types';
import { makeRepo, sh, tempDir } from './helpers';

const author = agentIdentity('Worker', '0123456789');

function world(extra: Partial<Project> = {}) {
  const dir = tempDir();
  const repo = makeRepo(path.join(dir, 'repo'));
  const project = { repoPath: repo, defaultBranch: 'main', slug: 'demo', protectedBranches: [], ...extra } as unknown as Project;
  const ws = new Workspaces(path.join(dir, 'wt'));
  const commitOn = (branch: string, file: string, text: string) => {
    const wt = path.join(dir, `tmp-${Math.random().toString(36).slice(2)}`);
    sh(repo, 'worktree', 'add', '-q', wt, branch);
    fs.writeFileSync(path.join(wt, file), text);
    sh(wt, 'add', '-A');
    sh(wt, 'commit', '-qm', `edit ${file}`);
    sh(repo, 'worktree', 'remove', '--force', wt);
  };
  sh(repo, 'branch', 'agents/demo/worker', 'main');
  sh(repo, 'branch', 'agents/demo/other', 'main');
  sh(repo, 'branch', 'release', 'main');
  return { dir, repo, project, ws, commitOn };
}
const rev = (repo: string, ref: string) => sh(repo, 'rev-parse', ref).trim();

describe('checkMergeTarget', () => {
  it('refuses protected names, in any case', async () => {
    const w = world({ defaultBranch: 'trunk', protectedBranches: ['prod'] } as Partial<Project>);
    sh(w.repo, 'branch', 'trunk', 'main');
    sh(w.repo, 'branch', 'prod', 'main');
    expect(protectedBranches(w.project).sort()).toEqual(['main', 'master', 'prod', 'trunk']);
    for (const t of ['main', 'master', 'trunk', 'prod', 'MAIN', 'Trunk']) {
      await expect(checkMergeTarget(w.project, t, 'agents/demo/worker')).rejects.toThrow(/protected/);
    }
    await checkMergeTarget(w.project, 'release', 'agents/demo/worker');
  });
  it('refuses missing branches, tags and remote refs', async () => {
    const w = world();
    sh(w.repo, 'tag', 'v1');
    sh(w.repo, 'update-ref', 'refs/remotes/origin/feat', 'main');
    for (const t of ['nope', 'v1', 'origin/feat', 'refs/heads/release']) {
      await expect(checkMergeTarget(w.project, t, 'agents/demo/worker')).rejects.toThrow(/does not exist|not a valid/);
    }
    await expect(checkMergeTarget(w.project, 'nope', 'agents/demo/worker')).rejects.toThrow(/never create branches/);
  });
  it('refuses weird names', async () => {
    const w = world();
    for (const t of ['-x', '--force', 'a..b', 'a b', 'a\tb', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[1]', 'a\\b', 'a@{1}', 'x.lock', '/x', 'x/', 'a//b', '@', '']) {
      await expect(checkMergeTarget(w.project, t, 'agents/demo/worker')).rejects.toThrow(/Cannot merge into/);
    }
  });
  it('refuses the agent\'s own branch and any agent branch', async () => {
    const w = world();
    await expect(checkMergeTarget(w.project, 'agents/demo/worker', 'agents/demo/worker')).rejects.toThrow(/own branch/);
    await expect(checkMergeTarget(w.project, 'agents/demo/other', 'agents/demo/worker')).rejects.toThrow(/agent's branch/);
  });
  it('refuses a symlinked ref file', async () => {
    const w = world();
    const heads = path.join(w.repo, '.git/refs/heads');
    fs.symlinkSync(path.join(heads, 'release'), path.join(heads, 'linked'));
    await expect(checkMergeTarget(w.project, 'linked', 'agents/demo/worker')).rejects.toThrow(/symbolic link/);
  });
});

describe('mergeInto', () => {
  it('fast-forwards and reports', async () => {
    const w = world();
    w.commitOn('agents/demo/worker', 'x.txt', '1');
    w.commitOn('agents/demo/worker', 'y.txt', '2');
    const before = rev(w.repo, 'release');
    const r = await w.ws.mergeInto(w.project, 'agents/demo/worker', 'release', author);
    expect(r.mode).toBe('fast-forward');
    expect(r.oldHead).toBe(before);
    expect(r.newHead).toBe(rev(w.repo, 'agents/demo/worker'));
    expect(r.newHead).toMatch(/^[0-9a-f]{40}$/);
    expect(r.files.sort()).toEqual(['x.txt', 'y.txt']);
    expect(r.totalFiles).toBe(2);
    expect(rev(w.repo, 'release')).toBe(r.newHead);
    expect(rev(w.repo, 'main')).toBe(before);
  });
  it('squashes into one commit when it can fast-forward', async () => {
    const w = world();
    w.commitOn('agents/demo/worker', 'x.txt', '1');
    w.commitOn('agents/demo/worker', 'y.txt', '2');
    const r = await w.ws.mergeInto(w.project, 'agents/demo/worker', 'release', author, true);
    expect(r.mode).toBe('squash');
    expect(r.newHead).not.toBe(rev(w.repo, 'agents/demo/worker'));
    expect(sh(w.repo, 'rev-list', '--count', `${r.oldHead}..release`).trim()).toBe('1');
    expect(sh(w.repo, 'log', '-1', '--format=%s|%an', 'release').trim()).toBe("Squash branch 'agents/demo/worker' into release|Worker");
    expect(rev(w.repo, 'release^{tree}')).toBe(rev(w.repo, 'agents/demo/worker^{tree}'));
  });
  it('says so when there is nothing to merge', async () => {
    const w = world();
    await expect(w.ws.mergeInto(w.project, 'agents/demo/worker', 'release', author)).rejects.toThrow(/nothing to merge/);
  });
  it('changes nothing when the target has moved on, with or without squash', async () => {
    const w = world();
    w.commitOn('agents/demo/worker', 'x.txt', '1');
    w.commitOn('release', 'r.txt', 'r');
    const rel = rev(w.repo, 'release'), wk = rev(w.repo, 'agents/demo/worker');
    for (const squash of [false, true]) {
      await expect(w.ws.mergeInto(w.project, 'agents/demo/worker', 'release', author, squash)).rejects.toThrow(/Nothing was changed.*Ask the user/);
      await expect(w.ws.mergeInto(w.project, 'agents/demo/worker', 'release', author, squash)).rejects.not.toThrow(/update_branch/);
    }
    expect(rev(w.repo, 'release')).toBe(rel);
    expect(rev(w.repo, 'agents/demo/worker')).toBe(wk);
  });
  it('moves a checked-out target\'s files too, when clean', async () => {
    const w = world();
    const wt = path.join(w.dir, 'rel-wt');
    sh(w.repo, 'worktree', 'add', '-q', wt, 'release');
    w.commitOn('agents/demo/worker', 'x.txt', '1');
    const r = await w.ws.mergeInto(w.project, 'agents/demo/worker', 'release', author);
    expect(rev(w.repo, 'release')).toBe(r.newHead);
    expect(fs.readFileSync(path.join(wt, 'x.txt'), 'utf8')).toBe('1');
  });
  it('refuses, changing nothing, when a checked-out target has overlapping uncommitted changes', async () => {
    const w = world();
    const wt = path.join(w.dir, 'rel-wt');
    sh(w.repo, 'worktree', 'add', '-q', wt, 'release');
    w.commitOn('agents/demo/worker', 'a.txt', 'agent version\n');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'my edit\n');
    const before = rev(w.repo, 'release');
    await expect(w.ws.mergeInto(w.project, 'agents/demo/worker', 'release', author)).rejects.toThrow(new RegExp(`${wt}.*uncommitted`));
    expect(rev(w.repo, 'release')).toBe(before);
    expect(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8')).toBe('my edit\n');
  });
  it('lets a checked-out target keep unrelated uncommitted changes', async () => {
    const w = world();
    const wt = path.join(w.dir, 'rel-wt');
    sh(w.repo, 'worktree', 'add', '-q', wt, 'release');
    w.commitOn('agents/demo/worker', 'x.txt', '1');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'mine\n');
    await w.ws.mergeInto(w.project, 'agents/demo/worker', 'release', author);
    expect(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8')).toBe('mine\n');
  });
  it('fails safely when the target moved after it was read (stale old value)', async () => {
    const w = world();
    w.commitOn('agents/demo/worker', 'x.txt', '1');
    const stale = rev(w.repo, 'release');
    w.commitOn('release', 'r.txt', 'r');
    const moved = rev(w.repo, 'release');
    const advance = (w.ws as unknown as { advance(p: Project, b: string, c: string, ref: string): Promise<void> }).advance.bind(w.ws);
    await expect(advance(w.project, stale, rev(w.repo, 'agents/demo/worker'), 'refs/heads/release')).rejects.toThrow();
    expect(rev(w.repo, 'release')).toBe(moved);
  });
  it('errors when a checked-out target moved past the branch between check and advance', async () => {
    const w = world();
    const wt = path.join(w.dir, 'rel-wt');
    sh(w.repo, 'worktree', 'add', '-q', wt, 'release');
    w.commitOn('agents/demo/worker', 'x.txt', '1');
    const real = (w.ws as unknown as { advance(...a: unknown[]): Promise<void> }).advance.bind(w.ws);
    (w.ws as unknown as { advance: unknown }).advance = async (...a: unknown[]) => {
      sh(wt, 'merge', '--ff-only', '-q', 'agents/demo/worker');
      fs.writeFileSync(path.join(wt, 'z.txt'), 'z');
      sh(wt, 'add', '-A');
      sh(wt, 'commit', '-qm', 'later');
      return real(...a);
    };
    const moved = () => rev(w.repo, 'release');
    await expect(w.ws.mergeInto(w.project, 'agents/demo/worker', 'release', author)).rejects.toThrow(/moved while merging.*nothing was reported/);
    expect(moved()).not.toBe(rev(w.repo, 'agents/demo/worker'));
  });
  it('refuses a protected target before touching anything', async () => {
    const w = world();
    w.commitOn('agents/demo/worker', 'x.txt', '1');
    const main = rev(w.repo, 'main');
    await expect(w.ws.mergeInto(w.project, 'agents/demo/worker', 'main', author)).rejects.toThrow(/protected/);
    expect(rev(w.repo, 'main')).toBe(main);
  });
});
