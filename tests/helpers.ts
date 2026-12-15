import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { onTestFinished } from 'vitest';
import { Orchestrator } from '../src/core/orchestrator';
import type { Completer } from '../src/core/context/memory';
import type { RuntimeAdapter, RuntimeContext, RuntimeEvent, RuntimeFactory } from '../src/core/runtime/types';
import type { PermissionSet, TemplateConfig } from '../src/shared/types';

export function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hello-world-test-')));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8' });

export function makeRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'original\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-qm', 'init');
  return dir;
}

export const perms = (modes: PermissionSet['modes'] = {}, commands: string[] = []): PermissionSet => ({ modes, commands });

export const template = (permissions = perms()): TemplateConfig => ({
  name: 'Worker', description: '', systemPrompt: 'Be useful.', runtime: 'fake', provider: 'anthropic', model: 'fake',
  permissions, budget: {}, expectedDurationMs: 60_000,
});

/** A runtime whose agent loop is a function the test supplies. */
export class FakeRuntime implements RuntimeAdapter {
  private stop!: () => void;
  readonly stopped = new Promise<void>((r) => (this.stop = r));
  constructor(private loop: (c: RuntimeContext, self: FakeRuntime, sessionId?: string) => Promise<string>) {}
  capabilities() { return { label: 'Fake', mcp: true, resume: true, requires: [], providers: 'any' as const, notes: [], needsFileTools: false }; }
  input = '';
  run(t: string, c: RuntimeContext) { this.input = t; return this.go(c); }
  resume(sessionId: string, m: string, c: RuntimeContext) { this.input = m; return this.go(c, sessionId); }
  cancel() { this.stop(); }
  private async *go(c: RuntimeContext, sessionId?: string): AsyncGenerator<RuntimeEvent> {
    yield { type: 'session', sessionId: sessionId ?? 'session-1' };
    yield { type: 'done', ok: true, output: await this.loop(c, this, sessionId) };
  }
}

export async function setup(opts: {
  permissions?: PermissionSet;
  complete?: Completer;
  runtime?: RuntimeFactory;
  loop?: (c: RuntimeContext, self: FakeRuntime, sessionId?: string) => Promise<string>;
} = {}) {
  const dir = tempDir();
  const repo = makeRepo(path.join(dir, 'repo'));
  const app = new Orchestrator({
    dataDir: path.join(dir, 'data'),
    defaultAgent: { runtime: 'fake', provider: 'anthropic', model: 'fake' },
    complete: opts.complete ?? (async () => { throw new Error('none'); }),
    runtimes: { fake: opts.runtime ?? (() => new FakeRuntime(opts.loop ?? (async (_c, self) => { await self.stopped; return 'ok'; }))) },
  });
  const t = app.store.createTemplate(template(opts.permissions));
  const project = await app.createProject('Demo', repo, 'main', 'Demo');
  const agent = await app.addAgent(project.id, t.id, 'Worker');
  onTestFinished(() => app.shutdown());
  return { dir, repo, app, t, project, agent };
}

/** Edits one agent's own settings (what the Identity tab does); the library template is not touched. */
export function editAgent(app: Orchestrator, agentId: string, patch: Partial<TemplateConfig>): void {
  const { id: _i, version: _v, ...config } = app.store.getTemplate(app.store.getInstance(agentId).templateId);
  app.store.setInstanceConfig(agentId, { ...config, ...patch });
}

/** Connects the way an agent does: through the stdio bridge. */
export async function withTools<T>(socket: string, fn: (call: (name: string, args: object) => Promise<{ text: string; isError: boolean }>) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('src/core/mcp/bridge.mjs'), socket] }));
  try {
    return await fn(async (name, args) => {
      const r: any = await client.callTool({ name, arguments: args as Record<string, unknown> });
      return { text: r.content[0].text, isError: !!r.isError };
    });
  } finally { await client.close(); }
}
