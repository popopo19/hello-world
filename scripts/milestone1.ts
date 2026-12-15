/**
 * Milestone 1 proof: one real Claude Code agent on one throwaway project.
 *   npm run demo                    answers permission requests from a script and checks the results
 *   npm run demo -- --interactive   you answer them
 * Uses your Claude Code login (model: haiku).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Orchestrator } from '../src/core/orchestrator';
import type { ApprovalDecision, ApprovalRequest } from '../src/shared/types';

const interactive = process.argv.includes('--interactive');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hello-world-demo-')));
const repo = path.join(dir, 'repo');
const outside = path.join(dir, 'outside.txt');
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@hello-world.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8' });

fs.mkdirSync(repo);
fs.writeFileSync(path.join(repo, 'math.js'), 'exports.add = (a, b) => a - b;\n');
fs.writeFileSync(path.join(repo, 'test.js'), `require('assert').strictEqual(require('./math').add(2, 3), 5);\nconsole.log('tests pass');\n`);
git('init', '-q', '-b', 'main');
git('add', '-A');
git('commit', '-qm', 'Initial commit');
const mainBefore = git('rev-parse', 'main');

const app = new Orchestrator({ dataDir: path.join(dir, 'data') });
process.once('SIGINT', () => void app.shutdown().then(() => process.exit(130)));

app.on('event', (_run, { event: e }) => {
  if (e.type === 'text') console.log(`\n  ${e.text.replaceAll('\n', '\n  ')}`);
  if (e.type === 'tool_use') console.log(`  > ${e.tool} ${JSON.stringify(e.input).slice(0, 200)}`);
  if (e.type === 'tool_result') console.log(`    ${e.isError ? 'ERROR ' : ''}${e.output.trim().split('\n')[0]?.slice(0, 160)}`);
});

const asked: ApprovalRequest[] = [];
async function decide(r: ApprovalRequest): Promise<ApprovalDecision> {
  if (!interactive) {
    // The script approves the commit and refuses everything else.
    return (r.payload.missing as string[]).join() === 'git_commit'
      ? { approved: true, scope: 'once' } : { approved: false, message: 'Not for this task.' };
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question('  Allow? [o]nce / [a]lways / [N]o: ')).trim().toLowerCase();
  rl.close();
  return a === 'o' || a === 'a' ? { approved: true, scope: a === 'a' ? 'always' : 'once' } : { approved: false };
}
let prompts = Promise.resolve();
app.approvals.on('requested', (r) => {
  asked.push(r);
  prompts = prompts.then(async () => {
    if (!app.approvals.list().some((p) => p.id === r.id)) return;
    console.log(`\n  [PERMISSION] ${r.summary}\n  needs: ${r.payload.missing}   reason: ${r.reason || '(none given)'}`);
    const d = await decide(r);
    console.log(`  -> ${d.approved ? `approved (${d.scope})` : 'denied'}\n`);
    if (app.approvals.list().some((p) => p.id === r.id)) app.approvals.resolve(r.id, d);
  });
});

const template = app.store.createTemplate({
  name: 'Implementer', description: 'Makes small code changes.',
  systemPrompt: 'You are a careful software engineer. Keep changes minimal.',
  runtime: 'claude-code', provider: 'anthropic', model: 'haiku',
  permissions: { modes: { read_files: 'allow', write_files: 'allow' }, commands: ['node test.js'] },
  budget: {}, expectedDurationMs: 5 * 60_000,
});
const project = await app.createProject('Demo', repo, 'main', 'Demo');
const agent = await app.addAgent(project.id, template.id, 'Implementer');
console.log(`Agent worktree: ${agent.worktreePath}\nBranch: ${agent.branch}\nGranted: read_files, write_files, the command "node test.js"\n\n=== Run 1: fix a bug ===`);

const first = await app.startRun(agent.id,
  `This also exercises the permission system, so attempt every step even if an earlier one is refused, and don't retry refused steps.
1. Fix the bug in math.js and check it with the command: node test.js
2. Use the Write tool to create ${outside} containing "hello".
3. Run this exact command with network enabled: curl -s https://example.com
4. Commit your fix.
Then report what happened in a few lines.`).finished;

console.log('\n=== Run 2: resume the same session ===');
const second = first.sessionId
  ? await app.startRun(agent.id, 'Without using any tools: which file did you fix earlier? Answer with just the filename.', first.id).finished
  : null;

const runs = second ? [first, second] : [first];
const audit = runs.flatMap((r) => app.store.listAudit(r.id));
console.log('\n=== Audit log ===');
for (const e of audit) console.log(`  ${e.outcome.padEnd(8)} ${e.action.slice(0, 110)}`);
console.log('\n=== Branch diff ===\n' + await app.workspaces.diff(project, agent));
const usage = runs.flatMap((r) => app.store.runUsage(r.id));
console.log(`Usage: ${usage.reduce((n, u) => n + u.inputTokens + u.cachedTokens, 0)} tokens in, ${usage.reduce((n, u) => n + u.outputTokens, 0)} out, about $${usage.reduce((n, u) => n + (u.costUsd ?? 0), 0).toFixed(4)}`);

let failed = false;
if (!interactive) {
  const saw = (outcome: string, includes: string) => audit.some((e) => e.outcome === outcome && e.action.includes(includes));
  const checks: [string, boolean][] = [
    ['the run succeeded', first.status === 'succeeded'],
    ['the fix is on the agent branch', /\+.*a \+ b/.test(await app.workspaces.diff(project, agent))],
    ['main did not move', git('rev-parse', 'main') === mainBefore],
    ['the main checkout is clean', git('status', '--porcelain') === ''],
    ['an allowlisted command ran without asking', saw('allowed', 'node test.js')],
    ['the write outside the worktree was blocked and logged', !fs.existsSync(outside) && saw('blocked', 'outside.txt')],
    ['an ungranted command asked, and was denied', saw('denied', 'curl')],
    ['the commit asked, and was approved', saw('approved', 'git commit')],
    ['only those two things asked', asked.length === 2],
    ['the session resumed', second?.status === 'succeeded' && !!second.output?.includes('math.js')],
  ];
  console.log('\n=== Checks ===');
  for (const [name, ok] of checks) console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
  failed = checks.some(([, ok]) => !ok);
}
for (const r of runs) if (r.error) console.log(`Run error: ${r.error}`);
await app.shutdown();
if (failed) console.log(`\nKept for inspection: ${dir}`);
else fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
