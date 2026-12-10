import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const exists = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;

/** Real location of a path that may not exist yet. null if it cannot be determined safely. */
function realLocation(target: string): string | null {
  let current = target;
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch {
      // Present but unresolvable: a dangling or looping symlink, or no access.
      try { if (exists(current)) return null; } catch { return null; }
      const parent = path.dirname(current);
      if (parent === current) return null;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

const inside = (root: string, p: string) => {
  const rel = path.relative(root, p);
  return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
};

/**
 * The user's own project folder, which agents may be allowed to read. null if sharing it would expose
 * more than a project: the whole home folder, the app's own data, or a login.
 */
export function projectFolder(repoPath: string, worktree: string): string | null {
  const root = realLocation(repoPath);
  if (!root) return null;
  const home = os.homedir();
  const contains = [home, worktree].some((p) => inside(root, realLocation(p) ?? p));
  const within = ['.claude', '.codex', '.ssh', '.gnupg'].some((d) => inside(realLocation(path.join(home, d)) ?? path.join(home, d), root));
  return contains || within ? null : root;
}

/** shared = it is in the user's project folder, not the agent's worktree. */
export type PathCheck = { ok: true; path: string; shared: boolean } | { ok: false; message: string };

/**
 * Hard rule, not grantable: file tools stay inside the agent's own worktree, symlinks included.
 * The one exception is reading the project folder, if given, which the caller must check is allowed.
 */
export function checkPath(worktree: string, requested: string, op: 'read' | 'write', project?: string | null): PathCheck {
  if (requested.includes('\0')) return { ok: false, message: 'Blocked: invalid path.' };
  const root = fs.realpathSync(worktree);
  const real = realLocation(path.resolve(root, requested));
  if (real !== null && project && !inside(root, real) && inside(project, real)) {
    if (op === 'write') return { ok: false, message: `Blocked: ${requested} is in the user's project folder, which you can only read. Write in your worktree (${root}).` };
    if (path.relative(project, real).split(path.sep).includes('.git')) return { ok: false, message: "Blocked: the project folder's git data cannot be read." };
    return { ok: true, path: real, shared: true };
  }
  const rel = real === null ? null : path.relative(root, real);
  if (rel === null || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    return { ok: false, message: `Blocked: ${requested} is outside your worktree (${root}). You can only ${op} files inside it.` };
  }
  if (op === 'write' && rel.split(path.sep)[0] === '.git') {
    return { ok: false, message: 'Blocked: git metadata cannot be edited. Use the git_commit tool to commit.' };
  }
  return { ok: true, path: real!, shared: false };
}
