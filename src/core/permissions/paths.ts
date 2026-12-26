import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isGrantSecretName } from './secrets';

const exists = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;

/** Real location of a path that may not exist yet. null if it cannot be determined safely. */
export function realLocation(target: string): string | null {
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

/** Did this file system call fail only because there is nothing there? */
export const isNotFound = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');

/**
 * Is this folder git data, whatever it is called (a bare repository, a `--separate-git-dir`, a `.git`)? Judged by content, as git
 * does: HEAD, and either `commondir` or both `objects` and `refs`. Links count. HEAD is not parsed, so a doubt means yes, and so
 * does a folder that cannot be looked into.
 */
export function isGitData(dir: string): boolean {
  const has = (name: string) => fs.statSync(path.join(dir, name), { throwIfNoEntry: false }) !== undefined;
  try { return exists(path.join(dir, 'HEAD')) && (has('commondir') || (has('objects') && has('refs'))); } catch (e) { return !isNotFound(e); }
}

/** The git data this real location is, or is inside: a `.git` by name, or any folder that is git data by content. null if none. */
export function gitDataAbove(real: string): string | null {
  for (let at = real; ; at = path.dirname(at)) {
    if (path.basename(at) === '.git' || isGitData(at)) return at;
    if (path.dirname(at) === at) return null;
  }
}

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

export type FolderCheck = { ok: true; path: string } | { ok: false; reason: string };

/**
 * May the user's own folder become a standalone agent's working folder? The agent will be able to write in it, so this
 * is at least as strict as projectFolder (home itself, or a folder holding logins, or containing the app's data, is refused),
 * and also refuses: the app's data folder (or anything inside it), ~/.config, and any folder that is, is inside or contains
 * another agent's folder, and git data (see gitDataAbove; `allowGitData` is for read grants, which have their own rule). The
 * reason says exactly what was refused.
 */
export function checkStandaloneFolder(folder: string, o: { dataDir: string; others: { path: string; owner: string }[]; allowGitData?: boolean }): FolderCheck {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.includes('\0')) return { ok: false, reason: 'Refused: that is not a folder path.' };
  let real: string;
  try {
    real = fs.realpathSync(folder);
    if (!fs.statSync(real).isDirectory()) return { ok: false, reason: `Refused: ${folder} is not a folder.` };
  } catch {
    return { ok: false, reason: `Refused: ${folder} does not exist or cannot be read.` };
  }
  const home = os.homedir();
  const realHome = realLocation(home) ?? home;
  if (inside(real, realHome)) return { ok: false, reason: `Refused: ${real} is your home folder or a folder containing it. Pick a folder inside it.` };
  const data = realLocation(o.dataDir) ?? o.dataDir;
  if (inside(data, real) || inside(real, data)) return { ok: false, reason: `Refused: ${real} is, is inside or contains hello world's own data folder (${data}).` };
  if (projectFolder(real, o.dataDir) === null) {
    return { ok: false, reason: `Refused: ${real} holds logins or credentials (such as ~/.ssh, ~/.gnupg, ~/.claude, ~/.codex).` };
  }
  const config = realLocation(path.join(home, '.config')) ?? path.join(home, '.config');
  if (inside(config, real)) return { ok: false, reason: `Refused: ${real} is inside ~/.config, which holds settings and credentials.` };
  const gitData = o.allowGitData ? null : gitDataAbove(real);
  if (gitData) return { ok: false, reason: `Refused: ${real} is ${gitData === real ? '' : 'inside '}git data (${gitData}). Writing there can change what git runs.` };
  for (const other of o.others) {
    const there = realLocation(other.path) ?? other.path;
    if (there === real) return { ok: false, reason: `Refused: ${real} is already the folder of ${other.owner}. Folders are not shared.` };
    if (inside(there, real)) return { ok: false, reason: `Refused: ${real} is inside the folder of ${other.owner} (${there}).` };
    if (inside(real, there)) return { ok: false, reason: `Refused: ${real} contains the folder of ${other.owner} (${there}).` };
  }
  return { ok: true, path: real };
}

// ---- Extra read access (read-only folders and files outside the sandbox) ----

/** What the user chose, as the real location. */
export interface ReadRoot { path: string; kind: 'folder' | 'file'; approved?: boolean; write?: boolean }
export type ReadCheck = { ok: true; path: string; kind: 'folder' | 'file' } | { ok: false; reason: string };

/** Inside the home folder: logins, browser profiles, keyrings, password managers, cloud and cluster credentials, shell history. */
export const HOME_PRIVATE = [
  '.ssh', '.gnupg', '.config', '.claude', '.codex', '.aws', '.kube', '.docker', '.netrc', '.pki', '.password-store', '.var', '.mozilla', '.thunderbird',
  '.librewolf', '.zen', '.waterfox', '.local/share/keyrings', '.local/share/kwalletd', '.local/share/gnupg', '.bash_history', '.zsh_history', '.python_history',
  '.node_repl_history', '.psql_history', '.mysql_history', '.lesshst',
  '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials', '.m2/settings.xml', '.azure', '.vault-token', '.terraform.d', '.gitconfig',
  '.local/share/fish', '.local/share/zsh', '.local/share/bash',
];
/** Places on any Linux system that hold secrets or the running system itself. A folder holding one of these is refused too. */
export const SYSTEM_PRIVATE = [
  '/proc', '/sys', '/dev', '/run', '/root', '/boot', '/usr', '/etc/shadow', '/etc/shadow-', '/etc/gshadow', '/etc/gshadow-', '/etc/sudoers', '/etc/sudoers.d',
  '/etc/ssh', '/etc/ssl/private', '/etc/security', '/etc/NetworkManager/system-connections', '/etc/wireguard', '/etc/openvpn',
];

/** Is `name` (one path part) a folder of git data, or secret-looking? */
const hiddenName = (name: string) => name === '.git' || isGrantSecretName(name);

/**
 * May the user's folder or file be made readable (read-only) to an agent? Built on checkStandaloneFolder (which refuses the home
 * folder or a parent, the app's data, logins, ~/.config and other agents' folders) and stricter: also refuses browser profiles,
 * keyrings and password managers, system secret locations (and "/"), the agent's own folder, and, for a file, secret-looking
 * names and anything under a refused folder. Always call it again before use: a path can change (a link swapped in) after it was picked.
 * `others` lists folders that belong to agents (their worktrees and standalone folders, this agent's included).
 */
export function checkReadGrant(target: string, o: { dataDir: string; others: { path: string; owner: string }[]; allowRunMedia?: boolean }): ReadCheck {
  if (typeof target !== 'string' || !path.isAbsolute(target) || target.includes('\0')) return { ok: false, reason: 'Refused: that is not a path.' };
  let real: string, stat: fs.Stats;
  try {
    real = fs.realpathSync(target);
    stat = fs.statSync(real);
  } catch {
    return { ok: false, reason: `Refused: ${target} does not exist or cannot be read.` };
  }
  const kind = stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : null;
  if (!kind) return { ok: false, reason: `Refused: ${real} is neither a folder nor a regular file.` };
  const refuse = (reason: string): ReadCheck => ({ ok: false, reason });
  if (real.split(path.sep).includes('.git')) return refuse(`Refused: ${real} is git data. Git history is not readable through this grant.`);
  // The root's own name and its parent folder's name too: a file inside ".ssh"-like folder, or a folder named ".env.d", is not a place to share.
  const nameOf = path.basename(real), parentOf = path.basename(path.dirname(real));
  if (isGrantSecretName(nameOf)) return refuse(`Refused: ${nameOf} looks like it holds a secret (a key, a token or a password file).`);
  if (isGrantSecretName(parentOf)) return refuse(`Refused: ${real} is inside a folder named ${parentOf}, which looks like it holds secrets.`);
  if (kind === 'folder') {
    const standalone = checkStandaloneFolder(real, { dataDir: o.dataDir, others: [], allowGitData: true });
    if (!standalone.ok) return standalone;
  } else {
    const data = realLocation(o.dataDir) ?? o.dataDir;
    if (inside(data, real)) return refuse(`Refused: ${real} is inside hello world's own data folder.`);
    if (projectFolder(real, o.dataDir) === null) return refuse(`Refused: ${real} is inside a folder that holds logins or credentials (such as ~/.ssh, ~/.gnupg, ~/.claude, ~/.codex).`);
    const config = realLocation(path.join(os.homedir(), '.config')) ?? path.join(os.homedir(), '.config');
    if (inside(config, real)) return refuse(`Refused: ${real} is inside ~/.config, which holds settings and credentials.`);
  }
  const home = realLocation(os.homedir()) ?? os.homedir();
  const sensitive = [
    ...HOME_PRIVATE.map((p) => ({ path: path.join(home, p), what: `~/${p}`, why: 'holds logins, browser data, keys or history' })),
    ...SYSTEM_PRIVATE.map((p) => ({ path: realLocation(p) ?? p, what: p, why: 'is part of the running system or holds its secrets' })),
  ];
  for (const s of sensitive) {
    const there = realLocation(s.path) ?? s.path;
    // Removable drives are mounted under /run/media; a single file there may be added (only when the caller says so). Every other /run path stays refused.
    if (o.allowRunMedia && kind === 'file' && s.path === '/run' && real.startsWith('/run/media/')) continue;
    if (inside(there, real)) return refuse(`Refused: ${real} is ${there === real ? '' : 'inside '}${s.what}, which ${s.why}.`);
    if (kind === 'folder' && inside(real, there)) return refuse(`Refused: ${real} contains ${s.what}, which ${s.why}.`);
  }
  if (real === path.parse(real).root) return refuse('Refused: that is the whole computer.');
  for (const other of o.others) {
    const there = realLocation(other.path) ?? other.path;
    if (inside(there, real)) return refuse(`Refused: ${real} is ${there === real ? '' : 'inside '}the folder of ${other.owner} (${there}).`);
    if (kind === 'folder' && inside(real, there)) return refuse(`Refused: ${real} contains the folder of ${other.owner} (${there}).`);
  }
  return { ok: true, path: real, kind };
}

/** Why an agent may never write at a place it could be given to read, or null. `real` must be a real location. */
export function writeRefusal(real: string): string | null {
  const gitData = gitDataAbove(real);
  if (gitData) return `Refused: ${real} is ${gitData === real ? '' : 'inside '}git data (${gitData}), where files can change what git runs on this computer. It can only be read.`;
  const home = realLocation(os.homedir()) ?? os.homedir();
  const first = inside(home, real) ? path.relative(home, real).split(path.sep)[0]! : '';
  // ~/.bashrc, ~/.local/bin and the like run as the user, outside any sandbox.
  return first.startsWith('.') || first === 'bin'
    ? `Refused: ${real} is in ~/${first}, where files can change what runs on this computer. It can only be read.` : null;
}

/** shared = it is in the user's project folder, not the agent's worktree. extra = inside a read-only grant of this agent. */
export type PathCheck = { ok: true; path: string; shared: boolean; extra?: boolean; approved?: boolean; /** name of the agent whose worktree this is */ peer?: string } | { ok: false; message: string };

/** Another agent's worktree (real location, from the app's own records, never from the agent) that this agent may read. */
export interface PeerRoot { path: string; owner: string }

/**
 * Hard rule, not grantable: file tools stay inside the agent's own worktree, symlinks included.
 * The exceptions are reading the project folder, if given, and reading the read-only grants (`extra`), which the caller must check
 * are allowed (for grants: checked fresh with checkReadGrant, then passed as real locations).
 */
export function checkPath(worktree: string, requested: string, op: 'read' | 'write', project?: string | null, extra: ReadRoot[] = [], peers: PeerRoot[] = []): PathCheck {
  if (requested.includes('\0')) return { ok: false, message: 'Blocked: invalid path.' };
  const root = fs.realpathSync(worktree);
  const asked = path.resolve(root, requested);
  const real = realLocation(asked);
  // A path written as being in another agent's worktree must stay in it: a link there cannot lead to anything else.
  const target = inside(root, asked) ? undefined : peers.find((p) => inside(p.path, asked));
  if (target && (real === null || !inside(target.path, real))) {
    return { ok: false, message: `Blocked: ${requested} leads outside ${target.owner}'s worktree.` };
  }
  if (real !== null && extra.length && !inside(root, real) && !(project && inside(project, real))) {
    const grants = extra.filter((g) => (g.kind === 'folder' ? inside(g.path, real) : real === g.path));
    const grant = grants.find((g) => (op === 'write' ? g.write : g.approved)) ?? grants[0];
    if (grant) {
      if (op === 'write' && !grant.write) return { ok: false, message: `Blocked: ${requested} is read-only for you. Write in your worktree (${root}).` };
      const rel = grant.kind === 'folder' ? path.relative(grant.path, real) : '';
      if (rel.split(path.sep).some(hiddenName)) return { ok: false, message: 'Blocked: git data and files that look like secrets cannot be used there.' };
      if (op === 'write' && gitDataAbove(real)) return { ok: false, message: `Blocked: ${requested} is git data, which you can only read.` };
      return { ok: true, path: real, shared: false, extra: true, ...(grant.approved ? { approved: true } : {}) };
    }
  }
  if (real !== null && project && !inside(root, real) && inside(project, real)) {
    if (op === 'write') return { ok: false, message: `Blocked: ${requested} is in the user's project folder, which you can only read. Write in your worktree (${root}).` };
    if (path.relative(project, real).split(path.sep).includes('.git')) return { ok: false, message: "Blocked: the project folder's git data cannot be read." };
    return { ok: true, path: real, shared: true };
  }
  // Another agent's worktree: read-only, only inside the worktree itself (real path, so a link out of it lands outside and is refused below).
  if (real !== null && peers.length && !inside(root, real)) {
    const peer = peers.find((p) => inside(p.path, real));
    if (peer) {
      if (op === 'write') return { ok: false, message: `Blocked: ${requested} is in ${peer.owner}'s worktree, which you can only read. Write in your worktree (${root}).` };
      if (path.relative(peer.path, real).split(path.sep).some(hiddenName)) return { ok: false, message: `Blocked: git data and files that look like secrets cannot be read in ${peer.owner}'s worktree.` };
      return { ok: true, path: real, shared: false, peer: peer.owner };
    }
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
