/**
 * Run by close-fds.test.ts in a process of its own, which holds handles that are NOT close-on-exec (Node marks its own, so a test
 * cannot make one in itself). Starts something through each launch site and prints what each started program could see.
 */
import fs from 'node:fs';
import path from 'node:path';
import { LocalServer } from '../src/core/localserver';
import { detectGpu } from '../src/core/ollama-curated';
import { claudeComplete } from '../src/core/runtime/claude-code';
import { SandboxedCli } from '../src/core/runtime/process';
import { runCommand } from '../src/core/sandbox/bwrap';
import { git } from '../src/core/workspace/git';

const [dir, sandbox] = process.argv.slice(2) as [string, string];
const list = 'ls -l /proc/self/fd';
const seen: Record<string, string> = {};
const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');

seen.control = (await import('node:child_process')).execFileSync('/bin/sh', ['-c', list], { encoding: 'utf8' });
seen.git = await git(['-c', `alias.fds=!${list}`, 'fds'], { cwd: path.join(dir, 'repo') });

// Fake programs on PATH record what they were given.
await detectGpu();
seen.gpuProbe = read('nvidia-smi.out');

const server = new LocalServer({
  dataDir: dir, settings: { get: () => ({ servers: [] }), set: () => {} } as never, findBinary: () => path.join(dir, 'bin', 'ollama'),
  fetch: async () => ({ ok: fs.existsSync(path.join(dir, 'ollama.done')) }), env: { PATH: '/usr/bin', OUT: dir },
});
await server.start();
seen.ollama = read('ollama.out');
await server.stop();

if (sandbox === 'yes') {
  seen.command = (await runCommand({ worktree: path.join(dir, 'repo'), writable: false, network: false }, list, { timeoutMs: 10_000 })).output;
  const cli = new SandboxedCli().lines({ env: {}, roBinds: [], binds: [], files: [] }, ['/usr/bin/bash', '-c', list], '');
  let out = '';
  for await (const line of cli) out += `${line}\n`;
  seen.runtime = out;
  // The fake claude answers with its handles and the config file that arrived on descriptor 3.
  seen.claude = (await claudeComplete('hi', 'm')).text;
}
process.stdout.write(JSON.stringify(seen));
