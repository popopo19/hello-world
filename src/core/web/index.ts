import { htmlToText } from './html-text';
import { search } from './search';
import { parseWebUrl, safeGet, type WebDeps } from './safe-fetch';

export type { WebDeps };

const MAX_OUTPUT = 20_000;

/** Plain-text result (no untrusted-data wrapper; the caller adds it). Throws Error with a plain message. */
export function webSearch(query: string, signal: AbortSignal, deps?: WebDeps): Promise<string> {
  return search(query, signal, deps);
}

export async function webFetch(url: string, signal: AbortSignal, deps?: WebDeps): Promise<string> {
  const res = await safeGet(url, signal, deps);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`The page answered with HTTP ${res.status}, so nothing was read.`);
  }
  const type = res.contentType.split(';')[0]!.trim().toLowerCase();
  let title = '';
  let body: string;
  if (type === 'text/html' || type === 'application/xhtml+xml' || (!type && /<html|<body|<!doctype html/i.test(res.text.slice(0, 2000)))) {
    const r = htmlToText(res.text, res.url);
    title = r.title;
    body = r.text;
  } else {
    body = res.text;
  }
  let out = body;
  if (out.length > MAX_OUTPUT) {
    out = `${out.slice(0, MAX_OUTPUT)}\n[truncated: page continues, ${body.length - MAX_OUTPUT} characters not shown]`;
  } else if (res.bodyCut) {
    out += '\n[truncated: page continues, more than 2 MB was not read]';
  }
  return `URL: ${res.url}\n${title ? `Title: ${title}\n` : ''}\n${out}`;
}

/** The exact text for the approval prompt / audit; throws if url is not a valid http(s) url. */
export function describeWebUrl(url: string): string {
  const u = parseWebUrl(url);
  return `${u.host} (${u.href})`;
}
