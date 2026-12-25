import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closedFds } from '../sandbox/close-fds';

/** Where a command-line tool really lives, or null. */
export function findBinary(name: string): string | null {
  // Started from a desktop icon, the app may not have ~/.local/bin on its PATH.
  const local = path.join(os.homedir(), '.local/bin', name);
  try {
    if (fs.existsSync(local)) return fs.realpathSync(local);
    return fs.realpathSync(execFileSync(...closedFds('/usr/bin/bash', ['-c', 'command -v -- "$0"', name]), { encoding: 'utf8' }).trim());
  } catch {
    return null;
  }
}

/** Folders outside /usr that a tool needs to run, so the sandbox can show them read-only. */
export function installFolders(binary: string): string[] {
  if (binary.startsWith('/usr/')) return [];
  const npm = binary.indexOf('/node_modules/');
  if (npm >= 0) return [binary.slice(0, npm + '/node_modules'.length)];
  const root = path.dirname(path.dirname(binary)); // a Python environment: <root>/bin/<tool>
  if (!fs.existsSync(path.join(root, 'pyvenv.cfg'))) return [path.dirname(binary)];
  const python = fs.realpathSync(path.join(root, 'bin/python'));
  return [root, ...(python.startsWith('/usr/') ? [] : [path.dirname(path.dirname(python))])];
}
