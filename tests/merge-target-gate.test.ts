import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { perms, setup, withTools } from './helpers';

// merge_branch with a target. The core pieces (checkMergeTarget, mergeInto, project.mergeTargets) belong to other
// branches, so they are stood in for here; this file tests the tool, the gate and the audit log.
async function scenario(o: { permissions?: ReturnType<typeof perms>; yolo?: boolean; allowList?: string[]; target?: string }) {
  const calls: string[] = [];
  let result = { text: '', isError: false };
  const s = await setup({
    permissions: o.permissions ?? perms(),
    loop: (c) => withTools(c.mcpSocket, async (call) => {
      result = await call('merge_branch', { reason: 'ready', ...(o.target ? { target: o.target } : {}) });
      return 'ok';
    }),
  });
  const ws = s.app.workspaces as any;
  ws.checkMergeTarget = async (_p: unknown, target: string) => {
    calls.push(`check ${target}`);
    if (target === 'main' || target === 'protected') throw new Error(`${target} is protected and cannot be a merge target.`);
  };
  ws.mergeInto = async (_p: unknown, _b: string, target: string) => {
    calls.push(`mergeInto ${target}`);
    return { oldHead: '1111111111111111', newHead: '2222222222222222', files: Array.from({ length: 60 }, (_, i) => `f${i}.txt`), totalFiles: 60, mode: 'fast-forward' };
  };
  const store = s.app.store as any;
  const getProject = store.getProject.bind(store);
  store.getProject = (id: string) => ({ ...getProject(id), mergeTargets: o.allowList ?? [] }); // read fresh, every call
  fs.writeFileSync(path.join(s.agent.worktreePath, 'n.txt'), 'n');
  await s.app.commitAsUser(s.agent.id, 'change');
  if (o.yolo) s.app.setYolo(s.project.id, true);
  const started = s.app.startRun(s.agent.id, 'go');
  return { ...s, started, calls, result: () => result, audit: () => s.app.store.listAudit(started.run.id) };
}

describe('merge_branch with a target', () => {
  for (const [name, o] of [
    ['ask', { permissions: perms({ merge: 'ask' }) }],
    ['ungranted', {}],
    ['deny', { permissions: perms({ merge: 'deny' }) }],
    ['YOLO', { yolo: true }],
  ] as const) {
    it(`refuses a protected target before any prompt (${name})`, async () => {
      const r = await scenario({ ...o, target: 'protected' });
      await r.started.finished;
      expect(r.app.approvals.list()).toHaveLength(0);
      expect(r.calls).not.toContain('mergeInto protected');
      if (name !== 'deny') {
        expect(r.result().isError).toBe(true);
        expect(r.result().text).toContain('protected');
      }
    });
  }

  it('never merges when Never is set, and does not ask', async () => {
    const r = await scenario({ permissions: perms({ merge: 'deny' }), target: 'release', allowList: ['release'] });
    await r.started.finished;
    expect(r.app.approvals.list()).toHaveLength(0);
    expect(r.calls).not.toContain('mergeInto release');
  });

  it('asks with the source, target and reason, and merges once approved, without saving a grant', async () => {
    const r = await scenario({ permissions: perms({ merge: 'ask' }), target: 'release' });
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    const ap = r.app.approvals.list()[0]!;
    expect(ap.summary).toBe(`merge ${r.agent.branch} into release`);
    expect(ap.reason).toBe('ready');
    expect(ap.instanceId).toBe(r.agent.id);
    expect(r.calls).not.toContain('mergeInto release');
    r.app.approvals.resolve(ap.id, { approved: true, scope: 'once' });
    await r.started.finished;
    expect(r.calls).toContain('mergeInto release');
    const text = r.result().text;
    expect(text).toContain('Moved release from 11111111 to 22222222 (fast-forward). 60 files changed:');
    expect(text).toContain('f49.txt');
    expect(text).not.toContain('f50.txt');
    expect(text).toContain('and 10 more');
    expect(r.audit().some((e) => e.action.includes('release') && e.detail.includes('11111111') && e.detail.includes('22222222'))).toBe(true);
  });

  it('skips the prompt for a target on the allow-list, and leaves no grant', async () => {
    const r = await scenario({ target: 'release', allowList: ['release'] });
    await r.started.finished;
    expect(r.app.approvals.list()).toHaveLength(0);
    expect(r.calls).toContain('mergeInto release');
    expect(r.audit().some((e) => /allow-list/.test(e.detail))).toBe(true);
    expect(r.app.store.getInstance(r.agent.id).overrides?.modes?.merge).toBeUndefined();
  });

  it('YOLO auto-allows, marked as auto-allowed, but still checks the target', async () => {
    const r = await scenario({ yolo: true, target: 'release' });
    await r.started.finished;
    expect(r.calls).toEqual(['check release', 'mergeInto release']);
    expect(r.audit().some((e) => e.autoAllowed && e.action.includes('into release'))).toBe(true);
  });

  it('without a target it behaves as before: asks for a merge into the default branch', async () => {
    const r = await scenario({ permissions: perms({ merge: 'ask' }), allowList: ['release'] });
    await vi.waitFor(() => expect(r.app.approvals.list()).toHaveLength(1));
    const ap = r.app.approvals.list()[0]!;
    expect(ap.summary).toBe(`merge ${r.agent.branch} into ${r.project.defaultBranch}`);
    r.app.approvals.resolve(ap.id, { approved: false });
    await r.started.finished;
    expect(r.calls).toEqual([]);
  });
});
