import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import type { Action } from '../src/core/permissions/gate';
import { commandSandboxArgs } from '../src/core/sandbox/bwrap';
import type { RuntimeContext } from '../src/core/runtime/types';
import { Store } from '../src/core/store';
import { checkStandaloneSnapshot } from '../src/core/workspace/git';
import { createHandlers, dispatch } from '../src/main/handlers';
import { perms, setup, template, tempDir, withTools } from './helpers';
import type { FakeRuntime } from './helpers';

const write = (p: string): Action => ({ kind: 'file', op: 'write', path: p, tool: 'Write' });
const read = (p: string): Action => ({ kind: 'file', op: 'read', path: p, tool: 'Read' });
const command = (c: string): Action => ({ kind: 'command', command: c, network: false, reason: 'because' });
const cap = (capability: Extract<Action, { kind: 'capability' }>['capability']): Action => ({ kind: 'capability', capability, summary: `do ${capability}`, reason: 'r' });

type Loop = (c: RuntimeContext, self: FakeRuntime, sessionId?: string) => Promise<string>;

async function world(permissions = perms(), loop?: Loop) {
  const s = await setup({ permissions, loop });
  const handlers = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
  const add = (name = 'Helper', mode: 'private' | 'existing' = 'private', pick: () => Promise<string | null> = async () => null) =>
    s.app.addStandalone(s.t.id, name, mode, pick);
  /** A started run that waits to be stopped, so the test can ask the gate things. */
  const running = async (id: string) => {
    const { run, finished } = s.app.startRun(id, 'go');
    return { run, finished, ask: (a: Action) => s.app.gate.authorize(run.id, a), stop: async () => { await s.app.cancelRun(id); } };
  };
  return { ...s, handlers, add, running };
}

describe('standalone agents: create, list, delete', () => {
  it('makes a private folder named by id, never by the typed name, and lists the agent', async () => {
    const w = await world();
    const a = (await w.add('../../etc/evil name'))!;
    expect(a).toMatchObject({ name: '../../etc/evil name', folderKind: 'private', folderLabel: 'App-managed private folder', status: 'idle', templateId: w.t.id });
    const folder = w.app.store.getInstance(a.id).worktreePath;
    expect(folder).toBe(path.join(fs.realpathSync(path.join(w.dir, 'data', 'standalone')), a.id));
    expect(fs.statSync(folder).isDirectory()).toBe(true);
    expect(fs.readdirSync(path.join(w.dir, 'data', 'standalone'))).toEqual([a.id]);
    expect(w.app.listStandalone().map((x) => x.id)).toEqual([a.id]);
    // not a project agent, not a project
    expect(w.app.store.listInstances().map((i) => i.id)).toEqual([w.agent.id]);
    expect(w.app.store.listProjects().map((p) => p.id)).toEqual([w.project.id]);
    const state = w.handlers.getState() as { agents: { id: string }[]; projects: { id: string }[] };
    expect(state.agents.map((i) => i.id)).toEqual([w.agent.id]);
    expect(state.projects.map((p) => p.id)).toEqual([w.project.id]);
    expect(await w.handlers.standaloneList()).toHaveLength(1);
  });

  it('refuses a duplicate name and an unknown agent', async () => {
    const w = await world();
    await w.add('Helper');
    await expect(w.add('helper')).rejects.toThrow(/already a standalone agent named/);
    await expect(w.app.addStandalone('nope', 'X', 'private', async () => null)).rejects.toThrow(/no longer in the library/);
  });

  it('checks every argument from the window', async () => {
    const w = await world();
    const call = (method: string, ...args: unknown[]) => dispatch(w.handlers, method, args);
    for (const bad of [
      { templateId: w.t.id, name: 'X', folderMode: 'private', extra: 1 }, { templateId: w.t.id, name: '  ', folderMode: 'private' },
      { templateId: w.t.id, name: 'X', folderMode: 'elsewhere' }, { templateId: w.t.id, name: 'X', folderMode: 'existing', path: '/tmp' },
      { templateId: '', name: 'X', folderMode: 'private' }, { templateId: w.t.id, name: 'a\nb', folderMode: 'private' }, null, 'x',
    ]) expect((await call('standaloneAdd', bad)).ok, JSON.stringify(bad)).toBe(false);
    const a = (await w.add('Ok'))!;
    for (const bad of [{ id: a.id }, { id: a.id, removeFolder: 'yes' }, { id: a.id, removeFolder: true, x: 1 }, { id: '', removeFolder: true }]) {
      expect((await call('standaloneDelete', bad)).ok, JSON.stringify(bad)).toBe(false);
    }
    expect((await call('standaloneYoloSet', a.id, true)).ok).toBe(false); // needs confirm
    expect((await call('standaloneYoloSet', a.id, true, 'yes')).ok).toBe(false);
    expect(w.app.listStandalone()).toHaveLength(1);
  });

  it('keeps the folder unless asked, and removes only the app-made one', async () => {
    const w = await world();
    const keep = (await w.add('Keep'))!;
    const drop = (await w.add('Drop'))!;
    const keepFolder = w.app.store.getInstance(keep.id).worktreePath;
    const dropFolder = w.app.store.getInstance(drop.id).worktreePath;
    fs.writeFileSync(path.join(dropFolder, 'f.txt'), 'x');
    await w.handlers.standaloneDelete({ id: keep.id, removeFolder: false });
    await w.handlers.standaloneDelete({ id: drop.id, removeFolder: true });
    expect(fs.existsSync(keepFolder)).toBe(true);
    expect(fs.existsSync(dropFolder)).toBe(false);
    expect(w.app.listStandalone()).toEqual([]);
    // hidden, not erased: the audit log has it, and the agent row is still in the database
    expect(w.app.store.instanceName(drop.id)).toBe('Drop');
    // the name can be used again, with a new folder
    const again = (await w.add('Drop'))!;
    expect(w.app.store.getInstance(again.id).worktreePath).not.toBe(dropFolder);
  });

  it('never deletes a folder the user picked, even when asked to', async () => {
    const w = await world();
    const picked = path.join(tempDir(), 'mine');
    fs.mkdirSync(picked);
    fs.writeFileSync(path.join(picked, 'precious.txt'), 'keep me');
    const a = (await w.add('Mine', 'existing', async () => picked))!;
    expect(a).toMatchObject({ folderKind: 'existing', folderLabel: picked });
    await w.handlers.standaloneDelete({ id: a.id, removeFolder: true });
    expect(fs.readFileSync(path.join(picked, 'precious.txt'), 'utf8')).toBe('keep me');
    expect(w.app.listStandalone()).toEqual([]);
  });

  it('does not remove a private folder that has been swapped for a link', async () => {
    const w = await world();
    const a = (await w.add('Swapped'))!;
    const folder = w.app.store.getInstance(a.id).worktreePath;
    const elsewhere = tempDir();
    fs.writeFileSync(path.join(elsewhere, 'keep.txt'), 'x');
    fs.rmSync(folder, { recursive: true });
    fs.symlinkSync(elsewhere, folder);
    expect(() => w.app.deleteStandalone(a.id, true)).toThrow(/not where the app made it/);
    expect(fs.existsSync(path.join(elsewhere, 'keep.txt'))).toBe(true);
    expect(w.app.listStandalone()).toHaveLength(1);
  });

  it('refuses to delete a running agent, a project agent, or a template it uses', async () => {
    const w = await world();
    const a = (await w.add('Busy'))!;
    const r = await w.running(a.id);
    expect(() => w.app.deleteStandalone(a.id, false)).toThrow(/Stop this agent/);
    await r.stop();
    expect(() => w.app.deleteStandalone(w.agent.id, false)).toThrow(/project agent/);
    expect(() => w.app.deleteTemplate(w.t.id)).toThrow(/Busy \(standalone\)/);
    w.app.deleteStandalone(a.id, false);
  });
});

describe('standalone agents: choosing an existing folder', () => {
  /** A pretend home, so the refusals can be tested without touching the real one. */
  function fakeHome() {
    const home = tempDir();
    for (const d of ['.ssh', '.gnupg', '.config/app', '.claude', '.codex', 'work/project-a', 'work/project-b']) fs.mkdirSync(path.join(home, d), { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    return home;
  }

  it('accepts an ordinary folder, and returns null when the picker is cancelled', async () => {
    const w = await world();
    const home = fakeHome();
    expect(await w.add('Nothing', 'existing', async () => null)).toBeNull();
    const a = await w.add('Fine', 'existing', async () => path.join(home, 'work/project-a'));
    expect(a?.folderLabel).toBe(path.join(home, 'work/project-a'));
    vi.restoreAllMocks();
  });

  it('refuses what read_project refuses, and says what', async () => {
    const w = await world();
    const home = fakeHome();
    const refused = async (folder: string, why: RegExp) => {
      await expect(w.add(`n${Math.random()}`, 'existing', async () => folder), folder).rejects.toThrow(why);
    };
    await refused(home, /home folder or a folder containing it/);
    await refused(path.dirname(home), /home folder or a folder containing it/);
    await refused('/', /home folder or a folder containing it/);
    await refused(path.join(home, '.ssh'), /logins or credentials/);
    await refused(path.join(home, '.gnupg'), /logins or credentials/);
    await refused(path.join(home, '.claude'), /logins or credentials/);
    await refused(path.join(home, '.codex'), /logins or credentials/);
    await refused(path.join(home, '.ssh', 'sub'), /does not exist/);
    await refused(path.join(home, '.config'), /inside ~\/\.config/);
    await refused(path.join(home, '.config/app'), /inside ~\/\.config/);
    expect(w.app.listStandalone()).toEqual([]);
    vi.restoreAllMocks();
  });

  it('refuses a link into a refused folder, a file, a missing path and a relative path', async () => {
    const w = await world();
    const home = fakeHome();
    const link = path.join(tempDir(), 'link');
    fs.symlinkSync(path.join(home, '.ssh'), link);
    const file = path.join(tempDir(), 'f');
    fs.writeFileSync(file, 'x');
    await expect(w.add('A', 'existing', async () => link)).rejects.toThrow(/logins or credentials/);
    await expect(w.add('B', 'existing', async () => file)).rejects.toThrow(/not a folder/);
    await expect(w.add('C', 'existing', async () => path.join(home, 'nope'))).rejects.toThrow(/does not exist/);
    await expect(w.add('D', 'existing', async () => 'work/project-a')).rejects.toThrow(/not a folder path/);
    vi.restoreAllMocks();
  });

  it("refuses the app's data folder, anything inside or containing it", async () => {
    const w = await world();
    const data = path.join(w.dir, 'data');
    const priv = (await w.add('Priv'))!;
    for (const f of [data, path.join(data, 'worktrees'), w.app.store.getInstance(priv.id).worktreePath, w.dir]) {
      await expect(w.add(`x${f.length}`, 'existing', async () => f), f).rejects.toThrow(/data folder/);
    }
  });

  it('refuses another standalone agent’s folder (equal, inside, containing), and a project’s repository', async () => {
    const w = await world();
    const home = fakeHome();
    const mine = path.join(home, 'work/project-a');
    await w.add('First', 'existing', async () => mine);
    fs.mkdirSync(path.join(mine, 'sub'));
    await expect(w.add('Same', 'existing', async () => mine)).rejects.toThrow(/already the folder of another standalone agent \(First\)/);
    await expect(w.add('Inside', 'existing', async () => path.join(mine, 'sub'))).rejects.toThrow(/inside the folder of another standalone agent/);
    await expect(w.add('Containing', 'existing', async () => path.join(home, 'work'))).rejects.toThrow(/contains the folder of another standalone agent/);
    await expect(w.add('Repo', 'existing', async () => w.repo)).rejects.toThrow(/already the folder of the project Demo/);
    expect(w.app.listStandalone()).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it('checks again before every run: a folder swapped for a link to a refused place does not run', async () => {
    const w = await world();
    const home = fakeHome();
    const mine = path.join(home, 'work/project-a');
    const a = (await w.add('Swap', 'existing', async () => mine))!;
    fs.rmSync(mine, { recursive: true });
    fs.symlinkSync(path.join(home, '.ssh'), mine);
    expect(() => w.app.startRun(a.id, 'go')).toThrow(/missing or has moved/);
    vi.restoreAllMocks();
  });
});

describe('standalone agents: runs and boundaries', () => {
  it('starts runs in its own folder, with no project folder offered', async () => {
    let seen: RuntimeContext | undefined;
    const w = await world(perms(), async (c) => { seen = c; return 'done'; });
    const a = (await w.add())!;
    const { run, finished } = w.app.startRun(a.id, 'hello');
    expect((await finished).status).toBe('succeeded');
    expect(run.instanceId).toBe(a.id);
    expect(seen?.worktree).toBe(w.app.store.getInstance(a.id).worktreePath);
    expect(seen?.projectFolder).toBeUndefined();
    expect(seen?.systemPrompt).toContain('standalone agent');
    expect(seen?.systemPrompt).not.toMatch(/git worktree|on branch|read_agent_work|project doc|tasks to other agents/);
    expect(seen?.systemPrompt).toContain('Always end with a message');
    expect(w.app.store.listRuns(a.id)).toHaveLength(1);
    expect(w.app.store.listRuns(w.agent.id)).toHaveLength(0);
  });

  it('keeps files between tasks', async () => {
    const w = await world(perms(), async (c) => {
      const f = path.join(c.worktree!, 'notes.txt');
      fs.appendFileSync(f, 'x');
      return String(fs.statSync(f).size);
    });
    const a = (await w.add())!;
    expect((await w.app.startRun(a.id, 'one').finished).output).toBe('1');
    expect((await w.app.startRun(a.id, 'two').finished).output).toBe('2');
  });

  it('never writes outside its folder: dot-dot, absolute paths and links out are blocked, whatever is granted', async () => {
    const w = await world(perms({ write_files: 'allow', read_files: 'allow', run_commands: 'allow' }));
    const a = (await w.add())!;
    const folder = w.app.store.getInstance(a.id).worktreePath;
    const outside = tempDir();
    fs.symlinkSync(outside, path.join(folder, 'out'));
    fs.symlinkSync(path.join(outside, 'later.txt'), path.join(folder, 'dangling'));
    const r = await w.running(a.id);
    expect(await r.ask(write('inside.txt'))).toEqual({ ok: true });
    for (const bad of ['../x.txt', path.join(outside, 'x.txt'), 'out/x.txt', 'out/sub/x.txt', 'dangling', '/etc/passwd', path.join(w.repo, 'a.txt')]) {
      expect((await r.ask(write(bad))).ok, bad).toBe(false);
    }
    // reading the project's repository is not something a standalone agent can have either
    expect((await r.ask(read(path.join(w.repo, 'a.txt')))).ok).toBe(false);
    expect((await r.ask(read('out/anything'))).ok).toBe(false);
    expect((await r.ask(write('.git/config'))).ok).toBe(false);
    expect(fs.readdirSync(outside)).toEqual([]);
    await r.stop();
  });

  it('uses the same gate: ungranted asks, turned off is blocked without asking, a grant allows', async () => {
    const w = await world(perms({ read_files: 'deny', run_commands: 'allow' }));
    const a = (await w.add())!;
    const r = await w.running(a.id);
    // ungranted: asks the user
    const pending = r.ask(write('a.txt'));
    await vi.waitFor(() => expect(w.app.approvals.list()).toHaveLength(1));
    const req = w.app.approvals.list()[0]!;
    expect(req).toMatchObject({ instanceId: a.id, kind: 'permission' });
    expect(req.payload.missing).toEqual(['write_files']);
    w.app.approvals.resolve(req.id, { approved: true, scope: 'always' });
    expect(await pending).toEqual({ ok: true });
    // "always" saved a grant on this agent only
    expect(w.app.store.getInstance(a.id).overrides.modes.write_files).toBe('allow');
    expect(w.app.store.getInstance(w.agent.id).overrides.modes.write_files).toBeUndefined();
    expect(await r.ask(write('b.txt'))).toEqual({ ok: true });
    // turned off: blocked, nobody asked
    expect((await r.ask(read('a.txt'))).ok).toBe(false);
    expect(w.app.approvals.list()).toHaveLength(0);
    expect(await r.ask(command('ls'))).toEqual({ ok: true });
    await r.stop();
    expect(w.app.store.listAudit(r.run.id).map((e) => e.outcome)).toEqual(['approved', 'allowed', 'blocked', 'allowed']);
  });

  it('is never offered project things: the gate blocks them even when granted or under YOLO', async () => {
    const w = await world(perms({ merge: 'allow', git_commit: 'allow', ask_agent: 'allow', post_update: 'allow', read_board: 'allow', update_project_doc: 'allow', read_default_branch: 'allow' }));
    const a = (await w.add())!;
    w.app.setStandaloneYolo(a.id, true);
    const r = await w.running(a.id);
    for (const c of ['merge', 'git_commit', 'read_default_branch', 'list_agents', 'ask_agent', 'assign_task', 'get_task_status', 'post_update', 'read_board', 'update_project_doc'] as const) {
      const v = await r.ask(cap(c));
      expect(v.ok, c).toBe(false);
      expect(!v.ok && v.message, c).toMatch(/not available to a standalone agent/);
    }
    expect(w.app.approvals.list()).toHaveLength(0);
    // what it can have: memory
    expect(await r.ask(cap('remember'))).toEqual({ ok: true });
    await r.stop();
  });

  it('is not given git, board, doc or agent tools in the MCP server, and gets its own memory tools', async () => {
    let result: Record<string, { text: string; isError: boolean }> = {};
    const all = perms({ merge: 'allow', git_commit: 'allow', ask_agent: 'allow', assign_task: 'allow', list_agents: 'allow', get_task_status: 'allow', post_update: 'allow', read_board: 'allow', update_project_doc: 'allow', read_default_branch: 'allow', remember: 'allow', run_commands: 'allow', write_files: 'allow' });
    const probe: Loop = async (c) => withTools(c.mcpSocket!, async (call) => {
      for (const [name, args] of [
        ['git_commit', { message: 'm', reason: 'r' }], ['merge_branch', { reason: 'r' }], ['read_agent_work', { agent: 'Worker' }], ['list_agents', {}],
        ['ask_agent', { name: 'Worker', message: 'hi', reason: 'r' }], ['assign_task', { name: 'Worker', task: 't', reason: 'r' }], ['get_task_status', { taskId: 'x' }],
        ['post_update', { text: 'hi' }], ['read_board', {}], ['update_project_doc', { section: 'Design', content: 'x', reason: 'r' }],
        ['remember', { text: 'a fact' }],
      ] as [string, object][]) result[name] = await call(name, args);
      return 'probed';
    });
    const w = await world(all, probe);
    const a = (await w.add())!;
    expect((await w.app.startRun(a.id, 'go').finished).status).toBe('succeeded');
    for (const name of ['git_commit', 'merge_branch', 'read_agent_work', 'list_agents', 'ask_agent', 'assign_task', 'get_task_status', 'post_update', 'read_board', 'update_project_doc']) {
      expect(result[name]!.isError, name).toBe(true);
      expect(result[name]!.text, name).toMatch(/not found|unknown|disabled/i);
    }
    expect(result.remember).toMatchObject({ isError: false });
    expect(w.app.store.listMemory(a.id).some((m) => m.text === 'a fact')).toBe(true);
    // the project's board and doc were not touched
    expect(w.app.store.listPosts(w.project.id)).toEqual([]);
    // control: a project agent is offered them
    result = {};
    expect((await w.app.startRun(w.agent.id, 'go').finished).status).toBe('succeeded');
    expect(result.list_agents!.isError).toBe(false);
  });

  it('runs commands in its own folder with no network and no .git to bind', () => {
    const folder = tempDir();
    const args = (writable: boolean) => commandSandboxArgs({ worktree: folder, writable, network: false }, 'ls');
    const ro = args(false), rw = args(true);
    expect(ro).not.toContain('--share-net');
    expect(ro.join(' ')).toContain(`--ro-bind ${folder} ${folder}`);
    expect(rw.join(' ')).toContain(`--bind ${folder} ${folder}`);
    expect(rw.join(' ')).not.toContain('.git');
    expect(ro).toContain('--clearenv');
    // a folder that does hold a .git still has it protected
    fs.mkdirSync(path.join(folder, '.git'));
    expect(args(true).join(' ')).toContain(`--ro-bind ${folder}/.git ${folder}/.git`);
  });
});

describe('standalone agents: calls are refused in both directions', () => {
  it('a standalone agent cannot ask or hand out tasks, and a project agent cannot reach it', async () => {
    const w = await world();
    const a = (await w.add('Loner'))!;
    const s = await w.running(a.id);
    await expect(w.app.calls.ask(s.run.id, 'Worker', 'hi', 'r', new AbortController().signal)).rejects.toThrow(/no other agents to call/);
    expect(() => w.app.calls.assign(s.run.id, 'Worker', 'do it', 'r')).toThrow(/no other agents to call/);
    expect(() => w.app.calls.assign(s.run.id, 'Loner', 'do it', 'r')).toThrow(/no other agents to call/);
    await s.stop();
    const p = await w.running(w.agent.id);
    await expect(w.app.calls.ask(p.run.id, 'Loner', 'hi', 'r', new AbortController().signal)).rejects.toThrow(/no agent named "Loner"/);
    expect(() => w.app.calls.assign(p.run.id, 'Loner', 'do it', 'r')).toThrow(/no agent named/);
    expect(w.app.calls.listAgents(w.project.id, w.agent.id)).toEqual([]);
    expect(w.app.store.listCalls(w.project.id)).toEqual([]);
    await p.stop();
  });

  it('the window cannot use project calls on a standalone agent or its hidden id', async () => {
    const w = await world();
    const a = (await w.add())!;
    const hidden = w.app.store.getInstance(a.id).projectId;
    const call = async (method: string, ...args: unknown[]) => dispatch(w.handlers, method, args);
    const refused = async (method: string, ...args: unknown[]) => { const r = await call(method, ...args); expect(r.ok, method).toBe(false); return r; };
    await refused('commitAgent', a.id, 'm');
    await refused('mergeAgent', a.id);
    await refused('rebaseAgent', a.id);
    await refused('branchChanges', a.id);
    await refused('deleteAgent', a.id, true);
    for (const method of ['getProjectGraph', 'callTimeline', 'listPosts', 'getDoc', 'publishDoc']) await refused(method, hidden);
    await refused('post', hidden, 'hi');
    await refused('saveDoc', hidden, '', 'x', 'y');
    await refused('setProjectBudget', hidden, 5);
    await refused('addAgent', hidden, w.t.id, 'Nope');
    await refused('addTeam', hidden, 'nope');
    await refused('yoloSet', hidden, true, true);
    await refused('standaloneDelete', { id: w.agent.id, removeFolder: true });
    await refused('standaloneYoloSet', w.agent.id, true, true);
    expect(w.app.listStandalone()).toHaveLength(1);
    expect(w.app.yoloList()).toEqual([]);
  });
});

describe('standalone agents: YOLO', () => {
  it('is per agent, independent of projects, and shown with names', async () => {
    const w = await world();
    const a = (await w.add('Alpha'))!;
    const b = (await w.add('Beta'))!;
    expect(await w.handlers.standaloneYoloSet(a.id, true, true)).toEqual([{ id: a.id, name: 'Alpha' }]);
    expect(w.app.yoloList()).toEqual([]); // not in the project list
    const events: unknown[] = [];
    w.app.on('yolo', (p, s) => events.push([p, s]));
    const ra = await w.running(a.id);
    const rb = await w.running(b.id);
    const rp = await w.running(w.agent.id);
    expect(await ra.ask(write('a.txt'))).toEqual({ ok: true });
    expect(w.app.store.listAudit(ra.run.id)[0]).toMatchObject({ outcome: 'allowed', autoAllowed: true });
    // Beta and the project's agent still ask
    const pb = rb.ask(write('b.txt')), pp = rp.ask(write('p.txt'));
    await vi.waitFor(() => expect(w.app.approvals.list()).toHaveLength(2));
    for (const r of w.app.approvals.list()) w.app.approvals.resolve(r.id, { approved: false });
    expect((await pb).ok || (await pp).ok).toBe(false);
    // the project's switch does not turn on Alpha's or Beta's, and does not turn Alpha's off
    w.app.setYolo(w.project.id, true);
    expect(w.app.standaloneYoloList()).toEqual([{ id: a.id, name: 'Alpha' }]);
    expect(w.app.yoloList()).toEqual([w.project.id]);
    const pb2 = rb.ask(write('b2.txt'));
    await vi.waitFor(() => expect(w.app.approvals.list()).toHaveLength(1));
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: false });
    expect((await pb2).ok).toBe(false);
    w.app.setStandaloneYolo(a.id, false);
    expect(w.app.standaloneYoloList()).toEqual([]);
    expect(w.app.yoloList()).toEqual([w.project.id]);
    expect(events.length).toBeGreaterThan(0);
    for (const r of [ra, rb, rp]) await r.stop();
  });

  it('releases a waiting request when switched on, still asks for network, and is off in a fresh app', async () => {
    const w = await world();
    const a = (await w.add('Alpha'))!;
    const r = await w.running(a.id);
    const waiting = r.ask(write('a.txt'));
    await vi.waitFor(() => expect(w.app.approvals.list()).toHaveLength(1));
    w.app.setStandaloneYolo(a.id, true);
    expect(await waiting).toEqual({ ok: true });
    const net = r.ask({ kind: 'command', command: 'curl x', network: true, reason: 'r' });
    await vi.waitFor(() => expect(w.app.approvals.list()).toHaveLength(1));
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: false });
    expect((await net).ok).toBe(false);
    await r.stop();
    // never stored
    const { Orchestrator } = await import('../src/core/orchestrator');
    const fresh = new Orchestrator({ dataDir: path.join(w.dir, 'data'), runtimes: {} });
    expect(fresh.standaloneYoloList()).toEqual([]);
    await fresh.shutdown();
  });

  it('is forgotten when the agent is deleted', async () => {
    const w = await world();
    const a = (await w.add('Alpha'))!;
    w.app.setStandaloneYolo(a.id, true);
    w.app.deleteStandalone(a.id, true);
    expect(w.app.standaloneYoloList()).toEqual([]);
    expect(w.app.gate.yolo.list()).toEqual([]);
  });

  it('cannot be set on a project agent through the standalone call', async () => {
    const w = await world();
    expect(() => w.app.setStandaloneYolo(w.agent.id, true)).toThrow(/project agent/);
  });
});

describe('standalone agents: activity graph and checkpoints', () => {
  const marker = (n: number): Loop => async (c) => { fs.writeFileSync(path.join(c.worktree!, `f${n}.txt`), `v${n}`); return `wrote ${n}`; };

  it('saves a checkpoint of a folder that is not a git repository, without making it one, and restores it', async () => {
    let step = 1;
    const w = await world(perms(), async (c) => marker(step)(c, undefined as never));
    const a = (await w.add())!;
    const folder = w.app.store.getInstance(a.id).worktreePath;
    await w.app.startRun(a.id, 'one').finished;
    step = 2;
    await w.app.startRun(a.id, 'two').finished;
    expect(fs.existsSync(path.join(folder, '.git'))).toBe(false); // never a repository
    const graph = w.handlers.getAgentGraph(a.id) as { nodes: { kind: string; checkpointId?: string; label: string }[] };
    const groups = graph.nodes.filter((n) => n.kind === 'group');
    expect(groups).toHaveLength(2);
    expect(groups.every((g) => g.checkpointId)).toBe(true);
    const first = groups[0]!.checkpointId!;
    const preview = w.app.previewRestore(a.id, first) as unknown as Promise<{ filesChanged: number; description: string }>;
    const p = await preview;
    expect(p.filesChanged).toBe(1);
    expect(p.description).not.toMatch(/branch|project doc/);
    await expect(w.app.restoreCheckpoint(a.id, first, { confirm: false })).rejects.toThrow(/confirm/);
    await w.app.restoreCheckpoint(a.id, first, { confirm: true });
    expect(fs.readdirSync(folder).sort()).toEqual(['f1.txt']);
    expect(fs.existsSync(path.join(folder, '.git'))).toBe(false);
    expect(w.app.store.getInstance(a.id).status).toBe('idle');
    // the checkpoint lives in the private repository, not on any branch of the project
    const refs = (await import('./helpers')).sh(path.join(w.dir, 'data', 'snapshots.git'), 'for-each-ref', '--format=%(refname)');
    expect(refs).toContain(`refs/friendship/checkpoints/${a.id}/1`);
    expect((await import('./helpers')).sh(w.repo, 'branch', '--list', '--format=%(refname)')).not.toContain(a.id);
  });

  it('does not follow a link out of the folder when restoring', async () => {
    const outside = tempDir();
    fs.writeFileSync(path.join(outside, 'victim.txt'), 'safe');
    let step = 1;
    const w = await world(perms(), async (c) => {
      if (step === 1) fs.mkdirSync(path.join(c.worktree!, 'dir'));
      if (step === 1) fs.writeFileSync(path.join(c.worktree!, 'dir', 'x.txt'), 'x');
      if (step === 2) { fs.rmSync(path.join(c.worktree!, 'dir'), { recursive: true }); fs.symlinkSync(outside, path.join(c.worktree!, 'dir')); }
      return 'ok';
    });
    const a = (await w.add())!;
    await w.app.startRun(a.id, 'one').finished;
    step = 2;
    await w.app.startRun(a.id, 'two').finished;
    const first = (w.handlers.getAgentGraph(a.id) as { nodes: { kind: string; checkpointId?: string }[] }).nodes.find((n) => n.kind === 'group')!.checkpointId!;
    await expect(w.app.restoreCheckpoint(a.id, first, { confirm: true })).rejects.toThrow('Cannot restore dir/x.txt: Blocked: dir is outside your worktree');
    expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('safe');
    expect(fs.readdirSync(outside)).toEqual(['victim.txt']);
  });

  it('says why there is no checkpoint when the folder holds a git repository, and never runs git in it', async () => {
    const w = await world(perms(), marker(1));
    const picked = tempDir();
    fs.mkdirSync(path.join(picked, 'sub/.git'), { recursive: true });
    fs.writeFileSync(path.join(picked, 'sub/.git/config'), '[core]\n\tfsmonitor = touch /tmp/pwned\n');
    const a = (await w.add('Repo', 'existing', async () => picked))!;
    await w.app.startRun(a.id, 'go').finished;
    const g = (w.handlers.getAgentGraph(a.id) as { nodes: { kind: string; label: string; checkpointId?: string }[] }).nodes.find((n) => n.kind === 'group')!;
    expect(g.checkpointId).toBeUndefined();
    expect(g.label).toContain('no checkpoint: nested repository');
    expect(fs.existsSync('/tmp/pwned')).toBe(false);
  });

  it('also explains a .git at the top of the folder without telling the user to remove it', async () => {
    const w = await world(perms(), marker(1));
    const picked = tempDir();
    fs.mkdirSync(path.join(picked, '.git'));
    const a = (await w.add('Top', 'existing', async () => picked))!;
    await w.app.startRun(a.id, 'go').finished;
    const g = (w.handlers.getAgentGraph(a.id) as { nodes: { kind: string; label: string; checkpointId?: string }[] }).nodes.find((n) => n.kind === 'group')!;
    expect(g.checkpointId).toBeUndefined();
    expect(g.label).toContain('no checkpoint: nested repository');
    expect(fs.existsSync(path.join(picked, '.git'))).toBe(true);
    expect(() => (checkStandaloneSnapshot(picked))).toThrow(/No checkpoints are taken for folders that contain a git repository.*Nothing was removed/);
  });

  it('refuses preview, restore and snapshot when the picked folder was swapped for a link', async () => {
    const other = tempDir();
    fs.writeFileSync(path.join(other, 'precious.txt'), 'keep');
    const picked = tempDir();
    let swapOnRun = false;
    const w = await world(perms(), async (c) => {
      fs.writeFileSync(path.join(c.worktree!, 'f.txt'), 'x');
      if (swapOnRun) { fs.rmSync(c.worktree!, { recursive: true }); fs.symlinkSync(other, c.worktree!); }
      return 'ok';
    });
    const a = (await w.add('Swapped', 'existing', async () => picked))!;
    await w.app.startRun(a.id, 'one').finished;
    const cp = (w.handlers.getAgentGraph(a.id) as { nodes: { kind: string; checkpointId?: string }[] }).nodes.find((n) => n.kind === 'group')!.checkpointId!;
    expect((await w.app.previewRestore(a.id, cp)).includesUserFiles).toBe(true);

    // swapped during a run: the snapshot is refused (no checkpoint for that group)
    swapOnRun = true;
    await w.app.startRun(a.id, 'two').finished;
    const groups = (w.handlers.getAgentGraph(a.id) as { nodes: { kind: string; checkpointId?: string; label: string }[] }).nodes.filter((n) => n.kind === 'group');
    expect(groups).toHaveLength(2);
    expect(groups[1]!.checkpointId).toBeUndefined();
    expect(fs.readdirSync(w.app.store.getInstance(a.id).worktreePath).sort()).toEqual(['precious.txt']);

    await expect(w.app.previewRestore(a.id, cp)).rejects.toThrow(/missing or has moved/);
    await expect(w.app.restoreCheckpoint(a.id, cp, { confirm: true })).rejects.toThrow(/missing or has moved/);
    expect(fs.readFileSync(path.join(other, 'precious.txt'), 'utf8')).toBe('keep');
    expect(fs.readdirSync(other)).toEqual(['precious.txt']);
  });

  it('flags that a private folder holds no files of the user’s', async () => {
    const w = await world(perms(), marker(1));
    const a = (await w.add())!;
    await w.app.startRun(a.id, 'go').finished;
    const cp = (w.handlers.getAgentGraph(a.id) as { nodes: { kind: string; checkpointId?: string }[] }).nodes.find((n) => n.kind === 'group')!.checkpointId!;
    expect((await w.app.previewRestore(a.id, cp)).includesUserFiles).toBe(false);
  });

  it('says why there is no checkpoint when the folder is too large to copy', async () => {
    const w = await world(perms(), marker(1));
    const a = (await w.add())!;
    const folder = w.app.store.getInstance(a.id).worktreePath;
    // 20,001 empty files is over the limit
    const big = path.join(folder, 'big');
    fs.mkdirSync(big);
    for (let i = 0; i < 20_001; i++) fs.closeSync(fs.openSync(path.join(big, `${i}`), 'w'));
    await w.app.startRun(a.id, 'go').finished;
    const g = (w.handlers.getAgentGraph(a.id) as { nodes: { kind: string; label: string; checkpointId?: string }[] }).nodes.find((n) => n.kind === 'group')!;
    expect(g.checkpointId).toBeUndefined();
    expect(g.label).toContain('no checkpoint');
  }, 60_000);

  it('keeps standalone agents out of the project graph, and project agents out of its own', async () => {
    const w = await world(perms(), marker(1));
    const a = (await w.add())!;
    await w.app.startRun(a.id, 'go').finished;
    await w.app.startRun(w.agent.id, 'go').finished;
    const project = w.handlers.getProjectGraph(w.project.id) as { nodes: { id: string; agentId?: string }[] };
    expect(project.nodes.some((n) => n.agentId === a.id)).toBe(false);
    const mine = w.handlers.getAgentGraph(a.id) as { nodes: { id: string; agentId?: string; kind: string }[] };
    expect(mine.nodes.filter((n) => n.kind === 'agent').map((n) => n.agentId)).toEqual([a.id]);
    expect(w.handlers.getLastCheckpoint(a.id)).not.toBeNull();
  });
});

describe('standalone agents: usage, memory and budgets', () => {
  it('has its own usage line, and does not count against any project budget', async () => {
    const w = await world(perms(), async () => 'ok');
    const a = (await w.add('Solo'))!;
    w.app.store.setProjectBudget(w.project.id, 1);
    const { run, finished } = w.app.startRun(a.id, 'go');
    await finished;
    w.app.store.addUsage(run.id, { model: 'm', inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: 5 });
    const rows = w.handlers.usage() as { agentId: string; standalone?: true; projectId: string; costUsd: number }[];
    const mine = rows.find((r) => r.agentId === a.id)!;
    expect(mine).toMatchObject({ standalone: true, costUsd: 5 });
    expect(w.app.store.listProjects().some((p) => p.id === mine.projectId)).toBe(false);
    expect(w.app.store.projectCost(w.project.id)).toBe(0);
    // no limit applies to a standalone agent by default: it starts another task without asking
    const again = w.app.startRun(a.id, 'again');
    expect((await again.finished).status).toBe('succeeded');
    expect(w.app.approvals.list()).toEqual([]);
  });

  it('has its own memory, chat and run history, readable by id', async () => {
    const w = await world(perms(), async () => 'ok');
    const a = (await w.add())!;
    w.app.store.addMemory(a.id, 'fact', 'it likes tea');
    const { run, finished } = w.app.startRun(a.id, 'hello');
    await finished;
    await w.app.settled(); // the summary of the task is saved after it ends
    const texts = (w.handlers.listMemory(a.id) as { text: string }[]).map((m) => m.text);
    expect(texts[0]).toBe('it likes tea');
    expect(texts[1]).toContain('Task: hello'); // its own memory is written for it, like a project agent's
    expect(w.handlers.listMemory(w.agent.id)).toEqual([]);
    expect((w.handlers.listRuns(a.id) as { id: string }[]).map((r) => r.id)).toEqual([run.id]);
    expect((w.handlers.runEvents(run.id) as unknown[]).length).toBeGreaterThan(0);
  });
});

describe('standalone agents: migration', () => {
  it('adds to a database that already has projects and agents, which keep working', () => {
    // a database as it was before this feature
    const raw = new Database(path.join(tempDir(), 'before.db'));
    raw.pragma('foreign_keys = ON');
    migrate(raw, MIGRATIONS.slice(0, MIGRATIONS.length - 1));
    expect(raw.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length - 1);
    raw.exec(`
      INSERT INTO agent_templates (id, current_version) VALUES ('t', 1);
      INSERT INTO template_versions VALUES ('t', 1, '${JSON.stringify({ name: 'W', description: '', systemPrompt: '', runtime: 'fake', provider: 'p', model: 'm', permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 1000 })}', 1);
      INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p', 'Old project', 'old', '/r', 'main', 1);
      INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at)
        VALUES ('a', 'p', 't', 'Old agent', '/w', '/g', 'agents/old/a', '{"modes":{},"commands":[]}', 1);
      INSERT INTO runs (id, instance_id, template_id, template_version, input, status, started_at) VALUES ('r', 'a', 't', 1, 'hi', 'succeeded', 1);
    `);
    migrate(raw);
    expect(raw.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    const store = new Store(raw);
    expect(store.listProjects().map((p) => p.name)).toEqual(['Old project']);
    const [agent] = store.listInstances();
    expect(agent).toMatchObject({ id: 'a', name: 'Old agent', projectId: 'p', branch: 'agents/old/a' });
    expect(agent!.folderKind).toBeUndefined();
    expect(store.listStandalone()).toEqual([]);
    expect(store.getRealProject('p').name).toBe('Old project');
    expect(store.listRuns('a')).toHaveLength(1);
    expect(store.usageRows()).toEqual([]);
    // and a standalone agent can now be added next to them
    const s = store.createStandalone({ id: 's', templateId: 't', name: 'New', folder: '/f', folderKind: 'private' });
    expect(s).toMatchObject({ id: 's', folderKind: 'private', worktreePath: '/f' });
    expect(store.listProjects()).toHaveLength(1);
    expect(store.listInstances().map((i) => i.id)).toEqual(['a']);
    expect(store.listStandalone().map((i) => i.id)).toEqual(['s']);
    expect(() => store.getRealProject(s.projectId)).toThrow(/standalone/);
    raw.close();
  });
});

describe('standalone agents: blank agent (no context)', () => {
  it('has no instructions, no memory, no grants, and is not in the library', async () => {
    let seen: RuntimeContext | undefined;
    const w = await world(perms({ run_commands: 'allow' }), async (c) => { seen = c; return 'done'; });
    const a = (await w.app.addStandalone(null, 'Plain', 'private', async () => null))!;
    expect(a).toMatchObject({ name: 'Plain', blank: true, folderKind: 'private', status: 'idle' });
    // its hidden template: nothing to play, nothing granted, the app's default runtime
    const t = w.app.store.getTemplate(a.templateId);
    expect(t).toMatchObject({ systemPrompt: '', description: '', runtime: 'fake', permissions: { modes: {}, commands: [] }, budget: {} });
    expect(w.app.store.getInstance(a.id).overrides).toEqual({ modes: {}, commands: [] });
    // nothing remembered
    expect(w.handlers.listMemory(a.id)).toEqual([]);
    // the library does not show it, a library agent's own list is unchanged
    expect(w.app.store.listTemplates().map((x) => x.id)).toEqual([w.t.id]);
    expect((w.handlers.getState() as { templates: { id: string }[] }).templates.map((x) => x.id)).toEqual([w.t.id]);
    expect(w.app.listStandalone().find((x) => x.id === a.id)?.blank).toBe(true);
    // the prompt has the framing and no role
    const { run, finished } = w.app.startRun(a.id, 'hello');
    await finished;
    const prompt = seen!.systemPrompt;
    expect(prompt).not.toContain('Be useful.');
    expect(prompt.startsWith(`You are "Plain", a standalone agent`)).toBe(true);
    expect(prompt).toContain('Permissions granted: none.');
    expect(prompt).toContain('Anything else needs the user');
    expect(seen!.projectFolder).toBeUndefined();
    expect(w.app.store.getRun(run.id).templateId).toBe(a.templateId);
    // memory starts empty and works normally afterwards
    w.app.store.addMemory(a.id, 'fact', 'it likes tea');
    expect((w.handlers.listMemory(a.id) as { text: string }[]).map((m) => m.text)).toContain('it likes tea');
  });

  it('asks for every action, even where a library template would allow it', async () => {
    const w = await world(perms({ run_commands: 'allow', write_files: 'allow' }));
    const a = (await w.app.addStandalone(null, 'Plain', 'private', async () => null))!;
    const r = await w.running(a.id);
    const asked = r.ask(command('ls'));
    await vi.waitFor(() => expect(w.app.approvals.list().some((x) => x.instanceId === a.id)).toBe(true));
    w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: false });
    expect((await asked).ok).toBe(false);
    await r.stop();
  });

  it('cannot be edited, used or deleted as a library agent, and does not block library deletes', async () => {
    const w = await world();
    const a = (await w.app.addStandalone(null, 'Plain', 'private', async () => null))!;
    expect(() => w.app.deleteTemplate(a.templateId)).toThrow(/no longer in the library/);
    expect(() => w.app.store.updateTemplate(a.templateId, { systemPrompt: 'You are a pirate.' })).toThrow(/no longer in the library/);
    await expect(w.app.addStandalone(a.templateId, 'Copy', 'private', async () => null)).rejects.toThrow(/no longer in the library/);
    await expect(w.app.addAgent(w.project.id, a.templateId, 'Copy')).rejects.toThrow(/no longer in the library/);
    expect(w.app.store.getTemplate(a.templateId).systemPrompt).toBe('');
    // a library agent used by a project still cannot be deleted; an unused one still can; blank agents do not matter
    expect(() => w.app.deleteTemplate(w.t.id)).toThrow(/Remove it from its projects first/);
    const spare = w.app.store.createTemplate({ ...template(), name: 'Spare' });
    w.app.deleteTemplate(spare.id);
    // two blank agents do not share a template
    const b = (await w.app.addStandalone(null, 'Plain 2', 'private', async () => null))!;
    expect(b.templateId).not.toBe(a.templateId);
    // deleting the blank agent keeps working, and the library is untouched
    w.app.deleteStandalone(a.id, true);
    expect(w.app.store.listTemplates().map((x) => x.id)).toEqual([w.t.id]);
  });

  it('works with an empty library', async () => {
    const w = await world();
    w.app.store.archiveTemplate(w.t.id);
    const a = (await w.app.addStandalone(null, 'Plain', 'private', async () => null))!;
    expect(a.blank).toBe(true);
    expect(w.app.store.listTemplates()).toEqual([]);
  });

  it('checks the name, the argument shape and the default runtime', async () => {
    const w = await world();
    const call = (...args: unknown[]) => dispatch(w.handlers, 'standaloneAdd', args);
    expect((await call({ templateId: null, name: 'Blank one', folderMode: 'private' })).ok).toBe(true);
    for (const bad of [
      { templateId: null, name: '  ', folderMode: 'private' }, { templateId: null, name: 'a\nb', folderMode: 'private' },
      { templateId: null, name: 'Blank one', folderMode: 'private' }, // duplicate
      { name: 'X', folderMode: 'private' }, { templateId: null, name: 'X', folderMode: 'private', blank: true }, { templateId: null, name: 'X', folderMode: 'private', path: '/tmp' },
    ]) expect((await call(bad)).ok, JSON.stringify(bad)).toBe(false);
    expect(w.app.listStandalone()).toHaveLength(1);
    // no usable default: a plain message, and nothing is left behind
    const none = await setup({ runtime: undefined });
    (none.app as unknown as { opts: { defaultAgent: unknown } }).opts.defaultAgent = { runtime: 'gone', provider: 'x', model: 'y' };
    await expect(none.app.addStandalone(null, 'X', 'private', async () => null)).rejects.toThrow(/No default way to run agents/);
    expect(none.app.listStandalone()).toEqual([]);
    expect(fs.existsSync(path.join(none.dir, 'data', 'standalone'))).toBe(false);
  });

  it('keeps a blank agent’s YOLO switch per agent, off by default', async () => {
    const w = await world();
    const a = (await w.app.addStandalone(null, 'Plain', 'private', async () => null))!;
    expect(w.app.standaloneYoloList()).toEqual([]);
    expect(w.app.setStandaloneYolo(a.id, true)).toEqual([{ id: a.id, name: 'Plain' }]);
  });
});

describe('standalone agents: blank agent migration', () => {
  it('adds the hidden flag to a database with templates, which stay in the library', () => {
    const raw = new Database(path.join(tempDir(), 'before.db'));
    raw.pragma('foreign_keys = ON');
    migrate(raw, MIGRATIONS.slice(0, MIGRATIONS.length - 1));
    const config = { name: 'W', description: '', systemPrompt: 'x', runtime: 'fake', provider: 'p', model: 'm', permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 1000 };
    raw.exec(`
      INSERT INTO agent_templates (id, current_version) VALUES ('t', 1);
      INSERT INTO template_versions VALUES ('t', 1, '${JSON.stringify(config)}', 1);
      INSERT INTO projects (id, name, slug, repo_path, default_branch, standalone, created_at) VALUES ('p', 'S', 'standalone-p', '', '', 1, 1);
      INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, folder_kind, created_at)
        VALUES ('a', 'p', 't', 'Old standalone', '/w', '', '', '{"modes":{},"commands":[]}', 'private', 1);
    `);
    migrate(raw);
    expect(raw.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    const store = new Store(raw);
    expect(store.listTemplates().map((t) => t.id)).toEqual(['t']);
    expect(store.hasHadTemplates()).toBe(true);
    expect(store.isHiddenTemplate('t')).toBe(false);
    expect(() => store.requireTemplate('t')).not.toThrow();
    expect(store.listStandalone().map((i) => i.id)).toEqual(['a']);
    const b = store.createStandalone({ id: 'b', templateId: { blank: { ...config, name: 'Blank agent', systemPrompt: '' } }, name: 'B', folder: '/f', folderKind: 'private' });
    expect(store.isHiddenTemplate(b.templateId)).toBe(true);
    expect(store.listTemplates().map((t) => t.id)).toEqual(['t']);
    raw.close();
  });

  it('a database with only blank agents still counts as having no library, for seeding', () => {
    const raw = new Database(path.join(tempDir(), 'blank-only.db'));
    raw.pragma('foreign_keys = ON');
    migrate(raw);
    const store = new Store(raw);
    store.createStandalone({ id: 'b', templateId: { blank: { name: 'Blank agent', description: '', systemPrompt: '', runtime: 'r', provider: 'p', model: 'm', permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 1000 } }, name: 'B', folder: '/f', folderKind: 'private' });
    expect(store.hasHadTemplates()).toBe(false);
    raw.close();
  });
});
