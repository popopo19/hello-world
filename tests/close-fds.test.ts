import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';
import { closedFds } from '../src/core/sandbox/close-fds';
import { git } from '../src/core/workspace/git';

const sandbox = spawnSync('/usr/bin/bwrap', ['--unshare-all', '--ro-bind', '/', '/', '/usr/bin/true']).status === 0;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hello-fds-')));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function script(file: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), `#!/usr/bin/bash\n${body}\n`, { mode: 0o755 });
}

describe('programs started for agents', () => {
  it('get none of the files and sockets the app holds open, at any launch site', async () => {
    script('bin/nvidia-smi', `ls -l /proc/self/fd > '${dir}/nvidia-smi.out'`);
    script('bin/ollama', 'ls -l /proc/self/fd > "$OUT/ollama.out"; touch "$OUT/ollama.done"; exec sleep 30');
    const result = `printf '{"type":"result","subtype":"success","is_error":false,"result":"%s"}\\n'`;
    script('home/.local/bin/claude', `cat >/dev/null; t=$( (ls -l /proc/self/fd; cat ~/.claude.json) | tr '\\n"' ' _'); ${result} "$t"`);
    fs.mkdirSync(path.join(dir, 'home/.claude'));
    fs.writeFileSync(path.join(dir, 'home/.claude.json'), 'passed-on-purpose');
    fs.mkdirSync(path.join(dir, 'repo'));
    execFileSync('git', ['init', '-q'], { cwd: path.join(dir, 'repo') });
    fs.writeFileSync(path.join(dir, 'leak-marker'), 'x');

    const bundle = path.join(dir, 'probe.mjs');
    await build({ entryPoints: [path.join(import.meta.dirname, 'fd-leak-probe.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external' });
    const listener = net.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => listener.once('listening', r));
    try {
      const { port } = listener.address() as net.AddressInfo;
      // Above 15, so that Node, which marks the handles it starts with, stops before reaching them.
      const hold = `exec 100<"$1/leak-marker" 101<>/dev/tcp/127.0.0.1/${port}; exec "$2" "$3" "$1" "$4"`;
      const { stdout } = await promisify(execFile)('/bin/bash', ['-c', hold, 'hold', dir, process.execPath, bundle, sandbox ? 'yes' : 'no'],
        { env: { PATH: `${dir}/bin:/usr/bin`, HOME: path.join(dir, 'home') }, timeout: 60_000 });
      const seen = JSON.parse(stdout) as Record<string, string>;
      const leak = /leak-marker| 101 -> socket/;
      expect(seen.control).toMatch(/leak-marker/); // the handles really are inheritable
      expect(seen.control).toMatch(/ 101 -> socket/);
      const sites = ['git', 'gpuProbe', 'ollama', ...(sandbox ? ['command', 'runtime', 'claude'] : [])];
      for (const site of sites) {
        expect(seen[site], site).toMatch(/ 1 -> /); // it did list its handles
        expect(seen[site], site).not.toMatch(leak);
      }
      if (sandbox) expect(seen.claude).toContain('passed-on-purpose');
    } finally { listener.close(); }
  }, 90_000);

  it('keep the descriptors passed on purpose, and only those', () => {
    const file = path.join(dir, 'passed');
    fs.writeFileSync(file, 'arrived');
    const fd = fs.openSync(file, 'r');
    try {
      const args = ['-c', 'cat <&3; ls /proc/self/fd/4 2>/dev/null; true'];
      const out = execFileSync(...closedFds('/bin/sh', args, { keep: [3] }), { stdio: ['pipe', 'pipe', 'pipe', fd, fd], encoding: 'utf8' });
      expect(out).toBe('arrived');
    } finally { fs.closeSync(fd); }
  });

  it('are the process that was started, with their arguments untouched', async () => {
    const odd = ['a b', '$(touch nope)', "'; exit 1", '*', '-n', ''];
    const child = spawn(...closedFds('/bin/sh', ['-c', 'echo $$; printf "[%s]" "$@"', 'sh', ...odd]), { env: {} });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    await new Promise((r) => child.on('close', r));
    expect(out).toBe(`${child.pid}\n${odd.map((a) => `[${a}]`).join('')}`);
  });

  it('report a missing program as before', async () => {
    expect(() => execFileSync(...closedFds('no-such-program', []), { stdio: 'pipe' })).toThrow(/ENOENT/);
    await expect(git(['status'], { cwd: dir, discover: true, env: { PATH: '/nowhere' } })).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
