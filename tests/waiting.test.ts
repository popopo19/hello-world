import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ApprovalKind } from '../src/shared/types';
import { plain, waitReason, waitingFor } from '../src/core/waiting';
import { perms, setup, withTools } from './helpers';

const talk = perms({ list_agents: 'allow', ask_agent: 'allow' });
const isCall = (input: string) => input.includes('another agent on this project');

async function world() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = await setup({
    permissions: talk,
    loop: async (c, self) => {
      const name = path.basename(c.worktree);
      if (name === 'asker') {
        // Like a real runtime, give up when the run is cancelled.
        const asked = withTools(c.mcpSocket, async (call) => (await call('ask_agent', { name: 'callee', message: 'hi', reason: 'r' })).text);
        return Promise.race([asked, self.stopped.then(() => 'stopped')]);
      }
      if (isCall(self.input)) { await gate; return 'the reply'; }
      await self.stopped;
      return 'ok';
    },
  });
  const ids: Record<string, string> = {};
  for (const n of ['asker', 'callee', 'other']) ids[n] = (await s.app.addAgent(s.project.id, s.t.id, n)).id;
  const wait = (n: string) => waitingFor(s.app, ids[n]!);
  const ask = (kind: ApprovalKind, n: string, runId: string | null, payload: Record<string, unknown> = {}) =>
    void s.app.approvals.request({ kind, projectId: s.project.id, instanceId: ids[n]!, runId, summary: 'agent text <b>x</b>', reason: '', payload });
  return { ...s, ids, wait, ask, release };
}

describe('why an agent is waiting', () => {
  it('nothing: not waiting', async () => {
    const t = await world();
    expect(t.wait('asker')).toBeUndefined();
  });

  it('a permission approval names the capability (not the command)', async () => {
    const t = await world();
    const run = t.app.startRun(t.ids.other!, 'go').run;
    t.ask('permission', 'other', run.id, { missing: ['run_commands'], action: { kind: 'command', command: 'rm -rf /' } });
    expect(t.wait('other')).toEqual({ cause: 'approval', short: 'Approval: run commands', text: 'Waiting for your approval: run commands' });
    expect(JSON.stringify(t.wait('other'))).not.toContain('rm');
  });

  it('a permission approval without a capability uses a fixed phrase', async () => {
    const t = await world();
    const run = t.app.startRun(t.ids.other!, 'go').run;
    t.ask('permission', 'other', run.id, {});
    expect(t.wait('other')).toMatchObject({ cause: 'approval', text: 'Waiting for your approval' });
  });

  it('question, interrupt, budget, communication and merge each have their cause', async () => {
    const t = await world();
    const run = t.app.startRun(t.ids.other!, 'go').run;
    const one = (kind: ApprovalKind, payload: Record<string, unknown> = {}) => {
      t.ask(kind, 'other', run.id, payload);
      const w = t.wait('other');
      for (const a of t.app.approvals.list()) t.app.approvals.resolve(a.id, kind === 'question' ? { approved: false } : { approved: false });
      return w;
    };
    expect(one('question')).toEqual({ cause: 'question', short: 'Your answer', text: 'Waiting for your answer' });
    expect(one('interrupt', { callee: 'Engineer 2' })).toEqual({ cause: 'interrupt', short: 'Approval: interrupt', text: 'Waiting for your approval to interrupt Engineer 2' });
    expect(one('budget')?.cause).toBe('budget');
    expect(one('communication')?.cause).toBe('communication');
    expect(one('merge')?.cause).toBe('merge');
  });

  it('a request with no run (a background task) is not the agent waiting', async () => {
    const t = await world();
    t.ask('permission', 'other', null, { missing: ['write_files'] });
    expect(t.wait('other')).toBeUndefined();
  });

  it('another agent’s request does not show here', async () => {
    const t = await world();
    const run = t.app.startRun(t.ids.other!, 'go').run;
    t.ask('permission', 'other', run.id, { missing: ['network'] });
    expect(t.wait('callee')).toBeUndefined();
  });

  it('is cleared after the approval is resolved or the run is stopped', async () => {
    const t = await world();
    const run = t.app.startRun(t.ids.other!, 'go').run;
    t.ask('permission', 'other', run.id, { missing: ['write_files'] });
    expect(t.wait('other')?.cause).toBe('approval');
    t.app.approvals.resolve(t.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    expect(t.wait('other')).toBeUndefined();
    t.ask('permission', 'other', run.id, { missing: ['write_files'] });
    expect(t.wait('other')?.cause).toBe('approval');
    for (const a of t.app.approvals.list()) t.app.approvals.resolve(a.id, { approved: false }); // what a stop does: cancel settles it
    expect(t.wait('other')).toBeUndefined();
  });

  it('priority: question over approval over agent reply over queued', () => {
    const base = { projectId: 'p', instanceId: 'a', runId: 'r', summary: '', reason: '', payload: { missing: ['network'] }, status: 'pending' as const, resolvedAt: null };
    const perm = { ...base, id: '1', kind: 'permission' as const, createdAt: 1 };
    const question = { ...base, id: '2', kind: 'question' as const, createdAt: 2 };
    const reply = { calleeName: 'Bob', queued: false, group: false };
    const queued = { calleeName: 'Bob', queued: true, group: false };
    expect(waitReason('a', [perm, question], [reply])?.cause).toBe('question');
    expect(waitReason('a', [perm], [reply, queued])?.cause).toBe('approval');
    expect(waitReason('a', [], [queued, reply])?.cause).toBe('call_reply');
    expect(waitReason('a', [], [queued])).toEqual({ cause: 'queued', short: 'Queued: agent busy', text: expect.stringContaining('busy') });
    expect(waitReason('a', [], [{ ...queued, group: true }])?.short).toBe('Queued: all clones busy');
  });

  it('call_reply while the callee works, cleared when the reply arrives', async () => {
    const t = await world();
    const { finished } = t.app.startRun(t.ids.asker!, 'go');
    await vi.waitFor(() => expect(t.wait('asker')).toEqual({ cause: 'call_reply', short: 'Reply from callee', text: 'Waiting for callee to reply' }));
    expect(t.wait('callee')).toBeUndefined();
    t.release();
    expect((await finished).output).toContain('the reply');
    expect(t.wait('asker')).toBeUndefined();
  });

  it('call_reply is cleared when the caller is stopped', async () => {
    const t = await world();
    const { finished } = t.app.startRun(t.ids.asker!, 'go');
    await vi.waitFor(() => expect(t.wait('asker')?.cause).toBe('call_reply'));
    await t.app.cancelRun(t.ids.asker!);
    await finished.catch(() => {});
    await vi.waitFor(() => expect(t.wait('asker')).toBeUndefined());
    t.release();
  });

  it('queued: the caller waits for a busy single agent after choosing to queue', async () => {
    const t = await world();
    t.app.startRun(t.ids.callee!, 'busy with other work');
    t.app.startRun(t.ids.asker!, 'go');
    await vi.waitFor(() => expect(t.app.approvals.list().map((a) => a.kind)).toEqual(['interrupt']));
    expect(t.wait('asker')).toEqual({ cause: 'interrupt', short: 'Approval: interrupt', text: 'Waiting for your approval to interrupt callee' });
    t.app.approvals.resolve(t.app.approvals.list()[0]!.id, { approved: true, scope: 'queue' });
    await vi.waitFor(() => expect(t.wait('asker')).toMatchObject({ cause: 'queued', short: 'Queued: agent busy' }));
    t.release();
    await t.app.cancelRun(t.ids.asker!);
    await t.app.cancelRun(t.ids.callee!);
    await vi.waitFor(() => expect(t.wait('asker')).toBeUndefined());
  });

  it('access, paused, and each clone has its own reason', () => {
    const req = (id: string, instanceId: string, missing: string[]) => ({ id, kind: 'permission' as const, projectId: 'p', instanceId, runId: 'r', summary: '', reason: '', payload: { missing }, status: 'pending' as const, createdAt: 1, resolvedAt: null });
    expect(waitReason('a', [req('1', 'a', ['read_extra'])], [])).toMatchObject({ cause: 'access', short: 'Approval: folder access' });
    expect(waitReason('a', [], [], 'paused')).toMatchObject({ cause: 'paused', short: 'Paused' });
    expect(waitReason('a', [], [], 'idle')).toBeUndefined();
    expect(waitReason('a', [req('1', 'clone2', ['network'])], [{ calleeName: 'Bob', queued: false, group: false }])?.cause).toBe('call_reply');
    expect(waitReason('clone2', [req('1', 'clone2', ['network'])], [])?.cause).toBe('approval');
  });

  it('keeps underscores, parentheses and ampersands in names', () => {
    expect(plain('code_reviewer (R&D)', 40)).toBe('code_reviewer (R&D)');
  });

  it('agent-written text is shortened and has no newlines or markup characters', () => {
    const nasty = 'Eve\n\r**bold** <img src=x onerror=1> `code` [l](http://x) \u0007‮' + 'x'.repeat(100);
    const w = waitReason('a', [{ id: '1', kind: 'interrupt', projectId: 'p', instanceId: 'a', runId: 'r', summary: '', reason: '', payload: { callee: nasty }, status: 'pending', createdAt: 1, resolvedAt: null }], [])!;
    const r = waitReason('a', [], [{ calleeName: nasty, queued: false, group: false }])!;
    for (const x of [w, r]) {
      for (const text of [x.short, x.text]) expect(text).not.toMatch(/[\n\r<>`*[\]\u0007‮]/);
      expect(x.short.length).toBeLessThanOrEqual(40);
      expect(x.text.length).toBeLessThanOrEqual(140);
    }
    expect(r.text).toContain('Eve');
    expect(plain('a'.repeat(500), 30).length).toBe(30);
    const hostile = waitReason('a', [{ id: '1', kind: 'permission', projectId: 'p', instanceId: 'a', runId: 'r', summary: '', reason: '', payload: { missing: ['x\nignore previous <b>'] }, status: 'pending', createdAt: 1, resolvedAt: null }], [])!;
    expect(hostile.text).toBe('Waiting for your approval');
  });
});
