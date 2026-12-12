// Imports a .gguf file the user picked into the local Ollama. Window-only: no MCP tool, agent or YOLO path uses this.
// The path comes only from the native picker in the main process and never leaves it. The file is sent only to
// Ollama on this computer (loopback), as a stream; it is never read whole into memory and never executed.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { OLLAMA_URL, isLoopbackUrl } from './localserver.js';
import { freeDiskBytesFor } from './ollama-curated.js';
import type { OllamaModelManager } from './ollama-models.js';
import { checkReadGrant } from './permissions/paths.js';
import type { OllamaImportCandidate, OllamaImportErrorCode, OllamaImportProgress, OllamaImportResult } from '../shared/types.js';

export class OllamaImportError extends Error {
  constructor(public code: OllamaImportErrorCode, text: string) { super(`${code}: ${text}`); }
}

export interface OllamaImporterDeps {
  dataDir: string;
  models: Pick<OllamaModelManager, 'list' | 'show' | 'remove'>;
  /** True when the running server is the user's own Ollama, not the one the app installed. */
  ownServer: () => Promise<boolean>;
  /** Where the server keeps models (for the free-space check). */
  modelsDir: (ownServer: boolean) => string;
  onProgress?: (p: OllamaImportProgress) => void;
  baseUrl?: string;
  fetch?: typeof fetch;
  stallMs?: number;
  /** Test hook: free bytes on the disk. */
  freeBytes?: (dir: string) => Promise<number | null>;
}

export interface OllamaImporter {
  pick(choose: () => Promise<string | null>): Promise<OllamaImportCandidate | null>;
  start(arg: { token: string; name: string; confirm: true; overwrite?: boolean }): Promise<OllamaImportResult>;
  cancel(): void;
}

const MAGIC = Buffer.from('GGUF');
/** Headroom for Ollama's own bookkeeping next to the copy of the file. */
const DISK_MARGIN = 64 * 1024 * 1024;
const MAX_NAME = 64;
const MAX_LINE = 1024 * 1024;
const NAME_RE = /^[a-z0-9][a-z0-9._-]*(:[a-z0-9][a-z0-9._-]*)?$/;

/** An Ollama-style name: lowercase, one optional ":tag", no slashes or other path characters. */
export function validateImportName(name: unknown): string {
  if (typeof name !== 'string' || name.length === 0) throw new OllamaImportError('BAD_NAME', 'The name is empty.');
  if (name.length > MAX_NAME) throw new OllamaImportError('BAD_NAME', `The name is longer than ${MAX_NAME} characters.`);
  if (name.includes('..') || !NAME_RE.test(name)) {
    throw new OllamaImportError('BAD_NAME', 'Use lowercase letters, digits, "." "_" "-", and at most one ":tag" (no slashes or spaces).');
  }
  return name;
}

export function suggestName(fileName: string): string {
  let n = fileName.replace(/\.gguf$/i, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  n = n.slice(0, MAX_NAME).replace(/[^a-z0-9]+$/, '');
  return n || 'imported-model';
}

const withTag = (name: string) => (name.includes(':') ? name : `${name}:latest`);
type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

interface Picked { path: string; dev: number; ino: number; size: number; mtimeMs: number; fileName: string }

export function createOllamaImporter(deps: OllamaImporterDeps): OllamaImporter {
  const baseUrl = (deps.baseUrl ?? OLLAMA_URL).replace(/\/+$/, '');
  if (!isLoopbackUrl(baseUrl)) throw new Error('Ollama address must be on this computer (loopback)');
  const doFetch = deps.fetch ?? fetch;
  const stallMs = deps.stallMs ?? 60000;
  const freeBytesOf = deps.freeBytes ?? freeDiskBytesFor;

  let slot: { token: string; picked: Picked } | null = null;
  let running: AbortController | null = null;

  /** The file's problem, or null. Looks at the link itself first, so a symlink is never followed. */
  function refusal(p: string): string | null {
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { return 'That file does not exist or cannot be read.'; }
    if (st.isSymbolicLink()) return 'That is a link, not a file. Choose the real .gguf file.';
    if (!st.isFile()) return 'That is not a regular file (a folder, device or other special file).';
    const check = checkReadGrant(p, { dataDir: deps.dataDir, others: [] });
    if (!check.ok) return check.reason.replace(/^Refused: /, '');
    return null;
  }

  async function openChecked(p: string): Promise<{ fh: fs.promises.FileHandle; st: fs.Stats }> {
    const why = refusal(p);
    if (why) throw new OllamaImportError('REFUSED', why);
    // Check and open the same resolved path, so a parent link swapped in between cannot redirect the open.
    let real: string;
    try { real = fs.realpathSync(p); } catch { throw new OllamaImportError('REFUSED', 'That file does not exist or cannot be read.'); }
    const whyReal = refusal(real);
    if (whyReal) throw new OllamaImportError('REFUSED', whyReal);
    let fh: fs.promises.FileHandle;
    try { fh = await fs.promises.open(real,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch {
      throw new OllamaImportError('REFUSED', 'The file could not be opened (is it a link?).');
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new OllamaImportError('REFUSED', 'That is not a regular file.');
      const head = Buffer.alloc(4);
      const { bytesRead } = await fh.read(head, 0, 4, 0);
      if (bytesRead < 4 || !head.equals(MAGIC)) throw new OllamaImportError('NOT_GGUF', 'This is not a GGUF model file (it does not start with "GGUF").');
      return { fh, st };
    } catch (e) { await fh.close().catch(() => {}); throw e; }
  }

  async function pick(choose: () => Promise<string | null>): Promise<OllamaImportCandidate | null> {
    const chosen = await choose();
    if (!chosen) return null;
    if (typeof chosen !== 'string' || !path.isAbsolute(chosen)) throw new OllamaImportError('REFUSED', 'That is not a path.');
    if (!/\.gguf$/i.test(chosen)) throw new OllamaImportError('NOT_GGUF', 'The file name does not end in .gguf.');
    const { fh, st } = await openChecked(chosen);
    await fh.close();
    const own = await deps.ownServer();
    const free = await freeBytesOf(deps.modelsDir(own));
    if (free === null) throw new OllamaImportError('IMPORT_FAILED', 'Could not tell how much disk space is free.');
    const fileName = path.basename(chosen);
    slot = { token: randomUUID(), picked: { path: chosen, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, fileName } };
    return { token: slot.token, fileName, sizeBytes: st.size, freeBytes: free, suggestedName: suggestName(fileName), ownServer: own };
  }

  async function readLines(res: Response, onLine: (o: Json) => void, kick: () => void): Promise<void> {
    if (!res.body) throw new OllamaImportError('IMPORT_FAILED', 'Ollama sent no data.');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const handle = (line: string) => {
      if (!line.trim()) return;
      let o: Json;
      try { o = obj(JSON.parse(line)); } catch { throw new OllamaImportError('IMPORT_FAILED', 'Ollama sent a line that is not JSON.'); }
      if (typeof o.error === 'string' && o.error) throw new OllamaImportError('IMPORT_FAILED', o.error);
      onLine(o);
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        kick();
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); handle(line); }
        if (buf.length > MAX_LINE) throw new OllamaImportError('IMPORT_FAILED', 'Ollama sent a line that is too long.');
      }
      handle(buf + dec.decode());
    } catch (e) { void reader.cancel().catch(() => {}); throw e; }
  }

  async function errorText(res: Response): Promise<string> {
    try { const t = (await res.text()).slice(0, 4000); const e = obj(JSON.parse(t)).error; if (typeof e === 'string' && e) return e; } catch { /* default */ }
    return `Ollama replied ${res.status}`;
  }

  async function start(arg: { token: string; name: string; confirm: true; overwrite?: boolean }): Promise<OllamaImportResult> {
    if (arg?.confirm !== true) throw new OllamaImportError('IMPORT_FAILED', 'Importing needs confirmation.');
    if (running) throw new OllamaImportError('IMPORT_FAILED', 'An import is already running.');
    if (!slot || typeof arg.token !== 'string' || arg.token !== slot.token) throw new OllamaImportError('IMPORT_FAILED', 'That file choice is no longer valid. Choose the file again.');
    const name = validateImportName(arg.name);
    const picked = slot.picked;
    const ctl = new AbortController();
    running = ctl; // set before any await: a second call cannot slip in
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stalled = false;
    const kick = () => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; ctl.abort(); }, stallMs); };
    let fh: fs.promises.FileHandle | null = null;
    let existedBefore = true;
    let transferring = false;
    const emit = (status: string, completed: number, total: number) => deps.onProgress?.({ kind: 'import', name, completed, total, status });
    try {
      // Checks that leave the token usable, so the window can fix the problem and call again.
      let up = false;
      try { up = (await doFetch(`${baseUrl}/api/version`, { signal: AbortSignal.timeout(3000), redirect: 'error' })).ok; } catch { /* down */ }
      if (!up) throw new OllamaImportError('SERVER_NOT_RUNNING', 'The local Ollama server is not running. Start it first.');
      const installed = await deps.models.list();
      existedBefore = installed.some((m) => m.name === name || m.name === withTag(name));
      if (existedBefore && arg.overwrite !== true) throw new OllamaImportError('NAME_EXISTS', `A model called "${name}" already exists.`);
      const own = await deps.ownServer();

      // Re-check the file: it may have changed since it was picked.
      const opened = await openChecked(picked.path);
      fh = opened.fh;
      const st = opened.st;
      if (st.ino !== picked.ino || st.dev !== picked.dev || st.size !== picked.size || st.mtimeMs !== picked.mtimeMs) {
        slot = null;
        throw new OllamaImportError('REFUSED', 'The file changed after it was chosen. Choose it again.');
      }
      const free = await freeBytesOf(deps.modelsDir(own));
      if (free === null) throw new OllamaImportError('IMPORT_FAILED', 'Could not tell how much disk space is free.');
      if (st.size + DISK_MARGIN > free) throw new OllamaImportError('TOO_LARGE', `The file is ${st.size} bytes but only ${free} bytes are free.`);

      slot = null; // single use from here on
      transferring = true;
      kick();
      const total = st.size;

      // 1. sha256, streamed.
      const hash = createHash('sha256');
      let done = 0;
      let lastEmit = 0;
      const tick = (status: string, completed: number, force = false) => {
        const now = Date.now();
        if (force || now - lastEmit >= 200) { lastEmit = now; emit(status, completed, total); }
      };
      tick('hashing', 0, true);
      for await (const chunk of fh.createReadStream({ start: 0, autoClose: false, highWaterMark: 1 << 20 })) {
        if (ctl.signal.aborted) break;
        hash.update(chunk as Buffer);
        done += (chunk as Buffer).length;
        kick();
        tick('hashing', done);
      }
      if (ctl.signal.aborted) throw new Error('aborted');
      if (done !== total) throw new OllamaImportError('IMPORT_FAILED', 'The file changed while it was being read.');
      const digest = `sha256:${hash.digest('hex')}`;

      // 2. Upload the blob unless Ollama already has it.
      let have = false;
      try { have = (await doFetch(`${baseUrl}/api/blobs/${digest}`, { method: 'HEAD', signal: ctl.signal, redirect: 'error' })).ok; } catch (e) { if (ctl.signal.aborted) throw e; }
      kick();
      if (!have) {
        let sent = 0;
        const handle = fh;
        async function* chunks() {
          for await (const chunk of handle.createReadStream({ start: 0, autoClose: false, highWaterMark: 1 << 20 })) {
            sent += (chunk as Buffer).length;
            kick();
            tick('uploading', sent);
            yield chunk as Buffer;
          }
        }
        const res = await doFetch(`${baseUrl}/api/blobs/${digest}`, {
          method: 'POST', body: Readable.toWeb(Readable.from(chunks(), { objectMode: false })) as unknown as BodyInit,
          duplex: 'half', signal: ctl.signal, redirect: 'error',
        } as RequestInit);
        if (!res.ok) throw new OllamaImportError('IMPORT_FAILED', await errorText(res));
        await res.arrayBuffer().catch(() => {});
      }
      tick('uploading', total, true);

      // 3. Create the model from the blob.
      kick();
      const res = await doFetch(`${baseUrl}/api/create`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name, files: { [`${name.replace(/[^a-z0-9._-]/g, '-')}.gguf`]: digest }, stream: true }),
        signal: ctl.signal, redirect: 'error',
      });
      if (!res.ok) throw new OllamaImportError('IMPORT_FAILED', await errorText(res));
      let success = false;
      await readLines(res, (o) => {
        if (typeof o.status === 'string') { emit(o.status, total, total); if (o.status === 'success') success = true; }
      }, kick);
      if (!success) throw new OllamaImportError('IMPORT_FAILED', 'Ollama stopped before the model was created.');

      // 4. What did we get?
      let capabilities: string[] = [];
      try { capabilities = (await deps.models.show(name)).capabilities; } catch { /* unknown */ }
      const toolsSupported = capabilities.includes('tools');
      return {
        name, capabilities, toolsSupported,
        ...(toolsSupported ? {} : { note: 'Ollama does not report tool support for this model. Files imported without a chat template often cannot chat properly or call tools, so it may not work for agents.' }),
      };
    } catch (e) {
      // Only problems the user can fix and retry keep the token.
      if (!(e instanceof OllamaImportError) || !['NAME_EXISTS', 'SERVER_NOT_RUNNING', 'TOO_LARGE'].includes(e.code)) slot = null;
      if (e instanceof OllamaImportError) { if (transferring) await cleanup(); throw e; }
      if (ctl.signal.aborted) {
        await cleanup();
        if (stalled) throw new OllamaImportError('IMPORT_FAILED', 'The import stalled: no progress for a minute.');
        throw new OllamaImportError('CANCELLED', 'The import was cancelled.');
      }
      if (transferring) await cleanup();
      throw new OllamaImportError('IMPORT_FAILED', e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(timer);
      await fh?.close().catch(() => {});
      if (running === ctl) running = null;
    }

    /** A model this import began creating is removed again. A model that was there before is left alone. */
    async function cleanup(): Promise<void> {
      if (existedBefore) return;
      try {
        if ((await deps.models.list()).some((m) => m.name === name || m.name === withTag(name))) await deps.models.remove(name);
      } catch { /* best effort */ }
    }
  }

  function cancel(): void { running?.abort(); }

  return { pick, start, cancel };
}
