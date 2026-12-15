import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';

export interface WebDeps {
  fetch?: typeof fetch;
  lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
}

export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
export const TIMEOUT_MS = 15_000;
export const USER_AGENT = 'Mozilla/5.0 (compatible; HelloWorldAgent)';

const TEXT_TYPES = ['application/xhtml+xml', 'application/json', 'application/xml'];

function ipv4Blocked(ip: string): boolean {
  const p = ip.split('.').map(Number);
  const [a, b, c] = p as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Parse an IPv6 address into 8 groups, or null. */
function parseIpv6(ip: string): number[] | null {
  let s = ip.split('%')[0]!;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const o = v4[1]!.split('.').map(Number);
    s = s.slice(0, -v4[1]!.length) + ((o[0]! << 8) | o[1]!).toString(16) + ':' + ((o[2]! << 8) | o[3]!).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** True if this literal IP address must not be contacted. Unparseable addresses are blocked. */
export function isBlockedAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return ipv4Blocked(ip);
  if (family !== 6) return true;
  const g = parseIpv6(ip);
  if (!g) return true;
  const allZeroPrefix = g.slice(0, 5).every((x) => x === 0);
  if (allZeroPrefix && g[5] === 0 && g[6] === 0 && g[7]! <= 1) return true; // :: and ::1
  // IPv4-mapped (::ffff:a.b.c.d) and deprecated IPv4-compatible (::a.b.c.d)
  if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
    return ipv4Blocked(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  }
  // IPv4-translated (::ffff:0:a.b.c.d)
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) {
    return ipv4Blocked(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  }
  if (g[0] === 0x2002) return true; // 6to4 2002::/16
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo 2001::/32
  // NAT64 64:ff9b::/96 embeds an IPv4 address
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return ipv4Blocked(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  }
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** Parse and validate a URL for the agent: http/https only, no credentials. */
export function parseWebUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error(`"${raw.slice(0, 200)}" is not a valid web address.`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http and https addresses can be read.');
  if (u.username || u.password) throw new Error('Addresses with a user name or password in them are not allowed.');
  return u;
}

const refused = (host: string) => new Error(`The address ${host} is a local or private network address, so it was not contacted.`);

/**
 * Check a URL's host. Literal IPs and every DNS answer must be public.
 * This is an early, plain refusal. It is not what protects against DNS rebinding: the default fetch
 * (`guardedFetch`) connects through `guardedLookup`, which resolves and rejects blocked addresses in the
 * connection itself, so the socket can never reach a private IP even if DNS changes after this check.
 * An injected `deps.fetch` only gets this pre-check (the caller owns its connection).
 */
async function checkHost(u: URL, lookup: NonNullable<WebDeps['lookup']>): Promise<void> {
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) throw new Error('The address has no host name.');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) throw refused(host);
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw refused(host);
    return;
  }
  let answers: { address: string; family: number }[];
  try { answers = await lookup(host); } catch { throw new Error(`The host ${host} could not be found.`); }
  if (!answers.length) throw new Error(`The host ${host} could not be found.`);
  if (answers.some((a) => isBlockedAddress(a.address))) throw refused(host);
}

type Answer = { address: string; family: number };

/**
 * A `dns.lookup`-compatible function for sockets: resolves, and fails if ANY answer is blocked.
 * The socket connects to exactly the addresses returned here.
 */
export function createGuardedLookup(resolve: (host: string) => Promise<Answer[]> = (h) => dns.promises.lookup(h, { all: true })) {
  return (hostname: string, options: unknown, cb: (...a: unknown[]) => void): void => {
    const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true;
    resolve(hostname).then(
      (answers) => {
        if (!answers.length) return cb(new Error(`The host ${hostname} could not be found.`));
        if (answers.some((a) => isBlockedAddress(a.address))) return cb(refused(hostname));
        if (all) cb(null, answers);
        else cb(null, answers[0]!.address, answers[0]!.family);
      },
      (e: unknown) => cb(e instanceof Error ? e : new Error('lookup failed')),
    );
  };
}

/** The default fetch: node http(s) with the guarded lookup, so the connection cannot reach a private address. */
export const guardedFetch: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);
    const lib = url.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const req = lib.request(
      url,
      { method: init?.method ?? 'GET', headers, lookup: createGuardedLookup() as never, signal: init?.signal ?? undefined },
      (res) => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) v.forEach((x) => h.append(k, x)); else if (v !== undefined) h.set(k, v);
        }
        resolve(new Response(Readable.toWeb(res) as unknown as ReadableStream, { status: res.statusCode ?? 502, headers: h }));
      },
    );
    req.on('error', reject);
    if (typeof init?.body === 'string') req.write(init.body);
    req.end();
  });

export interface SafeResponse {
  url: string;
  status: number;
  contentType: string;
  /** Empty when the status was not 2xx (body not read). */
  text: string;
  /** Bytes dropped because the body went over the cap. */
  bodyCut: boolean;
}

export interface SafeGetOptions {
  /** POST form fields (application/x-www-form-urlencoded). */
  form?: Record<string, string>;
}

function decode(bytes: Uint8Array, contentType: string): string {
  const cs = /charset=["']?([\w.:-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
  try { return new TextDecoder(cs).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
}

async function readCapped(res: Response): Promise<{ bytes: Uint8Array; cut: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), cut: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > MAX_BODY_BYTES) {
      chunks.push(value.slice(0, MAX_BODY_BYTES - total));
      total = MAX_BODY_BYTES;
      cut = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const bytes = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { bytes.set(c, o); o += c.length; }
  return { bytes, cut };
}

function isTextType(ct: string): boolean {
  const t = ct.split(';')[0]!.trim().toLowerCase();
  return !t || t.startsWith('text/') || TEXT_TYPES.includes(t) || /^application\/[\w.+-]+\+(json|xml)$/.test(t);
}

/** Fetch a public text page, safely. Throws plain Errors. */
export async function safeGet(rawUrl: string, signal: AbortSignal, deps: WebDeps = {}, opts: SafeGetOptions = {}): Promise<SafeResponse> {
  const doFetch = deps.fetch ?? guardedFetch;
  const lookup = deps.lookup ?? ((h: string) => dns.promises.lookup(h, { all: true }));
  const sig = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  let u = parseWebUrl(rawUrl);
  let form = opts.form;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await checkHost(u, lookup);
      const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.1' };
      const init: RequestInit = { method: 'GET', headers, redirect: 'manual', credentials: 'omit', signal: sig };
      if (form) {
        init.method = 'POST';
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = new URLSearchParams(form).toString();
      }
      const res = await doFetch(u.href, init);
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        await res.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}), so the page was not read.`);
        u = parseWebUrl(new URL(res.headers.get('location')!, u).href);
        if (res.status !== 307 && res.status !== 308) form = undefined;
        continue;
      }
      const contentType = res.headers.get('content-type') ?? '';
      if (res.status < 200 || res.status >= 300) {
        await res.body?.cancel().catch(() => {});
        return { url: u.href, status: res.status, contentType, text: '', bodyCut: false };
      }
      if (!isTextType(contentType)) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`That address is not a text page (content type ${contentType.split(';')[0]!.trim()}), so it was not read.`);
      }
      const { bytes, cut } = await readCapped(res);
      return { url: u.href, status: res.status, contentType, text: decode(bytes, contentType), bodyCut: cut };
    }
    throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}), so the page was not read.`);
  } catch (e) {
    if (signal.aborted) throw new Error('The request was cancelled.');
    if (sig.aborted) throw new Error(`The page did not answer within ${TIMEOUT_MS / 1000} seconds.`);
    if (e instanceof Error && e.message.length < 300 && !/^fetch failed$/i.test(e.message)) {
      // Our own messages are plain; network errors get a generic honest wording below.
      if (isOwn(e)) throw e;
    }
    throw new Error('The page could not be reached (network error).');
  }
}

const OWN = [
  /^"/, /^Only http/, /^Addresses with/, /^The address /, /^The host /, /^Too many redirects/, /^That address is not/,
];
function isOwn(e: Error): boolean {
  return OWN.some((r) => r.test(e.message));
}
