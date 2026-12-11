import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import type { Action } from '../src/core/permissions/gate';
import { checkPath, checkReadGrant } from '../src/core/permissions/paths';
import { Store } from '../src/core/store';
import { commandSandboxArgs, hiddenInGrant, readGrantArgs, runCommand, runtimeSandboxArgs } from '../src/core/sandbox/bwrap';
import { createHandlers, dispatch } from '../src/main/handlers';
import { FakeRuntime, perms, setup, tempDir } from './helpers';

afterEach(() => vi.unstubAllEnvs());

/** A pretend home folder, with the places that hold logins. os.homedir() follows $HOME. */
function fakeHome() {
  const home = path.join(tempDir(), 'home');
  for (const d of ['.ssh', '.gnupg', '.config/chromium', '.mozilla/firefox', '.local/share/keyrings', '.password-store', 'work']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh/id_x'), 'PRIVATE');
  vi.stubEnv('HOME', home);
  return home;
}
const none = (dataDir: string) => ({ dataDir, others: [] as { path: string; owner: string }[] });
const file = (p: string, text = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const read = (p: string): Action => ({ kind: 'file', op: 'read', path: p, tool: 'Read' });
const write = (p: string): Action => ({ kind: 'file', op: 'write', path: p, tool: 'Write' });

describe('extra read access: what may be granted', () => {
  it('accepts an ordinary folder and file, as their real location', () => {
    const dir = tempDir();
    const folder = path.join(dir, 'docs');
    file(path.join(folder, 'a.md'));
    fs.symlinkSync(folder, path.join(dir, 'alias'));
    expect(checkReadGrant(path.join(dir, 'alias'), none(path.join(dir, 'data')))).toEqual({ ok: true, path: folder, kind: 'folder' });
    expect(checkReadGrant(path.join(folder, 'a.md'), none(path.join(dir, 'data')))).toEqual({ ok: true, path: path.join(folder, 'a.md'), kind: 'file' });
  });

  it('refuses the home folder, its parents, logins, browser profiles, keyrings and ~/.config', () => {
    const home = fakeHome();
    const o = none(path.join(tempDir(), 'data'));
    for (const p of [home, path.dirname(home), '/', path.join(home, '.ssh'), path.join(home, '.gnupg'), path.join(home, '.config'), path.join(home, '.config/chromium'),
      path.join(home, '.mozilla'), path.join(home, '.mozilla/firefox'), path.join(home, '.local/share/keyrings'), path.join(home, '.password-store')]) {
      expect(checkReadGrant(p, o), p).toMatchObject({ ok: false });
    }
    expect(checkReadGrant(path.join(home, 'work'), o)).toMatchObject({ ok: true });
  });

  it('refuses system secret locations, and anything holding them', () => {
    const o = none(path.join(tempDir(), 'data'));
    for (const p of ['/etc', '/etc/ssh', '/proc', '/sys', '/dev', '/usr', '/etc/shadow', '/etc/sudoers.d', '/root']) {
      if (fs.existsSync(p)) expect(checkReadGrant(p, o), p).toMatchObject({ ok: false });
    }
  });

  it('refuses a link that points at a login, wherever it sits', () => {
    const home = fakeHome();
    fs.symlinkSync(path.join(home, '.ssh'), path.join(home, 'work/innocent'));
    fs.symlinkSync(path.join(home, '.ssh/id_x'), path.join(home, 'work/notes.txt'));
    const o = none(path.join(tempDir(), 'data'));
    expect(checkReadGrant(path.join(home, 'work/innocent'), o)).toMatchObject({ ok: false });
    expect(checkReadGrant(path.join(home, 'work/notes.txt'), o)).toMatchObject({ ok: false });
  });

  it("refuses the app's data folder, and other agents' folders, and the agent's own", () => {
    const dir = tempDir();
    const data = path.join(dir, 'data');
    fs.mkdirSync(path.join(data, 'worktrees'), { recursive: true });
    const theirs = path.join(dir, 'theirs');
    fs.mkdirSync(path.join(theirs, 'sub'), { recursive: true });
    const o = { dataDir: data, others: [{ path: theirs, owner: 'another standalone agent (T)' }] };
    for (const p of [data, path.join(data, 'worktrees'), dir, theirs, path.join(theirs, 'sub')]) expect(checkReadGrant(p, o), p).toMatchObject({ ok: false });
    file(path.join(theirs, 'f.txt'));
    expect(checkReadGrant(path.join(theirs, 'f.txt'), o)).toMatchObject({ ok: false });
    expect(checkReadGrant(path.join(data, 'friendship.db'), o)).toMatchObject({ ok: false });
  });

  it('refuses secret-looking files, git data and files under refused folders', () => {
    const home = fakeHome();
    const dir = tempDir();
    const o = none(path.join(dir, 'data'));
    for (const name of ['.env', '.env.local', 'server.pem', 'api.key', 'id_rsa', 'id_ed25519.pub', '.npmrc', '.netrc', '.git-credentials']) {
      expect(checkReadGrant(file(path.join(dir, 'x', name)), o), name).toMatchObject({ ok: false });
    }
    expect(checkReadGrant(file(path.join(dir, 'r/.git/config')), o)).toMatchObject({ ok: false });
    expect(checkReadGrant(path.join(home, '.ssh/id_x'), o)).toMatchObject({ ok: false });
    expect(checkReadGrant(file(path.join(home, '.bash_history')), o)).toMatchObject({ ok: false });
    expect(checkReadGrant(file(path.join(dir, 'ok/readme.md')), o)).toMatchObject({ ok: true });
  });

  it('refuses a path that is missing, relative, or neither a folder nor a file', () => {
    const dir = tempDir();
    const o = none(path.join(dir, 'data'));
    expect(checkReadGrant(path.join(dir, 'nope'), o)).toMatchObject({ ok: false });
    expect(checkReadGrant('relative/path', o)).toMatchObject({ ok: false });
    expect(checkReadGrant('/dev/null', o)).toMatchObject({ ok: false });
    expect(checkReadGrant(`${dir}\0/x`, o)).toMatchObject({ ok: false });
  });
});

describe('extra read access: the file tools', () => {
  const setupTree = () => {
    const dir = tempDir();
    const work = path.join(dir, 'worktree');
    fs.mkdirSync(work);
    const folder = path.join(dir, 'granted');
    file(path.join(folder, 'a.txt'), 'A');
    file(path.join(folder, 'deep/b.txt'), 'B');
    file(path.join(folder, '.git/config'), 'G');
    file(path.join(folder, '.env'), 'SECRET');
    file(path.join(folder, 'deep/server.pem'), 'SECRET');
    const single = file(path.join(dir, 'single.txt'));
    file(path.join(dir, 'sibling.txt'));
    const outside = file(path.join(dir, 'outside/o.txt'));
    return { dir, work, folder, single, outside, extra: [{ path: folder, kind: 'folder' as const }, { path: single, kind: 'file' as const }] };
  };

  it('allows a read inside a granted folder or exactly a granted file, marked as extra', () => {
    const t = setupTree();
    expect(checkPath(t.work, path.join(t.folder, 'deep/b.txt'), 'read', null, t.extra)).toMatchObject({ ok: true, extra: true, shared: false });
    expect(checkPath(t.work, t.folder, 'read', null, t.extra)).toMatchObject({ ok: true, extra: true });
    expect(checkPath(t.work, t.single, 'read', null, t.extra)).toMatchObject({ ok: true, extra: true });
  });

  it('allows nothing without a grant, and nothing next to or outside one', () => {
    const t = setupTree();
    expect(checkPath(t.work, path.join(t.folder, 'a.txt'), 'read', null, [])).toMatchObject({ ok: false });
    expect(checkPath(t.work, path.join(t.dir, 'sibling.txt'), 'read', null, t.extra)).toMatchObject({ ok: false });
    expect(checkPath(t.work, t.outside, 'read', null, t.extra)).toMatchObject({ ok: false });
    expect(checkPath(t.work, t.dir, 'read', null, t.extra)).toMatchObject({ ok: false });
  });

  it('blocks ".." out of a grant, and a link out of it, and a link to a login', () => {
    const t = setupTree();
    const home = fakeHome();
    expect(checkPath(t.work, path.join(t.folder, '../outside/o.txt'), 'read', null, t.extra)).toMatchObject({ ok: false });
    expect(checkPath(t.work, path.join(t.folder, 'deep/../../sibling.txt'), 'read', null, t.extra)).toMatchObject({ ok: false });
    fs.symlinkSync(t.outside, path.join(t.folder, 'escape.txt'));
    fs.symlinkSync(path.join(home, '.ssh/id_x'), path.join(t.folder, 'key'));
    fs.symlinkSync(path.join(home, '.ssh'), path.join(t.folder, 'sshdir'));
    for (const p of ['escape.txt', 'key', 'sshdir', 'sshdir/id_x']) expect(checkPath(t.work, path.join(t.folder, p), 'read', null, t.extra), p).toMatchObject({ ok: false });
    // a link in the worktree, to a granted file, is fine: it is the granted file that is read
    fs.symlinkSync(t.single, path.join(t.work, 'to-single'));
    expect(checkPath(t.work, 'to-single', 'read', null, t.extra)).toMatchObject({ ok: true, extra: true });
  });

  it('hides git data and secret-looking names inside a granted folder', () => {
    const t = setupTree();
    for (const p of ['.git/config', '.git', '.env', 'deep/server.pem']) expect(checkPath(t.work, path.join(t.folder, p), 'read', null, t.extra), p).toMatchObject({ ok: false });
  });

  it('is read-only: no write, however it is asked', () => {
    const t = setupTree();
    for (const p of [path.join(t.folder, 'a.txt'), path.join(t.folder, 'new.txt'), t.single]) expect(checkPath(t.work, p, 'write', null, t.extra), p).toMatchObject({ ok: false });
  });
});

describe('extra read access: who may change the list', () => {
  const world = async () => {
    const s = await setup();
    const dir = path.join(s.dir, 'shared');
    return { ...s, shared: dir, folder: (n: string) => { const p = path.join(dir, n); fs.mkdirSync(p, { recursive: true }); return p; }, grants: s.app.readGrants };
  };

  it('starts empty for every agent', async () => {
    const w = await world();
    expect(w.grants.list(w.agent.id)).toEqual([]);
    expect(w.grants.active(w.agent.id)).toEqual([]);
  });

  it('lists what was added, per agent, and one agent cannot see or use another’s', async () => {
    const w = await world();
    const other = await w.app.addAgent(w.project.id, w.t.id, 'Other');
    const a = w.folder('a');
    w.grants.add(w.agent.id, a);
    expect(w.grants.list(w.agent.id)).toMatchObject([{ path: a, kind: 'folder', missing: false, refused: null, gitRepo: false }]);
    expect(w.grants.list(other.id)).toEqual([]);
    expect(w.grants.active(other.id)).toEqual([]);
  });

  it('rejects a duplicate, a path inside a granted folder, and one that contains a granted path', async () => {
    const w = await world();
    const a = w.folder('a');
    file(path.join(a, 'inner/f.txt'));
    w.grants.add(w.agent.id, a);
    expect(() => w.grants.add(w.agent.id, a)).toThrow(/already granted/);
    expect(() => w.grants.add(w.agent.id, path.join(a, 'inner'))).toThrow(/a parent is already granted/);
    expect(() => w.grants.add(w.agent.id, path.join(a, 'inner/f.txt'))).toThrow(/a parent is already granted/);
    const b = w.folder('b/c');
    w.grants.add(w.agent.id, b);
    expect(() => w.grants.add(w.agent.id, path.dirname(b))).toThrow(/contains/);
    // another agent may have the same path
    const other = await w.app.addAgent(w.project.id, w.t.id, 'Other');
    expect(() => w.grants.add(other.id, a)).not.toThrow();
  });

  it('stops at 20', async () => {
    const w = await world();
    for (let i = 0; i < 20; i++) w.grants.add(w.agent.id, w.folder(`f${i}`));
    expect(() => w.grants.add(w.agent.id, w.folder('one-more'))).toThrow(/at most 20/);
    expect(w.grants.list(w.agent.id)).toHaveLength(20);
  });

  it('shows a missing path as missing and does not mount it, without failing', async () => {
    const w = await world();
    const a = w.folder('gone');
    const f = file(path.join(w.shared, 'here.txt'));
    w.grants.add(w.agent.id, a);
    w.grants.add(w.agent.id, f);
    fs.rmSync(a, { recursive: true });
    expect(w.grants.list(w.agent.id).find((g) => g.path === a)).toMatchObject({ missing: true });
    expect(w.grants.active(w.agent.id)).toEqual([{ path: f, kind: 'file' }]);
    expect(readGrantArgs([{ path: a, kind: 'folder' }])).toEqual([]);
  });

  it('refuses a grant whose link was swapped for a login after it was added', async () => {
    const w = await world();
    const home = fakeHome();
    const real = w.folder('real');
    const link = path.join(w.shared, 'link');
    fs.symlinkSync(real, link);
    w.grants.add(w.agent.id, link); // stored as the real folder
    fs.rmSync(real, { recursive: true });
    fs.symlinkSync(path.join(home, '.ssh'), real);
    expect(w.grants.active(w.agent.id)).toEqual([]);
    expect(w.grants.list(w.agent.id)[0]!.refused).toMatch(/Refused/);
  });

  it('notes a granted git repository', async () => {
    const w = await world();
    const a = w.folder('repo');
    fs.mkdirSync(path.join(a, '.git'));
    w.grants.add(w.agent.id, a);
    expect(w.grants.list(w.agent.id)[0]!.gitRepo).toBe(true);
  });

  it('removal is exact, and removing something not there is an error', async () => {
    const w = await world();
    const a = w.folder('a');
    w.grants.add(w.agent.id, a);
    expect(() => w.grants.remove(w.agent.id, path.join(a, 'x'))).toThrow(/not in/);
    w.grants.remove(w.agent.id, a);
    expect(w.grants.list(w.agent.id)).toEqual([]);
  });
});

describe('extra read access: the permission gate', () => {
  async function running(modes: Parameters<typeof perms>[0] = {}) {
    const s = await setup({ permissions: perms({ read_files: 'allow', ...modes }) });
    const granted = path.join(s.dir, 'granted');
    file(path.join(granted, 'a.txt'), 'hello');
    file(path.join(granted, '.env'), 'SECRET');
    const elsewhere = file(path.join(s.dir, 'elsewhere/e.txt'));
    s.app.readGrants.add(s.agent.id, granted);
    const { run } = s.app.startRun(s.agent.id, 'go');
    const ask = (a: Action) => s.app.gate.authorize(run.id, a);
    const audit = () => s.app.store.listAudit(run.id);
    const pending = () => s.app.approvals.list();
    return { ...s, run, ask, audit, granted, elsewhere, pending, inGranted: path.join(granted, 'a.txt') };
  }

  it('with Allow: reads inside the grant, recorded as an ordinary read (not auto-allowed), and nothing else', async () => {
    const r = await running({ read_extra: 'allow' });
    expect(await r.ask(read(r.inGranted))).toEqual({ ok: true });
    expect(r.audit().at(-1)).toMatchObject({ outcome: 'allowed', action: `Read ${r.inGranted}` });
    expect(r.audit().at(-1)!.autoAllowed).toBeUndefined();
    expect((await r.ask(read(r.elsewhere))).ok).toBe(false);
    expect((await r.ask(read(path.join(r.granted, '.env')))).ok).toBe(false);
    expect((await r.ask(write(r.inGranted))).ok).toBe(false);
    expect((await r.ask(write(path.join(r.granted, 'new.txt')))).ok).toBe(false);
    expect(fs.readFileSync(r.inGranted, 'utf8')).toBe('hello');
    expect(r.pending()).toHaveLength(0);
  });

  it('a read through the grant shows on the graph, naming the path, not marked auto-allowed', async () => {
    const r = await running({ read_extra: 'allow' });
    await r.ask(read(r.inGranted));
    const graph = r.app.activity.agentGraph(r.agent.id);
    const node = graph.nodes.find((n) => n.eventKind === 'read' && n.label.includes(r.inGranted));
    expect(node).toBeTruthy();
    expect(node!.autoAllowed).toBeFalsy();
  });

  it('with Ask me (the default): asks the user, and "once" leaves no grant behind', async () => {
    const r = await running();
    const v = r.ask(read(r.inGranted));
    await vi.waitFor(() => expect(r.pending()).toHaveLength(1));
    expect(r.pending()[0]!.payload.missing).toEqual(['read_extra']);
    r.app.approvals.resolve(r.pending()[0]!.id, { approved: true, scope: 'once' });
    expect(await v).toEqual({ ok: true });
    expect(r.app.store.getInstance(r.agent.id).overrides.modes.read_extra).toBeUndefined();
  });

  it('with Never: blocked without asking', async () => {
    const r = await running({ read_extra: 'deny' });
    const v = await r.ask(read(r.inGranted));
    expect(v.ok).toBe(false);
    expect(r.pending()).toHaveLength(0);
  });

  it('a path nobody granted is blocked without asking, even when the permission says Allow', async () => {
    const r = await running({ read_extra: 'allow' });
    const v = await r.ask(read(r.elsewhere));
    expect(v.ok).toBe(false);
    expect(r.pending()).toHaveLength(0);
  });

  it('YOLO does not allow it: Ask me still asks, and the answer is not marked auto-allowed', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    const v = r.ask(read(r.inGranted));
    await vi.waitFor(() => expect(r.pending()).toHaveLength(1));
    expect(r.pending()[0]!.payload.missing).toEqual(['read_extra']);
    r.app.approvals.resolve(r.pending()[0]!.id, { approved: false });
    expect((await v).ok).toBe(false);
    expect(r.audit().some((e) => e.autoAllowed)).toBe(false);
  });

  it('YOLO turned on later does not release a waiting extra-read request', async () => {
    const r = await running();
    const v = r.ask(read(r.inGranted));
    await vi.waitFor(() => expect(r.pending()).toHaveLength(1));
    r.app.setYolo(r.project.id, true);
    expect(r.pending()).toHaveLength(1);
    r.app.approvals.resolve(r.pending()[0]!.id, { approved: false });
    await v;
  });

  it('YOLO does not reach outside the grant, or what is refused', async () => {
    const r = await running();
    r.app.setYolo(r.project.id, true);
    for (const p of [r.elsewhere, path.join(r.granted, '.env'), path.join(os.homedir(), '.ssh', 'id_rsa')]) expect((await r.ask(read(p))).ok, p).toBe(false);
    expect(r.pending()).toHaveLength(0);
    expect((await r.ask(write(r.inGranted))).ok).toBe(false);
  });

  it('YOLO with Allow or Never changes nothing either', async () => {
    const allow = await running({ read_extra: 'allow' });
    allow.app.setYolo(allow.project.id, true);
    expect(await allow.ask(read(allow.inGranted))).toEqual({ ok: true });
    expect(allow.audit().at(-1)!.autoAllowed).toBeUndefined();
    const never = await running({ read_extra: 'deny' });
    never.app.setYolo(never.project.id, true);
    expect((await never.ask(read(never.inGranted))).ok).toBe(false);
  });

  it('removing a path takes effect at once, in the middle of a run', async () => {
    const r = await running({ read_extra: 'allow' });
    expect(await r.ask(read(r.inGranted))).toEqual({ ok: true });
    r.app.removeReadGrant(r.agent.id, r.granted);
    expect((await r.ask(read(r.inGranted))).ok).toBe(false);
  });

  it('removing a path while a request waits blocks it even if the user then approves', async () => {
    const r = await running();
    const v = r.ask(read(r.inGranted));
    await vi.waitFor(() => expect(r.pending()).toHaveLength(1));
    r.app.removeReadGrant(r.agent.id, r.granted);
    r.app.approvals.resolve(r.pending()[0]!.id, { approved: true, scope: 'once' });
    expect((await v).ok).toBe(false);
  });

  it('another agent with the same permission but no path reads nothing there', async () => {
    const r = await running({ read_extra: 'allow' });
    const other = await r.app.addAgent(r.project.id, r.t.id, 'Other');
    const { run } = r.app.startRun(other.id, 'go');
    expect((await r.app.gate.authorize(run.id, read(r.inGranted))).ok).toBe(false);
  });

  it('with no grant at all, nothing changes: outside is blocked, the project folder still follows read_project', async () => {
    const s = await setup({ permissions: perms({ read_files: 'allow', read_extra: 'allow', read_project: 'allow' }) });
    const { run } = s.app.startRun(s.agent.id, 'go');
    expect((await s.app.gate.authorize(run.id, read(path.join(s.dir, 'x.txt')))).ok).toBe(false);
    expect(await s.app.gate.authorize(run.id, read(path.join(s.repo, 'a.txt')))).toEqual({ ok: true });
  });

  it('audits who added and removed a path', async () => {
    const r = await running();
    r.app.removeReadGrant(r.agent.id, r.granted);
    await r.app.addReadGrant(r.agent.id, async () => r.granted);
    r.app.removeReadGrant(r.agent.id, r.granted);
    const log = ((r.app.store as any).db.prepare('SELECT action FROM audit_log WHERE instance_id = ?').all(r.agent.id) as { action: string }[]).map((e) => e.action);
    expect(log).toContain(`extra read access added: ${r.granted}`);
    expect(log).toContain(`extra read access removed: ${r.granted}`);
  });
});

describe('extra read access: the sandbox', () => {
  it('mounts a folder and a file read-only at the same path, with git data and secrets hidden', () => {
    const dir = tempDir();
    const folder = path.join(dir, 'g');
    file(path.join(folder, 'a.txt'));
    file(path.join(folder, '.git/config'));
    file(path.join(folder, 'sub/.env'));
    file(path.join(folder, 'sub/ok.txt'));
    fs.mkdirSync(path.join(folder, 'sub/id_rsa.d'));
    fs.symlinkSync('/etc/passwd', path.join(folder, 'sub/link'));
    const single = file(path.join(dir, 'one.txt'));
    const args = readGrantArgs([{ path: folder, kind: 'folder' }, { path: single, kind: 'file' }]);
    expect(args.join(' ')).toContain(`--ro-bind ${folder} ${folder}`);
    expect(args.join(' ')).toContain(`--ro-bind ${single} ${single}`);
    expect(args.join(' ')).toContain(`--tmpfs ${path.join(folder, '.git')}`);
    expect(args.join(' ')).toContain(`--ro-bind /dev/null ${path.join(folder, 'sub/.env')}`);
    expect(args.join(' ')).toContain(`--tmpfs ${path.join(folder, 'sub/id_rsa.d')}`);
    expect(args).not.toContain(path.join(folder, 'a.txt'));
    expect(args.some((x) => x === '--bind')).toBe(false); // never writable
    expect(hiddenInGrant(folder).complete).toBe(true);
  });

  it('is in command and runtime sandboxes, after the base and before the worktree, and absent when nothing is granted', () => {
    const dir = tempDir();
    const g = path.join(dir, 'g');
    file(path.join(g, 'a.txt'));
    const wt = path.join(dir, 'wt');
    fs.mkdirSync(wt);
    const withIt = commandSandboxArgs({ worktree: wt, writable: true, network: false, readRoots: [{ path: g, kind: 'folder' }] }, 'true');
    const without = commandSandboxArgs({ worktree: wt, writable: true, network: false }, 'true');
    expect(withIt.indexOf(g)).toBeGreaterThan(withIt.indexOf('--tmpfs'));
    expect(withIt.indexOf(g)).toBeLessThan(withIt.indexOf(wt));
    expect(without).not.toContain(g);
    const rt = runtimeSandboxArgs({ worktree: wt, readRoots: [{ path: g, kind: 'folder' }], env: {}, roBinds: [], binds: [], files: [] }, ['x']);
    expect(rt.join(' ')).toContain(`--ro-bind ${g} ${g}`);
  });
});

const bwrapWorks = (() => {
  try { execFileSync('/usr/bin/bwrap', ['--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64', '--unshare-all', '/usr/bin/true'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

describe.skipIf(!bwrapWorks)('extra read access: a real sandbox', () => {
  it('reads what is granted, and cannot read git data, secrets or a link out, or write', async () => {
    const dir = tempDir();
    const home = fakeHome();
    const folder = path.join(dir, 'g');
    file(path.join(folder, 'a.txt'), 'granted-text');
    file(path.join(folder, '.git/config'), 'GIT-SECRET');
    file(path.join(folder, 'sub/.env'), 'ENV-SECRET');
    file(path.join(folder, 'sub/ok.txt'), 'fine');
    const outside = file(path.join(dir, 'outside.txt'), 'OUTSIDE-SECRET');
    fs.symlinkSync(outside, path.join(folder, 'escape'));
    fs.symlinkSync(path.join(home, '.ssh/id_x'), path.join(folder, 'ssh'));
    const single = file(path.join(dir, 'single.txt'), 'single-text');
    const wt = path.join(dir, 'wt');
    fs.mkdirSync(wt);
    const sandbox = { worktree: wt, writable: true, network: false, readRoots: [{ path: folder, kind: 'folder' as const }, { path: single, kind: 'file' as const }] };
    const run = (c: string) => runCommand(sandbox, c, { timeoutMs: 20_000 });

    expect((await run(`cat ${folder}/a.txt ${folder}/sub/ok.txt ${single}`)).output).toContain('granted-textfine');
    expect((await run(`cat ${single}`)).output).toContain('single-text');
    for (const c of [`cat ${folder}/.git/config`, `cat ${folder}/sub/.env`, `cat ${folder}/escape`, `cat ${folder}/ssh`, `cat ${outside}`, `cat ${home}/.ssh/id_x`]) {
      const r = await run(c);
      expect(r.output, c).not.toMatch(/GIT-SECRET|ENV-SECRET|OUTSIDE-SECRET|PRIVATE/);
    }
    expect((await run(`ls -A ${folder}/.git | wc -l`)).output.trim().split('\n')[0]).toBe('0');
    expect((await run(`echo x > ${folder}/new.txt`)).exitCode).not.toBe(0);
    expect((await run(`echo x > ${folder}/a.txt`)).exitCode).not.toBe(0);
    expect((await run(`echo x > ${single}`)).exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(folder, 'new.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8')).toBe('granted-text');
    // not granted = not there
    const bare = await runCommand({ ...sandbox, readRoots: [] }, `cat ${folder}/a.txt`, { timeoutMs: 20_000 });
    expect(bare.exitCode).not.toBe(0);
  }, 60_000);

  it('a missing granted path does not stop a command from running', async () => {
    const dir = tempDir();
    const wt = path.join(dir, 'wt');
    fs.mkdirSync(wt);
    const r = await runCommand({ worktree: wt, writable: true, network: false, readRoots: [{ path: path.join(dir, 'gone'), kind: 'folder' }] }, 'echo fine', { timeoutMs: 20_000 });
    expect(r.output).toContain('fine');
    expect(r.exitCode).toBe(0);
  }, 30_000);
});

describe('extra read access: what the agent is told, and when the sandbox is built', () => {
  it('an agent is told of its own paths only, and a Never grant tells and mounts nothing', async () => {
    const seen: { prompt: string; paths: string[] }[] = [];
    const s = await setup({
      permissions: perms({ read_extra: 'allow' }),
      runtime: () => new FakeRuntime(async (c) => { seen.push({ prompt: c.systemPrompt, paths: (c.readPaths ?? []).map((p) => p.path) }); return 'ok'; }),
    });
    const mine = path.join(s.dir, 'mine');
    const theirs = path.join(s.dir, 'theirs');
    fs.mkdirSync(mine); fs.mkdirSync(theirs);
    const other = await s.app.addAgent(s.project.id, s.t.id, 'Other');
    s.app.readGrants.add(s.agent.id, mine);
    s.app.readGrants.add(other.id, theirs);
    const r = s.app.startRun(s.agent.id, 'go');
    await vi.waitFor(() => expect(s.app.store.getRun(r.run.id).status).toBe('succeeded'));
    expect(seen[0]!.paths).toEqual([mine]);
    expect(seen[0]!.prompt).toContain(mine);
    expect(seen[0]!.prompt).not.toContain(theirs);
    s.app.setOverrides(s.agent.id, perms({ read_extra: 'deny' }));
    const r2 = s.app.startRun(s.agent.id, 'again');
    await vi.waitFor(() => expect(s.app.store.getRun(r2.run.id).status).toBe('succeeded'));
    expect(seen[1]!.paths).toEqual([]);
    expect(seen[1]!.prompt).not.toContain(mine);
  });
});

describe('extra read access: the window’s calls', () => {
  async function world(pick: (title?: string) => Promise<string | null>, pickFile?: (title?: string) => Promise<string | null>) {
    const s = await setup();
    const handlers = createHandlers(s.app, { keys: {} as never, pickFolder: pick, pickFile, changed: () => {} });
    const call = (m: string, ...a: unknown[]) => dispatch(handlers, m, a);
    return { ...s, call };
  }

  it('opens the picker in the main process and uses only what it returns', async () => {
    const dir = tempDir();
    const folder = path.join(dir, 'picked');
    fs.mkdirSync(folder);
    const asked: string[] = [];
    const w = await world(async (t) => { asked.push(t ?? ''); return folder; });
    const r = await w.call('readGrantAdd', { agentId: w.agent.id, kind: 'folder' });
    expect(r).toMatchObject({ ok: true, value: { path: folder, kind: 'folder' } });
    expect(asked).toHaveLength(1);
    expect((await w.call('readGrantList', w.agent.id))).toMatchObject({ ok: true, value: [{ path: folder }] });
    // a path in the request is not accepted at all
    expect((await w.call('readGrantAdd', { agentId: w.agent.id, kind: 'folder', path: '/etc' })).ok).toBe(false);
    expect((await w.call('readGrantAdd', { agentId: w.agent.id, kind: 'disk' })).ok).toBe(false);
    expect((await w.call('readGrantRemove', { agentId: w.agent.id, path: folder, extra: 1 })).ok).toBe(false);
    expect((await w.call('readGrantRemove', { agentId: w.agent.id, path: folder }))).toMatchObject({ ok: true });
    expect((await w.call('readGrantList', w.agent.id))).toMatchObject({ ok: true, value: [] });
  });

  it('a file uses the file picker; cancelling adds nothing; a refusal says why', async () => {
    const dir = tempDir();
    const f = file(path.join(dir, 'notes.txt'));
    let answer: string | null = f;
    const w = await world(async () => null, async () => answer);
    expect(await w.call('readGrantAdd', { agentId: w.agent.id, kind: 'file' })).toMatchObject({ ok: true, value: { path: f, kind: 'file' } });
    answer = null;
    expect(await w.call('readGrantAdd', { agentId: w.agent.id, kind: 'file' })).toEqual({ ok: true, value: null });
    answer = os.homedir();
    expect(await w.call('readGrantAdd', { agentId: w.agent.id, kind: 'file' })).toMatchObject({ ok: false, error: expect.stringMatching(/Refused/) });
    expect(await w.call('readGrantAdd', { agentId: 'nobody', kind: 'file' })).toMatchObject({ ok: false });
    const none = await world(async () => null);
    expect((await none.call('readGrantAdd', { agentId: none.agent.id, kind: 'file' })).ok).toBe(false);
  });

  it('works for standalone agents too, and the agent cannot reach it through its tools', async () => {
    const dir = tempDir();
    const folder = path.join(dir, 'docs');
    fs.mkdirSync(folder);
    const w = await world(async () => folder);
    const solo = (await w.app.addStandalone(null, 'Solo', 'private', async () => null))!;
    expect(await w.call('readGrantAdd', { agentId: solo.id, kind: 'folder' })).toMatchObject({ ok: true, value: { path: folder } });
    expect(w.app.readGrants.active(solo.id)).toEqual([{ path: folder, kind: 'folder' }]);
    const tools = fs.readFileSync(path.resolve('src/core/mcp/server.ts'), 'utf8') + fs.readFileSync(path.resolve('src/core/mcp/tools.ts'), 'utf8');
    expect(tools).not.toMatch(/registerTool\(\s*['"][a-z_]*(grant|read_path)/i);
    expect(tools).not.toMatch(/tool\(\s*['"][a-z_]*(grant|read_path)/i);
  });
});

describe('extra read access: migration', () => {
  it('adds the table to a database with existing agents, which keep no paths and keep working', () => {
    const raw = new Database(path.join(tempDir(), 'before.db'));
    raw.pragma('foreign_keys = ON');
    migrate(raw, MIGRATIONS.slice(0, MIGRATIONS.length - 1));
    const config = { name: 'W', description: '', systemPrompt: 'x', runtime: 'fake', provider: 'p', model: 'm', permissions: { modes: { read_project: 'allow' }, commands: ['npm test'] }, budget: {}, expectedDurationMs: 1000 };
    raw.exec(`
      INSERT INTO agent_templates (id, current_version) VALUES ('t', 1);
      INSERT INTO template_versions VALUES ('t', 1, '${JSON.stringify(config)}', 1);
      INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p', 'P', 'p', '/r', 'main', 1);
      INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at)
        VALUES ('a', 'p', 't', 'Old', '/w', '/g', 'b', '{"modes":{"write_files":"allow"},"commands":[]}', 1);
    `);
    expect(() => raw.prepare('SELECT * FROM agent_read_paths').all()).toThrow();
    migrate(raw);
    expect(raw.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    const store = new Store(raw);
    expect(store.listReadPaths('a')).toEqual([]);
    expect(store.getInstance('a').overrides).toEqual({ modes: { write_files: 'allow' }, commands: [] });
    expect(store.getTemplate('t', 1).permissions.modes).toEqual({ read_project: 'allow' });
    store.addReadPath('a', '/x', 'folder');
    expect(store.listReadPaths('a')).toMatchObject([{ path: '/x', kind: 'folder' }]);
    expect(() => store.addReadPath('a', '/x', 'folder')).toThrow(); // one row per path
    expect(store.listReadPaths('missing-agent')).toEqual([]);
    expect(store.removeReadPath('a', '/x')).toBe(true);
    expect(store.removeReadPath('a', '/x')).toBe(false);
    raw.close();
  });
});
