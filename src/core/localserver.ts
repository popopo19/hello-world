import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findBinary as realFindBinary } from './runtime/install';
import { closedFds } from './sandbox/close-fds';
import type { SettingsStore } from './settings';

// The local Ollama server. Window-only: no MCP tool, agent, orchestrator or YOLO path uses this, and nothing
// here is ever mentioned to an agent. It runs unsandboxed, started from the main process only.

export const OLLAMA_HOST = '127.0.0.1:11434';
export const OLLAMA_URL = `http://${OLLAMA_HOST}`;
/** Where the app registers it as a model server (see SettingsStore). */
export const OLLAMA_SERVER = { id: 'ollama', name: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1', free: true } as const;
/**
 * Tokens of context Ollama gives each model. Ollama's own default is small (a few thousand), which is too little for
 * an agent that reads files; 16384 is a modest fixed value. More costs memory in proportion.
 */
export const OLLAMA_CONTEXT_LENGTH = '16384';

export type LocalServerState = 'not-installed' | 'installed' | 'running';
export interface LocalServerStatus {
  state: LocalServerState;
  /** True only when this app started the running server. Only such a server is stopped by the app. */
  startedByApp: boolean;
  /** The program that would run (or runs), if found. */
  binary: string | null;
}

/** 127.0.0.0/8, localhost and ::1 only. `host` has no port (brackets around an IPv6 address are allowed). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) && parts[0] === 127;
}

/**
 * A server marked "local" must be on this machine. Parsed with the URL parser, so what we check is what a request
 * would connect to. A backslash is refused outright (parsers disagree on it). ":11434" (no host) means the default,
 * which is loopback.
 */
export function isLoopbackUrl(address: string): boolean {
  const a = address.trim();
  if (a.includes('\\')) return false;
  if (/^:\d*(\/.*)?$/.test(a)) return true;
  try { return isLoopbackHost(new URL(a.includes('://') ? a : 'http://' + a).hostname); } catch { return false; }
}

export interface ChildLike {
  pid?: number;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit' | 'error', listener: (...a: unknown[]) => void): unknown;
}
export type SpawnFn = (command: string, args: string[], env: NodeJS.ProcessEnv) => ChildLike;
export type FetchFn = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean }>;

export interface LocalServerOptions {
  dataDir: string;
  settings: SettingsStore;
  spawn?: SpawnFn;
  fetch?: FetchFn;
  findBinary?: (name: string) => string | null;
  /** Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** How long to wait for the server to answer after starting, and for it to exit after SIGTERM. */
  startTimeoutMs?: number;
  killTimeoutMs?: number;
}

const realSpawn: SpawnFn = (command, args, env) => nodeSpawn(...closedFds(command, args, { env }), { env, stdio: 'ignore' });

export class LocalServer {
  private child: ChildLike | null = null;
  private starting: Promise<LocalServerStatus> | null = null;
  private o: Required<Omit<LocalServerOptions, 'dataDir' | 'settings'>> & Pick<LocalServerOptions, 'dataDir' | 'settings'>;

  constructor(o: LocalServerOptions) {
    this.o = {
      spawn: realSpawn, fetch: (url, init) => fetch(url, init), findBinary: realFindBinary, env: process.env,
      startTimeoutMs: 20_000, killTimeoutMs: 5_000, ...o,
    };
  }

  private get home(): string { return path.join(this.o.dataDir, 'ollama'); }

  private binary(): string | null {
    const own = this.o.findBinary('ollama');
    if (own) return own;
    const ours = path.join(this.home, 'bin', 'ollama');
    try { return fs.statSync(ours).isFile() ? ours : null; } catch { return null; }
  }

  private async answers(): Promise<boolean> {
    try { return (await this.o.fetch(`${OLLAMA_URL}/api/version`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
  }

  private register(): void {
    const current = this.o.settings.get();
    const existing = current.servers.find((s) => s.id === OLLAMA_SERVER.id);
    if (existing) {
      // Upgrade only the entry the app made itself (same name and default address) that predates the free flag.
      if (!existing.free && existing.name === OLLAMA_SERVER.name && existing.baseUrl === OLLAMA_SERVER.baseUrl) {
        this.o.settings.set({ ...current, servers: current.servers.map((s) => (s === existing ? { ...s, free: true } : s)) });
      }
      return;
    }
    this.o.settings.set({ ...current, servers: [...current.servers, { ...OLLAMA_SERVER }] });
  }

  async status(): Promise<LocalServerStatus> {
    const binary = this.binary();
    const running = await this.answers();
    const state: LocalServerState = running ? 'running' : binary ? 'installed' : 'not-installed';
    if (state !== 'not-installed') this.register(); // idempotent
    return { state, startedByApp: running && this.child !== null, binary };
  }

  start(): Promise<LocalServerStatus> {
    // Two quick clicks must not start two servers.
    return (this.starting ??= this.doStart().finally(() => { this.starting = null; }));
  }

  private async doStart(): Promise<LocalServerStatus> {
    const inherited = this.o.env.OLLAMA_HOST;
    if (inherited !== undefined && inherited.trim() !== '' && !isLoopbackUrl(inherited)) {
      throw new Error('OLLAMA_HOST in the environment points to another machine. A local server must stay on this one, so it was not started.');
    }
    if (await this.answers()) return this.status(); // someone's server is already there: use it, start nothing
    const binary = this.binary();
    if (!binary) throw new Error('Ollama is not installed.');
    fs.mkdirSync(path.join(this.home, 'models'), { recursive: true, mode: 0o700 });
    const child = this.o.spawn(binary, ['serve'], {
      ...this.o.env, OLLAMA_HOST, OLLAMA_MODELS: path.join(this.home, 'models'), OLLAMA_CONTEXT_LENGTH,
    });
    this.child = child;
    let exited = false;
    const onGone = () => { exited = true; if (this.child === child) this.child = null; };
    child.once('exit', onGone);
    child.once('error', onGone);
    const deadline = Date.now() + this.o.startTimeoutMs;
    while (!exited && Date.now() < deadline) {
      if (await this.answers()) { this.register(); return this.status(); }
      await new Promise((r) => setTimeout(r, 100));
    }
    const crashed = exited;
    if (!crashed) await this.terminate(child);
    this.child = null;
    throw new Error(crashed ? 'Ollama stopped right after starting.' : 'Ollama did not answer in time, so it was stopped.');
  }

  /** Stops only a server this app started. */
  async stop(): Promise<LocalServerStatus> {
    const child = this.child;
    if (!child) {
      if (await this.answers()) throw new Error('This Ollama server was not started by hello world, so hello world does not stop it.');
      return this.status();
    }
    await this.terminate(child);
    this.child = null;
    return this.status();
  }

  private async terminate(child: ChildLike): Promise<void> {
    const gone = new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
    child.kill('SIGTERM');
    const timer = new Promise<'late'>((r) => setTimeout(() => r('late'), this.o.killTimeoutMs));
    if ((await Promise.race([gone.then(() => 'done' as const), timer])) === 'late') {
      child.kill('SIGKILL');
      await Promise.race([gone, new Promise((r) => setTimeout(r, this.o.killTimeoutMs))]);
    }
  }
}
