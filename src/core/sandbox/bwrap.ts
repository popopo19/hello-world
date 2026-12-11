import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

/** Extra read-only folders the user chose, for toolchains outside /usr. Their bin folders join PATH. */
export function toolPathArgs(paths: string[] = []): string[] {
  const found = paths.filter((p) => path.isAbsolute(p) && fs.existsSync(p));
  const bins = found.flatMap((p) => [path.basename(p) === 'bin' ? p : path.join(p, 'bin')]).filter((p) => fs.existsSync(p));
  return [...found.flatMap((p) => ['--ro-bind', p, p]), '--setenv', 'PATH', [...bins, '/usr/bin'].join(':')];
}

/** The user's project folder, read-only and without its git data. */
function projectArgs(folder?: string): string[] {
  if (!folder) return [];
  const dotGit = path.join(folder, '.git');
  const stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  return ['--ro-bind', folder, folder, ...(!stat ? [] : stat.isDirectory() ? ['--tmpfs', dotGit] : ['--ro-bind', '/dev/null', dotGit])];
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
}

export function commandSandboxArgs(s: CommandSandbox, command: string): string[] {
  return [
    ...base(s.network), ...toolPathArgs(s.toolPaths), ...projectArgs(s.projectFolder),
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
    const child = spawn('/usr/bin/bwrap', commandSandboxArgs(s, command), { stdio: ['ignore', 'pipe', 'pipe'], env: {} });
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
