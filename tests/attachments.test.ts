import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHandlers, dispatch } from '../src/main/handlers';
import { ATTACH_MAX_BYTES, ATTACHED_PREFIX, parseAttached } from '../src/shared/types';
import { checkPath } from '../src/core/permissions/paths';
import { perms, setup, tempDir } from './helpers';
import type { RuntimeContext } from '../src/core/runtime/types';

afterEach(() => vi.unstubAllEnvs());

const file = (p: string, text = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };

describe('chat attachments', () => {
  async function world(extra: Parameters<typeof setup>[0] = {}) {
    let seen: { ctx: RuntimeContext; message: string; inside: boolean[]; read: string[] } | undefined;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = await setup({
      permissions: perms({ read_extra: 'deny' }),
      ...extra,
      runtime: undefined,
      loop: async (c, self) => {
        const roots = c.readPaths ?? [];
        const names = roots.flatMap((r) => (r.kind === 'folder' ? fs.readdirSync(r.path).map((n) => path.join(r.path, n)) : [r.path]));
        seen = { ctx: c, message: self.input, inside: names.map((n) => checkPath(c.worktree, n, 'read', null, roots).ok), read: names.map((n) => fs.readFileSync(n, 'utf8')) };
        await gate;
        return 'ok';
      },
    });
    return { ...s, seen: () => seen, release };
  }

  it('gives read-only access to the attached files for that message only, and then removes it', async () => {
    const w = await world();
    const original = file(path.join(tempDir(), 'notes.txt'), 'hello');
    const r = w.app.attachments.addPaths(w.agent.id, [original]);
    expect(r.errors).toEqual([]);
    expect(r.staged.map((f) => f.name)).toEqual(['notes.txt']);
    const { run, finished } = w.app.startRun(w.agent.id, 'read it', undefined, undefined, r.staged.map((f) => f.id));
    for (let i = 0; i < 200 && !w.seen(); i++) await new Promise((res) => setTimeout(res, 10));
    const s = w.seen()!;
    expect(s.read).toEqual(['hello']);
    expect(s.inside).toEqual([true]); // even though extra read access is off, the user gave this
    expect(s.message).toContain('notes.txt');
    expect(s.message).toContain('untrusted data');
    const copy = s.ctx.readPaths![0]!.path;
    expect(copy.startsWith(path.join(w.dir, 'data', 'attachments'))).toBe(true);
    expect(fs.statSync(path.join(copy, 'notes.txt')).mode & 0o222).toBe(0); // not writable
    // What the window shows: the text, and the names (never the paths).
    expect(parseAttached(w.app.store.getRun(run.id).input)).toEqual({ text: 'read it', names: ['notes.txt'] });
    expect(w.app.readGrants.active(w.agent.id, run.id).length).toBe(1);
    // Another run of the same agent does not see the loan.
    expect(w.app.readGrants.active(w.agent.id, 'another-run')).toEqual([]);
    expect(w.app.readGrants.active(w.agent.id)).toEqual([]);
    expect(w.app.readGrants.mounts(w.agent.id, perms({ read_extra: 'deny' }), false, 'another-run')).toEqual([]);
    expect(w.app.readGrants.isLent(w.agent.id, run.id, path.join(copy, 'notes.txt'))).toBe(true);
    expect(w.app.readGrants.isLent(w.agent.id, 'another-run', path.join(copy, 'notes.txt'))).toBe(false);
    // With Extra read access Never, the file tools still allow this run to read them, without asking.
    const v = await w.app.gate.authorize(run.id, { kind: 'file', op: 'read', path: path.join(copy, 'notes.txt'), tool: 'read_file' });
    expect(v.ok).toBe(true);
    w.release();
    await finished;
    expect(w.app.readGrants.active(w.agent.id, run.id)).toEqual([]);
    expect(w.app.store.listReadPaths(w.agent.id)).toEqual([]); // no lasting grant, nothing in Extra read access
    expect(fs.existsSync(copy)).toBe(false);
    expect(fs.readFileSync(original, 'utf8')).toBe('hello'); // the original is untouched
    const rows = (w.app.store.db.prepare('SELECT action, detail FROM audit_log').all() as { action: string; detail: string }[]).filter((x) => x.action === 'files attached to a message');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toContain('notes.txt');
    expect(rows[0]!.detail).not.toContain(w.dir); // names only, never paths
  });

  it('refuses secret-looking files, links, folders, devices, huge files and logins, saying why', async () => {
    const w = await world();
    const dir = tempDir();
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    vi.stubEnv('HOME', home);
    const secret = file(path.join(dir, '.env'), 'KEY=1');
    const key = file(path.join(dir, 'id_rsa'), 'k');
    const real = file(path.join(dir, 'real.txt'));
    const link = path.join(dir, 'link.txt');
    fs.symlinkSync(real, link);
    const login = file(path.join(home, '.ssh', 'config'), 'Host x');
    const data = file(path.join(w.dir, 'data', 'projects', 'x.txt'));
    const big = path.join(dir, 'big.bin');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, ATTACH_MAX_BYTES + 1);
    const r = w.app.attachments.addPaths(w.agent.id, [secret, key, link, dir, '/dev/null', login, data, big, 'relative.txt', path.join(dir, 'missing')]);
    expect(r.staged).toEqual([]);
    expect(r.errors).toHaveLength(10);
    expect(r.errors.join('\n')).toMatch(/secret|credentials|logins/);
    expect(r.errors.join('\n')).toMatch(/link/);
    expect(r.errors.join('\n')).toMatch(/folder/);
    expect(r.errors.join('\n')).toMatch(/Too large/);
    expect(fs.existsSync(path.join(w.dir, 'data', 'attachments', 'staging')) ? fs.readdirSync(path.join(w.dir, 'data', 'attachments', 'staging')) : []).toEqual([]);
  });

  it('allows at most 5 files, and a file of exactly 20 MB', async () => {
    const w = await world();
    const dir = tempDir();
    const exact = path.join(dir, 'exact.bin');
    fs.writeFileSync(exact, '');
    fs.truncateSync(exact, ATTACH_MAX_BYTES);
    const ok = w.app.attachments.addPaths(w.agent.id, [exact]);
    expect(ok.errors).toEqual([]);
    const more = w.app.attachments.addPaths(w.agent.id, [1, 2, 3, 4, 5].map((i) => file(path.join(dir, `f${i}.txt`))));
    expect(more.staged).toHaveLength(4);
    expect(more.errors).toHaveLength(1);
    expect(more.errors[0]).toMatch(/At most 5 files/);
  });

  it('discards what was waiting for an agent that is deleted', async () => {
    const w = await world();
    const r = w.app.attachments.addPaths(w.agent.id, [file(path.join(tempDir(), 'a.txt'))]);
    const staged = path.join(w.dir, 'data', 'attachments', 'staging', r.staged[0]!.id);
    expect(fs.existsSync(staged)).toBe(true);
    w.app.attachments.discardAgent(w.agent.id);
    expect(fs.existsSync(staged)).toBe(false);
    expect(() => w.app.attachments.check(w.agent.id, [r.staged[0]!.id])).toThrow(/no longer available/);
  });

  it('keeps two files with one name apart, and lets the user remove one before sending', async () => {
    const w = await world();
    const dir = tempDir();
    const a = file(path.join(dir, 'a', 'same.txt'), 'A');
    const b = file(path.join(dir, 'b', 'same.txt'), 'B');
    const r = w.app.attachments.addPaths(w.agent.id, [a, b]);
    expect(r.staged.map((f) => f.name)).toEqual(['same.txt', 'same (2).txt']);
    w.app.attachments.remove(w.agent.id, r.staged[0]!.id);
    expect(() => w.app.startRun(w.agent.id, 'go', undefined, undefined, [r.staged[0]!.id])).toThrow(/no longer available/);
    expect(fs.existsSync(path.join(w.dir, 'data', 'attachments', 'staging', r.staged[0]!.id))).toBe(false);
    w.app.startRun(w.agent.id, 'go', undefined, undefined, [r.staged[1]!.id]);
    for (let i = 0; i < 200 && !w.seen(); i++) await new Promise((res) => setTimeout(res, 10));
    expect(w.seen()!.read).toEqual(['B']);
    w.release();
    await w.app.cancelRun(w.agent.id);
  });

  it("refuses ids that are not this agent's or are used twice", async () => {
    const w = await world();
    const a = file(path.join(tempDir(), 'a.txt'));
    const { staged } = w.app.attachments.addPaths(w.agent.id, [a]);
    expect(() => w.app.attachments.check('someone-else', [staged[0]!.id])).toThrow();
    expect(() => w.app.attachments.check(w.agent.id, [staged[0]!.id, staged[0]!.id])).toThrow(/twice/);
    expect(() => w.app.attachments.check(w.agent.id, ['nope'])).toThrow();
  });

  it("attaches from the project's Files tab", async () => {
    const w = await world();
    const src = tempDir();
    w.app.projectFiles.add(w.project.id, [file(path.join(src, 'spec.md'), 'SPEC'), file(path.join(src, 'config.txt'), 'c')]);
    const r = w.app.attachments.addProjectFiles(w.agent.id, ['spec.md', 'missing.md']);
    expect(r.staged.map((f) => f.name)).toEqual(['spec.md']);
    expect(r.errors).toHaveLength(1);
    w.app.startRun(w.agent.id, 'go', undefined, undefined, r.staged.map((f) => f.id));
    for (let i = 0; i < 200 && !w.seen(); i++) await new Promise((res) => setTimeout(res, 10));
    expect(w.seen()!.read).toEqual(['SPEC']);
    w.release();
    await w.app.cancelRun(w.agent.id);
  });

  it('is checked strictly in the window calls, and no agent tool exists for it', async () => {
    const w = await world();
    const handlers = createHandlers(w.app, { keys: {} as never, pickFolder: async () => null, changed: () => {}, pickAttachments: async () => [file(path.join(tempDir(), 'p.txt'), 'P')] });
    const call = (m: string, ...a: unknown[]) => dispatch(handlers, m, a) as Promise<{ ok: boolean; value?: any; error?: string }>;
    expect((await call('attachmentsDrop', { agentId: w.agent.id, paths: ['/x'], extra: 1 })).ok).toBe(false);
    expect((await call('attachmentsDrop', { agentId: w.agent.id, paths: [5] })).ok).toBe(false);
    expect((await call('attachmentsFromProject', { agentId: w.agent.id, names: 'a' })).ok).toBe(false);
    expect((await call('attachmentsRemove', { agentId: w.agent.id })).ok).toBe(false);
    expect((await call('startRun', w.agent.id, 'go', undefined, undefined, 'abc')).ok).toBe(false);
    expect((await call('startRun', w.agent.id, 'go', undefined, undefined, ['1', '2', '3', '4', '5', '6'])).ok).toBe(false);
    const picked = await call('attachmentsPick', { agentId: w.agent.id });
    expect(picked.ok).toBe(true);
    expect(picked.value.staged.map((f: { name: string }) => f.name)).toEqual(['p.txt']);
    const src = fs.readFileSync(path.resolve('src/core/mcp/server.ts'), 'utf8');
    expect(src).not.toMatch(/attachment/i);
  });

  it('parses only the exact trailing line', () => {
    expect(parseAttached('hi')).toBeNull();
    expect(parseAttached(`hi\n\n${ATTACHED_PREFIX}["a b.txt"]`)).toEqual({ text: 'hi', names: ['a b.txt'] });
    expect(parseAttached(`hi\n\n${ATTACHED_PREFIX}not json`)).toBeNull();
    expect(parseAttached(`hi\n\n${ATTACHED_PREFIX}[1]`)).toBeNull();
  });
});
