import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/core/db';
import { LocalServer, isLoopbackHost, isLoopbackUrl, type ChildLike } from '../src/core/localserver';
import { SettingsStore } from '../src/core/settings';
import { Store } from '../src/core/store';
import { createHandlers, dispatch } from '../src/main/handlers';
import { tempDir } from './helpers';

class FakeChild extends EventEmitter implements ChildLike {
  signals: string[] = [];
  constructor(private obeys = true) { super(); }
  kill(signal: NodeJS.Signals = 'SIGTERM') {
    this.signals.push(signal);
    if (this.obeys || signal === 'SIGKILL') setTimeout(() => this.emit('exit', null, signal), 0);
    return true;
  }
}

function setup(o: { binary?: string | null; env?: NodeJS.ProcessEnv; alreadyUp?: boolean; obeys?: boolean; neverAnswers?: boolean } = {}) {
  const dataDir = tempDir();
  const raw = new Database(path.join(dataDir, 't.db'));
  raw.pragma('foreign_keys = ON');
  migrate(raw);
  const settings = new SettingsStore(new Store(raw));
  const state = { up: !!o.alreadyUp, spawns: [] as { command: string; args: string[]; env: NodeJS.ProcessEnv }[], child: null as FakeChild | null };
  const server = new LocalServer({
    dataDir, settings, env: o.env ?? {}, startTimeoutMs: 500, killTimeoutMs: 50,
    findBinary: () => (o.binary === undefined ? '/usr/bin/ollama' : o.binary),
    fetch: async () => ({ ok: state.up }),
    spawn: (command, args, env) => {
      state.spawns.push({ command, args, env });
      state.child = new FakeChild(o.obeys ?? true);
      if (!o.neverAnswers) setTimeout(() => { state.up = true; }, 150);
      state.child.once('exit', () => { state.up = false; });
      return state.child;
    },
  });
  return { server, state, settings, dataDir };
}

describe('loopback checks', () => {
  it('accepts only this machine', () => {
    for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.9.8.7', '::1', '[::1]']) expect(isLoopbackHost(h), h).toBe(true);
    for (const h of ['0.0.0.0', '192.168.1.5', '10.0.0.1', 'example.com', '127.0.0.1.evil.com', '128.0.0.1', '127.0.0.256', '::', '::ffff:10.0.0.1', '', 'localhost.evil.com', '127.1'])
      expect(isLoopbackHost(h), h).toBe(false);
  });
  it('checks the host of an address', () => {
    for (const u of ['http://127.0.0.1:11434/v1', ':11434', 'localhost:11434', '[::1]:11434', 'http://localhost:11434/v1'])
      expect(isLoopbackUrl(u), u).toBe(true);
    for (const u of ['http://0.0.0.0:11434', 'http://127.0.0.1@evil.com/', '127.0.0.1@evil.com', 'http://192.168.1.2:11434',
      'http://evil.com\\@127.0.0.1/', 'http://127.0.0.1\\@evil.com', 'http://localhost.evil.com/', 'localhost.evil.com:11434', ''])
      expect(isLoopbackUrl(u), u).toBe(false);
  });
});

describe('local server', () => {
  it('reports the three states', async () => {
    expect((await setup({ binary: null }).server.status()).state).toBe('not-installed');
    expect((await setup().server.status()).state).toBe('installed');
    const running = await setup({ alreadyUp: true }).server.status();
    expect(running).toMatchObject({ state: 'running', startedByApp: false });
  });

  it('falls back to the app\'s own copy when the user has none', async () => {
    const s = setup({ binary: null });
    fs.mkdirSync(path.join(s.dataDir, 'ollama/bin'), { recursive: true });
    fs.writeFileSync(path.join(s.dataDir, 'ollama/bin/ollama'), '');
    expect(await s.server.status()).toMatchObject({ state: 'installed', binary: path.join(s.dataDir, 'ollama/bin/ollama') });
  });

  it('does not start a second server when one already answers', async () => {
    const s = setup({ alreadyUp: true });
    expect(await s.server.start()).toMatchObject({ state: 'running', startedByApp: false });
    expect(s.state.spawns).toHaveLength(0);
    await expect(s.server.stop()).rejects.toThrow(/not started by hello-world/);
  });

  it('starts with the fixed address, models folder and context, then stops', async () => {
    const s = setup({ env: { PATH: '/usr/bin', OLLAMA_HOST: '127.0.0.1:9999' } });
    expect(await s.server.start()).toMatchObject({ state: 'running', startedByApp: true });
    expect(s.state.spawns).toHaveLength(1);
    const { command, args, env } = s.state.spawns[0]!;
    expect([command, args]).toEqual(['/usr/bin/ollama', ['serve']]);
    expect(env).toMatchObject({ OLLAMA_HOST: '127.0.0.1:11434', OLLAMA_MODELS: path.join(s.dataDir, 'ollama/models'), OLLAMA_CONTEXT_LENGTH: '16384', PATH: '/usr/bin' });
    expect(await s.server.stop()).toMatchObject({ state: 'installed', startedByApp: false });
    expect(s.state.child!.signals).toEqual(['SIGTERM']);
  });

  it('starting twice at once spawns once', async () => {
    const s = setup();
    await Promise.all([s.server.start(), s.server.start()]);
    expect(s.state.spawns).toHaveLength(1);
  });

  it('kills a server that ignores SIGTERM', async () => {
    const s = setup({ obeys: false });
    await s.server.start();
    await s.server.stop();
    expect(s.state.child!.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('stops a server that never answers, and says so', async () => {
    const s = setup({ neverAnswers: true });
    await expect(s.server.start()).rejects.toThrow(/did not answer/);
    expect(s.state.child!.signals).toContain('SIGTERM');
    expect((await s.server.status()).startedByApp).toBe(false);
  });

  it('refuses to start when OLLAMA_HOST points off this machine', async () => {
    for (const host of ['0.0.0.0:11434', 'http://192.168.1.9:11434', 'example.com', '[2001:db8::1]:11434']) {
      const s = setup({ env: { OLLAMA_HOST: host } });
      await expect(s.server.start()).rejects.toThrow(/another machine/);
      expect(s.state.spawns).toHaveLength(0);
    }
    const ok = setup({ env: { OLLAMA_HOST: 'localhost:11434' } });
    await ok.server.start();
    expect(ok.state.spawns).toHaveLength(1);
    await ok.server.stop();
  });

  it('refuses when Ollama is not installed', async () => {
    const s = setup({ binary: null });
    await expect(s.server.start()).rejects.toThrow(/not installed/);
  });

  it('upgrades only an app-made ollama entry that lacks the free flag', async () => {
    const mk = (baseUrl: string) => {
      const s = setup();
      s.settings.set({ ...s.settings.get(), servers: [{ id: 'ollama', name: 'Ollama (local)', baseUrl, free: false }] });
      return s;
    };
    const own = mk('http://localhost:11434/v1');
    await own.server.status();
    expect(own.settings.get().servers[0]!.free).toBe(true);
    const custom = mk('http://localhost:9999/v1');
    await custom.server.status();
    expect(custom.settings.get().servers[0]!.free).toBe(false);
  });

  it('registers the ollama server once, and never twice', async () => {
    const s = setup();
    expect(s.settings.get().servers).toEqual([]);
    await s.server.status();
    await s.server.status();
    await s.server.start();
    expect(s.settings.get().servers).toEqual([{ id: 'ollama', name: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1', free: true }]);
    await s.server.stop();
    const missing = setup({ binary: null });
    await missing.server.status();
    expect(missing.settings.get().servers).toEqual([]);
  });
});

describe('window calls', () => {
  it('take no arguments and are refused without a server', async () => {
    const s = setup();
    const f = { store: {} } as never;
    const h = createHandlers(f, { keys: {} as never, pickFolder: async () => null, changed: () => {}, localServer: s.server });
    expect(await dispatch(h, 'localServerStatus', [])).toMatchObject({ ok: true, value: { state: 'installed' } });
    expect(await dispatch(h, 'localServerStatus', ['x'])).toMatchObject({ ok: false });
    expect(await dispatch(h, 'localServerStart', [{ host: '0.0.0.0' }])).toMatchObject({ ok: false });
    expect(s.state.spawns).toHaveLength(0);
    const bare = createHandlers(f, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
    expect(await dispatch(bare, 'localServerStart', [])).toMatchObject({ ok: false });
  });

  it('install calls validate their arguments before touching the installer', async () => {
    const calls: string[] = [];
    const startArgs: unknown[] = [];
    const ollamaInstaller = {
      plan: async () => { calls.push('plan'); return { alreadyInstalled: false }; },
      start: async (a: unknown) => { calls.push('start'); startArgs.push(a); },
      status: () => { calls.push('status'); return { phase: 'idle' as const, receivedBytes: 0, totalBytes: 0 }; },
      cancel: () => { calls.push('cancel'); },
    };
    const h = createHandlers({ store: {} } as never, { keys: {} as never, pickFolder: async () => null, changed: () => {}, ollamaInstaller: ollamaInstaller as never });
    const sha = 'a'.repeat(64);
    const ok = { confirm: true, version: '0.1.2', sha256: sha };
    const bads = [[], [{}], [{ confirm: true }], [{ ...ok, confirm: false }], [{ ...ok, confirm: 'true' }], [{ ...ok, confirm: 1 }], [true],
      [{ ...ok, extra: 1 }], [ok, 'x'], [{ ...ok, sha256: undefined }], [{ ...ok, version: undefined }], [{ ...ok, version: '' }],
      [{ ...ok, sha256: 'a'.repeat(63) }], [{ ...ok, sha256: 'A'.repeat(64) }], [{ ...ok, sha256: 'a'.repeat(65) }], [{ ...ok, version: 'v'.repeat(65) }]];
    for (const bad of bads) {
      expect(await dispatch(h, 'localServerInstall', bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
    expect(calls).toEqual([]);
    for (const m of ['localServerInstallPlan', 'localServerInstallStatus', 'localServerInstallCancel']) {
      expect(await dispatch(h, m, ['x']), m).toMatchObject({ ok: false });
      expect(await dispatch(h, m, [{ confirm: true }]), m).toMatchObject({ ok: false });
    }
    expect(calls).toEqual([]);
    expect(await dispatch(h, 'localServerInstall', [ok])).toMatchObject({ ok: true });
    expect(startArgs).toEqual([{ version: '0.1.2', sha256: sha }]);
    expect(await dispatch(h, 'localServerInstallPlan', [])).toMatchObject({ ok: true });
    expect(await dispatch(h, 'localServerInstallStatus', [])).toMatchObject({ ok: true });
    expect(await dispatch(h, 'localServerInstallCancel', [])).toMatchObject({ ok: true });
    expect(calls).toEqual(['start', 'plan', 'status', 'cancel']);
    const bare = createHandlers({ store: {} } as never, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
    expect(await dispatch(bare, 'localServerInstall', [ok])).toMatchObject({ ok: false });
  });
});

describe('not reachable from agents', () => {
  it('no agent-facing code mentions the local server', () => {
    const roots = ['src/core/mcp', 'src/core/runtime', 'src/core/permissions', 'src/core/sandbox', 'src/core/calls.ts', 'src/core/orchestrator.ts', 'src/core/context'];
    const files: string[] = [];
    const walk = (p: string) => {
      if (fs.statSync(p).isDirectory()) for (const f of fs.readdirSync(p)) walk(path.join(p, f));
      else if (p.endsWith('.ts')) files.push(p);
    };
    for (const r of roots) walk(path.resolve(__dirname, '..', r));
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) expect(fs.readFileSync(f, 'utf8'), f).not.toMatch(/localserver|LocalServer|11434|OLLAMA_|ollama-install|OllamaInstall/i);
  });
});
