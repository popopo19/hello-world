import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentInstance, Project, RepoInfo } from '../../shared/types';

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
    child.on('close', (code) => code === 0 ? resolve(out) : reject(new Error(`git ${args.find((a) => !a.startsWith('-'))} failed: ${(err || out).trim()}`)));
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
  });
}

type Tree = Pick<AgentInstance, 'worktreePath' | 'gitDir' | 'branch'>;
const inTree = (t: Tree, args: string[], opts: { input?: string; env?: Record<string, string> } = {}) =>
  git([`--git-dir=${t.gitDir}`, `--work-tree=${t.worktreePath}`, ...args], { cwd: t.worktreePath, ...opts });

export class Workspaces {
  constructor(private root: string) {}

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
    return inTree(t, ['status', '--porcelain', '--ignore-submodules=all']);
  }

  /** Commits everything in the worktree to the agent's own branch. Returns the commit id. */
  async commit(t: Tree, author: string, message: string): Promise<string> {
    if (!message.trim()) throw new Error('A commit message is required.');
    const nested = findNestedGit(t.worktreePath);
    if (nested) throw new Error(`Cannot commit: ${nested} is a nested git repository. Remove it first.`);
    const head = (await inTree(t, ['symbolic-ref', 'HEAD'])).trim();
    if (head !== `refs/heads/${t.branch}`) throw new Error(`Cannot commit: the worktree is on ${head}, not ${t.branch}.`);
    await inTree(t, ['add', '-A']);
    if (!(await inTree(t, ['diff', '--cached', '--name-only', '--ignore-submodules=all'])).trim()) throw new Error('Nothing to commit.');
    const name = author.replace(/[<>\r\n]/g, '').trim() || 'agent';
    const email = `${slugify(author)}@friendship.invalid`;
    await inTree(t, ['commit', '--quiet', '--no-verify', '-F', '-'], {
      input: message,
      env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
    });
    return (await inTree(t, ['rev-parse', '--short', 'HEAD'])).trim();
  }

  /** What the agent's branch adds on top of the default branch (committed work only). */
  diff(project: Project, t: Tree): Promise<string> {
    return git(['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all',
      `refs/heads/${project.defaultBranch}...refs/heads/${t.branch}`], { cwd: project.repoPath });
  }

  /** Removes the worktree and keeps the branch. Refuses to lose uncommitted work unless told to. */
  async remove(project: Project, t: Tree, opts: { discardUncommitted: boolean }): Promise<void> {
    if (!opts.discardUncommitted && (await this.status(t)).trim()) {
      throw new Error('This agent has uncommitted changes. Confirm that you want to discard them.');
    }
    await git(['worktree', 'remove', '--force', t.worktreePath], { cwd: project.repoPath });
  }
}

/** A nested repo's config can make git run programs, so the app never points git at one. */
function findNestedGit(root: string): string | null {
  const queue = [root];
  for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.name.toLowerCase() === '.git') {
        if (dir !== root) return path.relative(root, full);
      } else if (e.isDirectory()) queue.push(full);
    }
  }
  return null;
}
