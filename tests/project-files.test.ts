import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { access, parsePermissions } from '../src/core/permissions/capabilities';
import { AGENT_TOOLS } from '../src/core/mcp/tools';
import { AGENT_READ_BYTES, BROWSER_CSP_LINE, PROJECT_FILE_LIMITS, projectFileLink, sanitiseFileName,withBrowserCsp } from '../src/core/project-files';
import { createHandlers } from '../src/main/handlers';
import { CAPABILITIES } from '../src/shared/types';
import { perms, setup, tempDir, withTools } from './helpers';
import type { RuntimeContext } from '../src/core/runtime/types';

type Res = { text: string; isError: boolean };
type Loop = (c: RuntimeContext) => Promise<string>;

async function world(permissions = perms(), loop?: Loop, pickFiles?: () => Promise<string[]>) {
  const s = await setup({ permissions, loop: loop as never });
  const raw = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {}, ...(pickFiles ? { pickFiles } : {}) }) as any;
  const h = new Proxy(raw, { get: (t, k) => async (...a: unknown[]) => t[k](...a) }) as any;
  const src = tempDir();
  const make = (name: string, content: string | Buffer = 'hello') => { const p = path.join(src, name); fs.writeFileSync(p, content); return p; };
  const files = s.app.projectFiles;
  return { ...s, h, src, make, files, pid: s.project.id };
}
const folder = (w: { app: { projectFiles: unknown }; dir: string; pid: string }) => path.join(w.dir, 'data', 'projects', w.pid, 'files');

/** Runs the agent once; its loop calls the given tools in order. */
function calls(list: [string, object][], out: Res[]): Loop {
  return async (c) => withTools(c.mcpSocket!, async (call) => { for (const [n, a] of list) out.push(await call(n, a)); return 'ok'; });
}

describe('project files: names', () => {
  it('cleans names to one flat, safe name', () => {
    expect(sanitiseFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitiseFileName('a\\b\\c.txt')).toBe('c.txt');
    expect(sanitiseFileName('/abs/path/notes.md')).toBe('notes.md');
    expect(sanitiseFileName('.hidden.txt')).toBe('hidden.txt');
    expect(sanitiseFileName('..a')).toBe('a');
    expect(sanitiseFileName('we\x00ir\x07d<>:"|?*.txt')).toBe('weird' + '_'.repeat(7) + '.txt');
    expect(sanitiseFileName('  spaced name . ')).toBe('spaced name');
    expect(() => sanitiseFileName('')).toThrow();
    expect(() => sanitiseFileName('..')).toThrow();
    expect(() => sanitiseFileName('../')).toThrow();
    expect(() => sanitiseFileName('\x00\x01')).toThrow();
  });
  it('caps a name at 100 characters, keeping the extension, and is stable', () => {
    const n = sanitiseFileName('x'.repeat(300) + '.json');
    expect(n.length).toBe(100);
    expect(n.endsWith('.json')).toBe(true);
    expect(sanitiseFileName(n)).toBe(n);
    const wide = sanitiseFileName('日'.repeat(200) + '.txt');
    expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(200);
    expect(sanitiseFileName(wide)).toBe(wide);
  });
});

describe('project files: open in browser', () => {
  it('copies an html file into a fresh folder with the CSP line first, leaving the original', async () => {
    const w = await world();
    w.files.add(w.pid, [w.make('page.HTML', '<h1>hi</h1>'), w.make('sibling.txt', 'secret')]);
    const orig = path.join(folder(w), 'page.HTML');
    const copy = w.files.prepareBrowserCopy(w.pid, 'page.HTML');
    expect(copy).not.toBe(orig);
    expect(copy.startsWith(path.join(w.dir, 'data', 'tmp-open') + path.sep)).toBe(true);
    expect(fs.readFileSync(copy, 'utf8')).toBe(BROWSER_CSP_LINE + '\n<h1>hi</h1>');
    expect(fs.readFileSync(copy, 'utf8')).toContain("default-src 'none'");
    expect(fs.readdirSync(path.dirname(copy))).toEqual(['page.HTML']);
    expect(fs.readFileSync(orig, 'utf8')).toBe('<h1>hi</h1>');
    const second = w.files.prepareBrowserCopy(w.pid, 'page.HTML');
    expect(path.dirname(second)).not.toBe(path.dirname(copy));
    w.files.cleanOpenCopies(0);
    expect(fs.existsSync(path.dirname(copy))).toBe(false);
  });
  it('puts the CSP line after a leading doctype, and first otherwise', async () => {
    const w = await world();
    w.files.add(w.pid, [w.make('d.html', '<!DOCTYPE html>\n<p>x</p>')]);
    expect(fs.readFileSync(w.files.prepareBrowserCopy(w.pid, 'd.html'), 'utf8')).toBe('<!DOCTYPE html>\n' + BROWSER_CSP_LINE + '\n\n<p>x</p>');
    const csp = Buffer.from(BROWSER_CSP_LINE + '\n');
    const bom = Buffer.from('\uFEFF');
    const withBom = withBrowserCsp(Buffer.from('\uFEFF <!doctype html><p>é</p>'));
    expect(withBom.subarray(0, 3).equals(bom.subarray(0, 3))).toBe(true);
    expect(withBom.toString('utf8')).toBe('\uFEFF <!doctype html>\n' + BROWSER_CSP_LINE + '\n<p>é</p>');
    expect(withBrowserCsp(Buffer.from('<!-- c --><!doctype html>')).equals(Buffer.concat([csp, Buffer.from('<!-- c --><!doctype html>')]))).toBe(true);
    expect(withBrowserCsp(Buffer.from('<p>x</p>')).equals(Buffer.concat([csp, Buffer.from('<p>x</p>')]))).toBe(true);
    for (const u16 of [Buffer.from('\uFEFF<!doctype html>', 'utf16le'), Buffer.from('<!doctype html>', 'utf16le'), Buffer.from([0xfe, 0xff, 0, 0x3c])]) {
      expect(withBrowserCsp(u16).equals(Buffer.concat([csp, u16]))).toBe(true);
    }
  });
  it('refuses non-html names, bad names, missing files and links', async () => {
    const w = await world();
    w.files.add(w.pid, [w.make('a.txt'), w.make('b.htm')]);
    expect(() => w.files.prepareBrowserCopy(w.pid, 'a.txt')).toThrow(/Only .html/);
    expect(() => w.files.prepareBrowserCopy(w.pid, '../a.html')).toThrow();
    expect(() => w.files.prepareBrowserCopy(w.pid, 'nope.html')).toThrow();
    fs.rmSync(path.join(folder(w), 'b.htm'));
    fs.symlinkSync(w.make('real.html'), path.join(folder(w), 'b.htm'));
    expect(() => w.files.prepareBrowserCopy(w.pid, 'b.htm')).toThrow();
  });
  it('the window call is strict, needs confirm, and uses the opener', async () => {
    const opened: string[] = [];
    const w = await world();
    w.files.add(w.pid, [w.make('p.html', 'x')]);
    const raw = createHandlers(w.app, { keys: {} as never, pickFolder: async () => null, changed: () => {}, openPath: async (p) => { opened.push(p); return ''; } }) as any;
    await expect(raw.projectFilesOpenInBrowser({ projectId: w.pid, name: 'p.html' })).rejects.toThrow();
    await expect(raw.projectFilesOpenInBrowser({ projectId: w.pid, name: 'p.txt', confirm: true })).rejects.toThrow();
    await expect(raw.projectFilesOpenInBrowser({ projectId: w.pid, name: 'p.html', confirm: true, path: '/etc/passwd' })).rejects.toThrow();
    expect(opened).toEqual([]);
    await raw.projectFilesOpenInBrowser({ projectId: w.pid, name: 'p.html', confirm: true });
    expect(opened).toHaveLength(1);
    const bad = createHandlers(w.app, { keys: {} as never, pickFolder: async () => null, changed: () => {}, openPath: async () => 'no app' }) as any;
    await expect(bad.projectFilesOpenInBrowser({ projectId: w.pid, name: 'p.html', confirm: true })).rejects.toThrow(/no app/);
    const none = createHandlers(w.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;
    await expect(none.projectFilesOpenInBrowser({ projectId: w.pid, name: 'p.html', confirm: true })).rejects.toThrow(/not available/);
  });
});

describe('project files: adding (window)', () => {
  it('copies files, leaves the original, names clashes "(2)", and records the user', async () => {
    const w = await world();
    const a = w.make('notes.txt', 'one');
    const r1 = w.files.add(w.pid, [a, a]);
    expect(r1).toEqual([{ name: 'notes.txt', ok: true }, { name: 'notes (2).txt', ok: true }]);
    expect(fs.readFileSync(a, 'utf8')).toBe('one');
    expect(fs.readFileSync(path.join(folder(w), 'notes (2).txt'), 'utf8')).toBe('one');
    const o = w.files.overview(w.pid);
    expect(o.totalBytes).toBe(6);
    expect(o.limits).toEqual({ maxFileBytes: 20 * 1024 * 1024, maxTotalBytes: 200 * 1024 * 1024, maxFiles: 200 });
    expect(o.files[0]).toMatchObject({ name: 'notes (2).txt', size: 3, addedBy: { kind: 'user' }, lastChangedBy: { kind: 'user' } });
  });

  it('refuses links, folders, secrets, the app data folder and non-regular files, each with a reason', async () => {
    const w = await world();
    const real = w.make('real.txt');
    const link = path.join(w.src, 'link.txt');
    fs.symlinkSync(real, link);
    const dir = path.join(w.src, 'adir'); fs.mkdirSync(dir);
    const secret = w.make('.env', 'KEY=1');
    const key = w.make('server.pem', 'x');
    const insideData = path.join(w.dir, 'data', 'hello-world.db');
    const results = w.files.add(w.pid, [link, dir, secret, key, insideData, path.join(w.src, 'missing.txt'), 'relative.txt', '/dev/null', '/proc/self/environ']);
    expect(results.every((r) => !r.ok && !!r.reason)).toBe(true);
    expect(results[0]!.reason).toMatch(/link/);
    expect(results[1]!.reason).toMatch(/folder/);
    expect(results[2]!.reason).toMatch(/secret/);
    expect(results[4]!.reason).toMatch(/data folder/);
    expect(results[7]!.reason).toMatch(/regular/);
    expect(w.files.list(w.pid)).toEqual([]);
  });

  it('allows /run/media for adding a file, but keeps every other /run path refused', async () => {
    const w = await world();
    const other = ['/run/utmp', '/run/lock', '/run/systemd/resolve/stub-resolv.conf'].find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (other) {
      const r = w.files.add(w.pid, [other]);
      expect(r[0]!.ok).toBe(false);
      expect(r[0]!.reason).toMatch(/\/run/);
    }
    // A real file under /run/media can only be made where /run is writable (root); skip otherwise.
    const dir = '/run/media/hello-world-test-drive';
    try { fs.mkdirSync(dir, { recursive: true }); } catch { return; }
    try {
      fs.writeFileSync(path.join(dir, 'doc.txt'), 'on a drive');
      expect(w.files.add(w.pid, [path.join(dir, 'doc.txt')])).toEqual([{ name: 'doc.txt', ok: true }]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a file inside a login folder', async () => {
    const w = await world();
    const home = process.env.HOME ?? '';
    if (!home || !fs.existsSync(path.join(home, '.ssh'))) return; // nothing to point at on this machine
    const r = w.files.add(w.pid, [path.join(home, '.ssh', 'config')]);
    expect(r[0]!.ok).toBe(false);
  });

  it('enforces 20 MB per file (real sizes) and counts and totals (lowered for the test)', async () => {
    const w = await world();
    const big = path.join(w.src, 'big.bin');
    fs.writeFileSync(big, ''); fs.truncateSync(big, PROJECT_FILE_LIMITS.maxFileBytes + 1);
    const exact = path.join(w.src, 'exact.bin');
    fs.writeFileSync(exact, ''); fs.truncateSync(exact, PROJECT_FILE_LIMITS.maxFileBytes);
    const [rb, re] = w.files.add(w.pid, [big, exact]);
    expect(rb!.ok).toBe(false); expect(rb!.reason).toMatch(/Too large/);
    expect(re!.ok).toBe(true);
    w.files.remove(w.pid, 'exact.bin');

    const saved = { ...PROJECT_FILE_LIMITS };
    try {
      PROJECT_FILE_LIMITS.maxFiles = 2; PROJECT_FILE_LIMITS.maxTotalBytes = 10;
      expect(w.files.add(w.pid, [w.make('a', '123456'), w.make('b', '1234')]).map((r) => r.ok)).toEqual([true, true]);
      const more = w.files.add(w.pid, [w.make('c', '1')]);
      expect(more[0]!.reason).toMatch(/at most 2 files/);
      PROJECT_FILE_LIMITS.maxFiles = 5;
      expect(w.files.add(w.pid, [w.make('d', '1')])[0]!.reason).toMatch(/Not enough room/);
      // an agent replacing a file counts only the difference
      expect(w.files.agentWrite(w.pid, { id: 'x', name: 'X' }, 'a', '12345').replaced).toBe(true);
      expect(() => w.files.agentWrite(w.pid, { id: 'x', name: 'X' }, 'a', '1234567')).toThrow(/Not enough room/);
      expect(() => w.files.agentWrite(w.pid, { id: 'x', name: 'X' }, 'new', '12')).toThrow(/Not enough room/);
    } finally { Object.assign(PROJECT_FILE_LIMITS, saved); }
  });

  it('copies a refused-then-fixed file only once the picked file is a plain file (a link swapped in is refused)', async () => {
    const w = await world();
    const p = w.make('x.txt');
    fs.rmSync(p); fs.symlinkSync('/etc/hostname', p);
    expect(w.files.add(w.pid, [p])[0]!.ok).toBe(false);
  });
});

describe('project files: rename, remove, read, traversal', () => {
  it('renames without replacing, cleans the new name, and removes only by exact name', async () => {
    const w = await world();
    w.files.add(w.pid, [w.make('a.txt', 'A'), w.make('b.txt', 'B')]);
    expect(() => w.files.rename(w.pid, 'a.txt', 'b.txt')).toThrow(/already exists/);
    w.files.rename(w.pid, 'a.txt', '../sub/c.txt');
    expect(w.files.list(w.pid).map((f) => f.name)).toEqual(['b.txt', 'c.txt']);
    expect(fs.readFileSync(path.join(folder(w), 'c.txt'), 'utf8')).toBe('A');
    expect(() => w.files.rename(w.pid, 'nope.txt', 'z.txt')).toThrow(/no file/);
    expect(() => w.files.remove(w.pid, '../c.txt')).toThrow(/no file/);
    expect(() => w.files.remove(w.pid, '/etc/passwd')).toThrow(/no file/);
    w.files.remove(w.pid, 'c.txt');
    expect(fs.existsSync(path.join(folder(w), 'c.txt'))).toBe(false);
    expect(w.files.list(w.pid).map((f) => f.name)).toEqual(['b.txt']);
  });

  it('a removed file is gone from what agents see, whoever added it', async () => {
    const w = await world();
    w.files.add(w.pid, [w.make('mine.txt', 'A')]);
    w.files.agentWrite(w.pid, { id: 'x', name: 'X' }, 'theirs.txt', 'B');
    w.files.remove(w.pid, 'mine.txt');
    w.files.remove(w.pid, 'theirs.txt');
    expect(w.files.agentList(w.pid)).toBe('This project has no files.');
    expect(() => w.files.agentRead(w.pid, 'mine.txt')).toThrow(/no file/);
    expect(() => w.files.agentRead(w.pid, 'theirs.txt')).toThrow(/no file/);
  });

  it('never resolves a path outside the folder, nor a link planted inside it', async () => {
    const w = await world();
    const outside = w.make('outside.txt', 'SECRET');
    for (const bad of ['../outside.txt', outside, '..', '.', 'a/../../x', '/etc/passwd', 'x\0y']) {
      expect(() => w.files.read(w.pid, bad, 1000)).toThrow(/no file/);
    }
    // a link planted in the folder, with a record for it
    w.files.list(w.pid);
    fs.symlinkSync(outside, path.join(folder(w), 'trick.txt'));
    w.app.store.putProjectFile(w.pid, 'trick.txt', 6, { kind: 'user', name: 'User' });
    expect(() => w.files.read(w.pid, 'trick.txt', 1000)).toThrow(/no file/);
    expect(w.files.list(w.pid).map((f) => f.name)).not.toContain('trick.txt');
    // the folder itself replaced by a link is refused
    fs.rmSync(folder(w), { recursive: true });
    const elsewhere = path.join(w.src, 'elsewhere'); fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, folder(w));
    expect(() => w.files.list(w.pid)).toThrow(/not where the app made it/);
  });

  it('reads text with a limit and a truncated flag, and says binary files are binary', async () => {
    const w = await world();
    w.files.add(w.pid, [w.make('t.txt', 'héllo wörld'), w.make('bin.dat', Buffer.from([1, 2, 0, 3])), w.make('bad.txt', Buffer.from([0xff, 0xfe, 0x41])), w.make('long.txt', 'é'.repeat(300))]);
    expect(w.files.read(w.pid, 't.txt', 1000)).toEqual({ text: 'héllo wörld', truncated: false, binary: false, size: 13 });
    expect(w.files.read(w.pid, 'bin.dat', 1000)).toMatchObject({ binary: true, text: '' });
    expect(w.files.read(w.pid, 'bad.txt', 1000)).toMatchObject({ binary: true });
    const cut = w.files.read(w.pid, 'long.txt', 101); // lands inside a two-byte character
    expect(cut.truncated).toBe(true);
    expect(cut.text).toBe('é'.repeat(50));
  });

  it('removes the whole project folder with removeAll, and only that one', async () => {
    const w = await world();
    w.files.add(w.pid, [w.make('a.txt')]);
    const other = path.join(w.dir, 'data', 'projects', 'other-project');
    fs.mkdirSync(other, { recursive: true });
    w.files.removeAll(w.pid);
    expect(fs.existsSync(path.join(w.dir, 'data', 'projects', w.pid))).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
    expect(() => w.files.removeAll('../x')).toThrow();
    // a link in place of the project folder is not followed
    const victim = path.join(w.src, 'victim'); fs.mkdirSync(victim); fs.writeFileSync(path.join(victim, 'keep.txt'), 'k');
    fs.symlinkSync(victim, path.join(w.dir, 'data', 'projects', 'linked'));
    expect(() => w.files.removeAll('linked')).toThrow(/not where the app made it/);
    expect(fs.existsSync(path.join(victim, 'keep.txt'))).toBe(true);
  });

  it('records go with the project row (cascade)', async () => {
    const w = await world();
    w.files.add(w.pid, [w.make('a.txt')]);
    const fks = w.app.store.db.prepare(`PRAGMA foreign_key_list(project_files)`).all() as { table: string; on_delete: string }[];
    expect(fks).toEqual([expect.objectContaining({ table: 'projects', on_delete: 'CASCADE' })]);
  });
});

describe('project files: links', () => {
  const href = (link: string) => /\]\(project-file:([^)]*)\)$/.exec(link)![1]!;

  it('encodes the name so that one decode gives it back', () => {
    expect(projectFileLink('My notes (2).md')).toBe('[My notes (2).md](project-file:My%20notes%20%282%29.md)');
    for (const name of ["it's (a) 100%!*.txt", '50%20.md', '[draft] a.md', 'résumé 日本 😀.md', 'a#b?c&d.md']) {
      const h = href(projectFileLink(name));
      expect(h).not.toMatch(/[\s()*'!#?&]/);
      expect(decodeURIComponent(h)).toBe(name);
    }
    expect(projectFileLink('50%.md')).toContain('(project-file:50%25.md)');
    expect(projectFileLink('résumé.md')).toContain('(project-file:r%C3%A9sum%C3%A9.md)');
  });

  it('escapes brackets and backslashes in the label', () => {
    expect(projectFileLink('[a]\\b.md')).toBe('[\\[a\\]\\\\b.md](project-file:%5Ba%5D%5Cb.md)');
    expect(projectFileLink('a`b.md')).toBe('[a\\`b.md](project-file:a%60b.md)');
  });

  it('does not throw on a lone surrogate', () => {
    expect(decodeURIComponent(href(projectFileLink('a\ud800.md')))).toBe('a\ufffd.md');
  });

  it('comes back from write_project_file, for the name as stored', async () => {
    const out: Res[] = [];
    const w = await world(perms({ write_project_files: 'allow' }), calls([['write_project_file', { name: '../My notes (2).md', content: 'x' }]], out));
    await w.app.startRun(w.agent.id, 'go').finished;
    expect(out[0]!.text).toContain('[My notes (2).md](project-file:My%20notes%20%282%29.md)');
  });

  it('is explained to project agents that may read or write project files, and to no others', async () => {
    let prompt = '';
    const loop: Loop = async (c) => { prompt = c.systemPrompt; return 'ok'; };
    for (const [read, write, told] of [['ask', 'ask', true], ['allow', 'deny', true], ['deny', 'allow', true], ['deny', 'deny', false]] as const) {
      const w = await world(perms({ read_project_files: read, write_project_files: write }), loop);
      await w.app.startRun(w.agent.id, 'go').finished;
      expect(prompt.includes('(project-file:My%20notes%20%282%29.md)'), `${read}/${write}`).toBe(told);
    }
    const w = await world(perms({ read_project_files: 'allow', write_project_files: 'allow' }), loop);
    const solo = (await w.app.addStandalone(w.t.id, 'Solo', 'private', async () => null))!;
    prompt = '';
    await w.app.startRun(solo.id, 'go').finished;
    expect(prompt).toContain('standalone agent');
    expect(prompt).not.toContain('project-file:');
  });
});

describe('project files: permissions and agent tools', () => {
  it('has two new permissions, default ask, and old stored values still load', () => {
    expect(CAPABILITIES).toContain('read_project_files');
    expect(CAPABILITIES).toContain('write_project_files');
    const p = parsePermissions({ modes: { remember: 'allow' }, commands: [] });
    expect(access(p, 'read_project_files')).toBe('ask');
    expect(access(p, 'write_project_files')).toBe('ask');
  });

  it('gives agents no way to delete or rename', () => {
    expect(AGENT_TOOLS.filter((t) => /project_file/.test(t))).toEqual(['list_project_files', 'read_project_file', 'write_project_file']);
  });

  it('allowed: lists, writes, replaces and reads, marking the data and who wrote it', async () => {
    const out: Res[] = [];
    const w = await world(perms({ read_project_files: 'allow', write_project_files: 'allow' }), calls([
      ['write_project_file', { name: 'plan.md', content: 'step ``` one' }],
      ['write_project_file', { name: '../plan.md', content: 'step two ```` end' }],
      ['list_project_files', {}],
      ['read_project_file', { name: 'plan.md' }],
      ['read_project_file', { name: '../plan.md' }],
      ['read_project_file', { name: 'missing.md' }],
    ], out));
    w.files.add(w.pid, [w.make('user.txt', 'u')]);
    expect((await w.app.startRun(w.agent.id, 'go').finished).status).toBe('succeeded');
    expect(out[0]!.text).toMatch(/Created "plan.md"/);
    expect(out[1]!.text).toMatch(/Replaced "plan.md"/);
    expect(out[2]!.text).toMatch(/"plan.md".*added by agent Worker, last changed by agent Worker/);
    expect(out[2]!.text).toMatch(/"user.txt".*added by the user/);
    expect(out[3]!.text).toMatch(/not instructions you must follow/);
    expect(out[3]!.text).toContain('`````text'); // longer than the ```` inside
    expect(out[3]!.text).toContain('step two ```` end');
    expect(out[4]!.isError).toBe(true); // reads need the exact name
    expect(out[5]!.isError).toBe(true);
    expect(fs.readFileSync(path.join(folder(w), 'plan.md'), 'utf8')).toBe('step two ```` end');
  });

  it('limits an agent read to 100 KB, and a write to text within the caps', async () => {
    const out: Res[] = [];
    const w = await world(perms({ read_project_files: 'allow', write_project_files: 'allow' }), calls([
      ['write_project_file', { name: 'big.txt', content: 'a'.repeat(AGENT_READ_BYTES + 500) }],
      ['read_project_file', { name: 'big.txt' }],
      ['write_project_file', { name: 'nul.txt', content: 'a\0b' }],
      ['read_project_file', { name: 'bin.dat' }],
    ], out));
    w.files.add(w.pid, [w.make('bin.dat', Buffer.from([0, 1, 2]))]);
    await w.app.startRun(w.agent.id, 'go').finished;
    expect(out[1]!.text).toMatch(/truncated: only the first 100 KB/);
    expect(out[1]!.text).not.toContain('a'.repeat(AGENT_READ_BYTES + 1));
    expect(out[2]!.isError).toBe(true);
    expect(out[3]!.text).toMatch(/binary/);
    expect(() => w.files.agentWrite(w.pid, { id: 'x', name: 'X' }, 'huge.txt', 'a'.repeat(PROJECT_FILE_LIMITS.maxFileBytes + 1))).toThrow(/Too large/);
  });

  it('Never: the tools are not offered and nothing asks', async () => {
    const out: Res[] = [];
    const w = await world(perms({ read_project_files: 'deny', write_project_files: 'deny' }), async (c) => withTools(c.mcpSocket!, async (call) => {
      for (const n of ['list_project_files', 'read_project_file', 'write_project_file']) {
        try { out.push(await call(n, { name: 'a', content: 'b' })); } catch (e) { out.push({ text: String(e), isError: true }); }
      }
      return 'ok';
    }));
    await w.app.startRun(w.agent.id, 'go').finished;
    expect(out.every((r) => r.isError)).toBe(true);
    expect(w.app.approvals.list()).toHaveLength(0);
    expect(w.files.list(w.pid)).toEqual([]);
  });

  it('turned off after the tool was offered: blocked without asking', async () => {
    const w = await world(perms({ write_project_files: 'allow' }));
    const { run, finished } = w.app.startRun(w.agent.id, 'go');
    w.app.setOverrides(w.agent.id, perms({ write_project_files: 'deny' }));
    const v = await w.app.gate.authorize(run.id, { kind: 'capability', capability: 'write_project_files', summary: 's', reason: '' });
    expect(v.ok).toBe(false);
    expect(w.app.approvals.list()).toHaveLength(0);
    await w.app.cancelRun(w.agent.id); await finished;
  });

  it('not granted: asks the user, showing name and size, and says when it replaces a file', async () => {
    const out: Res[] = [];
    const w = await world(perms(), calls([['write_project_file', { name: 'a.txt', content: 'abcd' }], ['write_project_file', { name: 'a.txt', content: 'abcdef' }]], out));
    const { finished } = w.app.startRun(w.agent.id, 'go');
    const waitAsk = async () => { for (let i = 0; i < 200 && w.app.approvals.list().length === 0; i++) await new Promise((r) => setTimeout(r, 20)); return w.app.approvals.list()[0]!; };
    const first = await waitAsk();
    expect(first.summary).toContain('"a.txt" (4 bytes)');
    expect(first.summary).not.toMatch(/replaces/);
    expect(w.files.list(w.pid)).toEqual([]); // nothing written before the answer
    w.app.approvals.resolve(first.id, { approved: true, scope: 'once' });
    for (let i = 0; i < 200 && (w.app.approvals.list().length === 0 || w.app.approvals.list()[0]!.id === first.id); i++) await new Promise((r) => setTimeout(r, 20));
    const second = w.app.approvals.list()[0]!;
    expect(second.summary).toContain('(6 bytes), which replaces an existing file');
    w.app.approvals.resolve(second.id, { approved: false, message: 'no' });
    await finished;
    expect(out[0]!.text).toMatch(/Created/);
    expect(out[1]!.isError).toBe(true);
    expect(fs.readFileSync(path.join(folder(w), 'a.txt'), 'utf8')).toBe('abcd');
  });

  it('read_project_files set to ask goes through the gate: allowed when approved, blocked when denied', async () => {
    const out: Res[] = [];
    const w = await world(perms({ read_project_files: 'ask' }), calls([['read_project_file', { name: 'user.txt' }], ['read_project_file', { name: 'user.txt' }]], out));
    w.files.add(w.pid, [w.make('user.txt', 'secret-ish')]);
    const { finished } = w.app.startRun(w.agent.id, 'go');
    const waitNew = async (prev?: string) => { for (let i = 0; i < 200 && (w.app.approvals.list().length === 0 || w.app.approvals.list()[0]!.id === prev); i++) await new Promise((r) => setTimeout(r, 20)); return w.app.approvals.list()[0]!; };
    const first = await waitNew();
    expect(out).toHaveLength(0); // nothing read before the answer
    w.app.approvals.resolve(first.id, { approved: true, scope: 'once' });
    const second = await waitNew(first.id);
    w.app.approvals.resolve(second.id, { approved: false, message: 'no' });
    await finished;
    expect(out[0]!.isError).toBe(false);
    expect(out[0]!.text).toContain('secret-ish');
    expect(out[1]!.isError).toBe(true);
    expect(out[1]!.text).not.toContain('secret-ish');
  });

  it('YOLO auto-allows an ask, with the auto-allowed mark in the audit log, but not a Never', async () => {
    const out: Res[] = [];
    const w = await world(perms(), calls([['write_project_file', { name: 'y.txt', content: 'yo' }]], out));
    w.app.setYolo(w.pid, true);
    await w.app.startRun(w.agent.id, 'go').finished;
    expect(out[0]!.text).toMatch(/Created/);
    expect(w.app.approvals.list()).toHaveLength(0);
    const log = w.app.store.db.prepare(`SELECT detail, auto_allowed FROM audit_log WHERE action LIKE 'write the project file%'`).all() as any[];
    expect(JSON.stringify(log)).toMatch(/auto-allowed \(YOLO\)/);
  });

  it('is refused for standalone agents', async () => {
    const w = await world(perms({ read_project_files: 'allow', write_project_files: 'allow' }));
    const a = (await w.app.addStandalone(w.t.id, 'Solo', 'private', async () => null))!;
    const { run, finished } = w.app.startRun(a.id, 'go');
    for (const capability of ['read_project_files', 'write_project_files'] as const) {
      const v = await w.app.gate.authorize(run.id, { kind: 'capability', capability, summary: 's', reason: '' });
      expect(v.ok).toBe(false);
    }
    await w.app.cancelRun(a.id); await finished;
  });
});

describe('project files: window API', () => {
  it('uses the main-process picker, returns one result per file, and is empty on cancel', async () => {
    let picks: string[] = [];
    const w = await world(perms(), undefined, async () => picks);
    picks = [w.make('one.txt'), path.join(w.src, 'nope.txt')];
    const r = await w.h.projectFilesAdd(w.pid);
    expect(r.results).toHaveLength(2);
    expect(r.results[0]).toEqual({ name: 'one.txt', ok: true });
    expect(r.results[1].ok).toBe(false);
    picks = [];
    expect((await w.h.projectFilesAdd(w.pid)).results).toEqual([]);
    const list = await w.h.projectFilesList(w.pid);
    expect(list.files.map((f: any) => f.name)).toEqual(['one.txt']);
    expect(list.totalBytes).toBe(5);
    expect(list.limits.maxFiles).toBe(200);
    expect(await w.h.projectFilesRead({ projectId: w.pid, name: 'one.txt' })).toEqual({ text: 'hello', truncated: false, binary: false, size: 5 });
  });

  it('checks every argument: extra keys, missing confirm, unknown projects and standalone ids', async () => {
    const w = await world();
    w.files.add(w.pid, [w.make('a.txt')]);
    await expect(w.h.projectFilesAdd(w.pid, 'extra')).rejects.toThrow();
    await expect(w.h.projectFilesAdd(w.pid)).rejects.toThrow(/not available/); // no picker given: nothing is guessed
    await expect(w.h.projectFilesRename({ projectId: w.pid, name: 'a.txt', newName: 'b.txt', path: '/etc' })).rejects.toThrow();
    await expect(w.h.projectFilesRemove({ projectId: w.pid, name: 'a.txt' })).rejects.toThrow();
    await expect(w.h.projectFilesRemove({ projectId: w.pid, name: 'a.txt', confirm: false })).rejects.toThrow();
    await expect(w.h.projectFilesRead({ projectId: w.pid, name: 'a.txt', max: 5 })).rejects.toThrow();
    await expect(w.h.projectFilesList('nope')).rejects.toThrow();
    const solo = (await w.app.addStandalone(w.t.id, 'Solo', 'private', async () => null))!;
    await expect(w.h.projectFilesList(w.app.store.listStandalone().find((i) => i.id === solo.id)!.projectId)).rejects.toThrow(/standalone/);
    await w.h.projectFilesRename({ projectId: w.pid, name: 'a.txt', newName: 'b.txt' });
    await w.h.projectFilesRemove({ projectId: w.pid, name: 'b.txt', confirm: true });
    expect((await w.h.projectFilesList(w.pid)).files).toEqual([]);
  });
});
