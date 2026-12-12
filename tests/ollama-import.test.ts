import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createOllamaImporter, suggestName, validateImportName, OllamaImportError } from '../src/core/ollama-import';
import { createOllamaModelManager } from '../src/core/ollama-models';
import { createOllamaRemover } from '../src/core/ollama-remove';
import { createHandlers, dispatch } from '../src/main/handlers';
import type { OllamaImportProgress } from '../src/shared/types';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const gguf = (extra = 'tensor data') => Buffer.concat([Buffer.from('GGUF'), Buffer.from(extra)]);

interface FakeOpts { hang?: 'blob' | 'create'; tools?: boolean; existing?: string[] }

async function fakeOllama(o: FakeOpts = {}) {
  const models = new Set<string>(o.existing ?? []);
  const blobs = new Map<string, Buffer>();
  const calls: string[] = [];
  const creates: unknown[] = [];
  let reached: () => void = () => {};
  const hanging = new Promise<void>((r) => { reached = r; });
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    calls.push(`${req.method} ${url}`);
    const body: Buffer[] = [];
    req.on('data', (c) => body.push(c));
    req.on('end', () => {
      const data = Buffer.concat(body);
      const json = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (url === '/api/version') return json(200, { version: '0.40.22' });
      if (url === '/api/tags') return json(200, { models: [...models].map((name) => ({ name, size: 10, modified_at: '', digest: 'd' })) });
      if (url === '/api/show') return json(200, { capabilities: o.tools ? ['completion', 'tools'] : ['completion'], details: {} });
      if (url === '/api/delete') { const m = JSON.parse(data.toString()).model; if (!models.delete(m)) return json(404, { error: 'not found' }); return json(200, {}); }
      if (url.startsWith('/api/blobs/')) {
        const digest = decodeURIComponent(url.slice('/api/blobs/'.length));
        if (req.method === 'HEAD') { res.writeHead(blobs.has(digest) ? 200 : 404); return res.end(); }
        if (o.hang === 'blob') { reached(); return; }
        if (`sha256:${createHash('sha256').update(data).digest('hex')}` !== digest) return json(400, { error: 'digest mismatch' });
        blobs.set(digest, data);
        res.writeHead(201); return res.end();
      }
      if (url === '/api/create') {
        const j = JSON.parse(data.toString());
        creates.push(j);
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        if (o.hang === 'create') { models.add(`${j.model}:latest`); res.write('{"status":"creating"}\n'); reached(); return; }
        const digest = Object.values(j.files as Record<string, string>)[0] as string;
        if (!blobs.has(digest)) { res.end('{"error":"blob missing"}\n'); return; }
        models.add(j.model.includes(':') ? j.model : `${j.model}:latest`);
        res.write('{"status":"parsing GGUF"}\n');
        res.end('{"status":"success"}\n');
        return;
      }
      json(404, { error: 'nope' });
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { baseUrl, models, blobs, calls, creates, hanging };
}

async function setup(o: FakeOpts & { free?: number | null; own?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ollama-import-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const fake = await fakeOllama(o);
  const progress: OllamaImportProgress[] = [];
  const models = createOllamaModelManager({ baseUrl: fake.baseUrl });
  const importer = createOllamaImporter({
    dataDir, models, baseUrl: fake.baseUrl, ownServer: async () => o.own ?? false,
    modelsDir: (own) => (own ? path.join(root, 'user-models') : path.join(dataDir, 'ollama', 'models')),
    onProgress: (p) => progress.push(p),
    freeBytes: async () => (o.free === undefined ? 1e12 : o.free),
    stallMs: 5000,
  });
  const file = (name: string, content: Buffer = gguf()) => { const p = path.join(root, name); fs.writeFileSync(p, content); return p; };
  const pick = (p: string) => importer.pick(async () => p);
  return { root, dataDir, fake, importer, progress, file, pick, models };
}

const reject = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as Error; } throw new Error('expected a rejection'); };

describe('names', () => {
  it('suggests a safe name from the file name', () => {
    expect(suggestName('Llama-3.2 3B Q4_K_M.gguf')).toBe('llama-3.2-3b-q4_k_m');
    expect(suggestName('ÉÉ.GGUF')).toBe('imported-model');
    expect(suggestName('a'.repeat(200) + '.gguf').length).toBeLessThanOrEqual(64);
    expect(() => validateImportName(suggestName('weird name!!.gguf'))).not.toThrow();
  });
  it('accepts Ollama-style names and refuses the rest', () => {
    for (const ok of ['mymodel', 'my-model:7b', 'a.b_c-d:q4_0']) expect(validateImportName(ok)).toBe(ok);
    for (const bad of ['', 'My', 'a/b', '../x', 'a..b', '-a', 'a b', 'a:b:c', 'a:', ':a', 'a\\b', 'a'.repeat(65), 'x\0y', 'x\ny']) {
      expect(() => validateImportName(bad), JSON.stringify(bad)).toThrow(/^BAD_NAME: /);
    }
  });
});

describe('pick', () => {
  it('returns null when the user cancels', async () => {
    const s = await setup();
    expect(await s.importer.pick(async () => null)).toBeNull();
  });
  it('describes a real GGUF file, with no path in it', async () => {
    const s = await setup({ free: 5000, own: true });
    const p = s.file('My Model.gguf');
    const c = (await s.pick(p))!;
    expect(c).toMatchObject({ fileName: 'My Model.gguf', sizeBytes: gguf().length, freeBytes: 5000, suggestedName: 'my-model', ownServer: true });
    expect(JSON.stringify(c)).not.toContain(s.root);
    expect(c.token.length).toBeGreaterThan(10);
  });
  it('checks the magic bytes, not just the name', async () => {
    const s = await setup();
    expect((await reject(s.pick(s.file('fake.gguf', Buffer.from('GGUX....'))))).message).toMatch(/^NOT_GGUF: /);
    expect((await reject(s.pick(s.file('short.gguf', Buffer.from('GG'))))).message).toMatch(/^NOT_GGUF: /);
    expect((await reject(s.pick(s.file('model.bin', gguf())))).message).toMatch(/^NOT_GGUF: /);
  });
  it('refuses a symlink, a folder, a device and a missing file', async () => {
    const s = await setup();
    const real = s.file('real.gguf');
    const link = path.join(s.root, 'link.gguf');
    fs.symlinkSync(real, link);
    expect((await reject(s.pick(link))).message).toMatch(/^REFUSED: .*link/);
    const dir = path.join(s.root, 'dir.gguf');
    fs.mkdirSync(dir);
    expect((await reject(s.pick(dir))).message).toMatch(/^REFUSED: /);
    expect((await reject(s.pick('/dev/null'))).message).toMatch(/^(NOT_GGUF|REFUSED): /);
    expect((await reject(s.pick(path.join(s.root, 'gone.gguf')))).message).toMatch(/^REFUSED: /);
    expect((await reject(s.pick('relative.gguf'))).message).toMatch(/^REFUSED: /);
  });
  it('refuses files in the app data folder, in login folders, and with secret-looking names', async () => {
    const s = await setup();
    fs.writeFileSync(path.join(s.dataDir, 'x.gguf'), gguf());
    expect((await reject(s.pick(path.join(s.dataDir, 'x.gguf')))).message).toMatch(/^REFUSED: /);
    const ssh = path.join(os.homedir(), '.ssh', 'x.gguf');
    expect((await reject(s.pick(ssh))).message).toMatch(/^REFUSED: /);
    expect((await reject(s.pick(s.file('credentials.gguf')))).message).toMatch(/^REFUSED: /);
  });
  it('fails clearly when free space is unknown', async () => {
    const s = await setup({ free: null });
    expect((await reject(s.pick(s.file('a.gguf')))).message).toMatch(/^IMPORT_FAILED: /);
  });
});

describe('start', () => {
  it('imports: hashes, uploads once, creates, and reports capabilities', async () => {
    const s = await setup({ tools: false });
    const p = s.file('a.gguf');
    const c = (await s.pick(p))!;
    const r = await s.importer.start({ token: c.token, name: 'mine', confirm: true });
    expect(r).toMatchObject({ name: 'mine', capabilities: ['completion'], toolsSupported: false });
    expect(r.note).toMatch(/chat template/);
    const digest = `sha256:${createHash('sha256').update(gguf()).digest('hex')}`;
    expect(s.fake.blobs.get(digest)).toEqual(gguf());
    expect(s.fake.creates).toEqual([{ model: 'mine', files: { 'mine.gguf': digest }, stream: true }]);
    expect(s.fake.models.has('mine:latest')).toBe(true);
    expect(s.fake.calls.filter((x) => x.startsWith('POST /api/blobs'))).toHaveLength(1);
    expect(s.progress.map((x) => x.status)).toEqual(expect.arrayContaining(['hashing', 'uploading', 'success']));
    expect(s.progress.every((x) => x.kind === 'import' && x.name === 'mine')).toBe(true);
    expect(fs.readFileSync(p)).toEqual(gguf()); // the user's file is untouched
  });
  it('reports tool support when Ollama says so, and skips the upload if Ollama has the blob', async () => {
    const s = await setup({ tools: true });
    const digest = `sha256:${createHash('sha256').update(gguf()).digest('hex')}`;
    s.fake.blobs.set(digest, gguf());
    const c = (await s.pick(s.file('a.gguf')))!;
    const r = await s.importer.start({ token: c.token, name: 'm:7b', confirm: true });
    expect(r).toMatchObject({ toolsSupported: true, capabilities: ['completion', 'tools'] });
    expect(r.note).toBeUndefined();
    expect(s.fake.calls.some((x) => x.startsWith('POST /api/blobs'))).toBe(false);
  });
  it('a token works once', async () => {
    const s = await setup();
    const c = (await s.pick(s.file('a.gguf')))!;
    await s.importer.start({ token: c.token, name: 'one', confirm: true });
    expect((await reject(s.importer.start({ token: c.token, name: 'two', confirm: true }))).message).toMatch(/^IMPORT_FAILED: /);
    expect(s.fake.models.has('two:latest')).toBe(false);
    expect((await reject(s.importer.start({ token: 'made-up', name: 'two', confirm: true }))).message).toMatch(/^IMPORT_FAILED: /);
  });
  it('a new pick replaces the old token', async () => {
    const s = await setup();
    const a = (await s.pick(s.file('a.gguf')))!;
    const b = (await s.pick(s.file('b.gguf')))!;
    expect((await reject(s.importer.start({ token: a.token, name: 'x', confirm: true }))).message).toMatch(/^IMPORT_FAILED: /);
    await s.importer.start({ token: b.token, name: 'x', confirm: true });
  });
  it('refuses a bad name and keeps the token', async () => {
    const s = await setup();
    const c = (await s.pick(s.file('a.gguf')))!;
    expect((await reject(s.importer.start({ token: c.token, name: '../evil', confirm: true }))).message).toMatch(/^BAD_NAME: /);
    await s.importer.start({ token: c.token, name: 'fine', confirm: true });
  });
  it('NAME_EXISTS unless overwrite, and keeps the token for the retry', async () => {
    const s = await setup({ existing: ['mine:latest'] });
    const c = (await s.pick(s.file('a.gguf')))!;
    expect((await reject(s.importer.start({ token: c.token, name: 'mine', confirm: true }))).message).toMatch(/^NAME_EXISTS: /);
    expect(s.fake.creates).toEqual([]);
    const r = await s.importer.start({ token: c.token, name: 'mine', confirm: true, overwrite: true });
    expect(r.name).toBe('mine');
    expect(s.fake.creates).toHaveLength(1);
  });
  it('TOO_LARGE when the disk is too small', async () => {
    const s = await setup({ free: 100 });
    const c = (await s.pick(s.file('a.gguf')))!;
    expect((await reject(s.importer.start({ token: c.token, name: 'x', confirm: true }))).message).toMatch(/^TOO_LARGE: /);
    expect(s.fake.calls.some((x) => x.startsWith('POST'))).toBe(false);
  });
  it('SERVER_NOT_RUNNING when nothing answers', async () => {
    const s = await setup();
    const c = (await s.pick(s.file('a.gguf')))!;
    const dead = createOllamaImporter({
      dataDir: s.dataDir, models: s.models, baseUrl: 'http://127.0.0.1:1', ownServer: async () => false, modelsDir: () => s.root, freeBytes: async () => 1e12,
    });
    const c2 = (await dead.pick(async () => s.file('b.gguf')))!;
    expect((await reject(dead.start({ token: c2.token, name: 'x', confirm: true }))).message).toMatch(/^SERVER_NOT_RUNNING: /);
    expect(c.token).not.toBe(c2.token);
  });
  it('refuses a file that was swapped or changed after the pick', async () => {
    const s = await setup();
    const p = s.file('a.gguf');
    const c = (await s.pick(p))!;
    fs.writeFileSync(p, gguf('a different and longer body'));
    expect((await reject(s.importer.start({ token: c.token, name: 'x', confirm: true }))).message).toMatch(/^REFUSED: /);
    const c2 = (await s.pick(p))!;
    fs.rmSync(p);
    fs.symlinkSync(s.file('other.gguf'), p);
    expect((await reject(s.importer.start({ token: c2.token, name: 'x', confirm: true }))).message).toMatch(/^REFUSED: /);
    expect(s.fake.calls.some((x) => x.startsWith('POST'))).toBe(false);
  });
  it('needs confirm and refuses a second import while one runs', async () => {
    const s = await setup({ hang: 'blob' });
    const c = (await s.pick(s.file('a.gguf')))!;
    expect((await reject(s.importer.start({ token: c.token, name: 'x' } as never))).message).toMatch(/confirm/i);
    const first = s.importer.start({ token: c.token, name: 'x', confirm: true });
    const firstErr = reject(first);
    await s.fake.hanging;
    expect((await reject(s.importer.start({ token: c.token, name: 'y', confirm: true }))).message).toMatch(/already running/);
    s.importer.cancel();
    expect((await firstErr).message).toMatch(/^CANCELLED: /);
  });
  it('cancel during the upload stops it and leaves no model', async () => {
    const s = await setup({ hang: 'blob' });
    const c = (await s.pick(s.file('a.gguf')))!;
    const run = reject(s.importer.start({ token: c.token, name: 'x', confirm: true }));
    await s.fake.hanging;
    s.importer.cancel();
    expect((await run).message).toMatch(/^CANCELLED: /);
    expect(s.fake.models.size).toBe(0);
    expect(s.fake.creates).toEqual([]);
  });
  it('cancel during hashing leaves no model and uploads nothing', async () => {
    const s = await setup();
    const c = (await s.pick(s.file('a.gguf', gguf('x'.repeat(8 * 1024 * 1024)))))!;
    const run = reject(s.importer.start({ token: c.token, name: 'x', confirm: true }));
    s.importer.cancel();
    expect((await run).message).toMatch(/^CANCELLED: /);
    expect(s.fake.models.size).toBe(0);
    expect(s.fake.creates).toEqual([]);
    expect(s.fake.blobs.size).toBe(0);
  });
  it('refuses when a parent folder is swapped for a link after the pick', async () => {
    const s = await setup();
    const dir = path.join(s.root, 'd');
    fs.mkdirSync(dir);
    const p = path.join(dir, 'a.gguf');
    fs.writeFileSync(p, gguf());
    const c = (await s.pick(p))!;
    const other = path.join(s.root, 'd2');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'a.gguf'), gguf());
    fs.renameSync(dir, path.join(s.root, 'd-old'));
    fs.symlinkSync(other, dir);
    expect((await reject(s.importer.start({ token: c.token, name: 'x', confirm: true }))).message).toMatch(/^REFUSED: /);
    expect(s.fake.calls.some((x) => x.startsWith('POST'))).toBe(false);
  });
  it('cancel during create removes the half-made model', async () => {
    const s = await setup({ hang: 'create' });
    const c = (await s.pick(s.file('a.gguf')))!;
    const run = reject(s.importer.start({ token: c.token, name: 'half', confirm: true }));
    await s.fake.hanging;
    s.importer.cancel();
    expect((await run).message).toMatch(/^CANCELLED: /);
    expect(s.fake.models.has('half:latest')).toBe(false);
  });
  it('cancel during an overwrite never removes the model that was there before', async () => {
    const s = await setup({ hang: 'create', existing: ['keep:latest'] });
    const c = (await s.pick(s.file('a.gguf')))!;
    const run = reject(s.importer.start({ token: c.token, name: 'keep', confirm: true, overwrite: true }));
    await s.fake.hanging;
    s.importer.cancel();
    expect((await run).message).toMatch(/^CANCELLED: /);
    expect(s.fake.models.has('keep:latest')).toBe(true);
  });
  it('a failed create is IMPORT_FAILED with the server\'s message', async () => {
    const s = await setup();
    const c = (await s.pick(s.file('a.gguf')))!;
    s.fake.blobs.clear();
    // Make the server forget the blob after upload by replacing create's view of it.
    const orig = s.fake.blobs.set.bind(s.fake.blobs);
    s.fake.blobs.set = ((k: string, v: Buffer) => { orig(k, v); s.fake.blobs.delete(k); return s.fake.blobs; }) as never;
    const e = await reject(s.importer.start({ token: c.token, name: 'x', confirm: true }));
    expect(e).toBeInstanceOf(OllamaImportError);
    expect(e.message).toBe('IMPORT_FAILED: blob missing');
    expect(s.fake.models.size).toBe(0);
  });
  it('refuses a non-loopback Ollama address', () => {
    expect(() => createOllamaImporter({ dataDir: '/x', models: {} as never, baseUrl: 'http://example.com:11434', ownServer: async () => false, modelsDir: () => '/x' })).toThrow(/loopback/);
  });
});

describe('window only', () => {
  it('validates arguments, and the picker runs in the main process', async () => {
    const calls: string[] = [];
    const importer = {
      pick: async (choose: () => Promise<string | null>) => { calls.push(`pick:${await choose()}`); return null; },
      start: async (a: unknown) => { calls.push(`start:${JSON.stringify(a)}`); return { name: 'x', capabilities: [], toolsSupported: false }; },
      cancel: () => { calls.push('cancel'); },
    };
    const h = createHandlers({ store: {} } as never, {
      keys: {} as never, pickFolder: async () => null, pickFile: async (_t, ext) => `/picked.${ext?.[0]}`, changed: () => {}, ollamaImporter: importer as never,
    });
    const ok = { token: 't', name: 'n', confirm: true };
    const bads = [[], [{}], [{ ...ok, confirm: false }], [{ ...ok, confirm: 'true' }], [{ ...ok, path: '/etc/passwd' }], [{ ...ok, token: '' }],
      [{ ...ok, overwrite: 'yes' }], [{ ...ok, name: 'x'.repeat(201) }], [ok, 'x'], ['t']];
    for (const bad of bads) expect(await dispatch(h, 'ollamaImportStart', bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
    expect(await dispatch(h, 'ollamaImportPick', ['/etc/passwd'])).toMatchObject({ ok: false });
    expect(await dispatch(h, 'ollamaImportCancel', [{}])).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
    expect(await dispatch(h, 'ollamaImportPick', [])).toMatchObject({ ok: true });
    expect(await dispatch(h, 'ollamaImportStart', [{ ...ok, overwrite: true }])).toMatchObject({ ok: true });
    expect(await dispatch(h, 'ollamaImportCancel', [])).toMatchObject({ ok: true });
    expect(calls).toEqual(['pick:/picked.gguf', `start:${JSON.stringify({ ...ok, overwrite: true })}`, 'cancel']);
    const bare = createHandlers({ store: {} } as never, { keys: {} as never, pickFolder: async () => null, changed: () => {} });
    expect(await dispatch(bare, 'ollamaImportPick', [])).toMatchObject({ ok: false });
  });
  it('no agent-facing code mentions the importer', () => {
    const roots = ['src/core/mcp', 'src/core/runtime', 'src/core/permissions', 'src/core/sandbox', 'src/core/calls.ts', 'src/core/orchestrator.ts', 'src/core/context'];
    const files: string[] = [];
    const walk = (p: string) => {
      if (fs.statSync(p).isDirectory()) for (const f of fs.readdirSync(p)) walk(path.join(p, f));
      else if (p.endsWith('.ts')) files.push(p);
    };
    for (const r of roots) walk(path.resolve(__dirname, '..', r));
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) expect(fs.readFileSync(f, 'utf8'), f).not.toMatch(/ollama-import|OllamaImport|ollamaImport/i);
  });
});

describe('removal of the app\'s Ollama', () => {
  it('removes imported models in the app store and never the user\'s .gguf', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ollama-import-rm-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, 'data');
    const store = path.join(dataDir, 'ollama', 'models');
    fs.mkdirSync(path.join(store, 'manifests', 'registry.ollama.ai', 'library', 'mine'), { recursive: true });
    fs.mkdirSync(path.join(store, 'blobs'), { recursive: true });
    fs.writeFileSync(path.join(store, 'manifests', 'registry.ollama.ai', 'library', 'mine', 'latest'), '{}');
    fs.writeFileSync(path.join(store, 'blobs', 'sha256-abc'), gguf());
    const source = path.join(root, 'source.gguf');
    fs.writeFileSync(source, gguf());
    const remover = createOllamaRemover({
      dataDir,
      installer: { status: () => ({ phase: 'done', receivedBytes: 0, totalBytes: 0 }) },
      models: { pullStatus: () => ({ phase: 'idle', model: null, status: '', completedBytes: 0, totalBytes: 0 }) },
      localServer: { status: async () => ({ startedByApp: false }), stop: async () => {} },
    });
    expect((await remover.plan()).items).toContain('Downloaded models (1)');
    await remover.remove({ confirm: true });
    expect(fs.existsSync(path.join(dataDir, 'ollama'))).toBe(false);
    expect(fs.readFileSync(source)).toEqual(gguf());
  });
});
