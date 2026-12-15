import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { access, commandAccess, effectivePermissions, parsePermissions } from '../src/core/permissions/capabilities';
import { commandAllowed, commandMatches, programsToAllow } from '../src/core/permissions/commands';
import { checkPath, projectFolder } from '../src/core/permissions/paths';
import type { Action } from '../src/core/permissions/gate';
import { claudeToolActions } from '../src/core/mcp/server';
import { CAPABILITIES, type ApprovalDecision } from '../src/shared/types';
import { editAgent, perms, setup, tempDir } from './helpers';

const write = (p: string): Action => ({ kind: 'file', op: 'write', path: p, tool: 'Write' });
const command = (c: string, network = false): Action => ({ kind: 'command', command: c, network, reason: 'because' });
const commit: Action = { kind: 'capability', capability: 'git_commit', summary: 'git commit: x', reason: 'done' };

describe('grants', () => {
  it('grants nothing by default', () => {
    for (const c of CAPABILITIES) expect(access(perms(), c)).toBe('ask');
    expect(commandAccess(perms(), 'ls')).toBe('ask');
  });
  it('does not resolve odd names through the prototype', () => {
    expect(access(perms(), 'constructor' as never)).toBe('ask');
  });
  it('rejects unknown capabilities', () => {
    expect(() => parsePermissions({ modes: { writ_files: 'allow' }, commands: [] })).toThrow();
  });
  it('lets an instance add to and take away from its template', () => {
    const p = effectivePermissions(perms({ read_files: 'allow', network: 'allow' }, ['ls']), perms({ network: 'deny', merge: 'allow' }, ['pwd']));
    expect(p).toEqual(perms({ read_files: 'allow', network: 'deny', merge: 'allow' }, ['ls', 'pwd']));
  });
  it('lets a run_commands deny beat the allowlist', () => {
    expect(commandAccess(perms({ run_commands: 'deny' }, ['ls']), 'ls')).toBe('deny');
  });
});

describe('command allowlist', () => {
  it.each([
    ['npm test', 'npm test', true], ['npm test', 'npm test -- x', false], ['npm test *', 'npm test', true],
    ['npm test *', 'npm test a/b.ts --run', true], ['npm test *', 'npm testing', false], ['ls && pwd', 'ls && pwd', true],
  ])('%s / %s -> %s', (entry, cmd, ok) => expect(commandMatches(entry, cmd)).toBe(ok));
  it.each(['; rm x', '&& rm x', '| sh', '$(rm x)', '"$(rm x)"', '`rm x`', '\nrm x', '& rm x', '<(rm x)', '| xargs rm', '; timeout 5 rm x', '; X=1 rm x', '; $X', '; if true; then rm x; fi', '<<E\n$(rm x)\nE', '"unclosed'])(
    'allowing one program does not allow another: %j', (extra) => expect(commandMatches('npm test *', `npm test ${extra}`)).toBe(false));
});

describe('allowing a program', () => {
  it.each([
    ['ls -la "my dir" > out.txt 2>&1'], ['cd src && ls *.ts'], ['ls; ls | grep "a|b" | head -5'], ['for f in a b; do grep x "$f"; done'],
    ['X=1 timeout 5 ls'], ['if ls; then echo yes; fi'], ['ls $(grep -l x .)'], ["head <<'E'\n$(rm x)\nE"], ['ls # rm x'],
  ])('covers %j', (c) => expect(commandAllowed(['ls *', 'grep *', 'head *'], c)).toBe(true));
  it.each([['ls; curl x'], ['ls | python3'], ['bash -c ls'], ['ls && "$X"'], ['']])('does not cover %j', (c) => expect(commandAllowed(['ls *', 'grep *'], c)).toBe(false));
  it('names what is not allowed yet', () => {
    expect(programsToAllow(['ls *'], 'cd a && ls | sed s/a/b/ | head; sed x')).toEqual(['sed', 'head']);
    expect(programsToAllow([], '$X y')).toBeNull();
  });
});

describe('worktree confinement', () => {
  function tree() {
    const dir = tempDir();
    const wt = path.join(dir, 'wt');
    fs.mkdirSync(path.join(wt, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'wt-evil'));
    fs.writeFileSync(path.join(dir, 'secret'), '');
    fs.symlinkSync(path.join(dir, 'secret'), path.join(wt, 'link'));
    fs.symlinkSync(dir, path.join(wt, 'up'));
    fs.symlinkSync(path.join(dir, 'missing'), path.join(wt, 'dangling'));
    return { dir, wt };
  }
  it.each(['a.txt', 'sub/new/deep.txt', './sub/../a.txt', '..hidden'])('allows %s', (p) => {
    expect(checkPath(tree().wt, p, 'write').ok).toBe(true);
  });
  it.each(['../secret', '/etc/passwd', 'link', 'up/secret', 'up/new/file', 'dangling', 'dangling/x', '../wt-evil/x', '.git', '.git/config', 'sub/../.git', 'a\0b'])(
    'blocks writing %j', (p) => expect(checkPath(tree().wt, p, 'write').ok).toBe(false));
  it('allows absolute paths inside the worktree', () => {
    const { wt } = tree();
    expect(checkPath(wt, path.join(wt, 'a.txt'), 'write').ok).toBe(true);
  });
});

describe('the project folder', () => {
  it('can be read when shared, but never written, and its git data and links out stay hidden', async () => {
    const { repo, agent, dir } = await setup();
    fs.writeFileSync(path.join(dir, 'secret'), '');
    fs.symlinkSync(path.join(dir, 'secret'), path.join(repo, 'link'));
    const check = (p: string, op: 'read' | 'write' = 'read') => checkPath(agent.worktreePath, p, op, repo);
    expect(check(path.join(repo, 'a.txt'))).toMatchObject({ ok: true, shared: true });
    expect(check('a.txt')).toMatchObject({ ok: true, shared: false });
    for (const p of ['link', '.git/config', '../secret']) expect(check(path.join(repo, p)).ok).toBe(false);
    expect(check(path.join(repo, 'a.txt'), 'write').ok).toBe(false);
    expect(checkPath(agent.worktreePath, path.join(repo, 'a.txt'), 'read').ok).toBe(false);
  });
  it('is never the home folder, a login, or one holding the worktree', async () => {
    const { repo, agent, dir } = await setup();
    expect(projectFolder(repo, agent.worktreePath)).toBe(repo);
    for (const p of [os.homedir(), '/', dir, path.join(os.homedir(), '.claude'), path.join(os.homedir(), '.ssh/x')]) expect(projectFolder(p, agent.worktreePath)).toBeNull();
  });
  it('asks, can be allowed, and can be turned off', async () => {
    const { app, agent, repo } = await setup({ permissions: perms({ read_files: 'allow' }) });
    const { run } = app.startRun(agent.id, 'x');
    const read = () => app.gate.authorize(run.id, { kind: 'file', op: 'read', path: path.join(repo, 'a.txt'), tool: 'Read' });
    const first = read();
    expect(app.approvals.list()).toMatchObject([{ payload: { missing: ['read_project'] } }]);
    app.approvals.resolve(app.approvals.list()[0]!.id, { approved: true, scope: 'always' });
    expect(await first).toEqual({ ok: true });
    expect(await read()).toEqual({ ok: true });
    app.setOverrides(agent.id, perms({ read_project: 'deny' }));
    expect(await read()).toMatchObject({ ok: false, message: expect.stringContaining('turned off') });
  });
});

describe('claude tool mapping', () => {
  it('refuses tools it does not know', () => {
    expect(claudeToolActions('Bash', { command: 'ls' })).toBeNull();
    expect(claudeToolActions('WebFetch', {})).toBeNull();
  });
  it('checks where a glob pattern really starts', () => {
    expect(claudeToolActions('Glob', { pattern: '/etc/*' })).toMatchObject([{ path: '/etc' }]);
    expect(claudeToolActions('Glob', { pattern: '../x/*' })).toMatchObject([{ path: '../x' }]);
    expect(claudeToolActions('Glob', { pattern: '*/../../x' })).toBeNull();
    expect(claudeToolActions('Glob', { pattern: '**/*.ts' })).toMatchObject([{ path: '.' }]);
  });
});

describe('gate', () => {
  async function running(permissions = perms()) {
    const s = await setup({ permissions });
    const { run } = s.app.startRun(s.agent.id, 'go');
    const ask = (a: Action) => s.app.gate.authorize(run.id, a);
    const answer = (d: ApprovalDecision) => {
      const [r] = s.app.approvals.list();
      s.app.approvals.resolve(r!.id, d);
    };
    const pending = () => s.app.approvals.list();
    const status = () => s.app.store.getInstance(s.agent.id).status;
    const outcomes = () => s.app.store.listAudit(run.id).map((e) => e.outcome);
    return { ...s, run, ask, answer, pending, status, outcomes };
  }

  it('allows what is granted without asking', async () => {
    const r = await running(perms({ write_files: 'allow' }, ['npm test']));
    expect(await r.ask(write('a.txt'))).toEqual({ ok: true });
    expect(await r.ask(command('npm test'))).toEqual({ ok: true });
    expect(r.pending()).toHaveLength(0);
    expect(r.outcomes()).toEqual(['allowed', 'allowed']);
  });

  it('pauses on a missing permission until the user approves', async () => {
    const r = await running();
    const verdict = r.ask(commit);
    expect(r.status()).toBe('waiting-for-approval');
    expect(r.pending()).toMatchObject([{ kind: 'permission', reason: 'done', payload: { missing: ['git_commit'] } }]);
    r.answer({ approved: true, scope: 'once' });
    expect(await verdict).toEqual({ ok: true });
    expect(r.status()).toBe('running');
    expect(r.outcomes()).toEqual(['approved']);
  });

  it('approving once does not grant it for next time', async () => {
    const r = await running();
    const first = r.ask(commit);
    r.answer({ approved: true, scope: 'once' });
    await first;
    void r.ask(commit);
    expect(r.pending()).toHaveLength(1);
  });

  it('approving always grants it, and releases identical waiting requests', async () => {
    const r = await running();
    const both = Promise.all([r.ask(write('a')), r.ask(write('b'))]);
    expect(r.pending()).toHaveLength(2);
    r.answer({ approved: true, scope: 'always' });
    expect(await both).toEqual([{ ok: true }, { ok: true }]);
    expect(await r.ask(write('c'))).toEqual({ ok: true });
  });

  it('approving a command always allows only that command', async () => {
    const r = await running();
    const v = r.ask(command('npm test'));
    r.answer({ approved: true, scope: 'always' });
    await v;
    expect(await r.ask(command('npm test'))).toEqual({ ok: true });
    void r.ask(command('rm -rf .'));
    expect(r.pending()).toHaveLength(1);
  });

  it('can add a command to the approved list while allowing it', async () => {
    const r = await running();
    const v = r.ask(command('npm test a.ts', true));
    expect(r.pending()[0]!.payload.missing).toEqual(['run_commands', 'network']);
    r.answer({ approved: true, scope: 'once', addCommand: 'npm test *' });
    expect(await v).toEqual({ ok: true });
    expect(r.app.store.getInstance(r.agent.id).templatePermissions).toEqual(perms({}, ['npm test *'])); // and not the network
    expect(await r.ask(command('npm test b.ts'))).toEqual({ ok: true });
    void r.ask(command('npm test b.ts', true));
    expect(r.pending()[0]!.payload.missing).toEqual(['network']);
  });
  it('adds nothing when the request was not for a command, and never turns an exact command into a wildcard', async () => {
    const r = await running();
    const a = r.ask(commit);
    r.answer({ approved: true, scope: 'once', addCommand: 'rm *' });
    await a;
    // Too odd to tell what it runs: only this exact line could be saved, and this one would read as a wildcard.
    const b = r.ask(command('$TOOL -rf *'));
    r.answer({ approved: true, scope: 'always' });
    await b;
    expect(r.app.store.getInstance(r.agent.id).templatePermissions.commands).toEqual([]);
  });

  it('always allowing a command allows every use of its programs, but not the network', async () => {
    const r = await running();
    const v = r.ask(command('ls -la | head', true));
    expect(r.pending()[0]!.payload.programs).toEqual(['ls', 'head']);
    r.answer({ approved: true, scope: 'always' });
    await v;
    expect(r.app.store.getInstance(r.agent.id).templatePermissions).toEqual({ modes: {}, commands: ['ls *', 'head *'] });
    expect(await r.ask(command('ls src | head -3'))).toEqual({ ok: true });
  });
  it('tells the agent why it was denied', async () => {
    const r = await running();
    const v = r.ask(commit);
    r.answer({ approved: false, message: 'Add tests first.' });
    expect(await v).toMatchObject({ ok: false, message: expect.stringContaining('Add tests first.') });
    expect(r.outcomes()).toEqual(['denied']);
  });

  it('asks for network separately from the command', async () => {
    const r = await running(perms({ run_commands: 'allow' }));
    expect(await r.ask(command('ls'))).toEqual({ ok: true });
    void r.ask(command('npm i', true));
    expect(r.pending()).toMatchObject([{ payload: { missing: ['network'] } }]);
  });

  it('blocks writing outside the worktree without asking, even when writing is granted', async () => {
    const r = await running(perms({ write_files: 'allow' }));
    expect(await r.ask(write('/etc/passwd'))).toMatchObject({ ok: false });
    expect(r.pending()).toHaveLength(0);
    expect(r.outcomes()).toEqual(['blocked']);
  });

  it('blocks a path that became a symlink while the user was deciding', async () => {
    const r = await running();
    const v = r.ask(write('x'));
    fs.symlinkSync('/etc/passwd', path.join(r.agent.worktreePath, 'x'));
    r.answer({ approved: true, scope: 'once' });
    expect(await v).toMatchObject({ ok: false });
  });

  it('blocks without asking when the user turned a capability off, mid-run included', async () => {
    const r = await running(perms({ git_commit: 'allow' }));
    expect(await r.ask(commit)).toEqual({ ok: true });
    r.app.setOverrides(r.agent.id, perms({ git_commit: 'deny' }));
    expect(await r.ask(commit)).toMatchObject({ ok: false });
    expect(r.pending()).toHaveLength(0);
  });

  it('reads the agent\'s saved permissions as they are now, not the version the run started with', async () => {
    const r = await running();
    editAgent(r.app, r.agent.id, { permissions: perms({ git_commit: 'allow' }) });
    expect(await r.ask(commit)).toEqual({ ok: true });
    expect(r.pending()).toHaveLength(0);
  });

  it('cancelling the run denies what it was waiting for', async () => {
    const r = await running();
    const aborter = new AbortController();
    const v = r.app.gate.authorize(r.run.id, commit, aborter.signal);
    aborter.abort();
    expect(await v).toMatchObject({ ok: false });
    await r.app.cancelRun(r.agent.id);
    expect(await r.ask(write('a.txt'))).toMatchObject({ ok: false });
    expect(r.app.store.listApprovals('pending')).toHaveLength(0);
  });
});
