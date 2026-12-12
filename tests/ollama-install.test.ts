import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { OLLAMA_ARCHIVE, createOllamaInstaller } from '../src/core/ollama-install';
import { tempDir } from './helpers';

interface TarEntry { name: string; type?: string; body?: string; link?: string; mode?: number }

function header(e: TarEntry): Buffer {
  const h = Buffer.alloc(512);
  const body = Buffer.from(e.body ?? '');
  h.write(e.name, 0, 100, 'utf8');
  h.write((e.mode ?? 0o644).toString(8).padStart(7, '0') + '\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write(e.type ?? '0', 156);
  if (e.link) h.write(e.link, 157, 100, 'utf8');
  h.write('ustar\0', 257);
  h.write('00', 263);
  h.write('        ', 148);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}

function makeTar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    parts.push(header(e));
    const body = Buffer.from(e.body ?? '');
    if (body.length) parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const GOOD: TarEntry[] = [
  { name: 'bin/', type: '5', mode: 0o755 },
  { name: 'bin/ollama', body: '#!/bin/sh\necho hi\n', mode: 0o4755 },
  { name: 'lib/', type: '5', mode: 0o755 },
  { name: 'lib/ollama/', type: '5', mode: 0o755 },
  { name: 'lib/ollama/libx.so.1', body: 'x' },
  { name: 'lib/ollama/libx.so', type: '2', link: 'libx.so.1' },
];

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const TAG = 'v9.9.9';
const DL = `https://github.com/ollama/ollama/releases/download/${TAG}/${OLLAMA_ARCHIVE}`;

interface Opts {
  archive?: Buffer;
  digest?: string;
  sumDigest?: string;
  claimedSize?: number;
  redirects?: string[]; // extra hops before the archive, in order
  contentLength?: string;
  hang?: boolean;
  binary?: string | null;
  stallMs?: number;
}

function setup(o: Opts = {}) {
  const dataDir = tempDir();
  const archive = o.archive ?? zlib.zstdCompressSync(makeTar(GOOD));
  const digest = o.digest ?? sha(archive);
  const size = o.claimedSize ?? archive.length;
  const hops = [...(o.redirects ?? [])];
  const seen: string[] = [];
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    if (url === 'https://api.github.com/repos/ollama/ollama/releases/latest') {
      return new Response(JSON.stringify({ tag_name: TAG, assets: [{ name: OLLAMA_ARCHIVE, size, digest: `sha256:${digest}` }] }));
    }
    if (url.endsWith('/sha256sum.txt')) {
      return new Response(`${o.sumDigest ?? digest}  ./${OLLAMA_ARCHIVE}\n${'a'.repeat(64)}  ./other.zip\n`);
    }
    if (url === DL || url.startsWith('https://hop')) {
      const next = hops.shift();
      if (next) return new Response(null, { status: 302, headers: { location: next } });
    }
    if (o.hang) {
      const signal = init?.signal;
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(10));
          signal?.addEventListener('abort', () => c.error(new Error('aborted')));
        },
      }), { headers: { 'content-length': String(size) } });
    }
    return new Response(new Uint8Array(archive), { headers: { 'content-length': o.contentLength ?? String(archive.length) } });
  }) as typeof fetch;
  const installer = createOllamaInstaller({
    dataDir,
    findBinary: () => (o.binary === undefined ? null : o.binary),
    fetch: fetchFake,
    freeBytes: async () => 1e15,
    platform: 'linux',
    arch: 'x64',
    stallMs: o.stallMs,
  });
  return { dataDir, installer, seen, archive };
}

const approve = async (i: { plan(): Promise<{ version?: string; sha256?: string }> }) => {
  const p = await i.plan();
  return { version: p.version as string, sha256: p.sha256 as string };
};
const NOPE = { version: '9.9.9', sha256: 'd'.repeat(64) };

async function runToEnd(s: ReturnType<typeof setup>) {
  await s.installer.start(await approve(s.installer));
  await s.installer.done();
  return s.installer.status();
}

const names = (d: string) => fs.readdirSync(d).sort();

describe('ollama installer: plan', () => {
  it('reports an existing binary and nothing else', async () => {
    const s = setup({ binary: '/usr/bin/ollama' });
    expect(await s.installer.plan()).toEqual({ alreadyInstalled: true, binaryPath: '/usr/bin/ollama' });
    expect(s.seen).toEqual([]);
    await expect(s.installer.start(NOPE)).rejects.toThrow(/already installed/);
  });

  it('gives a pinned plan when both checksums agree', async () => {
    const s = setup();
    const p = await s.installer.plan();
    expect(p).toMatchObject({ alreadyInstalled: false, version: '9.9.9', url: DL, sizeBytes: s.archive.length, sha256: sha(s.archive) });
    expect(p.diskNeededBytes).toBe(s.archive.length * 8);
    expect(p.hosts).toContain('release-assets.githubusercontent.com');
  });

  it('errors when the two checksum sources disagree', async () => {
    const s = setup({ sumDigest: 'b'.repeat(64) });
    await expect(s.installer.plan()).rejects.toThrow(/disagree/);
    await expect(s.installer.start(NOPE)).rejects.toThrow(/disagree/);
    expect(s.seen).not.toContain(DL);
  });

  it('refuses other platforms', async () => {
    const i = createOllamaInstaller({ dataDir: tempDir(), findBinary: () => null, fetch: (async () => { throw new Error('no'); }) as typeof fetch, arch: 'arm64', platform: 'linux' });
    await expect(i.plan()).rejects.toThrow(/x86-64/);
  });

  it('refuses when there is not enough disk', async () => {
    const s = setup();
    const i = createOllamaInstaller({ dataDir: s.dataDir, findBinary: () => null, fetch: (async (u: string) => {
      if (u.includes('api.github.com')) return new Response(JSON.stringify({ tag_name: TAG, assets: [{ name: OLLAMA_ARCHIVE, size: 1000, digest: `sha256:${'d'.repeat(64)}` }] }));
      return new Response(`${'d'.repeat(64)}  ./${OLLAMA_ARCHIVE}\n`);
    }) as never, freeBytes: async () => 7999, platform: 'linux', arch: 'x64' });
    await expect(i.start({ version: '9.9.9', sha256: 'd'.repeat(64) })).rejects.toThrow(/disk space/);
    expect(names(s.dataDir)).toEqual([]);
  });
});

describe('ollama installer: download', () => {
  it('installs a good archive', async () => {
    const s = setup({ redirects: ['https://ollama.com/x', 'https://release-assets.githubusercontent.com/y'] });
    // the first hop is the planned URL; follow the allowed chain
    const st = await runToEnd(s);
    expect(st.error).toBeUndefined();
    expect(st.phase).toBe('done');
    const bin = path.join(s.dataDir, 'ollama', 'bin', 'ollama');
    const stat = fs.statSync(bin);
    expect(stat.mode & 0o111).not.toBe(0);
    expect(stat.mode & 0o6000).toBe(0);
    expect(fs.readlinkSync(path.join(s.dataDir, 'ollama', 'lib', 'ollama', 'libx.so'))).toBe('libx.so.1');
    expect(names(s.dataDir)).toEqual(['ollama']);
    expect((await s.installer.plan()).alreadyInstalled).toBe(true);
  });

  it('cleans up and errors on a checksum mismatch', async () => {
    const s = setup({ digest: 'c'.repeat(64), sumDigest: 'c'.repeat(64) });
    const st = await runToEnd(s);
    expect(st.phase).toBe('error');
    expect(st.error).toMatch(/checksum/);
    expect(names(s.dataDir)).toEqual([]);
  });

  it('refuses a non-https redirect', async () => {
    const s = setup({ redirects: ['http://github.com/x'] });
    const st = await runToEnd(s);
    expect(st.phase).toBe('error');
    expect(st.error).toMatch(/non-https/);
    expect(names(s.dataDir)).toEqual([]);
  });

  it('refuses a redirect to a host that is not allowed', async () => {
    const s = setup({ redirects: ['https://evil.example.com/x'] });
    const st = await runToEnd(s);
    expect(st.phase).toBe('error');
    expect(st.error).toMatch(/allow-list/);
    expect(s.seen.some((u) => u.includes('evil.example.com'))).toBe(false);
  });

  it('stops after too many hops', async () => {
    const dataDir = tempDir();
    let n = 0;
    const i = createOllamaInstaller({
      dataDir,
      findBinary: () => null,
      platform: 'linux',
      arch: 'x64',
      freeBytes: async () => 1e15,
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('api.github.com')) return new Response(JSON.stringify({ tag_name: TAG, assets: [{ name: OLLAMA_ARCHIVE, size: 10, digest: `sha256:${'d'.repeat(64)}` }] }));
        if (url.endsWith('sha256sum.txt')) return new Response(`${'d'.repeat(64)}  ./${OLLAMA_ARCHIVE}\n`);
        n++;
        return new Response(null, { status: 302, headers: { location: `https://github.com/loop${n}` } });
      }) as typeof fetch,
    });
    await i.start({ version: '9.9.9', sha256: 'd'.repeat(64) });
    await i.done();
    expect(i.status().error).toMatch(/Too many redirects/);
    expect(n).toBeLessThanOrEqual(6);
  });

  it('aborts when the server length differs from the plan', async () => {
    const s = setup({ contentLength: '5' });
    const st = await runToEnd(s);
    expect(st.phase).toBe('error');
    expect(st.error).toMatch(/bytes/);
    expect(names(s.dataDir)).toEqual([]);
  });

  it('aborts when the body is bigger than the plan', async () => {
    const archive = zlib.zstdCompressSync(makeTar(GOOD));
    const s = setup({ archive, claimedSize: archive.length - 3, digest: sha(archive) });
    const st = await runToEnd(s);
    expect(st.phase).toBe('error');
    expect(names(s.dataDir)).toEqual([]);
  });

  it('cancel removes the partial download', async () => {
    const s = setup({ hang: true });
    await s.installer.start(await approve(s.installer));
    await new Promise((r) => setTimeout(r, 20));
    expect(fs.existsSync(path.join(s.dataDir, 'ollama.partial'))).toBe(true);
    s.installer.cancel();
    await s.installer.done();
    expect(s.installer.status().phase).toBe('cancelled');
    expect(names(s.dataDir)).toEqual([]);
  });

  it('refuses a second start while running', async () => {
    const s = setup({ hang: true });
    const exp = await approve(s.installer);
    await s.installer.start(exp);
    await expect(s.installer.start(exp)).rejects.toThrow(/already running/);
    s.installer.cancel();
    await s.installer.done();
  });

  it('a cancel during planning is honoured: no download, no partial folder', async () => {
    const s = setup();
    const exp = await approve(s.installer);
    s.seen.length = 0;
    const p = s.installer.start(exp);
    s.installer.cancel(); // start() is still waiting for the release info
    await p;
    await s.installer.done();
    expect(s.installer.status().phase).toBe('cancelled');
    expect(s.seen).not.toContain(DL);
    expect(names(s.dataDir)).toEqual([]);
  });

  it('refuses when the fresh plan differs from what was approved', async () => {
    const s = setup();
    const exp = await approve(s.installer);
    await expect(s.installer.start({ ...exp, version: '9.9.8' })).rejects.toThrow(/changed/);
    await expect(s.installer.start({ ...exp, sha256: 'e'.repeat(64) })).rejects.toThrow(/changed/);
    expect(s.installer.status().phase).toBe('idle');
    expect(s.seen).not.toContain(DL);
    expect(names(s.dataDir)).toEqual([]);
  });

  it('aborts a download that stalls', async () => {
    const s = setup({ hang: true, stallMs: 50 });
    await s.installer.start(await approve(s.installer));
    await s.installer.done();
    expect(s.installer.status().phase).toBe('error');
    expect(s.installer.status().error).toMatch(/stalled/);
    expect(names(s.dataDir)).toEqual([]);
  });

  it('keeps the user\'s models and other files when reinstalling', async () => {
    const s = setup();
    fs.mkdirSync(path.join(s.dataDir, 'ollama', 'models', 'blobs'), { recursive: true });
    fs.writeFileSync(path.join(s.dataDir, 'ollama', 'models', 'blobs', 'x'), 'model');
    fs.writeFileSync(path.join(s.dataDir, 'ollama', 'notes.txt'), 'keep');
    fs.mkdirSync(path.join(s.dataDir, 'ollama', 'bin'));
    fs.writeFileSync(path.join(s.dataDir, 'ollama', 'bin', 'old'), 'old'); // old bin, not executable ollama
    const st = await runToEnd(s);
    expect(st.phase).toBe('done');
    expect(fs.readFileSync(path.join(s.dataDir, 'ollama', 'models', 'blobs', 'x'), 'utf8')).toBe('model');
    expect(fs.readFileSync(path.join(s.dataDir, 'ollama', 'notes.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(s.dataDir, 'ollama', 'bin', 'ollama'))).toBe(true);
    expect(fs.existsSync(path.join(s.dataDir, 'ollama', 'bin', 'old'))).toBe(false);
    expect(names(s.dataDir)).toEqual(['ollama']);
  });
});

describe('ollama installer: unpacking', () => {
  async function bad(entries: TarEntry[], re: RegExp) {
    const s = setup({ archive: zlib.zstdCompressSync(makeTar(entries)) });
    const st = await runToEnd(s);
    expect(st.phase).toBe('error');
    expect(st.error).toMatch(re);
    expect(names(s.dataDir)).toEqual([]);
    expect(fs.existsSync(path.join(path.dirname(s.dataDir), 'evil'))).toBe(false);
  }
  const ok: TarEntry = { name: 'bin/ollama', body: 'x', mode: 0o755 };

  it('rejects ../ paths', () => bad([{ name: '../evil', body: 'x' }, ok], /Unsafe/));
  it('rejects nested .. segments', () => bad([{ name: 'a/../../evil', body: 'x' }, ok], /Unsafe/));
  it('rejects absolute paths', () => bad([{ name: '/tmp/evil', body: 'x' }, ok], /absolute/));
  it('rejects backslashes', () => bad([{ name: 'a\\b', body: 'x' }, ok], /backslash/));
  it('rejects symlinks pointing outside', () => bad([{ name: 'l', type: '2', link: '../../evil' }, ok], /outside/));
  it('rejects absolute symlinks', () => bad([{ name: 'l', type: '2', link: '/etc' }, ok], /absolute/));
  it('rejects hard links', () => bad([ok, { name: 'h', type: '1', link: 'bin/ollama' }], /hard link/));
  it('rejects device and fifo entries', async () => {
    await bad([{ name: 'd', type: '3' }, ok], /unsupported/);
    await bad([{ name: 'f', type: '6' }, ok], /unsupported/);
  });
  it('rejects a symlink that climbs out through another link', () => bad([
    { name: 'dir/', type: '5' }, { name: 'dir/up', type: '2', link: '..' }, { name: 'x', type: '2', link: 'dir/up/../..' }, ok,
  ], /unsafe target/));
  it('refuses to write through a symlink made earlier', () => bad([
    { name: 'sub/', type: '5' }, { name: 'link', type: '2', link: 'sub' }, { name: 'link/evil', body: 'x' }, ok,
  ], /not a plain folder/));
  it('refuses to replace a symlink with a file', () => bad([
    { name: 'sub/', type: '5' }, { name: 'link', type: '2', link: 'sub' }, { name: 'link', body: 'x' }, ok,
  ], /EEXIST/));
  it('rejects an archive with no bin/ollama', () => bad([{ name: 'readme', body: 'x' }], /no bin\/ollama/));
  it('rejects a non-executable bin/ollama', () => bad([{ name: 'bin/ollama', body: 'x', mode: 0o644 }], /not an executable/));
});
