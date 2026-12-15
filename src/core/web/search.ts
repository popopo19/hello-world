import { decodeEntities } from './html-text';
import { safeGet, type WebDeps } from './safe-fetch';

const MAX_RESULTS = 8;
const MAX_QUERY = 300;

const unavailable = (reason: string) =>
  new Error(
    `Web search is unavailable right now: the search page blocked or did not answer this request (${reason}). No results were made up. Try again later or use web_fetch on a known address.`,
  );

const clean = (s: string) => decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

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

export function parseDdgResults(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  const anchors = [...html.matchAll(/<a\b[^>]*\bclass\s*=\s*["'][^"']*\bresult__a\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)];
  for (let i = 0; i < anchors.length && out.length < MAX_RESULTS; i++) {
    const m = anchors[i]!;
    const href = /\bhref\s*=\s*"([^"]*)"|\bhref\s*=\s*'([^']*)'/i.exec(m[0]);
    const url = unwrapDdgLink(href?.[1] ?? href?.[2] ?? '');
    const title = clean(m[1]!);
    if (!url || !title) continue;
    const from = m.index! + m[0].length;
    const to = anchors[i + 1]?.index ?? html.length;
    const sn = /<(a|div|td)\b[^>]*\bclass\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/i.exec(html.slice(from, to));
    out.push({ title, url, snippet: sn ? clean(sn[2]!) : '' });
  }
  return out;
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
