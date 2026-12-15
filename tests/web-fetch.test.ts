import { describe, expect, it, vi } from 'vitest';
import { describeWebUrl, webFetch } from '../src/core/web';
import { htmlToText } from '../src/core/web/html-text';
import { parseDdgResults } from '../src/core/web/search';
import { createGuardedLookup, guardedFetch,isBlockedAddress } from '../src/core/web/safe-fetch';

type Handler = (url: string, init: RequestInit) => Response;
const sig = () => new AbortController().signal;
const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

function web(handler: Handler, hosts: Record<string, string[]> = {}) {
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => handler(String(url), init ?? {}));
  const lookup = vi.fn(async (h: string) => (hosts[h] ?? ['93.184.216.34']).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  return { fetch: fetch as unknown as typeof globalThis.fetch, lookup, calls: fetch };
}

describe('web_fetch safety', () => {
  it.each([
    'http://localhost/', 'http://foo.localhost/', 'http://printer.local/', 'http://127.0.0.1/', 'http://10.1.2.3/',
    'http://172.16.0.1/', 'http://172.31.255.255/', 'http://192.168.1.1/', 'http://169.254.169.254/latest', 'http://100.64.0.1/',
    'http://0.0.0.0/', 'http://224.0.0.1/', 'http://[::1]/', 'http://[fc00::1]/', 'http://[fd12:3456::1]/', 'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[::ffff:192.168.0.1]/', 'http://2130706433/',
  ])('refuses %s without connecting', async (u) => {
    const w = web(() => html('x'));
    await expect(webFetch(u, sig(), w)).rejects.toThrow(/local or private/);
    expect(w.calls).not.toHaveBeenCalled();
  });

  it('refuses a name where any address is private', async () => {
    const w = web(() => html('x'), { 'evil.example': ['93.184.216.34', '10.0.0.5'] });
    await expect(webFetch('https://evil.example/', sig(), w)).rejects.toThrow(/local or private/);
    expect(w.calls).not.toHaveBeenCalled();
  });

  it('allows public addresses', () => {
    expect(isBlockedAddress('93.184.216.34')).toBe(false);
    expect(isBlockedAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    expect(isBlockedAddress('::ffff:8.8.8.8')).toBe(false);
    expect(isBlockedAddress('172.32.0.1')).toBe(false);
  });

  it('refuses non-http schemes and credentials', async () => {
    const w = web(() => html('x'));
    await expect(webFetch('file:///etc/passwd', sig(), w)).rejects.toThrow(/http and https/);
    await expect(webFetch('ftp://example.com/', sig(), w)).rejects.toThrow(/http and https/);
    await expect(webFetch('https://user:pw@example.com/', sig(), w)).rejects.toThrow(/user name/);
    await expect(webFetch('nonsense', sig(), w)).rejects.toThrow(/not a valid/);
    expect(w.calls).not.toHaveBeenCalled();
  });

  it('refuses a redirect to a private address', async () => {
    const w = web((url) => (url.startsWith('https://example.com') ? new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }) : html('secret')));
    await expect(webFetch('https://example.com/', sig(), w)).rejects.toThrow(/local or private/);
    expect(w.calls).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect to a name that resolves privately', async () => {
    const w = web(
      (url) => (url === 'https://example.com/' ? new Response(null, { status: 301, headers: { location: 'https://internal.example.org/' } }) : html('s')),
      { 'internal.example.org': ['10.0.0.1'] },
    );
    await expect(webFetch('https://example.com/', sig(), w)).rejects.toThrow(/local or private/);
    expect(w.calls).toHaveBeenCalledTimes(1);
  });

  it('follows redirects up to the limit', async () => {
    let n = 0;
    const ok = web((url) => (url.endsWith('/5') ? html('<p>done</p>') : new Response(null, { status: 302, headers: { location: `/${++n}` } })));
    expect(await webFetch('https://example.com/0', sig(), ok)).toContain('done');
    const loop = web(() => new Response(null, { status: 302, headers: { location: '/again' } }));
    await expect(webFetch('https://example.com/', sig(), loop)).rejects.toThrow(/Too many redirects/);
    expect(loop.calls).toHaveBeenCalledTimes(6);
  });

  it('refuses binary content', async () => {
    const w = web(() => new Response('PNG', { headers: { 'content-type': 'image/png' } }));
    await expect(webFetch('https://example.com/a.png', sig(), w)).rejects.toThrow(
      'That address is not a text page (content type image/png), so it was not read.',
    );
  });

  it('sends no cookies or auth and omits credentials', async () => {
    let seen: RequestInit = {};
    const w = web((_u, init) => { seen = init; return html('<p>hi</p>'); });
    await webFetch('https://example.com/', sig(), w);
    const names = Object.keys(seen.headers as Record<string, string>).map((h) => h.toLowerCase());
    expect(names).not.toContain('cookie');
    expect(names).not.toContain('authorization');
    expect((seen.headers as Record<string, string>)['User-Agent']).toBe('Mozilla/5.0 (compatible; HelloWorldAgent)');
    expect(seen.credentials).toBe('omit');
    expect(seen.redirect).toBe('manual');
  });

  it('reports an HTTP error status plainly', async () => {
    const w = web(() => html('nope', 404));
    await expect(webFetch('https://example.com/', sig(), w)).rejects.toThrow(/HTTP 404/);
  });

  it('stops reading at the size cap and notes the cut', async () => {
    const chunk = new Uint8Array(512 * 1024).fill(97);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { if (pulled++ < 100) c.enqueue(chunk); else c.close(); },
    });
    const w = web(() => new Response(stream, { headers: { 'content-type': 'text/plain' } }));
    const out = await webFetch('https://example.com/big.txt', sig(), w);
    expect(pulled).toBeLessThan(10);
    expect(out).toContain('[truncated: page continues, ');
    expect(out.length).toBeLessThan(21_000);
  });

  it('truncates long output at 20,000 characters with a note', async () => {
    const w = web(() => new Response('x'.repeat(30_000), { headers: { 'content-type': 'text/plain' } }));
    const out = await webFetch('https://example.com/t.txt', sig(), w);
    expect(out).toContain('[truncated: page continues, 10000 characters not shown]');
    expect(out.startsWith('URL: https://example.com/t.txt')).toBe(true);
  });

  it('returns json as is', async () => {
    const w = web(() => new Response('{"a":1}', { headers: { 'content-type': 'application/json' } }));
    expect(await webFetch('https://example.com/j', sig(), w)).toContain('{"a":1}');
  });

  it('turns html into readable text', async () => {
    const page = `<!doctype html><html><head><title>My &amp; Page</title><style>p{color:red}</style></head>
      <body><script>alert(1)</script><h1>Hello</h1><p>One &lt;b&gt; <a href="/docs?a=1&amp;b=2">the docs</a></p>
      <img src="x.png" alt="pic"><svg><circle/></svg><noscript>enable js</noscript><ul><li>a</li><li>b&nbsp;&#169;</li></ul></body></html>`;
    const w = web(() => html(page));
    const out = await webFetch('https://example.com/start', sig(), w);
    expect(out).toContain('URL: https://example.com/start');
    expect(out).toContain('Title: My & Page');
    expect(out).toContain('Hello');
    expect(out).toContain('the docs (https://example.com/docs?a=1&b=2)');
    expect(out).toContain('One &lt;b&gt;');
    expect(out).toContain('b ©');
    for (const bad of ['alert', 'color:red', 'enable js', '<img', '<script', '<circle', 'x.png', '<b>']) expect(out).not.toContain(bad);
  });

  it('never outputs a raw tag, even from decoded entities', () => {
    const { text } = htmlToText('<p>&lt;img src=x onerror=1&gt; &#60;script&#62; 1 < 2</p>', 'https://example.com/');
    expect(text).not.toMatch(/<[a-z/]/i);
    expect(text).toContain('&lt;img src=x onerror=1&gt;');
  });

  it('handles hostile pages in linear time', () => {
    for (const tag of ['<script ', '<a ', '<!-- ', '<style>', '<title>', '<a href=x>']) {
      const t0 = Date.now();
      htmlToText(tag.repeat(200_000), 'https://example.com/');
      htmlToText(`<a href="/x">hi</a>${tag.repeat(200_000)}`, 'https://example.com/');
      expect(Date.now() - t0).toBeLessThan(1000);
    }
    const t1 = Date.now();
    parseDdgResults('<a '.repeat(200_000) + '>');
    parseDdgResults('<a class="result__a" href="x">'.repeat(200_000));
    parseDdgResults('<script '.repeat(200_000));
    expect(Date.now() - t1).toBeLessThan(1000);
  });
});

describe('guarded lookup', () => {
  const call = (resolve: () => Promise<{ address: string; family: number }[]>, all = false) =>
    new Promise<unknown>((res, rej) => {
      createGuardedLookup(resolve)('x.example', { all }, (e, a) => (e ? rej(e) : res(a)));
    });

  it('rejects a blocked answer, including when mixed with public ones', async () => {
    await expect(call(async () => [{ address: '10.0.0.1', family: 4 }])).rejects.toThrow(/private network/);
    await expect(call(async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }], true)).rejects.toThrow(/private network/);
  });

  it('allows public answers', async () => {
    expect(await call(async () => [{ address: '93.184.216.34', family: 4 }])).toBe('93.184.216.34');
    expect(await call(async () => [{ address: '93.184.216.34', family: 4 }], true)).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('the default fetch refuses a name that resolves to loopback at connect time', async () => {
    await expect(guardedFetch('http://localhost.:9/')).rejects.toThrow(/private network/);
  });

  it('fails when nothing resolves', async () => {
    await expect(call(async () => [])).rejects.toThrow(/could not be found/);
    await expect(call(async () => { throw new Error('nx'); })).rejects.toThrow();
  });

  it('blocks more special ranges', () => {
    for (const ip of ['2002:808:808::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '::ffff:0:127.0.0.1', '::ffff:0:10.1.1.1', '192.0.0.8', '198.18.0.1', '198.19.255.255']) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    expect(isBlockedAddress('::ffff:0:8.8.8.8')).toBe(false);
    expect(isBlockedAddress('198.20.0.1')).toBe(false);
  });
});

describe('describeWebUrl', () => {
  it('shows host and full url', () => {
    expect(describeWebUrl('https://example.com/a?b=1')).toBe('example.com (https://example.com/a?b=1)');
  });
  it('throws on bad urls', () => {
    expect(() => describeWebUrl('file:///x')).toThrow();
    expect(() => describeWebUrl('nope')).toThrow();
  });
});
