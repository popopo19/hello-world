import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkPath, checkReadGrant, checkStandaloneFolder, writeRefusal } from '../src/core/permissions/paths';
import { ReadGrants } from '../src/core/permissions/read-grants';
import { commandSandboxArgs, forgetScans, readGrantArgs, runCommand } from '../src/core/sandbox/bwrap';
import type { Store } from '../src/core/store';
import { tempDir } from './helpers';

afterEach(() => forgetScans());

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { PATH: '/usr/bin', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } });

/** A grant folder holding a bare repo, a separate git dir (its work tree beside it), and an ordinary repo, each one level down. */
function fixture() {
  const dir = fs.realpathSync(tempDir());
  const root = path.join(dir, 'code');
  const bare = path.join(root, 'srv/x.git');
  const store = path.join(root, 'stores/app');
  const work = path.join(root, 'work/app');
  const plain = path.join(root, 'deep/repo');
  for (const d of [path.dirname(bare), path.dirname(store), work, plain]) fs.mkdirSync(d, { recursive: true });
  git(dir, 'init', '-q', '--bare', bare);
  git(dir, 'init', '-q', `--separate-git-dir=${store}`, work);
  git(dir, 'init', '-q', plain);
  return { dir, root, bare, store, work, plain, data: path.join(dir, 'data') };
}

const canSandbox = spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true'], { timeout: 10_000 }).status === 0;

describe('git data is never writable through a grant', () => {
  it('refuses write on a bare repo, a separate git dir and what is inside them, but not read', () => {
    const t = fixture();
    for (const p of [t.bare, path.join(t.bare, 'hooks'), path.join(t.bare, 'config'), t.store, path.join(t.store, 'config')]) {
      expect(writeRefusal(p), p).toMatch(/git data/);
      expect(checkReadGrant(p, { dataDir: t.data, others: [] }), p).toMatchObject({ ok: true });
    }
    expect(writeRefusal(t.root)).toBeNull();
    expect(writeRefusal(t.work)).toBeNull();
  });

  it('counts commondir and linked objects and refs', () => {
    const dir = fs.realpathSync(tempDir());
    for (const d of ['a', 'b', 'objects', 'refs']) fs.mkdirSync(path.join(dir, d));
    fs.writeFileSync(path.join(dir, 'a/HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(dir, 'a/commondir'), '..\n');
    fs.symlinkSync('refs/heads/main', path.join(dir, 'b/HEAD'));
    fs.symlinkSync('../objects', path.join(dir, 'b/objects'));
    fs.symlinkSync('../refs', path.join(dir, 'b/refs'));
    expect(writeRefusal(path.join(dir, 'a'))).toMatch(/git data/);
    expect(writeRefusal(path.join(dir, 'b'))).toMatch(/git data/);
  });

  it('refuses a standalone folder that is or is inside git data', () => {
    const t = fixture();
    for (const p of [t.bare, path.join(t.bare, 'hooks'), t.store]) {
      expect(checkStandaloneFolder(p, { dataDir: t.data, others: [] }), p).toMatchObject({ ok: false, reason: expect.stringMatching(/git data/) });
    }
    expect(checkStandaloneFolder(t.root, { dataDir: t.data, others: [] })).toMatchObject({ ok: true });
  });

  it('turns an already stored write grant into read-only, in active() and list()', () => {
    const t = fixture();
    const stored = [t.bare, path.join(t.store, 'config')].map((p) => ({ path: p, kind: p === t.bare ? 'folder' : 'file', addedAt: 1, approved: true, write: true }));
    const grants = new ReadGrants({ listReadPaths: () => stored, listInstances: () => [], listStandalone: () => [] } as unknown as Store, t.data);
    expect(grants.active('a').map((r) => [r.path, !!r.write])).toEqual([[t.bare, false], [path.join(t.store, 'config'), false]]);
    expect(grants.list('a').map((g) => !!g.write)).toEqual([false, false]);
    expect(grants.approved('a', t.bare, true)).toBe(false);
  });

  it('refuses the file tools writing to git data inside a writable folder', () => {
    const t = fixture();
    const worktree = path.join(t.dir, 'wt');
    fs.mkdirSync(worktree);
    const at = (p: string, op: 'read' | 'write') => checkPath(worktree, p, op, null, [{ path: t.root, kind: 'folder', approved: true, write: true }]);
    for (const p of [path.join(t.bare, 'config'), path.join(t.bare, 'hooks/post-update'), path.join(t.store, 'config'), path.join(t.store, 'hooks/pre-commit')]) {
      expect(at(p, 'write'), p).toMatchObject({ ok: false });
      expect(at(p, 'read'), p).toMatchObject({ ok: true });
    }
    expect(at(path.join(t.work, 'a.txt'), 'write')).toMatchObject({ ok: true });
  });

  it('never mounts a root inside git data as writable', () => {
    const t = fixture();
    const hooks = path.join(t.bare, 'hooks');
    expect(readGrantArgs([{ path: hooks, kind: 'folder', write: true }])).not.toContain('--bind');
    expect(readGrantArgs([{ path: path.join(t.bare, 'config'), kind: 'file', write: true }])).not.toContain('--bind');
  });

  it.runIf(canSandbox)('keeps git data read-only and in place for commands in a writable folder', async () => {
    const t = fixture();
    const worktree = path.join(t.dir, 'wt');
    fs.mkdirSync(worktree);
    const sandbox = { worktree, writable: true, network: false, readRoots: [{ path: t.root, kind: 'folder' as const, write: true }] };
    expect(commandSandboxArgs(sandbox, 'true')).toContain('--ro-bind-try');
    const attempts = [
      `echo x >> ${t.bare}/config`, `echo x > ${t.bare}/hooks/post-update`, `echo x >> ${t.store}/config`, `echo x > ${t.store}/refs/heads/evil`,
      `mv ${t.bare} ${t.root}/srv/y`, `mv ${t.root}/srv ${t.root}/srv2`, `mv ${t.root}/stores ${t.root}/stores2`,
      `mv ${t.root}/deep ${t.root}/deep2`, `mv ${t.plain} ${t.plain}2`, `mv ${t.work} ${t.work}2`, `rm -f ${t.work}/.git`,
    ];
    const script = attempts.map((a, i) => `(${a}) 2>/dev/null && echo DONE-${i}`).join('\n') + `\necho ok > ${t.work}/a.txt && echo ok > ${t.root}/srv/b.txt && echo END`;
    const out = await runCommand(sandbox, script, { timeoutMs: 20_000 });
    expect(out.output.trim()).toBe('END');
    expect(fs.readFileSync(path.join(t.work, 'a.txt'), 'utf8')).toBe('ok\n');
  });
});

describe('folders the scan cannot look into', () => {
  const closed: string[] = [];
  const close = (p: string, mode: number) => { closed.push(p); fs.chmodSync(p, mode); };
  // A failing test may have moved the folder away.
  afterEach(() => { for (const p of closed.splice(0).reverse()) if (fs.existsSync(p)) fs.chmodSync(p, 0o755); });
  const writable = (root: string) => [{ path: root, kind: 'folder' as const, write: true }];
  // chmod does not stop root from listing.
  const notRoot = process.getuid?.() !== 0;

  it.runIf(notRoot).each([0o000, 0o300, 0o600])('does not mount a grant whose root has mode %s', (mode) => {
    const t = fixture();
    close(t.root, mode);
    forgetScans();
    expect(readGrantArgs(writable(t.root))).toEqual([]);
    expect(readGrantArgs([{ path: t.root, kind: 'folder' }])).toEqual([]);
  });

  it.runIf(notRoot).each([0o000, 0o300, 0o600])('covers a subfolder with mode %s and pins its parents', (mode) => {
    const t = fixture();
    const srv = path.dirname(t.bare), deep = path.dirname(t.plain);
    close(srv, mode);
    close(t.plain, mode);
    for (const roots of [writable(t.root), [{ path: t.root, kind: 'folder' as const }]]) {
      const args = readGrantArgs(roots).join(' ');
      expect(args).toContain(`--tmpfs ${srv}`);
      expect(args).toContain(`--tmpfs ${t.plain}`);
    }
    expect(readGrantArgs(writable(t.root)).join(' ')).toContain(`--bind-try ${deep} ${deep}`);
  });

  it.runIf(notRoot)('covers a folder it cannot look into in the project folder', () => {
    const t = fixture();
    const srv = path.dirname(t.bare), worktree = path.join(t.dir, 'wt');
    fs.mkdirSync(worktree);
    close(srv, 0o300);
    const args = commandSandboxArgs({ worktree, writable: true, network: false, projectFolder: t.root }, 'true').join(' ');
    expect(args).toContain(`--tmpfs ${srv}`);
  });

  it.runIf(notRoot)('takes a folder it cannot look into for git data', () => {
    const t = fixture();
    close(t.bare, 0o600);
    expect(writeRefusal(t.bare)).toMatch(/git data/);
  });

  it('pins the parents of a secret-named folder, which may hold git data', () => {
    const t = fixture();
    const holder = path.join(t.root, 'deep/holder');
    fs.mkdirSync(path.join(holder, '.env.d'), { recursive: true });
    expect(readGrantArgs(writable(t.root)).join(' ')).toContain(`--bind-try ${holder} ${holder}`);
  });

  it.runIf(canSandbox && notRoot)('keeps git data out of reach of a command that restores the mode', async () => {
    const t = fixture();
    const worktree = path.join(t.dir, 'wt');
    fs.mkdirSync(worktree);
    const srv = path.dirname(t.bare), config = path.join(t.bare, 'config');
    const before = fs.readFileSync(config, 'utf8');
    close(srv, 0o000);
    forgetScans();
    const sandbox = { worktree, writable: true, network: false, readRoots: writable(t.root) };
    const out = await runCommand(sandbox, `chmod 755 ${srv}; (echo x >> ${config}) 2>/dev/null; mv ${srv} ${srv}2 2>/dev/null && echo MOVED; echo END`, { timeoutMs: 20_000 });
    expect(out.output.trim()).toBe('END');
    fs.chmodSync(srv, 0o755);
    expect(fs.readFileSync(config, 'utf8')).toBe(before);
  });
});
