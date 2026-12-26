import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitDataAbove, isGitData, isNotFound, type ReadRoot } from '../permissions/paths';
import { isGrantSecretName } from '../permissions/secrets';
import { closedFds } from './close-fds';

/** Base for every sandbox: system files read-only, empty home and /tmp, no inherited environment. */
function base(network: boolean): string[] {
  const home = os.homedir();
  const args = [
    '--unshare-all', ...(network ? ['--share-net'] : []), '--die-with-parent', '--new-session', '--clearenv',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/bin', '/sbin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64',
    '--perms', '0700', '--tmpfs', home,
    '--setenv', 'HOME', home, '--setenv', 'PATH', '/usr/bin', '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'TERM', 'dumb',
  ];
  // resolv.conf is often a symlink into /run (systemd-resolved), which the sandbox does not have.
  const resolv = fs.realpathSync('/etc/resolv.conf', 'utf8');
  if (network && resolv.startsWith('/run/')) args.push('--ro-bind', resolv, resolv);
  return args;
}

/** Where build tools keep downloads, inside the home folder. Kept between one agent's commands, so they are not fetched every time. */
export const CACHE_FOLDERS = ['.cache', '.gradle', '.npm', '.m2', '.cargo', '.rustup', 'go'];

/** `folder` is the agent's own, under the app's data. Never the user's real caches, and never another agent's. */
function cacheArgs(folder?: string): string[] {
  if (!folder) return [];
  return CACHE_FOLDERS.flatMap((name) => {
    const from = path.join(folder, name);
    fs.mkdirSync(from, { recursive: true, mode: 0o700 });
    return ['--bind', from, path.join(os.homedir(), name)];
  });
}

/** Extra read-only folders the user chose, for toolchains outside /usr. Their bin folders join PATH. */
export function toolPathArgs(paths: string[] = []): string[] {
  const found = paths.filter((p) => path.isAbsolute(p) && fs.existsSync(p));
  const bins = found.flatMap((p) => [path.basename(p) === 'bin' ? p : path.join(p, 'bin')]).filter((p) => fs.existsSync(p));
  return [...found.flatMap((p) => ['--ro-bind', p, p]), '--setenv', 'PATH', [...bins, '/usr/bin'].join(':')];
}

/**
 * A folder's entries, for a scan that decides what to protect. 'closed' = it cannot be both listed and entered (an agent can
 * chmod that away and back), so nothing in it was checked. 'unknown' = any other failure, such as a path too long.
 */
function listFolder(dir: string): fs.Dirent[] | 'gone' | 'closed' | 'unknown' {
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (isNotFound(e)) return 'gone';
    return ['EACCES', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '') ? 'closed' : 'unknown';
  }
}

/** Entries looked at when searching a project folder for repositories inside it. The search goes level by level, so the nearest are found first. */
const NESTED_LIMIT = 50_000;
/**
 * The git data of a folder and of every repository inside it (another team's, say), and the folders that cannot be looked into,
 * which may hold more. Links and node_modules are not followed.
 */
export function gitDataIn(root: string, limit = NESTED_LIMIT): { path: string; dir: boolean }[] {
  const found: { path: string; dir: boolean }[] = [];
  const queue = [root];
  let seen = 0;
  for (let n = 0; n < queue.length; n++) {
    const entries = listFolder(queue[n]!);
    if (entries === 'closed') found.push({ path: queue[n]!, dir: true });
    if (typeof entries === 'string') continue;
    // This folder's own .git first, so it is found whatever the limit.
    const git = entries.find((e) => e.name === '.git' && (e.isDirectory() || e.isFile()));
    if (git) found.push({ path: path.join(queue[n]!, '.git'), dir: git.isDirectory() });
    if ((seen += entries.length) > limit) break;
    for (const e of entries) if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') queue.push(path.join(queue[n]!, e.name));
  }
  return found;
}

/** The user's project folder, read-only and without its git data, or that of repositories inside it. */
function projectArgs(folder?: string): string[] {
  if (!folder) return [];
  return ['--ro-bind', folder, folder, ...gitDataIn(folder).flatMap((g) => (g.dir ? ['--tmpfs', g.path] : ['--ro-bind', '/dev/null', g.path]))];
}

export const SCAN_LIMIT = 100_000;
export interface GrantScan { hide: { path: string; dir: boolean }[]; gitData: string[]; complete: boolean }

/**
 * The git data and secret-looking files (and folders) inside a granted folder, which must not be readable through the grant, and
 * (`gitData`) the folders that are git data under another name, which must not be writable through it.
 * A folder inside that cannot be looked into is hidden too. Links are not followed. complete = false: it was not fully checked
 * (more than `limit` entries, or the folder itself cannot be looked into).
 */
export function hiddenInGrant(root: string, limit = SCAN_LIMIT): GrantScan {
  const hide: { path: string; dir: boolean }[] = [];
  const gitData: string[] = [];
  const queue = [root];
  let seen = 0;
  for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
    const entries = listFolder(dir);
    if (typeof entries === 'string') {
      if (entries === 'unknown' || dir === root) return { hide, gitData, complete: false };
      if (entries === 'closed') hide.push({ path: dir, dir: true });
      continue;
    }
    if (entries.some((e) => e.name === 'HEAD') && isGitData(dir)) gitData.push(dir);
    for (const e of entries) {
      if (++seen > limit) return { hide, gitData, complete: false };
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.name === '.git' || isGrantSecretName(e.name)) {
        if (e.isDirectory() || e.isFile()) hide.push({ path: full, dir: e.isDirectory() });
      } else if (e.isDirectory()) queue.push(full);
    }
  }
  return { hide, gitData, complete: true };
}

/** How long a scan result is reused. Short, because a secret added to a folder after the scan is hidden only from the next scan. */
export const SCAN_TTL_MS = 10_000;
const scans = new Map<string, { at: number; mtimeMs: number; limit: number; scan: GrantScan }>();

/**
 * hiddenInGrant, remembered per folder for SCAN_TTL_MS and until the folder's own modification time changes, so a burst of commands
 * or file reads does not walk up to 100,000 entries each time. A result that was cut off (complete: false) is remembered too, so it
 * stays "not usable" (fail closed). `now` and `limit` can be set by tests.
 */
export function scanGrant(root: string, o: { limit?: number; now?: number } = {}): GrantScan {
  const limit = o.limit ?? SCAN_LIMIT, now = o.now ?? Date.now();
  const mtimeMs = fs.statSync(root, { throwIfNoEntry: false })?.mtimeMs ?? -1;
  const hit = scans.get(root);
  if (hit && hit.limit === limit && hit.mtimeMs === mtimeMs && now - hit.at < SCAN_TTL_MS && now >= hit.at) return hit.scan;
  const scan = hiddenInGrant(root, limit);
  scans.set(root, { at: now, mtimeMs, limit, scan });
  if (scans.size > 200) scans.delete(scans.keys().next().value!);
  return scan;
}
export const forgetScans = () => scans.clear();

/**
 * Extra access: each folder or file, read-only unless the user approved writing, at the SAME absolute path as on the host (so what the agent is told and what it
 * sees agree). In a folder, .git and secret-looking files are covered by an empty file or folder. A path that is gone is skipped, and
 * so is a folder that could not be checked. `roots` must be real locations that were checked just now (ReadGrants.active).
 * Git data is never writable: a root that is inside it is mounted read-only, and so is git data inside a writable folder. The folders
 * leading to it (and to any hidden folder or .git) are mounted onto themselves, so they cannot be renamed and the path made again
 * with other contents.
 */
export function readGrantArgs(roots: ReadRoot[] = [], scanLimit?: number): string[] {
  // Outer folders first, so a folder inside another one keeps its own access.
  return [...roots].sort((a, b) => a.path.length - b.path.length).flatMap((r) => {
    if (!path.isAbsolute(r.path) || !fs.existsSync(r.path)) return [];
    const write = r.write && !gitDataAbove(r.path);
    const bind = write ? '--bind' : '--ro-bind';
    if (r.kind === 'file') return [bind, r.path, r.path];
    const scan = scanGrant(r.path, { limit: scanLimit });
    if (!scan.complete) return [];
    const mounts = scan.hide.map((h) => ({ at: h.path, args: h.dir ? ['--tmpfs', h.path] : ['--ro-bind', '/dev/null', h.path] }));
    if (write) mounts.push(...gitDataMounts(r.path, scan));
    // A folder before what is in it: a later mount of a parent would cover the earlier ones.
    mounts.sort((a, b) => a.at.length - b.at.length);
    return [bind, r.path, r.path, ...mounts.flatMap((m) => m.args)];
  });
}

/**
 * For a writable folder: its git data read-only, and every folder between the root and git data, a .git or a hidden folder (which
 * may hold git data) pinned in place.
 */
function gitDataMounts(root: string, scan: GrantScan): { at: string; args: string[] }[] {
  const protect = new Set(scan.gitData);
  const pins = new Set<string>();
  for (const target of [...protect, ...scan.hide.filter((h) => h.dir || path.basename(h.path) === '.git').map((h) => h.path)]) {
    for (let at = path.dirname(target); at.length > root.length; at = path.dirname(at)) pins.add(at);
  }
  // Inside git data everything is read-only already, and pinning a folder there would make it writable again.
  const inGitData = (p: string) => [...protect].some((g) => p === g || p.startsWith(g + path.sep));
  // -try: the scan is remembered for a few seconds, so a folder may be gone by now.
  return [
    ...[...pins].filter((p) => !inGitData(p)).map((p) => ({ at: p, args: ['--bind-try', p, p] })),
    ...[...protect].filter((g) => g !== root).map((g) => ({ at: g, args: ['--ro-bind-try', g, g] })),
  ];
}

function worktreeArgs(worktree: string, writable: boolean): string[] {
  const dotGit = path.join(worktree, '.git');
  // A standalone agent's folder has no .git, so there is nothing to protect (and nothing to bind).
  const hasGit = fs.lstatSync(dotGit, { throwIfNoEntry: false }) !== undefined;
  return [writable ? '--bind' : '--ro-bind', worktree, worktree, ...(hasGit ? ['--ro-bind', dotGit, dotGit] : []), '--chdir', worktree];
}

export interface CommandSandbox {
  worktree: string;
  writable: boolean;
  network: boolean;
  /** The repo's .git folder, if the agent may read history. Mounted read-only. */
  gitCommonDir?: string;
  /** The user's project folder, if the agent may read it. */
  projectFolder?: string;
  toolPaths?: string[];
  /** This agent's private folder for tool caches. */
  cacheFolder?: string;
  /** Extra access. Real locations, checked just now. */
  readRoots?: ReadRoot[];
}

export function commandSandboxArgs(s: CommandSandbox, command: string): string[] {
  return [
    ...base(s.network), ...cacheArgs(s.cacheFolder), ...toolPathArgs(s.toolPaths), ...readGrantArgs(s.readRoots), ...projectArgs(s.projectFolder),
    ...(s.gitCommonDir ? ['--ro-bind', s.gitCommonDir, s.gitCommonDir, '--setenv', 'GIT_OPTIONAL_LOCKS', '0'] : []),
    ...worktreeArgs(s.worktree, s.writable),
    '/usr/bin/bash', '-c', command,
  ];
}

export interface RuntimeSandbox {
  /** Left out for a process that needs no project files. */
  worktree?: string;
  readOnly?: boolean;
  projectFolder?: string;
  /** Files in the worktree that appear empty. */
  hidden?: string[];
  toolPaths?: string[];
  readRoots?: ReadRoot[];
  env: Record<string, string>;
  roBinds: [from: string, to: string][];
  binds: [from: string, to: string][];
  /** Copied into the sandbox's private home from an inherited file descriptor. */
  files: [fd: number, to: string][];
}

/** For a trusted agent CLI. It needs network for its model; file access goes through the permission gate. */
export function runtimeSandboxArgs(s: RuntimeSandbox, argv: string[]): string[] {
  return [
    ...base(true),
    ...s.files.flatMap(([fd, to]) => ['--perms', '0600', '--file', String(fd), to]),
    ...projectArgs(s.projectFolder),
    ...s.binds.flatMap(([from, to]) => ['--bind', from, to]),
    ...s.roBinds.flatMap(([from, to]) => ['--ro-bind', from, to]),
    ...(s.toolPaths?.length ? toolPathArgs(s.toolPaths) : []),
    ...readGrantArgs(s.readRoots),
    ...(s.worktree ? worktreeArgs(s.worktree, !s.readOnly) : ['--chdir', '/tmp']),
    ...(s.hidden ?? []).flatMap((f) => ['--ro-bind', '/dev/null', f]),
    ...Object.entries(s.env).flatMap(([k, v]) => ['--setenv', k, v]),
    ...argv,
  ];
}

const OUTPUT_LIMIT = 60_000;

/** Runs a shell command in its own sandbox. Never rejects for a failing command. */
export function runCommand(
  s: CommandSandbox, command: string, opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<{ exitCode: number | null; output: string; note?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(...closedFds('/usr/bin/bwrap', commandSandboxArgs(s, command), { env: {} }), { stdio: ['ignore', 'pipe', 'pipe'], env: {} });
    let head = '', tail = '', dropped = 0, note: string | undefined;
    const take = (d: string) => {
      const room = OUTPUT_LIMIT / 2 - head.length;
      head += d.slice(0, Math.max(0, room));
      tail += d.slice(Math.max(0, room));
      if (tail.length > OUTPUT_LIMIT / 2) {
        dropped += tail.length - OUTPUT_LIMIT / 2;
        tail = tail.slice(-OUTPUT_LIMIT / 2);
      }
    };
    child.stdout.setEncoding('utf8').on('data', take);
    child.stderr.setEncoding('utf8').on('data', take);
    const kill = (why: string) => { note = why; child.kill('SIGKILL'); };
    const timer = setTimeout(() => kill(`Timed out after ${opts.timeoutMs / 1000}s.`), opts.timeoutMs);
    const onAbort = () => kill('Cancelled.');
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => { clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort); };
    child.on('error', (e) => { cleanup(); reject(e); });
    child.on('close', (exitCode) => {
      cleanup();
      resolve({ exitCode, output: head + (dropped ? `\n[... ${dropped} characters omitted ...]\n` : '') + tail, note });
    });
  });
}
