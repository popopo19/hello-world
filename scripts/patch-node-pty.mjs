/**
 * Runs after npm install. node-pty leaves the app's side of each terminal (the PTY master) open in every process the app starts
 * later, so an agent could type into the user's shell or read it. This marks it close-on-exec, rebuilds, and checks the built
 * module. Any failure fails the install; src/main/terminal.ts also refuses to start a shell without the fix.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const pty = path.join(root, 'node_modules/node-pty');
const source = path.join(pty, 'src/unix/pty.cc');

const ANCHOR = '    default:\n      if (pty_nonblock(master) == -1) {\n';
const FIXED = `    default:
      // hello-world: no later child of the app may inherit the master.
      if (fcntl(master, F_SETFD, FD_CLOEXEC) == -1) {
        kill(pid, SIGKILL);
        close(master);
        throw Napi::Error::New(napiEnv, "Could not set master fd to close-on-exec.");
      }
      if (pty_nonblock(master) == -1) {
`;

// Exits 0 only if the master of a new terminal is close-on-exec (O_CLOEXEC, 02000000).
const CHECK = `
const fs = require('node:fs');
const p = require('node-pty').spawn('/usr/bin/true', [], {});
const flags = parseInt(/^flags:\\s*([0-7]+)/m.exec(fs.readFileSync('/proc/self/fdinfo/' + p.fd, 'utf8'))[1], 8);
process.exit(flags & 0o2000000 ? 0 : 1);
`;
const works = () => spawnSync(process.execPath, ['-e', CHECK], { cwd: root, stdio: 'ignore', timeout: 30_000 }).status === 0;

function fail(why) {
  console.error(`patch-node-pty: ${why}\nThe terminal would leak into agent processes, so the install is stopped.`);
  process.exit(1);
}

if (process.platform === 'linux') {
  const code = fs.readFileSync(source, 'utf8');
  const patched = code.includes(FIXED);
  if (!patched) {
    if (code.split(ANCHOR).length !== 2) fail(`the patch does not fit ${source} (was node-pty updated?)`);
    fs.writeFileSync(source, code.replace(ANCHOR, FIXED));
  }
  if (!patched || !works()) {
    const gyp = process.env.npm_config_node_gyp;
    execFileSync(gyp ? process.execPath : 'node-gyp', [...(gyp ? [gyp] : []), 'rebuild'], { cwd: pty, stdio: 'inherit' });
    if (!works()) fail('the rebuilt node-pty still lacks the fix.');
  }
}
