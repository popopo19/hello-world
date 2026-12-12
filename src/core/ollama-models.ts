import { OLLAMA_URL, isLoopbackUrl } from './localserver.js';
import type { OllamaModelDetails, OllamaModelInfo, OllamaPullState } from '../shared/types.js';

/** Manages models on the local Ollama server. Loopback only; used by the window, never by agents. */
export interface OllamaModelManager {
  list(): Promise<OllamaModelInfo[]>;
  show(name: string): Promise<OllamaModelDetails>;
  pull(name: string): void;
  pullStatus(): OllamaPullState;
  pullCancel(): void;
  remove(name: string): Promise<{ freedBytes: number }>;
  /** Cancels any pull; later pull() calls throw. */
  close(): void;
}

const MAX_JSON = 4 * 1024 * 1024;
const MAX_LINE = 1024 * 1024;
const TIMEOUT_MS = 15000;

export function validateModelName(name: string): string {
  if (typeof name !== 'string' || name.length === 0) throw new Error('Model name is empty');
  if (name.length > 200) throw new Error('Model name is too long');
  if (name.startsWith('-')) throw new Error('Model name must not start with "-"');
  if (name.includes('..')) throw new Error('Model name must not contain ".."');
  if (!/^[A-Za-z0-9._:/@-]+$/.test(name)) throw new Error('Model name has characters that are not allowed');
  return name;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

const IDLE: OllamaPullState = { phase: 'idle', model: null, status: '', completedBytes: 0, totalBytes: 0 };

export function createOllamaModelManager(deps: { baseUrl?: string; fetch?: typeof fetch; stallMs?: number } = {}): OllamaModelManager {
  const baseUrl = (deps.baseUrl ?? OLLAMA_URL).replace(/\/+$/, '');
  if (!isLoopbackUrl(baseUrl)) throw new Error('Ollama address must be on this computer (loopback)');
  const doFetch = deps.fetch ?? fetch;

  let state: OllamaPullState = { ...IDLE };
  let controller: AbortController | null = null;
  let closed = false;
  const stallMs = deps.stallMs ?? 60000;

  async function readCapped(res: Response, cap: number): Promise<string> {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > cap) { void reader.cancel().catch(() => {}); throw new Error('Response from Ollama is too large'); }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async function call(method: string, path: string, body?: unknown): Promise<Json> {
    const res = await doFetch(baseUrl + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error',
    });
    const text = await readCapped(res, MAX_JSON);
    let json: Json = {};
    try { json = text ? obj(JSON.parse(text)) : {}; } catch { if (res.ok) throw new Error('Ollama sent a reply that is not JSON'); }
    if (!res.ok) throw new Error(str(json.error) ?? `Ollama replied ${res.status}`);
    return json;
  }

  // Ollama lists models with an explicit tag; a name with no tag in its last path part means ":latest".
  function withTag(name: string): string {
    const last = name.slice(name.lastIndexOf('/') + 1);
    return last.includes(':') ? name : `${name}:latest`;
  }

  async function list(): Promise<OllamaModelInfo[]> {
    const j = await call('GET', '/api/tags');
    const models = Array.isArray(j.models) ? j.models : [];
    const out: OllamaModelInfo[] = [];
    for (const m of models) {
      const o = obj(m);
      const name = str(o.name) ?? str(o.model);
      if (!name) continue;
      out.push({ name, sizeBytes: num(o.size), modifiedAt: str(o.modified_at) ?? '', digest: str(o.digest) ?? '' });
    }
    return out;
  }

  async function show(name: string): Promise<OllamaModelDetails> {
    validateModelName(name);
    const j = await call('POST', '/api/show', { model: name });
    const d = obj(j.details);
    const info = obj(j.model_info);
    let contextLength: number | undefined;
    for (const [k, v] of Object.entries(info)) {
      if (k.endsWith('.context_length') && typeof v === 'number' && v > 0) { contextLength = v; break; }
    }
    let sizeBytes = 0;
    const tagged = withTag(name);
    try { sizeBytes = (await list()).find((m) => m.name === name || m.name === tagged)?.sizeBytes ?? 0; } catch { /* size is optional */ }
    const license = str(j.license);
    return {
      name, sizeBytes,
      family: str(d.family), parameterSize: str(d.parameter_size), quantization: str(d.quantization_level), format: str(d.format),
      contextLength,
      capabilities: Array.isArray(j.capabilities) ? j.capabilities.filter((c): c is string => typeof c === 'string') : [],
      license: license && license.length > 20000 ? license.slice(0, 20000) : license,
    };
  }

  function pull(name: string): void {
    validateModelName(name);
    if (closed) throw new Error('The model manager is closed');
    if (state.phase === 'pulling') throw new Error('A download is already running');
    const ctl = new AbortController();
    controller = ctl;
    state = { phase: 'pulling', model: name, status: 'starting', completedBytes: 0, totalBytes: 0 };
    void run(name, ctl);
  }

  async function run(name: string, ctl: AbortController): Promise<void> {
    const layers = new Map<string, { total: number; completed: number }>();
    const live = () => controller === ctl && state.phase === 'pulling';
    const fail = (error: string) => { if (live()) state = { ...state, phase: 'error', status: 'error', error }; };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const kick = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { fail('Download stalled: no data from Ollama'); ctl.abort(); }, stallMs);
    };
    try {
      kick();
      const res = await doFetch(baseUrl + '/api/pull', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name, stream: true }),
        signal: ctl.signal,
        redirect: 'error',
      });
      if (!res.ok) {
        let msg = `Ollama replied ${res.status}`;
        try { msg = str(obj(JSON.parse(await readCapped(res, MAX_JSON))).error) ?? msg; } catch { /* keep default */ }
        return fail(msg);
      }
      if (!res.body) return fail('Ollama sent no data');
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let success = false;
      const handle = (line: string): string | null => {
        if (!line.trim()) return null;
        let o: Json;
        try { o = obj(JSON.parse(line)); } catch { return 'Ollama sent a line that is not JSON'; }
        if (str(o.error)) return str(o.error)!;
        const status = str(o.status) ?? state.status;
        const digest = str(o.digest);
        if (digest && typeof o.total === 'number') layers.set(digest, { total: num(o.total), completed: num(o.completed) });
        let completed = 0, total = 0;
        for (const l of layers.values()) { completed += Math.min(l.completed, l.total); total += l.total; }
        if (status === 'success') success = true;
        if (live()) state = { ...state, status, completedBytes: completed, totalBytes: total };
        return null;
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        kick();
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.length > MAX_LINE) { void reader.cancel().catch(() => {}); return fail('Ollama sent a line that is too long'); }
          const err = handle(line);
          if (err) { void reader.cancel().catch(() => {}); return fail(err); }
        }
        if (buf.length > MAX_LINE) { void reader.cancel().catch(() => {}); return fail('Ollama sent a line that is too long'); }
      }
      buf += dec.decode();
      const err = handle(buf);
      if (err) return fail(err);
      if (!success) return fail('The download ended before it finished');
      if (live()) state = { ...state, phase: 'done', status: 'success', completedBytes: state.totalBytes };
    } catch (e) {
      if (ctl.signal.aborted) return;
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(timer);
    }
  }

  function pullCancel(): void {
    if (state.phase !== 'pulling' || !controller) return;
    state = { ...state, phase: 'cancelled', status: 'cancelled' };
    controller.abort();
  }

  function close(): void {
    closed = true;
    pullCancel();
  }

  async function remove(name: string): Promise<{ freedBytes: number }> {
    validateModelName(name);
    name = withTag(name);
    const found = (await list()).find((m) => m.name === name);
    if (!found) throw new Error('Model not found');
    try {
      await call('DELETE', '/api/delete', { model: name });
    } catch (e) {
      if (e instanceof Error && /not found/i.test(e.message)) throw new Error('Model not found');
      throw e;
    }
    return { freedBytes: found.sizeBytes };
  }

  return { list, show, pull, pullStatus: () => ({ ...state }), pullCancel, remove, close };
}
