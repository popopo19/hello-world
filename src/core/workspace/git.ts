import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentInstance, Project, RepoInfo } from '../../shared/types';
import { checkPath } from '../permissions/paths';
import { SECRET_NAMES } from '../permissions/secrets';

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

export function git(args: string[], opts: { cwd: string; input?: string; env?: Record<string, string> }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false',
      '-c', 'core.quotePath=false', ...args,
    ], {
      cwd: opts.cwd,
      env: {
        PATH: '/usr/bin', LC_ALL: 'C.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', ...opts.env,
      },
    });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(out) : reject(new GitError(`git ${args.find((a) => !a.startsWith('-'))} failed: ${(err || out).trim()}`, code, out)));
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
  });
}

export interface Identity { name: string; email: string }

export const agentIdentity = (name: string): Identity =>
  ({ name: name.replace(/[<>\r\n]/g, '').trim() || 'agent', email: `${slugify(name)}@friendship.invalid` });

/** The user's own git name, for things they do themselves. Only these two values are read from their config. */
export function userIdentity(repoPath: string): Identity {
  const get = (key: string) => {
    try { return execFileSync('git', ['config', '--get', key], { cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
  };
  return { name: get('user.name') || 'friendship', email: get('user.email') || 'user@friendship.invalid' };
}

/** Who snapshots are committed as. They are the app's, not the agent's. */
const SNAPSHOT_IDENTITY: Identity = { name: 'friendship', email: 'checkpoint@friendship.invalid' };

const identityEnv =(i: Identity) => ({ GIT_AUTHOR_NAME: i.name, GIT_AUTHOR_EMAIL: i.email, GIT_COMMITTER_NAME: i.name, GIT_COMMITTER_EMAIL: i.email });

export { SECRET_NAMES };
const secretExcludes = SECRET_NAMES.map((n) => `:(exclude,glob,top)**/${n}`);

/** A nested repository stops a snapshot; the reason is shown on the graph. */
export class NestedRepoError extends Error {}

/** A folder that is not a git work tree (a standalone agent's) is snapshotted with no repository of its own, and has no branch. */
const MAX_SNAPSHOT_FILES = 20_000;
const MAX_SNAPSHOT_BYTES = 1024 ** 3;

/**
 * A standalone folder must hold no git repository at all (even at its top: the app never runs git where an agent controls
 * the config), and must be small enough to copy into the snapshot store. Links are not followed.
 */
export function checkStandaloneSnapshot(root: string): void {
  let files = 0, bytes = 0;
  const queue = [root];
  for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.name.toLowerCase() === '.git') throw new NestedRepoError(`No checkpoints are taken for folders that contain a git repository (${path.relative(root, full)}). Nothing was removed.`);
      if (e.isDirectory()) { queue.push(full); continue; }
      files++;
      if (e.isFile()) bytes += fs.lstatSync(full).size;
      if (files > MAX_SNAPSHOT_FILES || bytes > MAX_SNAPSHOT_BYTES) {
        throw new Error(`Cannot snapshot: the folder has more than ${MAX_SNAPSHOT_FILES} files or ${MAX_SNAPSHOT_BYTES / 1024 ** 3} GB.`);
      }
    }
  }
}

type Tree = Pick<AgentInstance, 'worktreePath' | 'gitDir' | 'branch' | 'folderKind'>;
const inTree = (t: Tree, args: string[], opts: { input?: string; env?: Record<string, string> } = {}) =>
  git([`--git-dir=${t.gitDir}`, `--work-tree=${t.worktreePath}`, ...args], { cwd: t.worktreePath, ...opts });

export class Workspaces {
  constructor(private root: string) {}

  /**
   * Snapshots and backups live in a private bare repository under the app's data folder, never in the project's .git,
   * which a sandboxed agent may be allowed to read. Its objects are its own; the project's objects are visible to it
   * only as an alternate, so a snapshot can name the agent's branch commits without copying them.
   */
  get snapshotRepo(): string { return path.join(path.dirname(this.root), 'snapshots.git'); }
  private snapshotsReady?: Promise<void>;
  private ensureSnapshotRepo(): Promise<void> {
    return this.snapshotsReady ??= (async () => {
      if (fs.existsSync(path.join(this.snapshotRepo, 'HEAD'))) return;
      fs.mkdirSync(path.dirname(this.snapshotRepo), { recursive: true, mode: 0o700 });
      await git(['init', '--bare', '-q', this.snapshotRepo], { cwd: path.dirname(this.snapshotRepo) });
    })().catch((e) => { this.snapshotsReady = undefined; throw e; });
  }
  /** For a folder with no repository, git is pointed at the snapshot repository itself, with the folder as its work tree. */
  private at(t: Tree): Tree { return t.folderKind ? { ...t, gitDir: this.snapshotRepo, branch: '' } : t; }
  private async snapshotEnv(t: Tree): Promise<Record<string, string>> {
    await this.ensureSnapshotRepo();
    if (t.folderKind) return { GIT_OBJECT_DIRECTORY: path.join(this.snapshotRepo, 'objects') };
    const objects = (await inTree(t, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'])).trim();
    return { GIT_OBJECT_DIRECTORY: path.join(this.snapshotRepo, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
  }
  /** git inside the private snapshot repository (objects of the project are readable through it). */
  async inSnapshots(t: Tree, args: string[], opts: { input?: string; env?: Record<string, string> } = {}): Promise<string> {
    const env = { ...(await this.snapshotEnv(t)), ...opts.env };
    return git([`--git-dir=${this.snapshotRepo}`, ...args], { cwd: this.snapshotRepo, ...opts, env });
  }
  /** git on the worktree and index, but writing any new objects to the private store. */
  private async inTreeToSnapshots(t: Tree, args: string[], opts: { input?: string; env?: Record<string, string> } = {}): Promise<string> {
    return inTree(t, args, { ...opts, env: { ...(await this.snapshotEnv(t)), ...opts.env } });
  }

  /** Returns the repo's top level, or throws something a user can act on. */
  async checkRepo(repoPath: string, defaultBranch: string): Promise<string> {
    let top: string;
    try {
      top = (await git(['rev-parse', '--show-toplevel'], { cwd: repoPath })).trim();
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
      path = (await git(['rev-parse', '--show-toplevel'], { cwd: folder })).trim();
    } catch {
      throw new Error(`${folder} is not a git repository. Run "git init" there and make a first commit.`);
    }
    const branches = (await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], { cwd: path }))
      .split('\n').filter((b) => b && !b.startsWith('agents/'));
    if (!branches.length) throw new Error(`${path} has no commits yet. Make a first commit, then add it.`);
    const current = (await git(['branch', '--show-current'], { cwd: path })).trim();
    return { path, branches, current: branches.includes(current) ? current : branches[0]! };
  }

  async create(project: Project, agentName: string): Promise<Tree> {
    const refs = await git(['for-each-ref', '--format=%(refname)', `refs/heads/agents/${project.slug}/`], { cwd: project.repoPath });
    const branches = new Set(refs.split('\n'));
    const dir = (slug: string) => path.join(this.root, project.slug, slug);
    // Deleting an agent keeps its branch, so a reused name gets a fresh one.
    const slug = uniqueSlug(agentName, (s) => branches.has(`refs/heads/agents/${project.slug}/${s}`) || fs.existsSync(dir(s)));
    const branch = `agents/${project.slug}/${slug}`;
    fs.mkdirSync(path.dirname(dir(slug)), { recursive: true, mode: 0o700 });
    await git(['worktree', 'add', '--no-track', '-b', branch, dir(slug), `refs/heads/${project.defaultBranch}`], { cwd: project.repoPath });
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
    const kind = await git(['cat-file', '-t', `${ref}:${p}`], { cwd: project.repoPath }).catch(() => '');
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-index-'));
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

  /** Moves the default branch forward, and its files if it is checked out. */
  private async advance(project: Project, base: string, commit: string): Promise<void> {
    const inRepo = (args: string[]) => git(args, { cwd: project.repoPath });
    const target = `refs/heads/${project.defaultBranch}`;
    // A branch that is checked out must be moved by updating those files too.
    const checkout = (await inRepo(['worktree', 'list', '--porcelain'])).split('\n\n')
      .find((w) => w.split('\n').includes(`branch ${target}`))?.split('\n')[0]?.slice('worktree '.length);
    if (checkout) {
      // git itself refuses, changing nothing, if this would touch a file with uncommitted changes. Other changes can stay.
      try { await git(['merge', '--ff-only', '--no-autostash', '--quiet', commit], { cwd: checkout }); } catch (e) {
        if (!/would be overwritten|not uptodate|local changes/i.test((e as Error).message)) throw e;
        throw new Error(`${checkout} has uncommitted changes to files this merge changes. Commit or stash them, then try again. ${(e as Error).message}`);
      }
    } else {
      await inRepo(['update-ref', target, commit, base]);
    }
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

  /**
   * What the worktree holds right now, as a tree, built in a temporary index so the agent's real index and
   * branch are untouched. Untracked files are included. Ignored files are not, and neither are files with secret-looking
   * names (SECRET_NAMES): they are neither snapshotted nor restored. New objects go to the private store.
   */
  private async worktreeTree(t: Tree): Promise<{ tree: string; head: string }> {
    if (t.folderKind) {
      checkStandaloneSnapshot(fs.realpathSync(t.worktreePath));
      await this.ensureSnapshotRepo();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-index-'));
      const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
      try {
        await this.inTreeToSnapshots(this.at(t), ['add', '-A', '--', '.', ...secretExcludes], { env });
        return { tree: (await this.inTreeToSnapshots(this.at(t), ['write-tree'], { env })).trim(), head: '' };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    const nested = await findNestedGit(t);
    if (nested) throw new NestedRepoError(`Cannot snapshot: ${nested} is a nested git repository. Remove it first.`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-index-'));
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    try {
      const head = (await inTree(t, ['rev-parse', '--verify', `refs/heads/${t.branch}^{commit}`])).trim();
      await this.inTreeToSnapshots(t, ['read-tree', head], { env });
      await this.inTreeToSnapshots(t, ['add', '-A', '--', '.', ':(exclude,top).aider*', ...secretExcludes], { env });
      return { tree: (await this.inTreeToSnapshots(t, ['write-tree'], { env })).trim(), head };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Saves the worktree as a commit under a ref outside refs/heads, in the private snapshot repository, so it is never
   * merged, never in the branch's log and not visible to a sandboxed agent. The branch and its index do not move.
   * The commit's parent is the branch tip.
   */
  async snapshot(t: Tree, ref: string, message: string): Promise<{ commit: string; tree: string; head: string }> {
    if (!ref.startsWith('refs/friendship/')) throw new Error('Snapshots live under refs/friendship/.');
    const { tree, head } = await this.worktreeTree(t);
    const commit = (await this.inSnapshots(t, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-F', '-'], { input: message, env: identityEnv(SNAPSHOT_IDENTITY) })).trim();
    await this.inSnapshots(t, ['update-ref', ref, commit]);
    return { commit, tree, head };
  }

  /** Deletes a snapshot ref. The objects go with the next gc of the private repository. */
  async deleteSnapshotRef(t: Tree, ref: string): Promise<void> {
    if (!ref.startsWith('refs/friendship/')) throw new Error('Snapshots live under refs/friendship/.');
    await this.inSnapshots(t, ['update-ref', '-d', ref]);
  }

  /** Files that differ between the worktree now and a snapshot. A: only in the worktree. D, M, T: the snapshot has them differently. */
  async changedSince(t: Tree, snapshot: string): Promise<{ status: 'A' | 'D' | 'M' | 'T'; path: string }[]> {
    const { tree } = await this.worktreeTree(t);
    return this.diffTrees(t, await this.treeOf(t, snapshot), tree);
  }
  private async treeOf(t: Tree, commit: string): Promise<string> {
    return (await this.inSnapshots(t, ['rev-parse', '--verify', `${commit}^{tree}`])).trim();
  }
  private async diffTrees(t: Tree, from: string, to: string) {
    const out = (await this.inSnapshots(t, ['diff-tree', '-r', '-z', '--no-renames', '--no-ext-diff', '--name-status', from, to])).split('\0');
    const changes: { status: 'A' | 'D' | 'M' | 'T'; path: string }[] = [];
    for (let i = 0; i + 1 < out.length; i += 2) {
      const s = out[i]!.trim();
      if (s === 'A' || s === 'D' || s === 'M' || s === 'T') changes.push({ status: s, path: out[i + 1]! });
    }
    return changes;
  }

  /** Where a ref points, or null. */
  async refTarget(t: Tree, ref: string): Promise<string | null> {
    return (await this.inSnapshots(t, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '')).trim() || null;
  }

  /** How many commits the branch has beyond a given commit. */
  async commitsSince(project: Project, t: Tree, commit: string): Promise<number> {
    return Number((await git(['rev-list', '--count', `${commit}..refs/heads/${t.branch}`], { cwd: project.repoPath })).trim());
  }

  /**
   * Puts the agent's worktree files back to a snapshot and moves its branch back to head. Only paths inside the
   * worktree are touched (checked like the file tools are, symlinks included) and nothing changes if any is not.
   * What is lost is first saved under backupRef.
   */
  async rewind(t: Tree, o: { snapshot: string; branchHead: string; backupRef: string }): Promise<void> {
    if (!o.backupRef.startsWith('refs/friendship/discarded/')) throw new Error('Backups live under refs/friendship/discarded/.');
    const backup = await this.snapshot(t, o.backupRef, 'Saved before restoring a checkpoint');
    // The discarded commits would otherwise be reachable only from a ref the project repository does not know about, so
    // its gc could prune them. Copy the ones the branch will lose into the private store.
    if (!t.folderKind) {
      const lost = await this.inSnapshots(t, ['rev-list', '--objects', backup.commit, '--not', o.branchHead]);
      await this.inSnapshots(t, ['pack-objects', '-q', path.join(this.snapshotRepo, 'objects', 'pack', 'pack')], { input: lost });
    }
    const snapTree = await this.treeOf(t, o.snapshot);
    const changes = await this.diffTrees(t, snapTree, backup.tree);
    const root = fs.realpathSync(t.worktreePath);
    for (const c of changes) {
      const rel = path.posix.normalize(c.path);
      if (rel.startsWith('/') || rel === '..' || rel.startsWith('../')) throw new Error(`Cannot restore: ${c.path} is not inside the worktree.`);
      // The last part may be a link, which is replaced rather than followed; every folder above it must be inside.
      const where = checkPath(root, path.dirname(rel), 'write');
      if (!where.ok) throw new Error(`Cannot restore ${c.path}: ${where.message}`);
    }
    const remove = changes.filter((c) => c.status === 'A').map((c) => c.path);
    const restore = changes.filter((c) => c.status !== 'A').map((c) => c.path);
    for (const p of remove) {
      fs.rmSync(path.join(root, p), { force: true }); // never follows a link at the end
      for (let d = path.dirname(path.join(root, p)); d !== root && d.startsWith(root + path.sep); d = path.dirname(d)) {
        try { fs.rmdirSync(d); } catch { break; }
      }
    }
    if (restore.length) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-index-'));
      const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
      try {
        await this.inTreeToSnapshots(this.at(t), ['read-tree', snapTree], { env });
        await this.inTreeToSnapshots(this.at(t), ['checkout-index', '-f', '-q', '-z', '--stdin'], { input: restore.join('\0') + '\0', env });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    if (t.folderKind) return; // no branch or index to move
    await inTree(t, ['merge', '--quit']).catch(() => {}); // a half-done merge must not be finished by the next commit
    await inTree(t, ['update-ref', `refs/heads/${t.branch}`, o.branchHead]);
    await inTree(t, ['read-tree', o.branchHead]); // the real index matches the branch again; the files show as uncommitted changes
  }

  /** Removes the worktree and keeps the branch. Refuses to lose uncommitted work unless told to. */
  async remove(project: Project, t: Tree, opts: { discardUncommitted: boolean }): Promise<void> {
    if (!opts.discardUncommitted && (await this.status(t)).trim()) {
      throw new Error('This agent has uncommitted changes. Confirm that you want to discard them.');
    }
    await git(['worktree', 'remove', '--force', t.worktreePath], { cwd: project.repoPath });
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
