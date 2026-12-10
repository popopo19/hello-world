import fs from 'node:fs';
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

export type PathCheck = { ok: true; path: string } | { ok: false; message: string };

/** Hard rule, not grantable: file tools stay inside the agent's own worktree, symlinks included. */
export function checkPath(worktree: string, requested: string, op: 'read' | 'write'): PathCheck {
  if (requested.includes('\0')) return { ok: false, message: 'Blocked: invalid path.' };
  const root = fs.realpathSync(worktree);
  const real = realLocation(path.resolve(root, requested));
  const rel = real === null ? null : path.relative(root, real);
  if (rel === null || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    return { ok: false, message: `Blocked: ${requested} is outside your worktree (${root}). You can only ${op} files inside it.` };
  }
  if (op === 'write' && rel.split(path.sep)[0] === '.git') {
    return { ok: false, message: 'Blocked: git metadata cannot be edited. Use the git_commit tool to commit.' };
  }
  return { ok: true, path: real! };
}
