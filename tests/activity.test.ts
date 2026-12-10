import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it, vi } from 'vitest';
import { checkpointRef, summarize } from '../src/core/activity';
import type { Action } from '../src/core/permissions/gate';
import type { RuntimeContext } from '../src/core/runtime/types';
import { createHandlers, dispatch } from '../src/main/handlers';
import { perms, setup, sh } from './helpers';

const file = (op: 'read' | 'write', p: string, tool = op === 'read' ? 'Read' : 'Write'): Action => ({ kind: 'file', op, path: p, tool });
const command = (c: string): Action => ({ kind: 'command', command: c, network: false, reason: 'r' });
const granted = perms({ read_files: 'allow', write_files: 'allow', run_commands: 'allow', git_commit: 'allow' });

/** An agent whose runs last until the test lets them go, so the test can act as the agent. */
async function world(permissions = granted) {
  let release = Promise.resolve();
  let otherHold = Promise.resolve();
  const seen: { input: string; sessionId?: string }[] = [];
  const s = await setup({ permissions, loop: async (c, self, sessionId) => {
    if (c.worktree.endsWith('/other')) { await otherHold; return 'other done'; }
    seen.push({ input: self.input, sessionId });
    await Promise.race([release, self.stopped]);
    return 'ok';
  } });
  const wt = s.agent.worktreePath;
  const git = (...a: string[]) => sh(wt, ...a).trim();
  /** Runs one request: the test does `work` as the agent, then the run ends. */
  const request = async (input: string, work: (runId: string) => Promise<void> | void, resume?: string) => {
    let go!: () => void;
    release = new Promise((r) => (go = r));
    const { run, finished } = s.app.startRun(s.agent.id, input, resume);
    await work(run.id);
    go();
    return finished;
  };
  const write = (name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(wt, name)), { recursive: true }); fs.writeFileSync(path.join(wt, name), text); };
  const groups = () => s.app.store.listGroups(s.agent.id, true);
  const cps = () => groups().map((g) => s.app.store.checkpointForGroup(g.id));
  /** Makes the next run last until the returned function is called. */
  const block = () => { let go!: () => void; release = new Promise((r) => (go = r)); return go; };
  const holdOther = () => { let go!: () => void; otherHold = new Promise((r) => (go = r)); return go; };
  return { ...s, wt, git, request, block, holdOther, write, groups, cps, seen };
}

describe('recording events', () => {
  it('records allowed actions only: not denied, blocked or waiting for the user', async () => {
    const w = await world(perms({ write_files: 'allow', read_files: 'deny' }));
    await w.request('do things', async (runId) => {
      expect(await w.app.gate.authorize(runId, file('write', 'new.txt'))).toEqual({ ok: true });
      expect((await w.app.gate.authorize(runId, file('read', 'a.txt'))).ok).toBe(false); // turned off
      expect((await w.app.gate.authorize(runId, file('write', '../escape.txt'))).ok).toBe(false); // hard rule
      const waiting = w.app.gate.authorize(runId, command('make'));
      await vi.waitFor(() => expect(w.app.approvals.list()).toHaveLength(1));
      expect(w.app.store.groupEvents(w.groups()[0]!.id)).toHaveLength(1); // still pending: nothing yet
      w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: false });
      expect((await waiting).ok).toBe(false);
    });
    const events = w.app.store.groupEvents(w.groups()[0]!.id);
    expect(events.map((e) => [e.kind, e.label])).toEqual([['write', 'Created new.txt']]);
  });
  it('records a command once the user approves it', async () => {
    const w = await world(perms({}));
    await w.request('go', async (runId) => {
      const waiting = w.app.gate.authorize(runId, command('ls'));
      await vi.waitFor(() => expect(w.app.approvals.list()).toHaveLength(1));
      w.app.approvals.resolve(w.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
      await waiting;
    });
    expect(w.app.store.groupEvents(w.groups()[0]!.id).map((e) => e.kind)).toEqual(['command']);
  });
  it('tells writes, edits and deletes apart', async () => {
    const w = await world();
    await w.request('go', async (runId) => {
      for (const a of [file('write', 'a.txt'), file('write', 'b.txt'), file('write', 'a.txt', 'Edit'), command('rm -f b.txt'), file('read', 'a.txt'), command('npm test')]) {
        await w.app.gate.authorize(runId, a);
      }
    });
    expect(w.app.store.groupEvents(w.groups()[0]!.id).map((e) => e.kind)).toEqual(['update', 'write', 'update', 'delete', 'read', 'command']);
  });
  it('records git commits and calls to other agents', async () => {
    const w = await world(perms({ ...granted.modes, ask_agent: 'allow', assign_task: 'allow' }));
    const other = await w.app.addAgent(w.project.id, w.t.id, 'Other');
    await w.request('go', async (runId) => {
      await w.app.gate.authorize(runId, { kind: 'capability', capability: 'git_commit', summary: 'git commit: Add x', reason: '' });
      w.app.calls.assign(runId, 'Other', 'build it', 'because');
    });
    await w.app.settled();
    expect(w.app.store.groupEvents(w.groups()[0]!.id).map((e) => [e.kind, e.label])).toEqual([
      ['commit', 'Committed: Add x'], ['task', 'Gave Other a task: build it'],
    ]);
    const graph = w.app.activity.projectGraph(w.project.id);
    const task = graph.edges.find((e) => e.kind === 'task')!;
    expect(task).toBeTruthy();
    const otherGroup = graph.nodes.find((n) => n.id === task.to)!;
    expect(otherGroup).toMatchObject({ kind: 'group', agentId: other.id });
  });
  it('does not record a refused call', async () => {
    const w = await world(perms({ ...granted.modes, ask_agent: 'allow' }));
    await w.request('go', async (runId) => {
      expect(() => w.app.calls.assign(runId, 'Nobody', 'x', 'y')).toThrow();
    });
    expect(w.app.store.groupEvents(w.groups()[0]!.id)).toEqual([]);
  });
});

describe('groups and summaries', () => {
  it('summarises from the actions, with no model', () => {
    const ev = (kind: any, target: string | null = null) => ({ kind, target });
    expect(summarize([ev('update', 'a'), ev('update', 'b'), ev('write', 'c'), ev('command'), ev('command'), ev('commit')]))
      .toBe('Created 1 file, edited 2 files, ran 2 commands, committed');
    expect(summarize([ev('read', 'a'), ev('read', 'a')])).toBe('Read 1 file');
    expect(summarize([])).toBe('No actions');
  });
  it('starts a group for each request and nests actions under it', async () => {
    const w = await world();
    await w.request('Fix the login bug please', async (runId) => { await w.app.gate.authorize(runId, file('write', 'one.txt')); });
    await w.request('Now run the tests', async (runId) => { await w.app.gate.authorize(runId, command('npm test')); });
    const g = w.app.activity.agentGraph(w.agent.id);
    const groups = g.nodes.filter((n) => n.kind === 'group');
    expect(groups.map((n) => n.label)).toEqual(['Fix the login bug please — Created 1 file', 'Now run the tests — Ran 1 command']);
    expect(groups.every((n) => n.checkpointId && !n.running)).toBe(true);
    const events = g.nodes.filter((n) => n.kind === 'event');
    expect(events).toHaveLength(2);
    expect(g.edges.filter((e) => e.kind === 'request')).toHaveLength(2); // user -> each group
    expect(g.edges.filter((e) => e.kind === 'request').every((e) => e.from === 'user')).toBe(true);
    expect(g.edges.filter((e) => e.kind === 'contains' && e.from === `group:${groups[0]!.groupId}`)).toHaveLength(1);
    expect(g.edges.some((e) => e.kind === 'next' && e.from === groups[0]!.id && e.to === groups[1]!.id)).toBe(true);
    expect(w.app.activity.projectGraph(w.project.id).nodes.some((n) => n.kind === 'agent' && n.label === 'Worker')).toBe(true);
  });
  it('shows a running group as running, and tells the window when it changes', async () => {
    const w = await world();
    const seen: string[] = [];
    w.app.on('graph', (p, a) => seen.push(`${p}:${a}`));
    await w.request('go', async (runId) => {
      await w.app.gate.authorize(runId, file('read', 'a.txt'));
      const g = w.app.activity.agentGraph(w.agent.id);
      expect(g.nodes.find((n) => n.kind === 'group')).toMatchObject({ running: true });
      expect(g.nodes.find((n) => n.kind === 'group')!.checkpointId).toBeUndefined();
    });
    expect(seen).toContain(`${w.project.id}:${w.agent.id}`);
  });
});

describe('checkpoints', () => {
  it('snapshots the worktree under refs/friendship, away from the branch and main', async () => {
    const w = await world();
    const head = w.git('rev-parse', `refs/heads/${w.agent.branch}`);
    const main = w.git('rev-parse', 'refs/heads/main');
    await w.request('edit', () => { w.write('a.txt', 'changed\n'); w.write('sub/new.txt', 'fresh\n'); });
    const cp = w.cps()[0]!;
    expect(cp.ref).toBe(checkpointRef(w.agent.id, 1));
    expect(cp.ref.startsWith('refs/friendship/checkpoints/')).toBe(true);
    expect(w.git('rev-parse', cp.ref)).toBe(cp.commitSha);
    // untracked and modified files are in it
    expect(w.git('show', `${cp.ref}:sub/new.txt`)).toBe('fresh');
    expect(w.git('show', `${cp.ref}:a.txt`)).toBe('changed');
    // the real branch, main and the real index did not move
    expect(w.git('rev-parse', `refs/heads/${w.agent.branch}`)).toBe(head);
    expect(w.git('rev-parse', 'refs/heads/main')).toBe(main);
    expect(cp.branchHead).toBe(head);
    expect(w.git('status', '--porcelain')).toContain('?? sub/');
    expect(w.git('for-each-ref', '--format=%(refname)', 'refs/heads/')).not.toContain('friendship');
    expect(w.git('log', '--format=%s', `refs/heads/${w.agent.branch}`)).not.toContain('Checkpoint');
    // the conversation position and session are recorded
    expect(cp.sessionRef).toBe('session-1');
    expect(cp.eventSeq).toBeGreaterThan(0);
  });
  it('never reaches main when the agent merges', async () => {
    const w = await world();
    await w.request('edit', () => w.write('x.txt', 'x\n'));
    const cp = w.cps()[0]!;
    await w.app.commitAsUser(w.agent.id, 'real work');
    await w.app.mergeAsUser(w.agent.id);
    expect(w.git('log', '--format=%s', 'refs/heads/main').split('\n').sort()).toEqual([`Merge branch '${w.agent.branch}' into main`, 'init', 'real work'].sort());
    expect(() => sh(w.repo, 'merge-base', '--is-ancestor', cp.commitSha, 'refs/heads/main')).toThrow();
    expect(sh(w.repo, 'branch', '--contains', cp.commitSha).trim()).toBe('');
  });
  it('does not run hooks or read the user git settings', async () => {
    const w = await world();
    const marker = path.join(w.dir, 'hook-ran');
    const hooks = path.join(w.repo, '.git', 'hooks');
    fs.writeFileSync(path.join(hooks, 'reference-transaction'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(hooks, 'post-commit'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    await w.request('edit', () => w.write('x.txt', 'x\n'));
    expect(w.cps()[0]).toBeTruthy();
    expect(fs.existsSync(marker)).toBe(false);
  });
  it('refuses a worktree holding a nested repository, and the run still ends', async () => {
    const w = await world();
    const run = await w.request('edit', () => { fs.mkdirSync(path.join(w.wt, 'vendor/.git'), { recursive: true }); });
    expect(run.status).toBe('succeeded');
    expect(w.cps()[0]).toBeUndefined();
    expect(w.groups()[0]!.closedAt).not.toBeNull();
    expect(w.app.store.listAudit(run.id).some((a) => a.action === 'save checkpoint' && /nested git repository/.test(a.detail))).toBe(true);
  });
  it('closes groups a crash left open, and keeps the last checkpoint', async () => {
    const w = await world();
    await w.request('first', () => w.write('x.txt', 'x\n'));
    const cp = w.cps()[0]!;
    w.app.startRun(w.agent.id, 'second');
    const { Store } = await import('../src/core/store');
    new Store(w.app.store.db).recover();
    w.app.activity.recover();
    expect(w.groups()[1]!.summary).toMatch(/app closed/);
    expect(w.app.lastCheckpoint(w.agent.id)?.id).toBe(cp.id);
  });
});

describe('restoring', () => {
  /** Two requests, with real work after the first checkpoint. */
  async function twoSteps() {
    const w = await world();
    const first = await w.request('Step one', async (runId) => {
      w.write('a.txt', 'v1\n'); w.write('keep.txt', 'keep\n'); w.write('dir/deep.txt', 'deep\n');
      await w.app.gate.authorize(runId, file('write', 'a.txt'));
    });
    await w.app.commitAsUser(w.agent.id, 'step one work');
    const headAtCheckpoint = w.git('rev-parse', `refs/heads/${w.agent.branch}`);
    // The checkpoint was taken before the commit, so branch head at checkpoint is the original one.
    const second = await w.request('Step two', async (runId) => {
      w.write('a.txt', 'v2\n'); w.write('later.txt', 'later\n'); fs.rmSync(path.join(w.wt, 'keep.txt')); fs.rmSync(path.join(w.wt, 'dir'), { recursive: true });
      await w.app.gate.authorize(runId, file('write', 'later.txt'));
    }, first.id);
    await w.app.commitAsUser(w.agent.id, 'step two work');
    return { w, first, second, headAtCheckpoint };
  }

  it('puts files back, resets the branch, hides later work and keeps it recoverable', async () => {
    const { w, first } = await twoSteps();
    const cp = w.cps()[0]!;
    const preview = await w.app.previewRestore(w.agent.id, cp.id);
    expect(preview).toMatchObject({ groupsLost: 1, commitsLost: 2, handedTasks: 0, callsInFlight: 0, agentRunning: false });
    expect(preview.filesChanged).toBe(4); // a.txt, keep.txt, dir/deep.txt, later.txt
    expect(preview.description).toContain('Step one');
    const discardedTip = w.git('rev-parse', `refs/heads/${w.agent.branch}`);

    await w.app.restoreCheckpoint(w.agent.id, cp.id, { confirm: true });

    expect(fs.readFileSync(path.join(w.wt, 'a.txt'), 'utf8')).toBe('v1\n');
    expect(fs.readFileSync(path.join(w.wt, 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(fs.readFileSync(path.join(w.wt, 'dir/deep.txt'), 'utf8')).toBe('deep\n');
    expect(fs.existsSync(path.join(w.wt, 'later.txt'))).toBe(false);
    // branch is back where it was at the checkpoint; the files show as uncommitted work
    expect(w.git('rev-parse', `refs/heads/${w.agent.branch}`)).toBe(cp.branchHead);
    expect(w.git('status', '--porcelain')).toContain('a.txt');
    // nothing is truly lost
    const backups = w.git('for-each-ref', '--format=%(objectname)', `refs/friendship/discarded/${w.agent.id}/`).split('\n');
    expect(backups).toHaveLength(1);
    expect(w.git('rev-list', backups[0]!)).toContain(discardedTip);
    // the graph hides it, the database keeps it
    const graph = w.app.activity.agentGraph(w.agent.id);
    expect(graph.nodes.filter((n) => n.kind === 'group').map((n) => n.label)).toEqual(['Step one — Updated 1 file'.replace('Updated', 'Edited')]);
    expect(graph.nodes.some((n) => n.label.includes('later.txt'))).toBe(false);
    expect(w.groups().map((g) => g.discarded)).toEqual([false, true]);
    expect(w.app.store.getCheckpoint(w.cps()[1]!.id)!.discarded).toBe(true);
    expect(w.app.lastCheckpoint(w.agent.id)!.id).toBe(cp.id);
    // audited
    expect(w.app.store.db.prepare(`SELECT detail FROM audit_log WHERE action LIKE 'restore checkpoint%'`).all()).toHaveLength(1);
    // it cannot go to a discarded checkpoint
    await expect(w.app.restoreCheckpoint(w.agent.id, w.cps()[1]!.id, { confirm: true })).rejects.toThrow(/rewound away/);
    void first;
  });
  it('tells the agent it was rewound and starts a fresh session', async () => {
    const { w, first } = await twoSteps();
    await w.app.restoreCheckpoint(w.agent.id, w.cps()[0]!.id, { confirm: true });
    w.seen.length = 0;
    await w.request('Carry on', () => {}, first.id); // asks to resume, but the old session remembers what was undone
    expect(w.seen[0]!.sessionId).toBeUndefined();
    expect(w.seen[0]!.input).toContain('rewound you to an earlier checkpoint');
    const notice = w.seen[0]!.input.split('<notice_from_the_app>')[1]!.split('</notice_from_the_app>')[0]!;
    expect(notice).toContain('Step one');
    expect(notice).not.toContain('Step two');
    await w.request('And again', () => {});
    expect(w.seen[1]!.input).not.toContain('rewound');
  });
  it('is refused without confirmation', async () => {
    const { w } = await twoSteps();
    const id = w.cps()[0]!.id;
    await expect(w.app.restoreCheckpoint(w.agent.id, id, { confirm: false })).rejects.toThrow(/confirm/);
    await expect(w.app.restoreCheckpoint(w.agent.id, id, { confirm: undefined })).rejects.toThrow(/confirm/);
    expect(fs.readFileSync(path.join(w.wt, 'a.txt'), 'utf8')).toBe('v2\n');
    // and the window's call needs a literal true
    const h = createHandlers(w.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
    for (const bad of [{ confirm: false }, { confirm: 'true' }, {}, { confirm: 1 }]) {
      const r = await dispatch(h, 'restoreCheckpoint', [{ agentId: w.agent.id, checkpointId: id, ...bad }]);
      expect(r.ok).toBe(false);
    }
    expect((await dispatch(h, 'restoreCheckpoint', [{ agentId: w.agent.id, checkpointId: id, confirm: true, extra: 1 }])).ok).toBe(false);
    expect(fs.readFileSync(path.join(w.wt, 'a.txt'), 'utf8')).toBe('v2\n');
    expect((await dispatch(h, 'restoreCheckpoint', [{ agentId: w.agent.id, checkpointId: id, confirm: true }])).ok).toBe(true);
    expect(fs.readFileSync(path.join(w.wt, 'a.txt'), 'utf8')).toBe('v1\n');
    expect((await dispatch(h, 'getAgentGraph', [w.agent.id])).ok).toBe(true);
    expect((await dispatch(h, 'previewRestore', [7, 'x'])).ok).toBe(false);
  });
  it('is refused while the agent runs, unless asked to stop it first', async () => {
    const { w } = await twoSteps();
    const id = w.cps()[0]!.id;
    const go = w.block();
    const { finished } = w.app.startRun(w.agent.id, 'busy');
    expect((await w.app.previewRestore(w.agent.id, id)).agentRunning).toBe(true);
    await expect(w.app.restoreCheckpoint(w.agent.id, id, { confirm: true })).rejects.toThrow(/Stop it first/);
    expect(fs.readFileSync(path.join(w.wt, 'a.txt'), 'utf8')).toBe('v2\n');
    await w.app.restoreCheckpoint(w.agent.id, id, { confirm: true, stopFirst: true });
    go();
    await finished;
    expect(fs.readFileSync(path.join(w.wt, 'a.txt'), 'utf8')).toBe('v1\n');
    expect(w.app.store.getInstance(w.agent.id).status).toBe('idle');
    // the stopped run's group is later than the checkpoint, so it is hidden too
    expect(w.groups().filter((g) => !g.discarded)).toHaveLength(1);
  });
  it('takes no new work while it is being restored', async () => {
    const { w } = await twoSteps();
    const id = w.cps()[0]!.id;
    const restoring = w.app.restoreCheckpoint(w.agent.id, id, { confirm: true });
    expect(() => w.app.startRun(w.agent.id, 'now')).toThrow(/being restored/);
    await restoring;
    expect(() => w.app.startRun(w.agent.id, 'now')).not.toThrow();
  });
  it('is refused for another agent, or another project', async () => {
    const w = await world();
    await w.request('mine', () => w.write('x.txt', 'x\n'));
    const mine = w.cps()[0]!;
    // a second project with its own agent and checkpoint
    const repo2 = path.join(w.dir, 'repo2');
    fs.mkdirSync(repo2);
    sh(repo2, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo2, 'f.txt'), 'f\n');
    sh(repo2, 'add', '-A');
    sh(repo2, 'commit', '-qm', 'init');
    const project2 = await w.app.createProject('Other', repo2, 'main');
    const stranger = await w.app.addAgent(project2.id, w.t.id, 'Stranger');
    await w.app.startRun(stranger.id, 'theirs').finished;
    const theirs = w.app.lastCheckpoint(stranger.id)!;
    expect(theirs).toBeTruthy();
    for (const [agent, cp] of [[w.agent.id, theirs.id], [stranger.id, mine.id]] as const) {
      await expect(w.app.previewRestore(agent, cp)).rejects.toThrow(/does not belong/);
      await expect(w.app.restoreCheckpoint(agent, cp, { confirm: true })).rejects.toThrow(/does not belong/);
    }
    await expect(w.app.restoreCheckpoint(w.agent.id, 'nonsense', { confirm: true })).rejects.toThrow();
    expect(fs.readFileSync(path.join(w.wt, 'x.txt'), 'utf8')).toBe('x\n');
  });
  it('refuses a ref that no longer holds the snapshot', async () => {
    const { w } = await twoSteps();
    const [cp, later] = w.cps();
    sh(w.wt, 'update-ref', cp!.ref, later!.commitSha);
    await expect(w.app.restoreCheckpoint(w.agent.id, cp!.id, { confirm: true })).rejects.toThrow(/no longer in the repository/);
  });
  it('writes nothing outside the worktree, even if a link is planted', async () => {
    const w = await world();
    await w.request('one', () => w.write('dir/file.txt', 'ok\n'));
    const cp = w.cps()[0]!;
    // after the checkpoint dir/ becomes a link to somewhere else
    const outside = path.join(w.dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'file.txt'), 'precious\n');
    fs.rmSync(path.join(w.wt, 'dir'), { recursive: true });
    fs.symlinkSync(outside, path.join(w.wt, 'dir'));
    await expect(w.app.restoreCheckpoint(w.agent.id, cp.id, { confirm: true })).rejects.toThrow(/outside your worktree/);
    expect(fs.readFileSync(path.join(outside, 'file.txt'), 'utf8')).toBe('precious\n');
    expect(w.groups().filter((g) => !g.discarded)).toHaveLength(1);
  });
  it('cancels calls waiting on the agent, and tells the other agent; tasks it gave out carry on', async () => {
    const w = await world(perms({ ...granted.modes, ask_agent: 'allow', assign_task: 'allow' }));
    const other = await w.app.addAgent(w.project.id, w.t.id, 'Other');
    const releaseOther = w.holdOther();
    await w.request('first', () => w.write('x.txt', 'x\n'));
    const cp = w.cps()[0]!;
    // Other asks the (idle) agent something while it is paused by approval? Simplest: queue a call to a busy agent.
    const waitingCall = w.app.store.createCall({ projectId: w.project.id, callerId: other.id, calleeId: w.agent.id, kind: 'ask', message: 'hello', reason: 'r', depth: 1, parentCallId: null, callerRunId: null });
    w.app.store.updateCall(waitingCall.id, { status: 'queued' });
    await w.request('second', async (runId) => { w.app.calls.assign(runId, 'Other', 'do a thing', 'r'); });
    await w.app.settled();
    expect((await w.app.previewRestore(w.agent.id, cp.id))).toMatchObject({ handedTasks: 1, callsInFlight: 1 });
    await w.app.restoreCheckpoint(w.agent.id, cp.id, { confirm: true });
    expect(w.app.store.getCall(waitingCall.id)).toMatchObject({ status: 'failed' });
    expect(w.app.store.getCall(waitingCall.id)!.error).toContain('rewound');
    // the other agent hears of it in its next message
    w.app.store.takeNotices(w.agent.id);
    expect(w.app.store.takeNotices(other.id).join()).toContain('cancelled');
    // the task it handed out is untouched, and the graph marks it as coming from discarded history
    const task = w.app.store.listCalls(w.project.id).find((c) => c.kind === 'task')!;
    expect(task.status).not.toBe('failed');
    const edge = w.app.activity.projectGraph(w.project.id).edges.find((e) => e.kind === 'task');
    expect(edge).toMatchObject({ fromDiscarded: true });
    releaseOther();
  });
});

describe('agents cannot reach checkpoints', () => {
  it('offers no tool that touches checkpoints, restores or the graph', async () => {
    let tools: string[] = [];
    let attempt = '';
    const s = await setup({
      permissions: perms({ read_files: 'allow', write_files: 'allow', run_commands: 'allow', git_commit: 'allow', merge: 'allow', ask_agent: 'allow', assign_task: 'allow', remember: 'allow' }),
      loop: async (c: RuntimeContext) => {
        const client = new Client({ name: 'test', version: '1' });
        await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('src/core/mcp/bridge.mjs'), c.mcpSocket] }));
        try {
          tools = (await client.listTools()).tools.map((t) => t.name);
          const r: any = await client.callTool({ name: 'restore_checkpoint', arguments: { checkpoint: 'x', confirm: true } }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
          attempt = `${r.isError}`;
        } finally { await client.close(); }
        return 'ok';
      },
    });
    await s.app.startRun(s.agent.id, 'go').finished;
    expect(tools.length).toBeGreaterThan(5);
    expect(tools.filter((n) => /checkpoint|restore|rewind|graph|snapshot/i.test(n))).toEqual([]);
    expect(attempt).toBe('true');
  });
  it('keeps checkpoint refs out of the agent\'s sandbox-writable git data', async () => {
    // The sandbox mounts the worktree and, only if allowed, the repo's .git read-only (see sandbox tests); here we check the refs live in the shared repo, not the worktree.
    const w = await world();
    await w.request('x', () => w.write('x.txt', 'x\n'));
    expect(fs.existsSync(path.join(w.wt, '.git')) && fs.statSync(path.join(w.wt, '.git')).isFile()).toBe(true);
    expect(sh(w.repo, 'for-each-ref', 'refs/friendship/').trim()).toContain(`refs/friendship/checkpoints/${w.agent.id}/1`);
  });
});
