import { describe, expect, it, vi } from 'vitest';
import { webSearch } from '../src/core/web';

const sig = () => new AbortController().signal;
function web(res: () => Response) {
  const fetch = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => res());
  const lookup = async () => [{ address: '52.250.42.157', family: 4 }];
  return { fetch: fetch as unknown as typeof globalThis.fetch, lookup, calls: fetch };
}
const page = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=UTF-8' } });
const unavailable = /^Web search is unavailable right now: the search page blocked or did not answer this request \(.+\)\. No results were made up\. Try again later or use web_fetch on a known address\.$/;

const SAMPLE = `<html><body><div class="results">
<div class="result results_links"><h2 class="result__title">
<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fone%3Fa%3D1%26b%3D2&amp;rut=abc">Example &amp; <b>One</b></a></h2>
<a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fone&amp;rut=abc">The <b>first</b> snippet &amp; more.</a></div>
<div class="result"><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=http%3A%2F%2Fexample.org%2Ftwo&amp;rut=def">Two</a></h2>
<a class="result__snippet" href="x">Second snippet</a></div>
<div class="result result--ad"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a></div>
</div></body></html>`;

describe('web_search', () => {
  it('parses a DuckDuckGo results page', async () => {
    const w = web(() => page(SAMPLE));
    const out = await webSearch('hello world', sig(), w);
    expect(out).toBe(
      '1. Example & One\n   https://example.com/one?a=1&b=2\n   The first snippet & more.\n\n2. Two\n   http://example.org/two\n   Second snippet',
    );
    const [url, init] = w.calls.mock.calls[0]!;
    expect(String(url)).toBe('https://html.duckduckgo.com/html/');
    expect(String(init!.body)).toBe('q=hello+world');
  });

  it('keeps at most 8 results', async () => {
    const many = Array.from({ length: 12 }, (_, i) => `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fe.com%2F${i}">T${i}</a>`).join('');
    const out = await webSearch('q', sig(), web(() => page(many)));
    expect(out.split('\n\n')).toHaveLength(8);
  });

  it.each([202, 403, 429])('HTTP %i gives the honest error', async (status) => {
    await expect(webSearch('q', sig(), web(() => page('', status)))).rejects.toThrow(unavailable);
  });

  it('a captcha / anomaly page gives the honest error', async () => {
    const w = web(() => page('<html><body><div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too. Please complete the captcha</div></body></html>'));
    await expect(webSearch('q', sig(), w)).rejects.toThrow(unavailable);
  });

  it('a page with nothing parseable gives the honest error', async () => {
    await expect(webSearch('q', sig(), web(() => page('<html><body>hello</body></html>')))).rejects.toThrow(unavailable);
  });

  it('a genuine no-results page returns that', async () => {
    const w = web(() => page('<html><body><div class="no-results">No results.</div></body></html>'));
    expect(await webSearch('zzzz qqqq', sig(), w)).toBe('No results for: zzzz qqqq');
  });

  it('a network failure gives the honest error', async () => {
    const w = web(() => { throw new TypeError('fetch failed'); });
    await expect(webSearch('q', sig(), w)).rejects.toThrow(unavailable);
  });

  it('checks the query', async () => {
    const w = web(() => page(SAMPLE));
    await expect(webSearch('   ', sig(), w)).rejects.toThrow(/empty/);
    await expect(webSearch('x'.repeat(301), sig(), w)).rejects.toThrow(/too long/);
    expect(w.calls).not.toHaveBeenCalled();
  });

  it('sends no cookies or authorization', async () => {
    const w = web(() => page(SAMPLE));
    await webSearch('q', sig(), w);
    const init = w.calls.mock.calls[0]![1]!;
    const names = Object.keys(init.headers as Record<string, string>).map((h) => h.toLowerCase());
    expect(names).not.toContain('cookie');
    expect(names).not.toContain('authorization');
    expect(init.credentials).toBe('omit');
  });
});
