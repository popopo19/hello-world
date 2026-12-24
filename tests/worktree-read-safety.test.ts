import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it, vi } from 'vitest';
import { IMAGE_MAX_BYTES } from '../src/core/permissions/safe-open';
import type { RuntimeContext } from '../src/core/runtime/types';
import { FakeRuntime, perms, setup, sh } from './helpers';

type Result = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };
type Call = (tool: string, args: object) => Promise<Result>;

/** Runs `body` as the reader, mid-run, with a Peer worktree and an outside folder holding secrets. */
async function asReader<T>(body: (call: Call, w: { peer: string; outside: string; own: string }) => Promise<T>, o: { images?: boolean; mode?: 'allow' | 'ask' } = {}) {
  let out!: T;
  const w = { peer: '', outside: '', own: '' };
  const loop = async (c: RuntimeContext) => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('src/core/mcp/bridge.mjs'), c.mcpSocket] }));
    try { out = await body((name, args) => client.callTool({ name, arguments: args as Record<string, unknown> }) as Promise<Result>, w); }
    finally { await client.close(); }
    return 'ok';
  };
  const s = await setup({
    permissions: perms({ read_files: 'allow', ...(o.mode === 'ask' ? {} : { read_worktrees: 'allow' }) }),
    runtime: () => new class extends FakeRuntime {
      override capabilities() { return { ...super.capabilities(), images: o.images ?? true }; }
    }(loop),
  });
  const peer = await s.app.addAgent(s.project.id, s.t.id, 'Peer');
  w.peer = fs.realpathSync(peer.worktreePath);
  w.own = s.agent.worktreePath;
  w.outside = path.join(s.dir, 'outside');
  fs.mkdirSync(w.outside);
  fs.writeFileSync(path.join(w.outside, 'f.txt'), 'OUTSIDE');
  fs.mkdirSync(path.join(w.peer, 'sub'));
  fs.writeFileSync(path.join(w.peer, 'sub/f.txt'), 'inside');
  fs.writeFileSync(path.join(w.peer, '.env'), 'SECRET');
  fs.mkdirSync(path.join(w.peer, '.ssh'));
  fs.writeFileSync(path.join(w.peer, '.ssh/f.txt'), 'SECRET');
  const run = s.app.startRun(s.agent.id, 'x');
  return { s, w, run, done: async () => { const r = await run.finished; expect(r.error).toBeNull(); return out; } };
}

/** Calls `swap` once, just before the app opens the path ending in `at`. */
function swapAt(at: string, swap: () => void) {
  const open = fs.openSync;
  let done = false;
  return vi.spyOn(fs, 'openSync').mockImplementation((p, ...rest) => {
    if (!done && String(p).startsWith('/proc/self/fd/') && String(p).endsWith(at)) { done = true; swap(); }
    return open(p, ...(rest as [number]));
  });
}

const link = (from: string, to: string) => { fs.renameSync(from, `${from}.was`); fs.symlinkSync(to, from); };

describe('reading another worktree while it changes', () => {
  const swaps: [string, string, (w: { peer: string; outside: string }) => void][] = [
    ['the file for a link outside', '/f.txt', (w) => link(path.join(w.peer, 'sub/f.txt'), path.join(w.outside, 'f.txt'))],
    ['the file for a link to a secret file', '/f.txt', (w) => link(path.join(w.peer, 'sub/f.txt'), path.join(w.peer, '.env'))],
    ['the parent folder for a link outside (before it is opened)', '/sub', (w) => link(path.join(w.peer, 'sub'), w.outside)],
    ['the parent folder for a link outside (after it is opened)', '/f.txt', (w) => link(path.join(w.peer, 'sub'), w.outside)],
    ['the parent folder for a link to a secret folder', '/sub', (w) => link(path.join(w.peer, 'sub'), path.join(w.peer, '.ssh'))],
    ['the worktree itself for a link', '/peer', (w) => link(w.peer, w.outside)],
    ['the file for a FIFO', '/f.txt', (w) => { fs.rmSync(path.join(w.peer, 'sub/f.txt')); execFileSync('mkfifo', [path.join(w.peer, 'sub/f.txt')]); }],
    ['the file for a hard link to a secret', '/f.txt', (w) => { fs.rmSync(path.join(w.peer, 'sub/f.txt')); fs.linkSync(path.join(w.peer, '.env'), path.join(w.peer, 'sub/f.txt')); }],
  ];
  it.each(swaps)('refuses a swap of %s', async (_name, at, swap) => {
    let spy: ReturnType<typeof swapAt> | undefined;
    const t = await asReader(async (call, w) => {
      spy = swapAt(at, () => swap(w));
      try { return await call('read_file', { path: path.join(w.peer, 'sub/f.txt') }); } finally { spy.mockRestore(); }
    });
    const r = await t.done();
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).not.toMatch(/OUTSIDE|SECRET/);
  });

  it('refuses a file moved after it was opened', async () => {
    const t = await asReader(async (call, w) => {
      const real = fs.readlinkSync;
      const spy = vi.spyOn(fs, 'readlinkSync').mockImplementationOnce(((p: string) => {
        fs.renameSync(path.join(w.peer, 'sub/f.txt'), path.join(w.peer, 'sub/g.txt'));
        return real(p);
      }) as typeof fs.readlinkSync);
      try { return await call('read_file', { path: path.join(w.peer, 'sub/f.txt') }); } finally { spy.mockRestore(); }
    });
    expect((await t.done()).isError).toBe(true);
  });

  it('list_files shows no names from outside or a secret folder when a parent is swapped while it walks', async () => {
    const t = await asReader(async (call, w) => {
      fs.mkdirSync(path.join(w.peer, 'sub/deep'));
      fs.mkdirSync(path.join(w.outside, 'deep'));
      fs.writeFileSync(path.join(w.outside, 'deep/leaked-name'), 'x');
      const spy = swapAt('/deep', () => link(path.join(w.peer, 'sub'), w.outside));
      try { return await call('list_files', { path: w.peer }); } finally { spy.mockRestore(); }
    });
    const r = await t.done();
    expect(r.content[0]!.text).not.toContain('leaked-name');
    expect(r.content[0]!.text).not.toContain('.env');
  });
});

describe('images through read_file', () => {
  const PNG = Buffer.from('\x89PNG\r\n\x1a\nrest', 'latin1');
  const files: Record<string, Buffer> = {
    'a.bin': PNG, 'b.png': Buffer.from('not an image'), 'c': Buffer.from('\xff\xd8\xff\xe0x', 'latin1'), 'd': Buffer.from('GIF89a..'),
    'e': Buffer.from('RIFF\0\0\0\0WEBPxx'), 'f.svg': Buffer.from('<svg/>'),
    'big.png': Buffer.concat([PNG, Buffer.alloc(1_500_000)]), 'huge.png': Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES)]),
  };
  const readAll = (call: Call, w: { peer: string }) => (async () => {
    const out: Record<string, Result> = {};
    for (const [name, data] of Object.entries(files)) {
      fs.writeFileSync(path.join(w.peer, name), data);
      out[name] = await call('read_file', { path: path.join(w.peer, name) });
    }
    return out;
  })();

  it('returns images by content, mid-run; SVG and fakes are text; over the cap is refused; the read is audit-logged', async () => {
    const t = await asReader(readAll);
    const out = await t.done();
    const image = (name: string) => out[name]!.content.find((c) => c.type === 'image');
    expect(image('a.bin')).toEqual({ type: 'image', mimeType: 'image/png', data: PNG.toString('base64') });
    expect(image('c')!.mimeType).toBe('image/jpeg');
    expect(image('d')!.mimeType).toBe('image/gif');
    expect(image('e')!.mimeType).toBe('image/webp');
    expect(image('big.png')).toBeTruthy();
    expect(out['a.bin']!.content[0]!.text).toContain('untrusted');
    expect(out['b.png']!.content).toEqual([{ type: 'text', text: 'not an image' }]);
    expect(out['f.svg']!.content).toEqual([{ type: 'text', text: '<svg/>' }]);
    expect(out['huge.png']).toMatchObject({ isError: true });
    expect(image('huge.png')).toBeUndefined();
    expect(t.s.app.store.listAudit(t.run.run.id).some((a) => a.action.startsWith('read_file ') && a.action.includes("Peer's worktree"))).toBe(true);
  });

  it('a runtime that cannot show images gets a plain message and no bytes', async () => {
    const t = await asReader(async (call, w) => { fs.writeFileSync(path.join(w.peer, 'a.png'), PNG); return call('read_file', { path: path.join(w.peer, 'a.png') }); }, { images: false });
    const r = await t.done();
    expect(r.content).toHaveLength(1);
    expect(r.content[0]!.text).toContain('cannot show you images');
    expect(r.content[0]!.text).not.toContain(PNG.toString('base64'));
  });

  it('under Ask: the image arrives after approval', async () => {
    const t = await asReader(async (call, w) => { fs.writeFileSync(path.join(w.peer, 'a.png'), PNG); return call('read_file', { path: path.join(w.peer, 'a.png') }); }, { mode: 'ask' });
    await vi.waitFor(() => expect(t.s.app.approvals.list()).toHaveLength(1), { timeout: 5000 });
    t.s.app.approvals.resolve(t.s.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    expect((await t.done()).content.map((c) => c.type)).toEqual(['text', 'image']);
  });
});

describe('git authors', () => {
  it('tells same-named agents apart by team name and id', async () => {
    const s = await setup({
      permissions: perms({ git_commit: 'allow' }),
      loop: async (c) => {
        fs.writeFileSync(path.join(c.worktree, 'n.txt'), 'n');
        const client = new Client({ name: 'test', version: '1' });
        await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('src/core/mcp/bridge.mjs'), c.mcpSocket] }));
        try { await client.callTool({ name: 'git_commit', arguments: { message: 'm', reason: 'r' } }); } finally { await client.close(); }
        return 'ok';
      },
    });
    const author = () => sh(s.repo, 'log', '-1', '--format=%an <%ae>', s.agent.branch).trim();
    await s.app.startRun(s.agent.id, 'x').finished;
    expect(author()).toBe(`Worker <worker+${s.agent.id.slice(0, 8)}@hello-world.invalid>`);
  });
});
