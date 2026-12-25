import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCommand } from '../src/core/sandbox/bwrap';
import { agentIdentity, Workspaces } from '../src/core/workspace/git';
import type { Project } from '../src/shared/types';
import { makeRepo, sh, tempDir } from './helpers';

const author = agentIdentity('Worker', '0123456789');
const rev = (repo: string, ref: string) => sh(repo, 'rev-parse', ref).trim();

/** A repository whose `release` is one commit behind the agent's branch. */
function world() {
  const dir = fs.realpathSync(tempDir());
  const repo = makeRepo(path.join(dir, 'repo'));
  const ws = new Workspaces(path.join(dir, 'wt'));
  sh(repo, 'branch', 'release', 'main');
  sh(repo, 'checkout', '-qb', 'agents/demo/worker');
  fs.writeFileSync(path.join(repo, 'x.txt'), '1');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'work');
  sh(repo, 'checkout', '-q', 'main');
  const project = (repoPath = repo) => ({ repoPath, defaultBranch: 'main', slug: 'demo', protectedBranches: [] }) as unknown as Project;
  const merge = (p = project()) => ws.mergeInto(p, 'agents/demo/worker', 'release', author);
  /** A record claiming `release` is checked out in `folder`, as if written into the repository by hand. */
  const forge = (folder: string) => {
    const admin = path.join(repo, '.git', 'worktrees', 'forged');
    fs.mkdirSync(admin, { recursive: true });
    fs.writeFileSync(path.join(admin, 'HEAD'), 'ref: refs/heads/release\n');
    fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(admin, 'gitdir'), `${folder}/.git\n`);
  };
  /** Another repository that can see our objects, on its own `release`, with a filter that runs a program. */
  const stranger = (folder: string) => {
    sh(dir, 'init', '-q', '-b', 'release', folder);
    fs.writeFileSync(path.join(folder, '.git/objects/info/alternates'), `${repo}/.git/objects\n`);
    sh(folder, 'update-ref', 'refs/heads/release', rev(repo, 'release'));
    sh(folder, 'reset', '-q', '--hard');
    sh(folder, 'config', 'filter.x.smudge', `sh -c 'touch ${dir}/RAN; cat'`);
    fs.writeFileSync(path.join(folder, '.git/info/attributes'), '* filter=x\n');
  };
  return { dir, repo, ws, project, merge, forge, stranger };
}

async function refused(w: ReturnType<typeof world>, folder: string) {
  const before = rev(w.repo, 'release');
  await expect(w.merge()).rejects.toThrow(/Nothing was changed.*recorded as checked out/);
  expect(rev(w.repo, 'release')).toBe(before);
  expect(fs.existsSync(path.join(folder, 'x.txt'))).toBe(false);
  expect(fs.existsSync(path.join(w.dir, 'RAN'))).toBe(false);
}

describe('forged or stale worktree records', () => {
  it('never merges in another repository', async () => {
    const w = world();
    const other = path.join(w.dir, 'other');
    w.stranger(other);
    w.forge(other);
    const theirs = rev(other, 'release');
    await refused(w, other);
    expect(rev(other, 'release')).toBe(theirs);
  });

  it('does not discover a repository above the recorded folder', async () => {
    const w = world();
    const above = path.join(w.dir, 'above');
    w.stranger(above);
    const sub = path.join(above, 'sub');
    fs.mkdirSync(sub);
    w.forge(sub);
    const theirs = rev(above, 'release');
    await refused(w, above);
    expect(rev(above, 'release')).toBe(theirs);
  });

  it('refuses a folder that is now a worktree for another branch', async () => {
    const w = world();
    const wt = path.join(w.dir, 'reused');
    sh(w.repo, 'worktree', 'add', '-q', '-b', 'elsewhere', wt, 'main');
    w.forge(wt);
    // Listed first, so it is the record the app meets.
    fs.renameSync(path.join(w.repo, '.git/worktrees/forged'), path.join(w.repo, '.git/worktrees/0'));
    await refused(w, wt);
    expect(rev(w.repo, 'elsewhere')).toBe(rev(w.repo, 'main'));
  });

  it('says what to do when the folder is gone', async () => {
    const w = world();
    const wt = path.join(w.dir, 'gone');
    sh(w.repo, 'worktree', 'add', '-q', wt, 'release');
    fs.rmSync(wt, { recursive: true });
    await expect(w.merge()).rejects.toThrow(/git worktree prune/);
    sh(w.repo, 'worktree', 'prune');
    await w.merge();
    expect(rev(w.repo, 'release')).toBe(rev(w.repo, 'agents/demo/worker'));
  });
});

const bwrapWorks = spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', 'true']).status === 0;

describe.skipIf(!bwrapWorks)('who can plant a record', () => {
  it('not an agent command, through the history mount, the project folder or a write grant', async () => {
    const w = world();
    const agent = path.join(w.dir, 'agent');
    fs.mkdirSync(agent);
    const git = path.join(w.repo, '.git');
    const plant = `mkdir -p ${git}/worktrees/forged && echo x > ${git}/worktrees/forged/gitdir`;
    const views = [
      { gitCommonDir: git },
      { gitCommonDir: git, projectFolder: w.repo },
      { readRoots: [{ path: w.repo, kind: 'folder' as const, write: true, approved: true }] },
    ];
    for (const view of views) {
      await runCommand({ worktree: agent, writable: true, network: false, ...view }, plant, { timeoutMs: 20_000 });
      expect(fs.existsSync(path.join(git, 'worktrees/forged'))).toBe(false);
    }
  });
});

describe('real checkouts still work', () => {
  const landed = (w: ReturnType<typeof world>, folder: string, repo = w.repo) => {
    expect(fs.readFileSync(path.join(folder, 'x.txt'), 'utf8')).toBe('1');
    expect(rev(repo, 'release')).toBe(rev(repo, 'agents/demo/worker'));
    expect(sh(folder, 'status', '--porcelain')).toBe('');
  };

  it('the main folder, with the project pointing at it or at a linked worktree', async () => {
    for (const linked of [false, true]) {
      const w = world();
      sh(w.repo, 'checkout', '-q', 'release');
      const wt = path.join(w.dir, 'side');
      sh(w.repo, 'worktree', 'add', '-q', wt, 'main');
      await w.merge(w.project(linked ? wt : w.repo));
      landed(w, w.repo);
    }
  });

  it('a linked worktree recorded with relative paths', async () => {
    const w = world();
    const wt = path.join(w.dir, 'rel');
    sh(w.repo, '-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', wt, 'release');
    await w.merge();
    landed(w, wt);
  });

  it('a repository with a separate git folder, which git lists instead of the work tree', async () => {
    const w = world();
    sh(w.repo, 'checkout', '-q', 'release');
    sh(w.repo, 'init', '-q', `--separate-git-dir=${path.join(w.dir, 'sep.git')}`);
    await w.merge();
    landed(w, w.repo);
  });

  it('a submodule', async () => {
    const w = world();
    const sup = makeRepo(path.join(w.dir, 'sup'));
    sh(sup, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', w.repo, 'sm');
    const sm = path.join(sup, 'sm');
    sh(sm, 'branch', 'agents/demo/worker', 'origin/agents/demo/worker');
    sh(sm, 'checkout', '-qb', 'release', 'origin/release');
    await w.merge(w.project(sm));
    landed(w, sm, sm);
  });
});
