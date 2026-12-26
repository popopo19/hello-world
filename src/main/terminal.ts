/**
 * The user's own shell for each project, shown in the window's terminal panel. It is NOT sandboxed, so it lives here in the main
 * process and not in src/core: no agent tool, chat path or permission can reach it. No Electron import, so it is unit tested.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { IPty } from 'node-pty';
import type { AppEvent, TerminalView } from '../shared/api';

/** Characters of output kept, so a reopened panel shows the session. */
export const REPLAY_LIMIT = 200_000;
/** Output is sent in batches. A shell printing faster than this per batch is paused, so it cannot flood the window. */
const BATCH_MS = 16;
const BATCH_LIMIT = 64 * 1024;

const CLOSE_AND_RUN = 'for f in /proc/$$/fd/*; do n=${f##*/}; if ((n > 2)); then eval "exec $n>&-"; fi; done; exec "$0"';

/** Unpatched, node-pty's side of the terminal stays open in every later child of the app (see scripts/patch-node-pty.mjs). */
function closesOnExec(pty: IPty): boolean {
  const info = fs.readFileSync(`/proc/self/fdinfo/${(pty as IPty & { fd: number }).fd}`, 'utf8');
  return (parseInt(/^flags:\s*([0-7]+)/m.exec(info)?.[1] ?? '0', 8) & 0o2000000) !== 0; // O_CLOEXEC
}

/** The user's environment without what the app and Electron add to their own process. */
export function shellEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || /^(HELLO_WORLD_|ELECTRON_)/.test(k) || ['CHROME_DESKTOP', 'ORIGINAL_XDG_CURRENT_DESKTOP', 'COLUMNS', 'LINES'].includes(k)) continue;
    out[k] = v;
  }
  // Electron rewrites this one for itself and keeps the user's value aside.
  if (env.ORIGINAL_XDG_CURRENT_DESKTOP !== undefined) out.XDG_CURRENT_DESKTOP = env.ORIGINAL_XDG_CURRENT_DESKTOP;
  return { ...out, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
}

interface Session {
  id: number;
  pty: IPty;
  replay: string;
  /** Characters output since the shell started. */
  end: number;
  pending: string;
  timer?: NodeJS.Timeout;
}

interface Member { pid: number; start: string; ignoresHangup: boolean }

/** Live processes in the terminal session led by sid: the shell and every job it started, whatever their process group. */
function members(sid: number): Member[] {
  return fs.readdirSync('/proc').flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // from the state (field 3) on
      if (f[0] === 'Z' || Number(f[3]) !== sid) return [];
      const ignored = /^SigIgn:\s*([0-9a-f]+)/m.exec(fs.readFileSync(`/proc/${name}/status`, 'utf8'))?.[1] ?? '0';
      return [{ pid: Number(name), start: f[19]!, ignoresHangup: (BigInt(`0x${ignored}`) & 1n) === 1n }];
    } catch { return []; } // it ended meanwhile
  });
}

const signal = (pid: number, s: NodeJS.Signals) => { try { process.kill(pid, s); } catch { /* already gone */ } };

/** Hangs the session up as closing a terminal window does, then kills what is left, except what the user told to ignore that (nohup). */
async function endSession(sid: number): Promise<void> {
  const first = members(sid);
  if (!first.length) return;
  for (const m of first) { signal(m.pid, 'SIGHUP'); signal(m.pid, 'SIGCONT'); }
  const left = () => members(sid).filter((m) => m.pid === sid || !m.ignoresHangup);
  for (let i = 0; i < 20 && left().length; i++) await sleep(25);
  for (const m of left()) signal(m.pid, 'SIGKILL');
}

export interface TerminalOptions {
  /** The project's folder, looked up by id. Throws for anything that is not a real project. */
  folder(projectId: string): string;
  emit(event: AppEvent): void;
  env?: NodeJS.ProcessEnv;
}

/** Terminal tabs a project may have at once. */
export const TAB_LIMIT = 20;

export class Terminals {
  /** By project, then tab number. A tab whose shell exited stays, as null, until it is closed. */
  private sessions = new Map<string, Map<number, Session | null>>();
  private ending = new Set<Promise<void>>();
  private count = 0;
  private closed = false;

  constructor(private opts: TerminalOptions) {}

  /** The project's tabs, oldest first. */
  list(projectId: string): number[] { return [...(this.sessions.get(projectId)?.keys() ?? [])]; }

  /** Starts the tab's shell unless one is running, and returns what it has printed. */
  open(projectId: string, tab: number, cols: number, rows: number): TerminalView {
    const cwd = this.opts.folder(projectId);
    const tabs = this.sessions.get(projectId);
    if (tabs && !tabs.has(tab) && tabs.size >= TAB_LIMIT) throw new Error(`A project can have at most ${TAB_LIMIT} terminals.`);
    let s = tabs?.get(tab);
    if (s) s.pty.resize(cols, rows);
    else s = this.start(projectId, tab, cwd, cols, rows);
    this.flush(projectId, tab, s);
    return { session: s.id, replay: s.replay, end: s.end };
  }

  write(projectId: string, tab: number, data: string): void { this.sessions.get(projectId)?.get(tab)?.pty.write(data); }

  resize(projectId: string, tab: number, cols: number, rows: number): void { this.sessions.get(projectId)?.get(tab)?.pty.resize(cols, rows); }

  /** Removes the tab, ending its shell and everything that shell started. */
  async close(projectId: string, tab: number): Promise<void> {
    const tabs = this.sessions.get(projectId);
    const s = tabs?.get(tab);
    tabs?.delete(tab);
    if (s) await this.end(s);
  }

  private start(projectId: string, tab: number, cwd: string, cols: number, rows: number): Session {
    if (this.closed) throw new Error('The app is closing.');
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`The project's folder is missing: ${cwd}`);
    const env = shellEnv(this.opts.env ?? process.env);
    const shell = env.SHELL || os.userInfo().shell || '/bin/bash';
    // Loaded on first use: if its native part was never built, only the terminal fails, not the whole app.
    const { spawn } = createRequire(import.meta.url)('node-pty') as typeof import('node-pty');
    // Electron leaves many of the app's files and sockets open in child processes: close them all, then become the shell.
    const pty = spawn('/bin/bash', ['-p', '-c', CLOSE_AND_RUN, shell], {name: 'xterm-256color', cols, rows, cwd, env: { ...env, PWD: cwd } });
    // No other spawn can run between these lines, so nothing has inherited an unfixed master yet.
    if (!closesOnExec(pty)) {
      pty.kill('SIGKILL');
      (pty as IPty & { destroy?(): void }).destroy?.();
      throw new Error('The terminal was not started: node-pty lacks a security fix. Run "npm install" in the app\'s folder, then restart.');
    }
    const s: Session = { id: ++this.count, pty, replay: '', end: 0, pending: '' };
    const tabs = this.sessions.get(projectId) ?? new Map<number, Session | null>();
    this.sessions.set(projectId, tabs.set(tab, s));
    pty.onData((data) => {
      s.pending += data;
      if (s.pending.length >= BATCH_LIMIT) pty.pause();
      s.timer ??= setTimeout(() => this.flush(projectId, tab, s), BATCH_MS);
    });
    pty.onExit(() => {
      this.flush(projectId, tab, s);
      if (this.sessions.get(projectId)?.get(tab) !== s) return; // already being ended by us
      tabs.set(tab, null);
      this.opts.emit({ type: 'terminal:exit', projectId, tab, session: s.id });
      void this.end(s);
    });
    return s;
  }

  private flush(projectId: string, tab: number, s: Session): void {
    clearTimeout(s.timer);
    s.timer = undefined;
    const data = s.pending;
    if (!data) return;
    s.pending = '';
    s.end += data.length;
    s.replay += data;
    if (s.replay.length > REPLAY_LIMIT) {
      const cut = s.replay.length - REPLAY_LIMIT;
      const line = s.replay.indexOf('\n', cut); // cut at a line end, not inside an escape sequence
      s.replay = s.replay.slice(line < 0 ? cut : line + 1);
    }
    this.opts.emit({ type: 'terminal:data', projectId, tab, session: s.id, data, end: s.end });
    s.pty.resume();
  }

  private end(s: Session): Promise<void> {
    const done = endSession(s.pty.pid).then(() => {
      clearTimeout(s.timer);
      (s.pty as IPty & { destroy?(): void }).destroy?.(); // closes our side even if a nohup process still holds the other
    }).finally(() => this.ending.delete(done));
    this.ending.add(done);
    return done;
  }

  /** Ends all the project's shells and everything they started (the project was removed). */
  async kill(projectId: string): Promise<void> {
    const tabs = this.sessions.get(projectId);
    if (!tabs) return;
    this.sessions.delete(projectId);
    await Promise.all([...tabs.values()].flatMap((s) => (s ? [this.end(s)] : [])));
  }

  /** The app is quitting: ends every shell, and no new one starts. */
  async killAll(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.sessions.keys()].map((id) => this.kill(id)));
    await Promise.all(this.ending);
  }
}
