import { decodeEntities, stripTags } from './html-text';
import { safeGet, type WebDeps } from './safe-fetch';

const MAX_RESULTS = 8;
const MAX_QUERY = 300;

const unavailable = (reason: string) =>
  new Error(
    `Web search is unavailable right now: the search page blocked or did not answer this request (${reason}). No results were made up. Try again later or use web_fetch on a known address.`,
  );

const clean = (s: string) => decodeEntities(stripTags(s)).replace(/\s+/g, ' ').trim();

/** DuckDuckGo wraps links as //duckduckgo.com/l/?uddg=<encoded real url>. */
export function unwrapDdgLink(href: string): string | null {
  const h = decodeEntities(href.trim());
  try {
    const u = new URL(h, 'https://duckduckgo.com/');
    if (u.hostname.endsWith('duckduckgo.com') && u.pathname === '/l/') {
      const real = u.searchParams.get('uddg');
      if (!real) return null;
      const r = new URL(real);
      return r.protocol === 'http:' || r.protocol === 'https:' ? r.href : null;
    }
    if (u.hostname.endsWith('duckduckgo.com')) return null; // ads / internal links
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

export interface SearchResult { title: string; url: string; snippet: string }

const MAX_SEARCH_HTML = 500_000;
const MAX_TAG = 5000;
const CLASS_A = /\bclass\s*=\s*["'][^"']*\bresult__a\b/i;
const CLASS_SNIPPET = /\bclass\s*=\s*["'][^"']*\bresult__snippet\b/i;

/** Linear: the page is capped and every index search moves forward only (no lazy regex over the page). */
export function parseDdgResults(rawHtml: string): SearchResult[] {
  const html = rawHtml.length > MAX_SEARCH_HTML ? rawHtml.slice(0, MAX_SEARCH_HTML) : rawHtml;
  const anchors: { tag: string; inner: string; from: number; at: number }[] = [];
  let pos = 0;
  for (;;) {
    const at = html.indexOf('<a', pos);
    if (at === -1) break;
    const gt = html.indexOf('>', at + 2);
    if (gt === -1) break;
    pos = gt + 1;
    if (isAlnum(html[at + 2])) continue; // <abbr>, <article>...
    const tag = html.slice(at, Math.min(gt, at + MAX_TAG));
    if (!CLASS_A.test(tag)) continue;
    const close = html.indexOf('</a', pos);
    if (close === -1) break;
    anchors.push({ tag, inner: html.slice(pos, Math.min(close, pos + MAX_TAG)), from: pos, at });
    pos = close + 1;
  }
  const out: SearchResult[] = [];
  for (let i = 0; i < anchors.length && out.length < MAX_RESULTS; i++) {
    const a = anchors[i]!;
    const href = /\bhref\s*=\s*"([^"]*)"|\bhref\s*=\s*'([^']*)'/i.exec(a.tag);
    const url = unwrapDdgLink(href?.[1] ?? href?.[2] ?? '');
    const title = clean(a.inner);
    if (!url || !title) continue;
    const to = anchors[i + 1]?.at ?? html.length;
    out.push({ title, url, snippet: findSnippet(html, a.from, to) });
  }
  return out;
}

const isAlnum = (c: string | undefined) => !!c && /[A-Za-z0-9]/.test(c);

function findSnippet(html: string, from: number, to: number): string {
  let pos = from;
  while (pos < to) {
    const lt = html.indexOf('<', pos);
    if (lt === -1 || lt >= to) return '';
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1 || gt >= to) return '';
    pos = gt + 1;
    const tag = html.slice(lt, Math.min(gt, lt + MAX_TAG));
    const name = /^<(a|div|td)(?![A-Za-z0-9])/i.exec(tag)?.[1]?.toLowerCase();
    if (!name || !CLASS_SNIPPET.test(tag)) continue;
    const close = html.indexOf(`</${name}`, pos);
    const end = close === -1 || close > to ? Math.min(to, pos + MAX_TAG) : close;
    return clean(html.slice(pos, Math.min(end, pos + MAX_TAG)));
  }
  return '';
}

export async function search(query: string, signal: AbortSignal, deps?: WebDeps): Promise<string> {
  const q = query.trim();
  if (!q) throw new Error('The search query is empty.');
  if (q.length > MAX_QUERY) throw new Error(`The search query is too long (max ${MAX_QUERY} characters).`);
  let res;
  try {
    res = await safeGet('https://html.duckduckgo.com/html/', signal, deps, { form: { q } });
  } catch (e) {
    if (signal.aborted) throw e;
    throw unavailable(e instanceof Error ? e.message.replace(/\.$/, '') : 'request failed');
  }
  if (res.status < 200 || res.status >= 300 || res.status === 202) throw unavailable(`HTTP ${res.status}`);
  const html = res.text;
  if (/anomaly|captcha|unusual traffic|are you a (human|robot)|bot check|confirm this search was made by a human/i.test(html)) {
    throw unavailable('bot check page');
  }
  const results = parseDdgResults(html);
  if (!results.length) {
    if (/no\s+results\s+(found|for)|did not match any documents|no results\./i.test(html)) return `No results for: ${q}`;
    throw unavailable('the page had no readable results');
  }
  return results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ''}`).join('\n\n');
}
