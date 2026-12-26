import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '../src/core/sandbox/bwrap';
import { createHandlers, dispatch } from '../src/main/handlers';
import { REPLAY_LIMIT, shellEnv, TAB_LIMIT, Terminals } from '../src/main/terminal';
import type { AppEvent } from '../src/shared/api';

const bwrapWorks = spawnSync('/usr/bin/bwrap', ['--unshare-all', '--ro-bind', '/', '/', '/usr/bin/true']).status === 0;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hello-term-')));
let open: Terminals | undefined;
afterEach(async () => { await open?.killAll(); open = undefined; });

function make(folders: Record<string, string> = { p1: dir }) {
  const events: AppEvent[] = [];
  const t = (open = new Terminals({
    folder: (id) => { const f = folders[id]; if (!f) throw new Error('No such project.'); return f; },
    emit: (e) => events.push(e),
    env: { PATH: process.env.PATH, HOME: dir, SHELL: '/bin/bash', HELLO_WORLD_DATA_DIR: '/x', ELECTRON_RUN_AS_NODE: '1', MINE: 'kept' },
  }));
  const output = () => events.map((e) => (e.type === 'terminal:data' ? e.data : '')).join('');
  const until = (re: RegExp) => vi.waitFor(() => { const m = re.exec(output()); expect(m).not.toBeNull(); return m!; }, { timeout: 10_000 });
  return { t, events, output, until };
}
const alive = (pid: number) => { try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };

describe('the terminal shell', () => {
  it('gets the user environment without the app and Electron variables', () => {
    expect(shellEnv({ A: '1', HELLO_WORLD_E2E: '1', ELECTRON_RUN_AS_NODE: '1', CHROME_DESKTOP: 'x', XDG_CURRENT_DESKTOP: 'Unity', ORIGINAL_XDG_CURRENT_DESKTOP: 'KDE' }))
      .toEqual({ A: '1', XDG_CURRENT_DESKTOP: 'KDE', TERM: 'xterm-256color', COLORTERM: 'truecolor' });
  });

  it('runs on a real terminal in the project folder, and can be resized and interrupted', async () => {
    const { t, until } = make();
    t.open('p1', 1, 80, 24);
    t.write('p1', 1, 'echo "[$PWD|$MINE|$HELLO_WORLD_DATA_DIR|$ELECTRON_RUN_AS_NODE]"; tty\n');
    await until(new RegExp(`\\[${dir}\\|kept\\|\\|\\][\\s\\S]*/dev/pts/`));
    t.resize('p1', 1, 100, 30);
    t.write('p1', 1, 'stty size\n');
    await until(/30 100/);
    t.write('p1', 1, 'sleep 30; echo slept\n');
    await sleep(300);
    t.write('p1', 1, '\x03');
    t.write('p1', 1, 'echo after-$((1+1))\n');
    await until(/after-2/);
  });

  it('keeps one session per project, and replays a bounded amount of it', async () => {
    const other = fs.mkdtempSync(path.join(dir, 'other-'));
    const { t, events, until } = make({ p1: dir, p2: other });
    const first = t.open('p1', 1, 80, 24);
    t.write('p1', 1, 'echo mark-$((2+3))\n');
    await until(/mark-5/);
    const again = t.open('p1', 1, 80, 24);
    expect(again.session).toBe(first.session);
    expect(again.replay).toContain('mark-5');
    expect(t.open('p2', 1, 80, 24).session).not.toBe(first.session);
    t.write('p1', 1, `head -c ${REPLAY_LIMIT * 2} /dev/zero | tr '\\0' x; echo; echo end-$((1+1))\n`);
    await until(/end-2/);
    expect(t.open('p1', 1, 80, 24).replay.length).toBeLessThanOrEqual(REPLAY_LIMIT);
    const last = events.filter((e) => e.type === 'terminal:data' && e.session === first.session).at(-1);
    expect(t.open('p1', 1, 80, 24).end).toBeGreaterThanOrEqual((last as { end: number }).end);
  });

  it('refuses a 21st tab in a project', () => {
    const { t } = make();
    for (let tab = 1; tab <= TAB_LIMIT; tab++) t.open('p1', tab, 80, 24);
    expect(TAB_LIMIT).toBe(20);
    expect(() => t.open('p1', 21, 80, 24)).toThrow(/at most 20/);
    expect(t.list('p1')).toHaveLength(20);
  });

  it('ends only the closed tab\'s shell', async () => {
    const { t, until } = make();
    t.open('p1', 1, 80, 24);
    t.open('p1', 2, 80, 24);
    t.write('p1', 1, 'echo "one $$."\n');
    t.write('p1', 2, 'echo "two $$."\n');
    const one = Number((await until(/one (\d+)\./))[1]);
    const two = Number((await until(/two (\d+)\./))[1]);
    await t.close('p1', 1);
    await vi.waitFor(() => expect(alive(one)).toBe(false), { timeout: 5000 });
    expect(alive(two)).toBe(true);
    expect(t.list('p1')).toEqual([2]);
    t.write('p1', 2, 'echo still-$((1+1))\n');
    await until(/still-2/);
  });

  it('gives no other process the app starts its terminals', async () => {
    const { t, until } = make({ p1: dir, p2: dir });
    t.open('p1', 1, 80, 24);
    t.open('p2', 1, 80, 24);
    t.write('p1', 1, 'echo "tty $(tty)."\n');
    const pts = (await until(/tty (\/dev\/pts\/\d+)\./))[1]!;
    const fds = 'ls -l /proc/self/fd';
    const leak = new RegExp(`ptmx|${pts}\\b`);
    if (bwrapWorks) {
      const sandboxed = await runCommand({ worktree: dir, writable: false, network: false }, fds, { timeoutMs: 10_000 });
      expect(sandboxed.exitCode).toBe(0);
      expect(sandboxed.output).not.toMatch(leak);
    }
    expect(execFileSync('/bin/sh', ['-c', fds], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).not.toMatch(leak);
  });

  it('refuses to start a shell if node-pty was built without the close-on-exec fix', () => {
    const { t } = make();
    const read = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: string, ...rest: []) =>
      String(file).startsWith('/proc/self/fdinfo/') ? 'flags:\t0100002\n' : read(file, ...rest)) as typeof fs.readFileSync);
    try {
      expect(() => t.open('p1', 1, 80, 24)).toThrow(/npm install/);
      expect(() => t.open('p1', 1, 80, 24)).toThrow(/npm install/); // no half-made session is kept
    } finally { spy.mockRestore(); }
  });

  /** Starts a foreground-group job, a background one and a nohup one, and returns their process ids. */
  async function jobs(s: ReturnType<typeof make>) {
    s.t.open('p1', 1, 80, 24);
    s.t.write('p1', 1, 'sleep 60 & a=$!; nohup sleep 60 >/dev/null 2>&1 & b=$!; bash -c \'trap "" TERM; sleep 60; true\' & echo "pids $$ $a $b $!."\n');
    const m = await s.until(/pids (\d+) (\d+) (\d+) (\d+)\./);
    await sleep(200);
    return m.slice(1).map(Number) as [number, number, number, number];
  }

  it.each(['a removed project', 'quitting'])('leaves no processes behind after %s, except nohup ones', async (how) => {
    const s = make();
    const [shell, job, nohup, script] = await jobs(s);
    if (how === 'quitting') await s.t.killAll(); else await s.t.kill('p1');
    await vi.waitFor(() => expect([shell, job, script].filter(alive)).toEqual([]));
    expect(alive(nohup)).toBe(true);
    process.kill(nohup, 'SIGKILL');
    if (how === 'quitting') expect(() => s.t.open('p1', 1, 80, 24)).toThrow(/closing/);
  });

  it('reports a shell that exits, cleans up its jobs, and starts a new one when asked', async () => {
    const s = make();
    const first = s.t.open('p1', 1, 80, 24);
    s.t.write('p1', 1, 'sleep 60 & echo "job $!."\n');
    const job = Number((await s.until(/job (\d+)\./))[1]);
    s.t.write('p1', 1, 'exit\n');
    await vi.waitFor(() => expect(s.events).toContainEqual({ type: 'terminal:exit', projectId: 'p1', tab: 1, session: first.session }), { timeout: 10_000 });
    await vi.waitFor(() => expect(alive(job)).toBe(false), { timeout: 5000 });
    expect(s.t.open('p1', 1, 80, 24).session).not.toBe(first.session);
  });
});

describe('what the window may ask of the terminal', () => {
  it('checks every argument, and takes the folder from the project id only', async () => {
    const terminals = { open: vi.fn(() => ({ session: 1, replay: '', end: 0 })), write: vi.fn(), resize: vi.fn(), kill: vi.fn(), list: vi.fn(() => [1]), close: vi.fn() };
    const focus = vi.fn();
    const app = {
      store: { getRealProject: (id: string) => { if (id !== 'p1') throw new Error('No such project.'); return { id }; } },
      deleteProject: vi.fn(async () => ({ name: 'p' })),
    };
    const handlers = createHandlers(app as never, { terminals: terminals as never, terminalFocus: focus, keys: {} as never, changed: () => {}, pickFolder: async () => null });
    const call = (method: string, ...args: unknown[]) => dispatch(handlers, method, args);
    const bad: [string, ...unknown[]][] = [
      ['terminalOpen', '/etc', 1, 80, 24], ['terminalOpen', 'p1', 1, 0, 24], ['terminalOpen', 'p1', 1, 80, 1e6], ['terminalOpen', 'p1', 1, 80.5, 24], ['terminalOpen', 'p1', 1, 80, 24, '/etc'],
      ['terminalOpen', 'p1', 0, 80, 24], ['terminalOpen', 'p1', '1', 80, 24], ['terminalList', 'nope'], ['terminalClose', 'p1', 1.5], ['terminalClose', 'nope', 1],
      ['terminalWrite', 'nope', 1, 'ls\n'], ['terminalWrite', 'p1', 1, 'x'.repeat(1_000_001)], ['terminalWrite', 'p1', 1, 5], ['terminalResize', 'p1', 1, '80', 24], ['terminalFocus', 'yes'],
    ];
    for (const [method, ...args] of bad) expect((await call(method, ...args)).ok, `${method} ${String(args[0])}`).toBe(false);
    expect([terminals.open, terminals.write, terminals.resize, terminals.list, terminals.close, focus].flatMap((f) => f.mock.calls)).toEqual([]);

    expect((await call('terminalOpen', 'p1', 1, 80, 24)).ok).toBe(true);
    await call('terminalWrite', 'p1', 1, 'ls\n');
    await call('terminalResize', 'p1', 1, 90, 20);
    await call('terminalFocus', true);
    await call('terminalList', 'p1');
    await call('terminalClose', 'p1', 1);
    expect([terminals.open.mock.calls, terminals.write.mock.calls, terminals.resize.mock.calls, focus.mock.calls, terminals.list.mock.calls, terminals.close.mock.calls])
      .toEqual([[['p1', 1, 80, 24]], [['p1', 1, 'ls\n']], [['p1', 1, 90, 20]], [[true]], [['p1']], [['p1', 1]]]);
    expect((await call('deleteProject', { projectId: 'p1', confirm: true })).ok).toBe(true);
    expect(terminals.kill).toHaveBeenCalledWith('p1');
  });

  it('is out of reach of everything agents use', () => {
    const core = fs.readdirSync('src/core', { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    for (const f of core) expect(fs.readFileSync(path.join(f.parentPath, f.name), 'utf8'), f.name).not.toMatch(/main\/terminal|node-pty|terminalWrite|terminalOpen|terminalList|terminalClose/);
  });
});
