import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkStandaloneFolder, realLocation, type FolderCheck } from '../permissions/paths';
import { isGrantSecretName } from '../permissions/secrets';
import { git as runIn, GitError, userIdentity, type Identity } from './git';

/**
 * Starting a project from a folder that is not a git repository yet (or does not exist yet). The app's own git commands
 * run with hooks and the user's git settings off (see git()). Nothing here ever deletes anything.
 */

/** Everything here works on a folder the user is choosing, so git may look above it (and must, to say it is inside a repository). */
const git = (args: string[], opts: Parameters<typeof runIn>[1]) => runIn(args, { ...opts, discover: true });

/** Places that hold the running system. Never a project, and never a place to create one. */
const SYSTEM_FOLDERS = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/proc', '/sys', '/dev', '/run', '/root', '/var'];
/** Parts of the system folders that are ordinary places to keep files. */
const SYSTEM_EXCEPTIONS = ['/run/media', '/var/tmp'];

const within = (root: string, p: string) => {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel));
};

export function isSystemFolder(real: string): boolean {
  if (real === path.parse(real).root) return true;
  if (SYSTEM_EXCEPTIONS.some((e) => within(e, real))) return false;
  return SYSTEM_FOLDERS.some((s) => within(s, real));
}

export interface LocationRules { dataDir: string; others: { path: string; owner: string }[] }

/** May this existing folder become a project folder? Refuses home, logins, the app's data, other agents' and projects' folders and system folders. */
export function checkProjectFolder(folder: string, rules: LocationRules): FolderCheck {
  const check = checkStandaloneFolder(folder, rules);
  if (!check.ok) return check;
  if (isSystemFolder(check.path)) return { ok: false, reason: `Refused: ${check.path} is a system folder.` };
  return check;
}

/** The new folder's name: one plain name, no path parts. null if fine, else why not. */
export function folderNameProblem(name: unknown): string | null {
  if (typeof name !== 'string') return 'The folder name must be text.';
  if (name !== name.trim()) return 'The folder name cannot start or end with a space.';
  if (!name) return 'Type a name for the new folder.';
  if (name.length > 100) return 'The folder name is too long (100 characters at most).';
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return 'The folder name cannot contain slashes. Choose the parent location with "Choose location…" instead.';
  if (name === '.' || name === '..' || name.includes('..')) return 'The folder name cannot contain "..".';
  if (name.startsWith('.')) return 'The folder name cannot start with a dot.';
  if (/[\x00-\x1f]/.test(name)) return 'The folder name cannot contain control characters.';
  if (isGrantSecretName(name)) return 'That name looks like it holds secrets. Pick another folder name.';
  return null;
}

/** May a new folder be made inside this one? Returns the parent's real path. Home itself is fine as a parent (not as a project). */
export function checkParentFolder(parent: string, rules: LocationRules): FolderCheck {
  if (typeof parent !== 'string' || !path.isAbsolute(parent) || parent.includes('\0')) return { ok: false, reason: 'Refused: that is not a folder path.' };
  let real: string;
  try {
    real = fs.realpathSync(parent);
    if (!fs.statSync(real).isDirectory()) return { ok: false, reason: `Refused: ${parent} is not a folder.` };
  } catch {
    return { ok: false, reason: `${parent} does not exist or cannot be read.` };
  }
  const home = realLocation(os.homedir()) ?? os.homedir();
  // A place that merely contains other projects is fine (many projects can share one parent), so those are checked here, not by checkStandaloneFolder.
  const check = real === home ? { ok: true as const, path: real } : checkStandaloneFolder(real, { dataDir: rules.dataDir, others: [] });
  if (!check.ok) return check;
  for (const other of rules.others) {
    const there = realLocation(other.path) ?? other.path;
    if (within(there, real)) return { ok: false, reason: `Refused: ${real} is, or is inside, the folder of ${other.owner} (${there}). A new project cannot be made inside another.` };
  }
  if (isSystemFolder(real)) return { ok: false, reason: `Refused: ${real} is a system folder.` };
  return check;
}

const MAIN = 'main';

async function runGit<T>(cwd: string, what: string, f: () => Promise<T>): Promise<T> {
  try { return await f(); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' && fs.existsSync(cwd)) throw new Error('git was not found on this computer, so the project could not be set up. Install git (for example "sudo pacman -S git") and try again.');
    if (e instanceof GitError) throw new Error(`${what}: ${e.message}`);
    throw e;
  }
}

/** Creates the new empty folder inside parent. Never reuses a folder that exists. Returns its real path. */
export function makeFolder(parent: string, name: string, rules: LocationRules): string {
  const problem = folderNameProblem(name);
  if (problem) throw new Error(problem);
  const check = checkParentFolder(parent, rules);
  if (!check.ok) throw new Error(check.reason);
  const target = path.join(check.path, name);
  if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error(`${target} already exists. Choose a different name; hello world never reuses or changes a folder that is already there.`);
  try {
    fs.mkdirSync(target, { mode: 0o755 }); // not recursive: fails if anything appeared meanwhile
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') throw new Error(`Permission denied: you cannot create folders in ${check.path}. Choose another location.`);
    if (code === 'EEXIST') throw new Error(`${target} already exists. Choose a different name.`);
    if (code === 'EROFS') throw new Error(`${check.path} is read-only. Choose another location.`);
    throw new Error(`Could not create ${target}: ${(e as Error).message}`);
  }
  return fs.realpathSync(target);
}

/** Is this folder a git repository (top level), and does it have commits? */
export async function folderState(folder: string): Promise<{ git: false } | { git: true; top: string; commits: boolean }> {
  let top: string;
  try { top = (await git(['rev-parse', '--show-toplevel'], { cwd: folder })).trim(); } catch (e) {
    if (e instanceof GitError && /not a git repository/i.test(e.message)) return { git: false };
    if (e instanceof GitError) throw new Error(`Could not check the folder with git: ${e.message}`);
    return runGit(folder, 'git', () => Promise.reject(e)); // git itself is missing, or the folder is gone
  }
  try { top = fs.realpathSync(top); } catch { /* keep as reported */ }
  const commits = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: top }).then(() => true, () => false);
  return { git: true, top, commits };
}

/**
 * May a team's new folder be made here? A new folder inside a git repository cannot get its own (git init is never nested), so it is
 * refused before anything is made. Returns the real path. makeFolder runs the other folder rules.
 */
export async function checkTeamLocation(parent: string): Promise<string> {
  let real: string;
  try { real = fs.realpathSync(parent); } catch { throw new Error(`${parent} does not exist or cannot be read.`); }
  if (isSystemFolder(real)) throw new Error(`Refused: ${real} is a system folder.`);
  if (real.split(path.sep).includes('.git')) throw new Error(`Refused: ${real} is inside a .git folder.`);
  const state = await runGit(real, 'Checking the folder', () => folderState(real));
  if (state.git) throw new Error(`A new team folder cannot be made in ${real}, because that is inside the git repository ${state.top}. Choose a location outside that repository.`);
  return real;
}

/**
 * For a team's folder: `git init` in a folder that is not inside any git repository, plus an EMPTY first commit (the user's files are
 * not committed, so nothing is staged or read). Refuses the home folder, system folders (including the root) and any path through a
 * ".git" folder, and never nests a repository inside another. Returns the branch name.
 */
export async function initEmpty(folder: string, message: string, who?: Identity): Promise<string> {
  let real: string;
  try { real = fs.realpathSync(folder); } catch { throw new Error(`${folder} does not exist or cannot be read.`); }
  const home = realLocation(os.homedir()) ?? os.homedir();
  if (real === home) throw new Error(`Refused: git init is not run in your home folder (${real}). Choose a folder inside it.`);
  if (isSystemFolder(real)) throw new Error(`Refused: git init is not run in ${real}, a system folder.`);
  if (real.split(path.sep).includes('.git')) throw new Error(`Refused: ${real} is inside a .git folder.`);
  const state = await runGit(real, 'Checking the folder', () => folderState(real));
  if (state.git) throw new Error(`${real} is already inside the git repository ${state.top}; git init is not run again.`);
  const identity = who ?? userIdentity(os.homedir());
  await runGit(real, 'git init failed', () => git(['init', '--quiet', `--initial-branch=${MAIN}`], { cwd: real }));
  const env = { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email };
  await runGit(real, 'The first commit failed', () => git(['commit', '--quiet', '--no-verify', '--allow-empty', '-m', message], { cwd: real, env }));
  return MAIN;
}

/** No commit on HEAD or on any local branch. (An unborn HEAD beside other branches is not "commit-less".) */
export async function isCommitless(top: string): Promise<boolean> {
  if (await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: top }).then(() => true, () => false)) return false;
  return !(await runGit(top, 'Listing branches', () => git(['for-each-ref', '--count=1', 'refs/heads/'], { cwd: top }))).trim();
}

/** The branch a commit-less repository's HEAD names: where its first commit goes. Refuses the agents' own branch names. */
export async function unbornBranch(top: string): Promise<string> {
  const ref = (await runGit(top, 'Reading the branch', () => git(['symbolic-ref', 'HEAD'], { cwd: top }))).trim();
  const branch = ref.replace(/^refs\/heads\//, '');
  if (branch === ref || branch.startsWith('agents/')) throw new Error(`${top} has no commits and its HEAD is on ${ref}, which cannot be a default branch. Switch it to "main" first.`);
  return branch;
}

/**
 * Gives a commit-less repository an EMPTY first commit. `git commit --allow-empty` would take the staged files with it, so the commit
 * is built from the empty tree and the index is left alone. The branch must still not exist. Returns its name.
 */
export async function commitEmpty(top: string, message: string, who?: Identity): Promise<string> {
  if (top.split(path.sep).includes('.git')) throw new Error(`Refused: ${top} is inside a .git folder.`);
  const branch = await unbornBranch(top);
  const identity = who ?? userIdentity(os.homedir());
  const env = { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email };
  await runGit(top, 'The first commit failed', async () => {
    const tree = (await git(['mktree'], { cwd: top })).trim();
    const commit = (await git(['commit-tree', tree, '-m', message], { cwd: top, env })).trim();
    await git(['update-ref', `refs/heads/${branch}`, commit, ''], { cwd: top, env });
  });
  return branch;
}

export interface InitResult { branch: string; skipped: string[]; committed: number }

/**
 * Makes a git repository in `folder` (if there is none) and commits what is there. Skipped, and reported: secret-looking files
 * (any name from secrets.ts, on any part of the path), links, and other git repositories inside it. .gitignore is respected.
 * The commit's author is the user's git name if they have one, else "hello world"; the user's git config is never written.
 */
export async function initAndCommit(folder: string, message: string, who?: Identity): Promise<InitResult> {
  const state = await runGit(folder, 'Checking the folder', () => folderState(folder));
  if (state.git && state.top !== folder) throw new Error(`${folder} is inside the git repository ${state.top}. Choose that folder instead.`);
  if (state.git && state.commits) throw new Error(`${folder} is already a git repository with commits.`);
  const identity = who ?? userIdentity(os.homedir());
  if (!state.git) {
    await runGit(folder, 'git init failed', () => git(['init', '--quiet', `--initial-branch=${MAIN}`], { cwd: folder }));
  }
  const branch = (await runGit(folder, 'Reading the branch', () => git(['symbolic-ref', '--short', 'HEAD'], { cwd: folder }))).trim();
  // One entry per file; a folder that is another git repository shows as one entry ending in "/".
  const skipped: string[] = [];
  if (state.git) {
    // A repository with no commits can already have files staged: unstage secret-looking ones so they are not committed.
    const staged = (await runGit(folder, 'Listing staged files', () => git(['ls-files', '--cached', '-z'], { cwd: folder }))).split('\0').filter(Boolean);
    for (const entry of staged) {
      if (!entry.split('/').some(isGrantSecretName)) continue;
      await runGit(folder, 'git rm failed', () => git(['--literal-pathspecs', 'rm', '--cached', '--quiet', '--force', '--', entry], { cwd: folder }));
      skipped.push(`${entry} (looks like it holds secrets; taken out of the staged files)`);
    }
  }
  const listed = (await runGit(folder, 'Listing files', () => git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: folder })))
    .split('\0').filter(Boolean);
  const add: string[] = [];
  for (const entry of listed) {
    const rel = entry.replace(/\/$/, '');
    const st = fs.lstatSync(path.join(folder, rel), { throwIfNoEntry: false });
    if (!st) continue;
    if (rel.split('/').some(isGrantSecretName)) skipped.push(`${entry} (looks like it holds secrets)`);
    else if (entry.endsWith('/')) skipped.push(`${entry} (another git repository)`);
    else if (st.isSymbolicLink()) skipped.push(`${entry} (a link)`);
    else if (!st.isFile()) skipped.push(`${entry} (not a regular file)`);
    else add.push(entry);
  }
  const files = [...new Set(add)];
  if (files.length) {
    await runGit(folder, 'git add failed', () => git(['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], { cwd: folder, input: files.join('\0') + '\0' }));
  }
  const env = { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email };
  await runGit(folder, 'The first commit failed', () => git(['commit', '--quiet', '--no-verify', '--allow-empty', '-m', message], { cwd: folder, env }));
  return { branch, skipped, committed: files.length };
}
