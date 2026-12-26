import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentInstance, Project, RepoInfo } from '../../shared/types';
import { closedFds } from '../sandbox/close-fds';

export const slugify = (s: string): string =>
  s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'unnamed';

export function uniqueSlug(base: string, taken: (s: string) => boolean): string {
  const slug = slugify(base);
  if (!taken(slug)) return slug;
  for (let n = 2; ; n++) if (!taken(`${slug}-${n}`)) return `${slug}-${n}`;
}

/**
 * Worktrees hold files an agent controls, and the app runs git on them outside any sandbox. So:
 * hooks and fsmonitor are off, user/system config is ignored, and the repository is always named
 * explicitly instead of being discovered from the worktree.
 */
/** Why git failed, with what it printed. */
export class GitError extends Error {
  constructor(message: string, readonly code: number | null, readonly stdout: string) { super(message); }
}

/** A stored repository folder that no longer holds a usable repository of its own. */
export class LostRepoError extends Error {
  constructor(readonly folder: string) {
    super(`${folder} is no longer a git repository (its .git is missing or damaged). hello world will not use a repository above it. ` +
      'Restore .git (for a team, you can instead use "Change folder…").');
  }
}

/** The git folder of the repository whose `.git` is at `folder`, read from disk; null if there is none or it is damaged. */
export function ownGitDir(folder: string): string | null {
  const dir = gitDirOf(folder);
  if (!dir) return null;
  try {
    let common = dir;
    try { common = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim()); } catch { /* not a linked worktree */ }
    const head = path.join(dir, 'HEAD');
    if (!fs.lstatSync(head).isSymbolicLink() && !/^(ref: refs\/|[0-9a-f]{40})/.test(fs.readFileSync(head, 'utf8'))) return null;
    return['objects', 'refs'].every((d) => fs.statSync(path.join(common, d)).isDirectory()) ? dir : null;
  } catch {
    return null;
  }
}

export function requireRepo(folder: string): string {
  const dir = ownGitDir(folder);
  if (!dir) throw new LostRepoError(folder);
  return dir;
}

/**
 * Runs git on the repository whose `.git` is at `cwd`, never one found above it, unless the arguments name a --git-dir.
 * `discover` is only for a folder the user is choosing, where a subfolder deliberately means the whole repository.
 */
export function git(args: string[], opts: { cwd: string; input?: string; env?: Record<string, string>; discover?: boolean }): Promise<string> {
  return new Promise((resolve, reject) => {
    const pinned = !opts.discover && !args.some((a) => a.startsWith('--git-dir='));
    // Throwing here rejects the promise.
    const env = {
      PATH: '/usr/bin', LC_ALL: 'C.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', ...(pinned ? { GIT_DIR: requireRepo(opts.cwd) } : {}), ...opts.env,
    };
    const child = spawn(...closedFds('git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false',
      '-c', 'core.quotePath=false', ...args,
    ], { env, cwd: opts.cwd }), { cwd: opts.cwd, env });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(out)
      : reject(pinned && /not a git repository/i.test(err) ? new LostRepoError(opts.cwd)
        : new GitError(`git ${args.find((a) => !a.startsWith('-'))} failed: ${(err || out).trim()}`, code, out)));
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
  });
}

export interface Identity { name: string; email: string }

/**
 * The repository an agent works against: a Project whose repoPath, defaultBranch, protectedBranches and mergeTargets are those of the agent's
 * team (or, for a floating agent, its own repository). `teamSlug` is set for every team except the project's root team (see Workspaces.create).
 */
export type RepoView = Project & { teamId: string | null; teamSlug?: string };

export const agentIdentity = (name: string, id: string): Identity =>
  ({ name: name.replace(/[<>\r\n]/g, '').trim() || 'agent', email: `${slugify(name)}+${id.slice(0, 8)}@hello-world.invalid` });

/** The user's own git name, for things they do themselves. Only these two values are read from their config. */
export function userIdentity(repoPath: string): Identity {
  // With no repository of its own there, ask from "/" so no repository above it is read.
  const cwd = ownGitDir(repoPath) ? repoPath : '/';
  const get = (key: string) => {
    try { return execFileSync(...closedFds('git', ['config', '--get', key], { cwd }), { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
  };
  return { name: get('user.name') || 'hello world', email: get('user.email') || 'user@hello-world.invalid' };
}

const identityEnv =(i: Identity) => ({ GIT_AUTHOR_NAME: i.name, GIT_AUTHOR_EMAIL: i.email, GIT_COMMITTER_NAME: i.name, GIT_COMMITTER_EMAIL: i.email });

/** Branches nobody may merge into: main, master, the default branch, and the user's extras. */
export function protectedBranches(project: Project): string[] {
  return [...new Set(['main', 'master', project.defaultBranch, ...(project.protectedBranches ?? [])])];
}

/** Throws a clear error unless `target` is a plain, existing, unprotected local branch that is not an agent's. Run before any prompt. */
export async function checkMergeTarget(project: Project, target: string, sourceBranch: string): Promise<void> {
  const bad = (why: string) => new Error(`Cannot merge into "${target}": ${why}`);
  if (typeof target !== 'string' || !target) throw bad('no branch name was given.');
  if (protectedBranches(project).some((p) => p.toLowerCase() === target.toLowerCase())) throw bad('it is a protected branch.');
  if (target.startsWith('-') || target.includes('..') || target.includes('@{') || /[\s\x00-\x1f\x7f~^:?*[\\]/.test(target) ||
      target.endsWith('.lock') || target.startsWith('/') || target.endsWith('/') || target.includes('//') || target === '@') {
    throw bad('that is not a valid branch name.');
  }
  const cwd = project.repoPath;
  requireRepo(cwd); // the .catch below would turn a lost repository into "not a valid branch name"
  await git(['check-ref-format', '--branch', target], { cwd }).catch(() => { throw bad('that is not a valid branch name.'); });
  if (target === sourceBranch) throw bad('it is the agent\'s own branch.');
  if (target.startsWith('agents/')) throw bad('it is an agent\'s branch.');
  const ref = `refs/heads/${target}`;
  const exists = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd }).then(() => true, () => false);
  if (!exists) throw bad(`branch ${target} does not exist; I never create branches.`);
  const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd })).trim();
  let p = path.join(common, 'refs', 'heads');
  for (const part of target.split('/')) {
    p = path.join(p, part);
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw bad('its ref is a symbolic link.');
  }
}

type Tree = Pick<AgentInstance, 'worktreePath' | 'gitDir' | 'branch' | 'folderKind'>;
const inTree = async (t: Tree, args: string[], opts: { input?: string; env?: Record<string, string> } = {}) => {
  const at = t.gitDir.lastIndexOf('/.git/worktrees/');
  if (at >= 0) requireRepo(t.gitDir.slice(0, at));
  return git([`--git-dir=${t.gitDir}`, `--work-tree=${t.worktreePath}`, ...args], { cwd: t.worktreePath, ...opts });
};

export class Workspaces {
  constructor(private root: string) {}

  /** Returns the repo's top level, or throws something a user can act on. */
  async checkRepo(repoPath: string, defaultBranch: string): Promise<string> {
    let top: string;
    try {
      top = (await git(['rev-parse', '--show-toplevel'], { cwd: repoPath, discover: true })).trim();
    } catch {
      throw new Error(`${repoPath} is not a git repository.`);
    }
    await git(['rev-parse', '--verify', '--quiet', `refs/heads/${defaultBranch}^{commit}`], { cwd: top }).catch(() => {
      throw new Error(`${top} has no commits on a branch named "${defaultBranch}".`);
    });
    return top;
  }

  /** What the user needs to see to turn a folder into a project. */
  async inspect(folder: string): Promise<RepoInfo> {
    let path: string;
    try {
      path = (await git(['rev-parse', '--show-toplevel'], { cwd: folder, discover: true })).trim();
    } catch {
      throw new Error(`${folder} is not a git repository. Run "git init" there and make a first commit.`);
    }
    const branches = (await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], { cwd: path }))
      .split('\n').filter((b) => b && !b.startsWith('agents/'));
    if (!branches.length) throw new Error(`${path} has no commits yet. Make a first commit, then add it.`);
    const current = (await git(['branch', '--show-current'], { cwd: path })).trim();
    return { path, branches, current: branches.includes(current) ? current : branches[0]! };
  }

  /**
   * A new worktree and branch in the repository `project` names (for an agent: the view from store.repoFor, so its team's or its own repo).
   * Branch names: the project's first (root) team and floating agents keep `agents/<project>/<agent>`; any other team uses
   * `agents/<project>/<team>.t/<agent>`. Slugs never contain a dot, so a team part can never equal an agent's name.
   */
  async create(project: Project | RepoView, agentName: string): Promise<Tree> {
    const sub = 'teamSlug' in project && project.teamSlug ? `${project.teamSlug}.t/` : '';
    const refs = await git(['for-each-ref', '--format=%(refname)', `refs/heads/agents/${project.slug}/${sub}`], { cwd: project.repoPath });
    const branches = new Set(refs.split('\n'));
    const dir = (slug: string) => path.join(this.root, project.slug, ...(sub ? [sub.slice(0, -1)] : []), slug);
    // Deleting an agent keeps its branch, so a reused name gets a fresh one.
    const slug = uniqueSlug(agentName, (s) => branches.has(`refs/heads/agents/${project.slug}/${sub}${s}`) || fs.existsSync(dir(s)));
    const branch = `agents/${project.slug}/${sub}${slug}`;
    fs.mkdirSync(path.dirname(dir(slug)), { recursive: true, mode: 0o700 });
    // The branch is its own step: once it succeeds the branch is ours, so only then may a failed `worktree add` delete it.
    await git(['branch', '--no-track', branch, `refs/heads/${project.defaultBranch}`], { cwd: project.repoPath });
    const folderWasThere = !!fs.lstatSync(dir(slug), { throwIfNoEntry: false });
    try {
      await git(['worktree', 'add', dir(slug), branch], { cwd: project.repoPath });
    } catch (e) {
      const leftover: string[] = [];
      if (!folderWasThere) {
        // Unregisters it too, if git got that far; it fails harmlessly if not.
        await git(['worktree', 'remove', '--force', dir(slug)], { cwd: project.repoPath }).catch(() => {});
        try { fs.rmSync(dir(slug), { recursive: true, force: true }); } catch (x) { leftover.push(`folder ${dir(slug)} (${(x as Error).message})`); }
      }
      await git(['branch', '-D', '--', branch], { cwd: project.repoPath }).catch((x) => leftover.push(`branch ${branch} (${(x as Error).message})`));
      throw Object.assign(e as Error, { leftover });
    }
    const worktreePath = fs.realpathSync(dir(slug));
    const gitDir = (await git(['rev-parse', '--absolute-git-dir'], { cwd: worktreePath })).trim();
    return { worktreePath, gitDir, branch };
  }

  /** The repository's shared .git folder. */
  async commonDir(project: Project): Promise<string> {
    return (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: project.repoPath })).trim();
  }

  status(t: Tree): Promise<string> {
    return inTree(t, ['status', '--porcelain', '--ignore-submodules=all', '--', '.', ':(exclude,top).aider*']);
  }

  /** How many gitignored files or folders (.env, build output, ...) the worktree holds; `status` does not list them. */
  async ignoredCount(t: Tree): Promise<number> {
    const out = await inTree(t, ['status', '--porcelain', '--ignored=matching', '--ignore-submodules=all', '--', '.', ':(exclude,top).aider*']);
    return out.split('\n').filter((l) => l.startsWith('!! ')).length;
  }

  /** Commits everything in the worktree to the agent's own branch. Returns the commit id. */
  async commit(t: Tree, author: Identity, message: string): Promise<string> {
    if (!message.trim()) throw new Error('A commit message is required.');
    const nested = await findNestedGit(t);
    if (nested) throw new Error(`Cannot commit: ${nested} is a nested git repository. Remove it first.`);
    const head = (await inTree(t, ['symbolic-ref', 'HEAD'])).trim();
    if (head !== `refs/heads/${t.branch}`) throw new Error(`Cannot commit: the worktree is on ${head}, not ${t.branch}.`);
    const merging = fs.existsSync(path.join(t.gitDir, 'MERGE_HEAD'));
    if (merging) {
      const left = [];
      for (const f of (await inTree(t, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean)) {
        const full = path.join(t.worktreePath, f);
        if (fs.lstatSync(full, { throwIfNoEntry: false })?.isFile() && /^(<{7}|>{7}) /m.test(fs.readFileSync(full, 'utf8'))) left.push(f);
      }
      if (left.length) throw new Error(`Cannot commit: conflicts are still marked in ${left.join(', ')}.`);
    }
    await inTree(t, ['add', '-A', '--', '.', ':(exclude,top).aider*']);
    if (!merging && !(await inTree(t, ['diff', '--cached', '--name-only', '--ignore-submodules=all'])).trim()) throw new Error('Nothing to commit.');
    await inTree(t, ['commit', '--quiet', '--no-verify', '-F', '-'], {
      input: message,
      env: identityEnv(author),
    });
    return (await inTree(t, ['rev-parse', '--short', 'HEAD'])).trim();
  }

  /** What the agent's branch adds on top of the default branch (committed work only). */
  diff(project: Project, t: Tree): Promise<string> {
    return git(['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all',
      `refs/heads/${project.defaultBranch}...refs/heads/${t.branch}`], { cwd: project.repoPath });
  }

  /** One file as committed on an agent's branch. */
  async fileAt(project: Project, t: Tree, file: string): Promise<string> {
    const p = path.posix.normalize(path.isAbsolute(file) ? path.relative(t.worktreePath, file) : file);
    if (p === '.' || p === '..' || p.startsWith('../')) throw new Error(`${file} is not in ${t.branch}.`);
    const ref = `refs/heads/${t.branch}`;
    requireRepo(project.repoPath);
    const kind =await git(['cat-file', '-t', `${ref}:${p}`], { cwd: project.repoPath }).catch(() => '');
    if (kind.trim() !== 'blob') throw new Error(`There is no file ${p} committed on ${t.branch}.`);
    return git(['cat-file', 'blob', `${ref}:${p}`], { cwd: project.repoPath });
  }

  /** The commits on an agent's branch that the default branch does not have, and every file on it. */
  async overview(project: Project, t: Tree): Promise<{ commits: string; files: string }> {
    const ref = `refs/heads/${t.branch}`;
    const [commits, files] = await Promise.all([
      git(['log', '--format=%h %s', `refs/heads/${project.defaultBranch}..${ref}`], { cwd: project.repoPath }),
      git(['ls-tree', '-r', '--name-only', ref], { cwd: project.repoPath }),
    ]);
    return { commits: commits.trim(), files: files.trim() };
  }

  /** How far the agent's branch is ahead, and whether there is uncommitted work. */
  async progress(project: Project, t: Tree): Promise<{ ahead: number; dirty: boolean }> {
    const n = await git(['rev-list', '--count', `refs/heads/${project.defaultBranch}..refs/heads/${t.branch}`], { cwd: project.repoPath });
    return { ahead: Number(n), dirty: !!(await this.status(t)).trim() };
  }

  /**
   * Merges an agent's branch into the default branch. The merge is worked out without touching any
   * files, so a conflict changes nothing.
   */
  async merge(project: Project, branch: string, author: Identity, squash = false): Promise<string> {
    const inRepo = (args: string[], o: { input?: string; env?: Record<string, string> } = {}) => git(args, { cwd: project.repoPath, ...o });
    const target = `refs/heads/${project.defaultBranch}`;
    const base = (await inRepo(['rev-parse', target])).trim();
    const tip = (await inRepo(['rev-parse', `refs/heads/${branch}`])).trim();
    if ((await inRepo(['rev-list', '--count', `${base}..${tip}`])).trim() === '0') throw new Error(`${branch} has nothing to merge.`);
    let tree: string;
    try {
      tree = (await inRepo(['merge-tree', '--write-tree', '--name-only', base, tip])).split('\n')[0]!;
    } catch (e) {
      if (!(e instanceof GitError) || e.code !== 1) throw e;
      const files = e.stdout.split('\n\n')[0]!.split('\n').slice(1).filter(Boolean);
      throw new Error(`${branch} conflicts with ${project.defaultBranch} in: ${files.join(', ')}. Nothing was changed. ` +
        `The agent on that branch can fix it: update_branch, resolve the marked files, git_commit. Or run "git merge ${branch}" in ${project.repoPath}.`);
    }
    const commit = (await inRepo(['commit-tree', tree, '-p', base, ...(squash ? [] : ['-p', tip]), '-F', '-'], {
      input: `${squash ? 'Squash' : 'Merge'} branch '${branch}' into ${project.defaultBranch}\n`, env: identityEnv(author),
    })).trim();
    await this.advance(project, base, commit);
    return commit.slice(0, 8);
  }

  /** Commits one file straight to the default branch. */
  async publishFile(project: Project, file: string, content: string, author: Identity): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-world-index-'));
    const inRepo = (args: string[], input?: string) =>
      git(args, { cwd: project.repoPath, input, env: { ...identityEnv(author), GIT_INDEX_FILE: path.join(dir, 'index') } });
    try {
      const base = (await inRepo(['rev-parse', `refs/heads/${project.defaultBranch}`])).trim();
      const blob = (await inRepo(['hash-object', '-w', '--stdin'], content)).trim();
      await inRepo(['read-tree', base]);
      await inRepo(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`]);
      const tree = (await inRepo(['write-tree'])).trim();
      if (tree === (await inRepo(['rev-parse', `${base}^{tree}`])).trim()) throw new Error(`${file} in ${project.defaultBranch} is already up to date.`);
      const commit = (await inRepo(['commit-tree', tree, '-p', base, '-F', '-'], `Update ${file}\n`)).trim();
      await this.advance(project, base, commit);
      return commit.slice(0, 8);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Fast-forwards an existing local branch (not the default or a protected one) to include an agent's branch.
   * Never creates a merge commit or rewrites history; if the target has moved on, nothing changes.
   */
  async mergeInto(project: Project, branch: string, target: string, author: Identity, squash = false):
    Promise<{ oldHead: string; newHead: string; files: string[]; totalFiles: number; mode: 'fast-forward' | 'squash' }> {
    await checkMergeTarget(project, target, branch);
    const inRepo = (args: string[], o: { input?: string; env?: Record<string, string> } = {}) => git(args, { cwd: project.repoPath, ...o });
    const targetRef = `refs/heads/${target}`;
    const oldHead = (await inRepo(['rev-parse', '--verify', `${targetRef}^{commit}`])).trim();
    const tip = (await inRepo(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])).trim();
    if ((await inRepo(['rev-list', '--count', `${oldHead}..${tip}`])).trim() === '0') throw new Error(`${branch} has nothing to merge into ${target}.`);
    const isAncestor = await inRepo(['merge-base', '--is-ancestor', oldHead, tip]).then(() => true, (e) => {
      if (e instanceof GitError && e.code === 1) return false;
      throw e;
    });
    if (!isAncestor) {
      throw new Error(`Nothing was changed: ${target} has commits that ${branch} does not have, so it cannot be fast-forwarded. ` +
        `Ask the user to bring ${target} into ${branch}, or to merge by hand.`);
    }
    let newHead = tip;
    if (squash) {
      const tree = (await inRepo(['rev-parse', '--verify', `${tip}^{tree}`])).trim();
      newHead = (await inRepo(['commit-tree', tree, '-p', oldHead, '-F', '-'], {
        input: `Squash branch '${branch}' into ${target}\n`, env: identityEnv(author),
      })).trim();
    }
    await this.advance(project, oldHead, newHead, targetRef);
    if ((await inRepo(['rev-parse', '--verify', `${targetRef}^{commit}`])).trim() !== newHead) {
      throw new Error(`${target} moved while merging, so nothing was reported as merged. Check ${target} and ask again if needed.`);
    }
    const all = (await inRepo(['diff', '--name-only', '-z', oldHead, newHead, '--'])).split('\0').filter(Boolean);
    return { oldHead, newHead, files: all.slice(0, 50), totalFiles: all.length, mode: squash ? 'squash' : 'fast-forward' };
  }

  /** Moves a branch (the default one unless named) forward, and its files if it is checked out. */
  private async advance(project: Project, base: string, commit: string, ref?: string): Promise<void> {
    const inRepo = (args: string[]) => git(args, { cwd: project.repoPath });
    const target = ref ?? `refs/heads/${project.defaultBranch}`;
    // A branch that is checked out must be moved by updating those files too.
    const checkout = await this.checkoutOf(project, target);
    if (checkout) {
      const { workTree, gitDir, common } = checkout;
      // git itself refuses, changing nothing, if this would touch a file with uncommitted changes. Other changes can stay.
      try {
        await git([`--git-dir=${gitDir}`, `--work-tree=${workTree}`, 'merge', '--ff-only', '--no-autostash', '--quiet', commit],
          { cwd: workTree, env: { GIT_COMMON_DIR: common } });
      } catch (e) {
        if (!/would be overwritten|not uptodate|local changes/i.test((e as Error).message)) throw e;
        throw new Error(`${workTree} has uncommitted changes to files this merge changes. Commit or stash them, then try again. ${(e as Error).message}`);
      }
    } else {
      await inRepo(['update-ref', target, commit, base]);
    }
  }

  /**
   * Where `target` is checked out, or null. The folder comes from records in the repository, which can be stale or forged: git run there
   * by discovery could use another repository, with its own config (filters run programs) and refs. So the folder must prove, read from
   * disk without running git in it, that it is a checkout of this repository; otherwise this throws and nothing changes.
   */
  private async checkoutOf(project: Project, target: string): Promise<{ workTree: string; gitDir: string; common: string } | null> {
    const records = (await git(['worktree', 'list', '--porcelain', '-z'], { cwd: project.repoPath })).split('\0\0').map((r) => r.split('\0'));
    const at = records.findIndex((r) => r.includes(`branch ${target}`));
    if (at < 0) return null;
    const listed = records[at]![0]!.slice('worktree '.length);
    const common = fs.realpathSync(await this.commonDir(project));
    const real = (p: string) => { try { return fs.realpathSync(p); } catch { return null; } };
    // The main worktree (listed first) of a submodule or a --separate-git-dir repository is listed as its git folder.
    const workTree = at === 0 && real(listed) === common ? project.repoPath : listed;
    const gitDir = gitDirOf(workTree);
    let ok = false;
    if (at === 0) ok = gitDir === common;
    else if (gitDir && path.dirname(gitDir) === path.join(common, 'worktrees')) {
      // A linked worktree: its record must point back at this very folder.
      try {
        const back = fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').replace(/[\r\n]+$/, '');
        ok = real(path.resolve(gitDir, back)) === real(path.join(workTree, '.git'));
      } catch { /* no back pointer */ }
    }
    // Another record may be the folder's current one, on another branch.
    ok = ok && (await git([`--git-dir=${gitDir}`, 'symbolic-ref', '--quiet', 'HEAD'], { cwd: common, env: { GIT_COMMON_DIR: common } })
      .then((head) => head.trim() === target, () => false));
    if (!ok) {
      throw new Error(`Nothing was changed: ${target.slice('refs/heads/'.length)} is recorded as checked out in ${listed}, but that folder is not a ` +
        `checkout of it from this repository. If it was deleted or moved, run "git worktree prune" in ${project.repoPath}; ` +
        'if something else is there now, move that away first.');
    }
    return { workTree, gitDir: gitDir!, common };
  }

  /**
   * Brings a branch (the default one unless named) into the agent's own, for an agent that cannot run git itself. Conflicts are left in
   * the files, marked, for the agent to resolve; committing then finishes the merge. Returns the conflicted files.
   */
  async update(project: Project, t: Tree, author: Identity, from?: string): Promise<{ from: string; conflicts: string[]; head: string }> {
    const source = from ?? project.defaultBranch;
    if (fs.existsSync(path.join(t.gitDir, 'MERGE_HEAD'))) throw new Error('A merge is already under way here. Resolve the marked files and use git_commit, or cancel it with update_branch and cancel: true.');
    if ((await this.status(t)).trim()) throw new Error('You have uncommitted changes. Commit them first.');
    const nested = await findNestedGit(t);
    if (nested) throw new Error(`${nested} is a nested git repository. Remove it first.`);
    const head = async () => (await inTree(t, ['rev-parse', '--short', 'HEAD'])).trim();
    try {
      await inTree(t, ['merge', '--no-edit', '--no-autostash', '--quiet', '-m', `Merge branch '${source}' into ${t.branch}`, `refs/heads/${source}`], { env: identityEnv(author) });
    } catch (e) {
      const conflicts = (await inTree(t, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
      if (conflicts.length) return { from: source, conflicts, head: await head() };
      await inTree(t, ['merge', '--abort']).catch(() => {});
      throw e;
    }
    return { from: source, conflicts: [], head: await head() };
  }

  /** Gives up a merge that update left for the agent to finish. Everything is as it was before it. */
  async cancelUpdate(t: Tree): Promise<void> {
    if (!fs.existsSync(path.join(t.gitDir, 'MERGE_HEAD'))) throw new Error('There is no merge under way.');
    await inTree(t, ['merge', '--abort']);
  }

  /** Replays the agent's work on top of the latest default branch. A conflict changes nothing. */
  async rebase(project: Project, t: Tree, author: Identity): Promise<void> {
    if ((await this.status(t)).trim()) throw new Error('This agent has uncommitted changes. Commit them first.');
    const nested = await findNestedGit(t);
    if (nested) throw new Error(`${nested} is a nested git repository. Remove it first.`);
    try {
      await inTree(t, ['rebase', '--quiet', '--no-autostash', `refs/heads/${project.defaultBranch}`], { env: identityEnv(author) });
    } catch (e) {
      await inTree(t, ['rebase', '--abort']).catch(() => {});
      throw new Error(`Could not update from ${project.defaultBranch}; nothing was changed. ${(e as Error).message}`);
    }
  }

  /** Deletes one agent branch (never main, master, the default or a protected branch, and only names under agents/). Missing is fine. */
  async deleteBranch(project: Project, branch: string): Promise<boolean> {
    if (!branch.startsWith('agents/') || protectedBranches(project).includes(branch)) throw new Error(`${branch} is not an agent branch; it was not deleted.`);
    requireRepo(project.repoPath);
    const there =await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: project.repoPath }).then(() => true, () => false);
    if (!there) return false;
    await git(['branch', '-D', '--', branch], { cwd: project.repoPath });
    return true;
  }

  /**
   * Removes the worktree and keeps the branch. Refuses to lose uncommitted work unless told to. If the repository is lost, nothing on
   * disk is touched (the work in the worktree cannot be checked), so the agent can still be removed.
   */
  async remove(project: Project, t: Tree, opts: { discardUncommitted: boolean }): Promise<void> {
    if (!ownGitDir(project.repoPath)) return;
    if (!opts.discardUncommitted && (await this.status(t)).trim()) {
      throw new Error('This agent has uncommitted changes. Confirm that you want to discard them.');
    }
    await git(['worktree', 'remove', '--force', t.worktreePath], { cwd: project.repoPath });
  }
}

/** The git folder a work tree's `.git` leads to, read from disk. null if there is none. */
function gitDirOf(workTree: string): string | null {
  try {
    const dot = path.join(workTree, '.git');
    if (fs.statSync(dot).isDirectory()) return fs.realpathSync(dot);
    const to = /^gitdir: (.+?)[\r\n]*$/.exec(fs.readFileSync(dot, 'utf8'))?.[1];
    return to ? fs.realpathSync(path.resolve(workTree, to)) : null;
  } catch {
    return null;
  }
}

/**
 * A nested repo's config can make git run programs, so the app never points git at one. One inside a folder git ignores
 * (node_modules, a vendored folder in .gitignore) is never touched by git add, so it does not count.
 */
async function findNestedGit(t: Tree): Promise<string | null> {
  const root = t.worktreePath;
  const ignored = (dir: string) =>
    inTree(t, ['check-ignore', '-q', '--', `${path.relative(root, dir)}/`]).then(() => true, () => false);
  const queue = [root];
  for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const hit = entries.find((e) => e.name.toLowerCase() === '.git');
    if (hit && dir !== root && !(await ignored(dir))) return path.relative(root, path.join(dir, hit.name));
    for (const e of entries) {
      if (!e.isDirectory() || e.name.toLowerCase() === '.git') continue;
      const full = path.join(dir, e.name);
      if (e.name === 'node_modules' && await ignored(full)) continue;
      queue.push(full);
    }
  }
  return null;
}
