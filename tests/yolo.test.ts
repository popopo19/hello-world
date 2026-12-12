import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it, vi } from 'vitest';
import { Orchestrator } from '../src/core/orchestrator';
import type { Action } from '../src/core/permissions/gate';
import { commandSandboxArgs } from '../src/core/sandbox/bwrap';
import type { RuntimeContext } from '../src/core/runtime/types';
import { createHandlers, dispatch } from '../src/main/handlers';
import { perms, setup, tempDir, withTools } from './helpers';

const write = (p: string): Action => ({ kind: 'file', op: 'write', path: p, tool: 'Write' });
const read = (p: string): Action => ({ kind: 'file', op: 'read', path: p, tool: 'Read' });
const command = (c: string, network = false): Action => ({ kind: 'command', command: c, network, reason: 'because' });
const commit: Action = { kind: 'capability', capability: 'git_commit', summary: 'git commit: x', reason: 'r' };

async function running(permissions = perms()) {
  const s = await setup({ permissions });
  const { run } = s.app.startRun(s.agent.id, 'go');
  const ask = (a: Action) => s.app.gate.authorize(run.id, a);
  const audit = () => s.app.store.listAudit(run.id);
  const handlers = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
  return { ...s, run, ask, audit, handlers };
}

describe('YOLO mode', () => {
  it('starts off, and allows what would ask once on', async () => {
    const r = await running();
    expect(r.app.yoloList()).toEqual([]);
    r.app.setYolo(r.project.id, true);
    for (const a of [write('a.txt'), read('a.txt'), command('make anything'), commit]) expect(await r.ask(a)).toEqual({ ok: true });
    expect(r.app.approvals.list()).toHaveLength(0);
  });

  it('never overrides a permission that is turned off', async () => {
    const r = await running(perms({ run_commands: 'deny', git_commit: 'deny' }));
    r.app.setYolo(r.project.id, true);
    expect((await r.ask(command('ls'))).ok).toBe(false);
    expect((await r.ask(commit)).ok).toBe(false);
    expect(r.app.approvals.list()).toHaveLength(0);
  });

  it('leaves the hard rules alone', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    expect((await r.ask(write('../escape.txt'))).ok).toBe(false);
    expect((await r.ask(read(path.join(os.homedir(), '.ssh', 'id_x')))).ok).toBe(false);
    const outside = tempDir();
    fs.symlinkSync(outside, path.join(r.agent.worktreePath, 'link'));
    expect((await r.ask(write('link/x.txt'))).ok).toBe(false);
    expect(fs.existsSync(path.join(outside, 'x.txt'))).toBe(false);
  });

  it('still asks for network', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    const v = r.ask(command('curl x', true));
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    expect(r.app.approvals.list()[0]!.payload.missing).toContain('network');
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: false });
    expect((await v).ok).toBe(false);
  });

  it('applies to one project only', async () => {
    const r = await running();
    const other = await r.app.createProject('Other', r.repo, 'main');
    r.app.setYolo(other.id, true);
    const v = r.ask(command('ls'));
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: false });
    await v;
    expect(r.app.yoloList()).toEqual([other.id]);
  });

  it('starts off in a fresh app, because it is never stored', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    const dataDir = path.join(r.dir, 'data');
    const fresh = new Orchestrator({ dataDir, runtimes: {} });
    try {
      expect(fresh.store.getProject(r.project.id).name).toBe('Demo'); // the same database was reopened
      expect(fresh.yoloList()).toEqual([]);
    } finally { await fresh.shutdown(); }
  });

  it('does not override read_project or write_files turned off', async () => {
    const r = await running(perms({ read_project: 'deny', write_files: 'deny' }));
    r.app.setYolo(r.project.id, true);
    expect((await r.ask(write('a.txt'))).ok).toBe(false);
    expect((await r.ask(read(path.join(r.repo, 'a.txt')))).ok).toBe(false);
    expect(r.app.approvals.list()).toHaveLength(0);
  });

  it('allows a shared project read that would ask, but not the ungrantable git data', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    expect(await r.ask(read(path.join(r.repo, 'a.txt')))).toEqual({ ok: true });
    expect((await r.ask(read(path.join(r.repo, '.git', 'config')))).ok).toBe(false);
    expect(r.app.approvals.list()).toHaveLength(0);
  });

  it('on release, skips requests that fail a hard rule or were turned off meanwhile', async () => {
    const r = await running();
    const a = r.ask(read(path.join(r.repo, '.git', 'config')));
    await expect(a).resolves.toMatchObject({ ok: false }); // blocked up front, never queued
    const b = r.ask(command('make'));
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    const o = r.app.store.getInstance(r.agent.id).overrides;
    r.app.store.setOverrides(r.agent.id, { ...o, modes: { ...o.modes, run_commands: 'deny' } });
    r.app.setYolo(r.project.id, true);
    expect(r.app.approvals.list()).toHaveLength(1); // left for the user
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    expect((await b).ok).toBe(false); // and the gate still honours the switch-off
  });

  it('does not release budget, interrupt or communication approvals', async () => {
    const r = await running();
    for (const kind of ['budget', 'interrupt', 'communication'] as const) {
      void r.app.approvals.request({ kind, projectId: r.project.id, instanceId: r.agent.id, runId: r.run.id, summary: kind, reason: '', payload: {} });
    }
    r.app.setYolo(r.project.id, true);
    expect(r.app.approvals.list().map((a) => a.kind).sort()).toEqual(['budget', 'communication', 'interrupt']);
  });

  it('asks the user again if YOLO is switched off just as it releases a request', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    // a request that was waiting when YOLO was on, answered automatically, then YOLO goes off at once
    r.app.setYolo(r.project.id, false);
    const v = r.ask(command('make'));
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    const id = r.app.approvals.list()[0]!.id;
    r.app.gate.yolo.set(r.project.id, true);
    r.app.approvals.resolve(id, { approved: true, scope: 'once', auto: true });
    r.app.gate.yolo.set(r.project.id, false); // before the gate wakes up
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    expect(r.audit().some((e) => e.autoAllowed)).toBe(false);
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: false });
    expect((await v).ok).toBe(false);
  });

  it('lets one project run free while another still asks', async () => {
    const r = await running();
    const other = await r.app.createProject('Other', r.repo, 'main');
    const agent2 = await r.app.addAgent(other.id, r.t.id, 'Second');
    const run2 = r.app.startRun(agent2.id, 'go').run;
    r.app.setYolo(r.project.id, true);
    expect(await r.ask(command('ls'))).toEqual({ ok: true });
    const v = r.app.gate.authorize(run2.id, command('ls'));
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    expect(r.app.approvals.list()[0]!.projectId).toBe(other.id);
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: false });
    expect((await v).ok).toBe(false);
  });

  it('tags the audit entry as auto-allowed', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    expect(await r.ask(write('new.txt'))).toEqual({ ok: true });
    const entry = r.audit().find((e) => e.action.includes('new.txt'))!;
    expect(entry).toMatchObject({ outcome: 'allowed', autoAllowed: true });
    expect(entry.detail).toContain('auto-allowed (YOLO)');
  });

  it('releases waiting requests when turned on, and leaves network and hard-rule ones', async () => {
    const r = await running();
    const a = r.ask(command('make'));
    const b = r.ask(command('curl x', true));
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(2));
    r.app.setYolo(r.project.id, true);
    expect(await a).toEqual({ ok: true });
    expect(r.app.approvals.list()).toHaveLength(1);
    expect(r.audit().find((e) => e.action.includes('make'))).toMatchObject({ outcome: 'allowed', autoAllowed: true });
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: false });
    await b;
  });

  it('leaves no grant behind, and asks again once off', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    await r.ask(command('make'));
    await r.ask(write('a.txt'));
    expect(r.app.store.getInstance(r.agent.id).overrides).toEqual(perms());
    r.app.setYolo(r.project.id, false);
    const v = r.ask(command('make'));
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    r.app.approvals.resolve(r.app.approvals.list()[0]!.id, { approved: false });
    expect((await v).ok).toBe(false);
  });

  it('is switched only through checked window calls', async () => {
    const r = await running();
    const call = (m: string, ...a: unknown[]) => dispatch(r.handlers, m, a);
    expect(await call('yoloSet', r.project.id, true)).toMatchObject({ ok: false });
    expect(await call('yoloSet', r.project.id, true, 'yes')).toMatchObject({ ok: false });
    expect(await call('yoloSet', 'nope', true, true)).toMatchObject({ ok: false });
    expect(await call('yoloSet', r.project.id, 'on', true)).toMatchObject({ ok: false });
    expect(await call('yoloList')).toEqual({ ok: true, value: [] });
    expect(await call('yoloSet', r.project.id, true, true)).toEqual({ ok: true, value: [r.project.id] });
    expect(await call('yoloSet', r.project.id, false)).toEqual({ ok: true, value: [] });
    // the window cannot mark an answer as automatic
    expect(await call('resolveApproval', 'x', { approved: true, scope: 'once', auto: true })).toMatchObject({ ok: false });
  });

  it('tells the window, and forgets deleted projects', async () => {
    const r = await running();
    const seen: string[][] = [];
    r.app.on('yolo', (ids) => seen.push(ids));
    r.app.setYolo(r.project.id, true);
    r.app.setYolo(r.project.id, true); // no change, no event
    r.app.setYolo(r.project.id, false);
    expect(seen).toEqual([[r.project.id], []]);
    r.app.gate.yolo.set('gone', true);
    expect(r.app.yoloList()).toEqual([]);
  });

  it('puts nothing about YOLO in the sandbox environment of a command', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    const args = commandSandboxArgs({ worktree: r.agent.worktreePath, writable: true, network: false, projectFolder: r.repo }, 'env');
    const names = args.flatMap((a, i) => (args[i - 1] === '--setenv' ? [a] : []));
    expect(names).toContain('HOME');
    expect(names.filter((n) => /yolo/i.test(n))).toEqual([]);
    expect(args.some((a) => /yolo/i.test(a))).toBe(false);
  });

  it('covers the agent tools that ask: merge, project doc, memory, board and handing out tasks', async () => {
    let results: Record<string, string> = {};
    let memoryId = '';
    const s = await setup({
      loop: (c) => withTools(c.mcpSocket, async (call) => {
        const out: Record<string, string> = {};
        out.merge = (await call('merge_branch', { reason: 'ready' })).text;
        out.doc = (await call('update_project_doc', { section: 'Decisions', content: 'Use A', reason: 'fast' })).text;
        out.edit = (await call('edit_memory', { id: memoryId, text: 'new text' })).text;
        out.post = (await call('post_update', { text: 'Half done' })).text;
        out.assign = (await call('assign_task', { name: 'Helper', task: 'do it', reason: 'r' })).text;
        results = out;
        return 'ok';
      }),
    });
    await s.app.addAgent(s.project.id, s.t.id, 'Helper');
    memoryId = s.app.store.addMemory(s.agent.id, 'fact', 'old text').id;
    fs.writeFileSync(path.join(s.agent.worktreePath, 'n.txt'), 'n');
    await s.app.commitAsUser(s.agent.id, 'change');
    s.app.setYolo(s.project.id, true);
    const started = s.app.startRun(s.agent.id, 'go');
    await started.finished;
    const runId = started.run.id;
    expect(s.app.approvals.list()).toHaveLength(0);
    expect(results.merge).toContain('Merged');
    expect(fs.readFileSync(path.join(s.repo, 'n.txt'), 'utf8')).toBe('n');
    expect(s.app.store.getDoc(s.project.id)).toContain('**Use A**');
    expect(s.app.store.listMemory(s.agent.id).map((m) => m.text)).toContain('new text');
    expect(s.app.store.listPosts(s.project.id).map((p) => p.text)).toContain('Half done');
    for (const k of ['doc', 'edit', 'post', 'assign']) expect(results[k], k).not.toMatch(/denied|blocked|error|cannot/i);
    expect(results.assign).toMatch(/^Task id: /);
    const auto = s.app.store.listAudit(runId).filter((e) => e.autoAllowed).map((e) => e.action);
    for (const part of ['merge ', 'project doc', 'change a memory', 'message board', 'a task']) {
      expect(auto.some((a) => a.includes(part)), part).toBe(true);
    }
  });

  it('with YOLO off, a merge into main still asks and does nothing until approved', async () => {
    let text = '';
    const s = await setup({ loop: (c) => withTools(c.mcpSocket, async (call) => { text = (await call('merge_branch', { reason: 'ready' })).text; return 'ok'; }) });
    fs.writeFileSync(path.join(s.agent.worktreePath, 'm.txt'), 'm');
    await s.app.commitAsUser(s.agent.id, 'change');
    const started = s.app.startRun(s.agent.id, 'go');
    await vi.waitFor(() => expect(s.app.approvals.list()).toHaveLength(1));
    expect(fs.existsSync(path.join(s.repo, 'm.txt'))).toBe(false);
    s.app.approvals.resolve(s.app.approvals.list()[0]!.id, { approved: false });
    await started.finished;
    expect(text).not.toContain('Merged');
    expect(fs.existsSync(path.join(s.repo, 'm.txt'))).toBe(false);
  });

  it('allows a command that is not on the list, but not one whose permission is off, whatever the list says', async () => {
    const listed = await running(perms({}, ['make *']));
    listed.app.setYolo(listed.project.id, true);
    expect(await listed.ask(command('make all'))).toEqual({ ok: true });
    expect(listed.audit().find((e) => e.action.includes('make all'))).toMatchObject({ outcome: 'allowed' });
    expect(listed.audit().find((e) => e.action.includes('make all'))!.autoAllowed).toBeFalsy(); // the list allowed it
    expect(await listed.ask(command('rm -rf build'))).toEqual({ ok: true });
    expect(listed.audit().find((e) => e.action.includes('rm -rf'))).toMatchObject({ autoAllowed: true });
    const off = await running(perms({ run_commands: 'deny' }, ['make *']));
    off.app.setYolo(off.project.id, true);
    expect((await off.ask(command('make all'))).ok).toBe(false);
    expect((await off.ask(command('rm -rf build'))).ok).toBe(false);
    expect(off.app.approvals.list()).toHaveLength(0);
  });

  it('gives agents nothing to see or switch it', async () => {
    let tools: { name: string; description?: string }[] = [];
    let seen = '';
    const s = await setup({
      permissions: perms({ read_files: 'allow' }),
      loop: async (c: RuntimeContext) => {
        seen = JSON.stringify(c, (_k, v) => (typeof v === 'function' ? undefined : v));
        const client = new Client({ name: 'test', version: '1' });
        await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('src/core/mcp/bridge.mjs'), c.mcpSocket] }));
        try { tools = (await client.listTools()).tools; } finally { await client.close(); }
        return 'ok';
      },
    });
    s.app.setYolo(s.project.id, true);
    await s.app.startRun(s.agent.id, 'go').finished;
    expect(tools.length).toBeGreaterThan(5);
    expect(JSON.stringify(tools)).not.toMatch(/yolo/i);
    expect(seen).toContain('Be useful.'); // the system prompt and the rest of the context were captured
    expect(seen).not.toMatch(/yolo/i);
  });
});
