import fs from 'node:fs';
import path from 'node:path';

/**
 * Electron leaves many of the app's files and sockets open in every program it starts, and Node cannot close them. A sandbox does
 * not help: an inherited handle works inside it, and /proc/self/fd can even reopen a read-only one for writing. So programs are
 * started through this bash step, which closes every descriptor above 2 (except those passed on purpose) and then becomes the
 * program: same process id, so kill and abort reach it. The program and its arguments are never part of the script.
 * --norc: bash would otherwise run ~/.bashrc when stdin is a socket, as Node's pipes are.
 */
const SCRIPT = 'keep=$1; shift; for f in /proc/$$/fd/*; do n=${f##*/}; if ((n > 2)) && [[ $keep != *" $n "* ]]; then exec {n}>&-; fi; done; unset PWD OLDPWD SHLVL; exec -- "$@"';

/** Whether spawn would find the program, looking where it looks. */
function runnable(file: string, env: NodeJS.ProcessEnv, cwd: string): boolean {
  const places = file.includes('/') ? [''] : (env.PATH ?? '/usr/bin:/bin').split(':');
  return places.some((dir) => {
    const full = path.resolve(cwd, dir, file);
    try { fs.accessSync(full, fs.constants.X_OK); return fs.statSync(full).isFile(); } catch { return false; }
  });
}

/**
 * The command and arguments to give spawn, execFile or execFileSync in place of `file` and `args`. `env` and `cwd` are those the
 * program gets; `keep` names descriptors to leave open (the ones in `stdio` above 2). A program that cannot be run is returned as
 * it is, so it fails as it always did (ENOENT, not the shell's exit code 127).
 */
export function closedFds(
  file: string, args: string[], o: { env?: NodeJS.ProcessEnv; cwd?: string; keep?: number[] } = {},
): [string, string[]] {
  if (!runnable(file, o.env ?? process.env, o.cwd ?? process.cwd())) return [file, args];
  return ['/bin/bash', ['--norc', '-p', '-c', SCRIPT, 'close-fds', ` ${(o.keep ?? []).join(' ')} `, file, ...args]];
}
