import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { Orchestrator } from '../src/core/orchestrator';
import type { RuntimeAdapter, RuntimeContext, RuntimeEvent } from '../src/core/runtime/types';
import type { PermissionSet, TemplateConfig } from '../src/shared/types';

export function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-test-')));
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
  capabilities() { return { mcp: true, resume: true, reportsUsage: false, reportsCost: false }; }
  run(_t: string, c: RuntimeContext) { return this.go(c); }
  resume(sessionId: string, _m: string, c: RuntimeContext) { return this.go(c, sessionId); }
  cancel() { this.stop(); }
  private async *go(c: RuntimeContext, sessionId?: string): AsyncGenerator<RuntimeEvent> {
    yield { type: 'session', sessionId: sessionId ?? 'session-1' };
    yield { type: 'done', ok: true, output: await this.loop(c, this, sessionId) };
  }
}

export async function setup(opts: {
  permissions?: PermissionSet;
  loop?: (c: RuntimeContext, self: FakeRuntime, sessionId?: string) => Promise<string>;
} = {}) {
  const dir = tempDir();
  const repo = makeRepo(path.join(dir, 'repo'));
  const app = new Orchestrator({
    dataDir: path.join(dir, 'data'),
    runtimes: { fake: () => new FakeRuntime(opts.loop ?? (async (_c, self) => { await self.stopped; return 'ok'; })) },
  });
  const t = app.store.createTemplate(template(opts.permissions));
  const project = await app.createProject('Demo', repo, 'main');
  const agent = await app.addAgent(project.id, t.id, 'Worker');
  onTestFinished(() => app.shutdown());
  return { dir, repo, app, t, project, agent };
}
