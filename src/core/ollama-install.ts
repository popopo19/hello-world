// In-app Ollama install: download the official release archive into the app's data folder,
// check its checksum, and unpack it with our own tar reader. No root, no shell, no system tar.
// Network, zstd and disk-space checks are injectable so tests use fakes.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, pipeline, type Transform } from 'node:stream';
import zlib from 'node:zlib';
import type { OllamaInstallPlan, OllamaInstallState } from '../shared/types';

export const OLLAMA_ARCHIVE = 'ollama-linux-amd64.tar.zst';
export const OLLAMA_DOWNLOAD_HOSTS = ['github.com', 'ollama.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'];
const API_HOSTS = ['api.github.com'];
const API_URL = 'https://api.github.com/repos/ollama/ollama/releases/latest';
const MAX_HOPS = 5;
const MAX_ARCHIVE_BYTES = 3 * 1024 ** 3;
const MAX_UNPACKED_BYTES = 20 * 1024 ** 3;
const MAX_ENTRIES = 50_000;
const DISK_FACTOR = 8;
const MAX_META_BYTES = 1024 * 1024;

export interface OllamaInstallerDeps {
  dataDir: string;
  findBinary: (name: string) => string | null;
  fetch?: typeof fetch;
  /** Makes a zstd decompressor. Defaults to Node's own. */
  zstd?: () => Transform;
  /** Free bytes on the disk that holds this folder. Defaults to statfs. */
  freeBytes?: (dir: string) => Promise<number>;
  platform?: string;
  arch?: string;
  now?: () => number;
  /** Abort a download that gets no bytes for this long. Default 60 s. */
  stallMs?: number;
}

export interface OllamaInstaller {
  plan(): Promise<OllamaInstallPlan>;
  /**
   * Re-plans, and refuses (phase stays idle) if the fresh plan is not the one the user approved.
   * Then downloads and unpacks in the background. Throws if it cannot start.
   */
  start(expected: { version: string; sha256: string }): Promise<void>;
  status(): OllamaInstallState;
  cancel(): void;
  /** Resolves when the current run has finished (for tests). Never rejects. */
  done(): Promise<void>;
}

class CancelledError extends Error {}
class MismatchError extends Error {}

/** Reads a response body as text, failing if it is longer than max bytes. */
async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) throw new Error('A server reply was larger than allowed');
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

function hostOk(url: URL, allow: string[]): boolean {
  return url.protocol === 'https:' && !url.username && !url.password && allow.includes(url.hostname.toLowerCase());
}

async function fetchFollow(f: typeof fetch, start: string, allow: string[], signal?: AbortSignal): Promise<Response> {
  let url = start;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    let u: URL;
    try { u = new URL(url); } catch { throw new Error(`Bad address: ${url}`); }
    if (u.protocol !== 'https:') throw new Error(`Refused a non-https address: ${u.protocol}//${u.hostname}`);
    if (!hostOk(u, allow)) throw new Error(`Refused a host that is not on the allow-list: ${u.hostname}`);
    const res = await f(u.toString(), { redirect: 'manual', signal, headers: { 'user-agent': 'hello-world' } });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) throw new Error('A redirect had no location');
      url = new URL(loc, u).toString();
      continue;
    }
    if (!res.ok) throw new Error(`Download server answered ${res.status} for ${u.hostname}`);
    return res;
  }
  throw new Error(`Too many redirects (more than ${MAX_HOPS})`);
}

// ---------- tar ----------

class ByteReader {
  private buf: Buffer = Buffer.alloc(0);
  private done = false;
  constructor(private it: AsyncIterator<Buffer>) {}
  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const r = await this.it.next();
    if (r.done) { this.done = true; return false; }
    this.buf = this.buf.length ? Buffer.concat([this.buf, r.value]) : r.value;
    return true;
  }
  /** Exactly n bytes; null if the stream ended before the first byte. */
  async readExact(n: number): Promise<Buffer | null> {
    while (this.buf.length < n) {
      if (!(await this.fill())) {
        if (this.buf.length === 0) return null;
        throw new Error('The archive ended in the middle of an entry');
      }
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async body(n: number, sink: (b: Buffer) => Promise<void> | void): Promise<void> {
    let left = n;
    while (left > 0) {
      if (this.buf.length === 0 && !(await this.fill())) throw new Error('The archive ended in the middle of a file');
      const take = Math.min(left, this.buf.length);
      const chunk = this.buf.subarray(0, take);
      this.buf = this.buf.subarray(take);
      left -= take;
      await sink(chunk);
    }
  }
}

function cstr(b: Buffer): string {
  const i = b.indexOf(0);
  return b.subarray(0, i < 0 ? b.length : i).toString('utf8');
}

function octal(b: Buffer): number {
  if ((b[0] ?? 0) & 0x80) {
    let v = (b[0] ?? 0) & 0x7f;
    for (let i = 1; i < b.length; i++) v = v * 256 + (b[i] ?? 0);
    if (!Number.isSafeInteger(v)) throw new Error('Bad number in tar header');
    return v;
  }
  const s = cstr(b).trim();
  if (s === '') return 0;
  if (!/^[0-7]+$/.test(s)) throw new Error('Bad number in tar header');
  return parseInt(s, 8);
}

function parsePax(b: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < b.length) {
    const sp = b.indexOf(0x20, i);
    if (sp < 0) throw new Error('Bad pax header');
    const len = parseInt(b.subarray(i, sp).toString('ascii'), 10);
    if (!Number.isInteger(len) || len <= sp - i + 1 || i + len > b.length) throw new Error('Bad pax header');
    const rec = b.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Splits an entry name into safe segments. Throws on anything that could escape. */
function safeSegments(name: string, what: string): string[] {
  if (name.includes('\0')) throw new Error(`Unsafe ${what} (NUL): ${JSON.stringify(name)}`);
  if (name.includes('\\')) throw new Error(`Unsafe ${what} (backslash): ${JSON.stringify(name)}`);
  if (name.startsWith('/')) throw new Error(`Unsafe ${what} (absolute): ${name}`);
  const segs = name.split('/');
  if (segs.includes('..')) throw new Error(`Unsafe ${what} ('..'): ${name}`);
  return segs.filter((s) => s !== '' && s !== '.');
}

function within(root: string, p: string): boolean {
  return p === root || p.startsWith(root + path.sep);
}

async function unpackTar(src: AsyncIterator<Buffer>, target: string, isCancelled: () => void): Promise<void> {
  const r = new ByteReader(src);
  await fs.promises.mkdir(target, { recursive: true });
  const root = path.resolve(target);
  let entries = 0;
  let total = 0;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;

  // Makes each folder in turn, refusing to go through anything that is not a plain folder.
  const ensureDir = async (segs: string[]): Promise<string> => {
    let cur = root;
    for (const s of segs) {
      cur = path.join(cur, s);
      let st: fs.Stats | null = null;
      try { st = await fs.promises.lstat(cur); } catch { st = null; }
      if (!st) await fs.promises.mkdir(cur, { mode: 0o755 });
      else if (!st.isDirectory()) throw new Error(`Refused to write through ${path.relative(root, cur)}, which is not a plain folder`);
    }
    if (!within(root, cur)) throw new Error('Path leaves the target folder');
    return cur;
  };

  for (;;) {
    isCancelled();
    const h = await r.readExact(512);
    if (!h) break;
    if (h.every((x) => x === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : (h[i] ?? 0);
    if (sum !== octal(h.subarray(148, 156))) throw new Error('The archive has a damaged header');

    const type = String.fromCharCode(h[156] || 0x30);
    let size = octal(h.subarray(124, 136));
    let pad = (512 - (size % 512)) % 512;

    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      if (size > MAX_META_BYTES) throw new Error('Oversized tar metadata');
      const chunks: Buffer[] = [];
      await r.body(size, (b) => { chunks.push(Buffer.from(b)); });
      if (pad) await r.readExact(pad);
      const data = Buffer.concat(chunks);
      if (type === 'x') pax = parsePax(data);
      else if (type === 'L') longName = cstr(data);
      else if (type === 'K') longLink = cstr(data);
      continue;
    }

    let name = cstr(h.subarray(0, 100));
    if (h.subarray(257, 262).toString('ascii') === 'ustar') {
      const prefix = cstr(h.subarray(345, 500));
      if (prefix) name = `${prefix}/${name}`;
    }
    let linkname = cstr(h.subarray(157, 257));
    if (longName !== undefined) name = longName;
    if (longLink !== undefined) linkname = longLink;
    if (pax.path !== undefined) name = pax.path;
    if (pax.linkpath !== undefined) linkname = pax.linkpath;
    if (pax.size !== undefined) size = parseInt(pax.size, 10);
    const mode = octal(h.subarray(100, 108)) & 0o777; // drops setuid, setgid and sticky
    pax = {}; longName = undefined; longLink = undefined;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Bad size in tar header');
    pad = (512 - (size % 512)) % 512; // after the PAX size override

    if (++entries > MAX_ENTRIES) throw new Error('The archive has too many entries');
    const segs = safeSegments(name, 'path');

    if (type === '5') {
      if (size) throw new Error('A folder entry has a body');
      if (segs.length === 0) continue;
      const dir = await ensureDir(segs);
      await fs.promises.chmod(dir, mode | 0o700);
      continue;
    }

    if (type === '2') {
      if (size) throw new Error('A symlink entry has a body');
      if (segs.length === 0) throw new Error('A symlink with no name');
      if (!linkname || linkname.includes('\0') || linkname.includes('\\')) throw new Error(`Unsafe symlink target in ${name}`);
      if (linkname.startsWith('/')) throw new Error(`Symlink ${name} points to an absolute path`);
      const lsegs = linkname.split('/').filter((s) => s !== '' && s !== '.');
      // '..' only at the start, so a link can never climb back out through another link.
      let k = 0;
      while (lsegs[k] === '..') k++;
      if (lsegs.slice(k).includes('..')) throw new Error(`Symlink ${name} has an unsafe target`);
      const parent = await ensureDir(segs.slice(0, -1));
      if (!within(root, path.resolve(parent, linkname))) throw new Error(`Symlink ${name} points outside the install folder`);
      await fs.promises.symlink(linkname, path.join(parent, segs[segs.length - 1] as string));
      continue;
    }

    if (type === '0') {
      if (segs.length === 0) throw new Error('A file with no name');
      total += size;
      if (total > MAX_UNPACKED_BYTES) throw new Error('The archive unpacks to more than the allowed size');
      const parent = await ensureDir(segs.slice(0, -1));
      const file = path.join(parent, segs[segs.length - 1] as string);
      // 'wx' fails on anything that already exists, including a symlink.
      const fh = await fs.promises.open(file, 'wx', 0o600);
      try {
        await r.body(size, async (b) => { isCancelled(); await fh.write(b); });
        await fh.chmod(mode);
      } finally {
        await fh.close();
      }
      if (pad) await r.readExact(pad);
      continue;
    }

    if (type === '1') throw new Error(`Refused a hard link in the archive: ${name}`);
    throw new Error(`Refused an unsupported entry type '${type}' in the archive: ${name}`);
  }
}

// ---------- installer ----------

export function createOllamaInstaller(deps: OllamaInstallerDeps): OllamaInstaller {
  const doFetch = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const finalDir = path.join(deps.dataDir, 'ollama');
  const partialDir = path.join(deps.dataDir, 'ollama.partial');
  const ownBinary = path.join(finalDir, 'bin', 'ollama');
  const freeBytes = deps.freeBytes ?? (async (dir: string) => {
    const s = await fs.promises.statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  });
  const makeZstd = deps.zstd ?? (() => (zlib as unknown as { createZstdDecompress: () => Transform }).createZstdDecompress());

  let state: OllamaInstallState = { phase: 'idle', receivedBytes: 0, totalBytes: 0 };
  let running = false;
  let controller: AbortController | null = null;
  let cancelled = false;
  let runPromise: Promise<void> = Promise.resolve();

  const ownInstalled = (): boolean => {
    try {
      const st = fs.statSync(ownBinary);
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch { return false; }
  };

  const isLink = (p: string): boolean => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
  const removePartial =() => { fs.rmSync(partialDir, { recursive: true, force: true }); };

  const stallMs = deps.stallMs ?? 60_000;

  async function plan(signal?: AbortSignal): Promise<OllamaInstallPlan> {
    const found = deps.findBinary('ollama');
    if (found) return { alreadyInstalled: true, binaryPath: found };
    if (ownInstalled()) return { alreadyInstalled: true, binaryPath: ownBinary };
    if (platform !== 'linux' || arch !== 'x64') {
      throw new Error(`The in-app install only supports Linux on x86-64 (this is ${platform}/${arch}). Install Ollama yourself.`);
    }
    const apiRes = await fetchFollow(doFetch, API_URL, API_HOSTS, signal);
    let rel: { tag_name?: unknown; assets?: { name?: unknown; size?: unknown; digest?: unknown }[] };
    try { rel = JSON.parse(await readCapped(apiRes, MAX_META_BYTES)); } catch (e) {
      if (signal?.aborted) throw e;
      throw new Error(e instanceof Error && /larger/.test(e.message) ? e.message : 'The release API gave an unreadable reply');
    }
    if (!rel || typeof rel !== 'object') throw new Error('The release API gave an unreadable reply');
    const tag = typeof rel.tag_name === 'string' ? rel.tag_name : '';
    if (!/^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(tag)) throw new Error('The latest release has an unexpected version name');
    const asset = (rel.assets ?? []).find((a) => a.name === OLLAMA_ARCHIVE);
    if (!asset) throw new Error(`Release ${tag} has no ${OLLAMA_ARCHIVE}`);
    const size = asset.size;
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) throw new Error('The release has no usable file size');
    if (size > MAX_ARCHIVE_BYTES) throw new Error('The release archive is larger than the allowed 3 GiB');
    const digest = typeof asset.digest === 'string' ? /^sha256:([0-9a-f]{64})$/i.exec(asset.digest)?.[1]?.toLowerCase() : undefined;
    if (!digest) throw new Error('The release API gave no sha256 checksum');

    const sumUrl = `https://github.com/ollama/ollama/releases/download/${tag}/sha256sum.txt`;
    const sumRes = await fetchFollow(doFetch, sumUrl, OLLAMA_DOWNLOAD_HOSTS, signal);
    const sumText = await readCapped(sumRes, MAX_META_BYTES);
    let fileSum: string | undefined;
    for (const line of sumText.split('\n')) {
      const m = /^([0-9a-fA-F]{64})\s+\*?(?:\.\/)?(\S+)\s*$/.exec(line);
      if (m && m[2] === OLLAMA_ARCHIVE) fileSum = (m[1] as string).toLowerCase();
    }
    if (!fileSum) throw new Error('sha256sum.txt has no entry for the archive');
    if (fileSum !== digest) throw new Error('The two checksum sources disagree, so nothing was downloaded');

    return {
      alreadyInstalled: false,
      version: tag.slice(1),
      url: `https://github.com/ollama/ollama/releases/download/${tag}/${OLLAMA_ARCHIVE}`,
      hosts: [...OLLAMA_DOWNLOAD_HOSTS],
      file: OLLAMA_ARCHIVE,
      sizeBytes: size,
      diskNeededBytes: size * DISK_FACTOR,
      sha256: digest,
      checksumSource: 'GitHub release API digest and sha256sum.txt (both agree)',
    };
  }

  async function download(p: OllamaInstallPlan, archive: string, signal: AbortSignal): Promise<void> {
    const size = p.sizeBytes as number;
    const res = await fetchFollow(doFetch, p.url as string, OLLAMA_DOWNLOAD_HOSTS, signal);
    const cl = res.headers.get('content-length');
    if (cl !== null && Number(cl) !== size) throw new Error(`The server says the file is ${cl} bytes, but ${size} were expected`);
    if (!res.body) throw new Error('The download had no body');
    const hash = createHash('sha256');
    const fh = await fs.promises.open(archive, 'wx', 0o600);
    const reader = res.body.getReader();
    try {
      for (;;) {
        let timer: NodeJS.Timeout | undefined;
        const stall = new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`The download stalled (no data for ${Math.round(stallMs / 1000)} s)`)), stallMs);
        });
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try { chunk = await Promise.race([reader.read(), stall]); } finally { clearTimeout(timer); }
        const { done, value } = chunk;
        if (done) break;
        state.receivedBytes += value.length;
        if (state.receivedBytes > size) throw new Error('The download is larger than expected, so it was stopped');
        hash.update(value);
        await fh.write(value);
      }
    } finally {
      await fh.close();
      reader.cancel().catch(() => {});
    }
    if (state.receivedBytes !== size) throw new Error(`The download stopped early (${state.receivedBytes} of ${size} bytes)`);
    state.phase = 'verifying';
    if (hash.digest('hex') !== p.sha256) throw new Error('The downloaded file does not match its checksum, so it was deleted');
  }

  /**
   * Replaces only bin/ and lib/ in the install folder. Anything else there (the user's pulled
   * models in 'models', for one) is never touched. The old bin/lib go to a trash folder inside
   * the partial folder and come back if the swap fails.
   */
  function swapIn(out: string): void {
    const trash = path.join(partialDir, 'old');
    fs.mkdirSync(trash, { recursive: true });
    fs.mkdirSync(finalDir, { recursive: true });
    const moved: string[] = [];
    const placed: string[] = [];
    try {
      for (const n of ['bin', 'lib']) {
        const cur = path.join(finalDir, n);
        if (fs.existsSync(cur) || isLink(cur)) { fs.renameSync(cur, path.join(trash, n)); moved.push(n); }
        const fresh = path.join(out, n);
        if (fs.existsSync(fresh) || isLink(fresh)) { fs.renameSync(fresh, cur); placed.push(n); }
      }
    } catch (e) {
      for (const n of placed) { try { fs.renameSync(path.join(finalDir, n), path.join(out, n)); } catch { /* best effort */ } }
      for (const n of moved) { try { fs.renameSync(path.join(trash, n), path.join(finalDir, n)); } catch { /* best effort */ } }
      throw e;
    }
  }

  async function run(p: OllamaInstallPlan, ctl: AbortController): Promise<void> {
    const check = () => { if (cancelled) throw new CancelledError('cancelled'); };
    try {
      const archive = path.join(partialDir, OLLAMA_ARCHIVE);
      const out = path.join(partialDir, 'unpacked');
      await download(p, archive, ctl.signal);
      check();
      state.phase = 'unpacking';
      const sink = new PassThrough();
      const rs = fs.createReadStream(archive);
      pipeline(rs, makeZstd(), sink, () => {});
      try {
        await unpackTar(sink[Symbol.asyncIterator]() as AsyncIterator<Buffer>, out, check);
      } finally {
        sink.destroy();
        rs.destroy();
      }
      check();
      const bin = path.join(out, 'bin', 'ollama');
      let st: fs.Stats;
      try { st = await fs.promises.lstat(bin); } catch { throw new Error('The archive has no bin/ollama'); }
      if (!st.isFile() || (st.mode & 0o111) === 0) throw new Error('bin/ollama in the archive is not an executable file');
      swapIn(out);
      removePartial();
      state.phase = 'done';
    } catch (e) {
      removePartial();
      if (cancelled || e instanceof CancelledError) {
        state.phase = 'cancelled';
      } else {
        state.phase = 'error';
        state.error = e instanceof Error ? e.message : String(e);
      }
    } finally {
      running = false;
      controller = null;
    }
  }

  async function start(expected: { version: string; sha256: string }): Promise<void> {
    if (running) throw new Error('An install is already running');
    running = true;
    cancelled = false;
    const ctl = new AbortController();
    controller = ctl;
    const prev = state;
    const stopIfCancelled = () => { if (cancelled) throw new CancelledError('cancelled'); };
    try {
      const p = await plan(ctl.signal);
      stopIfCancelled();
      if (p.alreadyInstalled) throw new Error('Ollama is already installed');
      if (p.version !== expected.version || p.sha256 !== expected.sha256?.toLowerCase()) {
        throw new MismatchError('The release changed since you approved it, so nothing was downloaded. Review the new details and try again.');
      }
      await fs.promises.mkdir(deps.dataDir, { recursive: true });
      stopIfCancelled();
      const free = await freeBytes(deps.dataDir);
      stopIfCancelled();
      if (free < (p.diskNeededBytes as number)) {
        const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
        throw new Error(`Not enough free disk space: ${gb(p.diskNeededBytes as number)} GB needed, ${gb(free)} GB free`);
      }
      removePartial();
      stopIfCancelled();
      await fs.promises.mkdir(partialDir, { mode: 0o700 });
      if (cancelled) { removePartial(); throw new CancelledError('cancelled'); }
      state = { phase: 'downloading', receivedBytes: 0, totalBytes: p.sizeBytes as number };
      runPromise = run(p, ctl);
    } catch (e) {
      running = false;
      controller = null;
      if (cancelled || e instanceof CancelledError) {
        removePartial();
        state = { phase: 'cancelled', receivedBytes: 0, totalBytes: 0 };
        return;
      }
      if (e instanceof MismatchError) { state = prev; throw e; }
      state = { phase: 'error', receivedBytes: 0, totalBytes: 0, error: e instanceof Error ? e.message : String(e) };
      throw e;
    }
  }

  return {
    plan,
    start,
    status: () => ({ ...state }),
    cancel() {
      if (!running) return;
      cancelled = true;
      state.phase = 'cancelled';
      controller?.abort();
      removePartial();
    },
    done: () => runPromise,
  };
}
