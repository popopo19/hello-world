/** Turn an HTML page into readable plain text. No images, no raw HTML in the output. */

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', laquo: '«', raquo: '»',
  middot: '·', bull: '•', euro: '€', pound: '£', times: '×',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ' ';
      try { return String.fromCodePoint(code); } catch { return ' '; }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function resolveHref(href: string, base: string): string | null {
  const h = decodeEntities(href.trim());
  if (!h || h.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(h)) return null;
  try {
    const u = new URL(h, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

/** Remove tags in one linear pass (an unclosed tag drops the rest). Input is capped. */
export function stripTags(s: string, max = 20_000): string {
  const src = s.length > max ? s.slice(0, max) : s;
  let out = '';
  let i = 0;
  for (;;) {
    const lt = src.indexOf('<', i);
    if (lt === -1) return out + src.slice(i);
    out += src.slice(i, lt);
    const gt = src.indexOf('>', lt + 1);
    if (gt === -1) return out;
    i = gt + 1;
  }
}

/** Largest HTML we will scan. */
export const MAX_HTML_CHARS = 500_000;

const RAW = new Set(['script', 'style', 'noscript', 'svg', 'template']);
const BLOCK = new Set(['br', 'p', 'div', 'section', 'article', 'header', 'footer', 'nav', 'main', 'aside', 'ul', 'ol', 'li', 'tr', 'table',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'form', 'figure', 'figcaption', 'dl', 'dt', 'dd', 'hr', 'details', 'summary']);

const isAlnum = (c: string | undefined) => !!c && /[A-Za-z0-9]/.test(c);

/** Index of `</name` (case-insensitive, whole name) at or after `from`, or -1. Linear. */
function findClose(h: string, name: string, from: number): number {
  let i = h.indexOf('</', from);
  while (i !== -1) {
    if (h.substr(i + 2, name.length).toLowerCase() === name && !isAlnum(h[i + 2 + name.length])) return i;
    i = h.indexOf('</', i + 2);
  }
  return -1;
}

const esc = (s: string) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Single pass over the page: every search moves forward only, so cost is linear in the (capped) input. */
export function htmlToText(html: string, baseUrl: string): { title: string; text: string } {
  const h = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;
  const parts: string[] = [];
  let title = '';
  let anchor: { start: number; url: string | null } | null = null;

  const closeAnchor = () => {
    if (!anchor) return;
    const label = parts.splice(anchor.start).join('').replace(/\s+/g, ' ').trim();
    const url = anchor.url;
    parts.push(!url ? label : label && label !== url ? `${label} (${url})` : url);
    anchor = null;
  };

  let i = 0;
  while (i < h.length) {
    const lt = h.indexOf('<', i);
    const textEnd = lt === -1 ? h.length : lt;
    if (textEnd > i) parts.push(esc(decodeEntities(h.slice(i, textEnd))));
    if (lt === -1) break;
    const next = h[lt + 1];
    if (h.startsWith('<!--', lt)) {
      const end = h.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (!(next && /[A-Za-z/!?]/.test(next))) { parts.push('&lt;'); i = lt + 1; continue; }
    const gt = h.indexOf('>', lt + 1);
    if (gt === -1) break;
    i = gt + 1;
    const m = /^<(\/?)([A-Za-z][A-Za-z0-9]*)/.exec(h.slice(lt, Math.min(gt, lt + 5000)));
    if (!m) continue;
    const closing = m[1] === '/';
    const name = m[2]!.toLowerCase();
    if (!closing && (RAW.has(name) || name === 'title')) {
      const end = findClose(h, name, i);
      if (end === -1) break;
      if (name === 'title' && !title) title = decodeEntities(stripTags(h.slice(i, Math.min(end, i + 5000)))).replace(/\s+/g, ' ').trim();
      const endGt = h.indexOf('>', end);
      if (endGt === -1) break;
      i = endGt + 1;
      parts.push(' ');
    } else if (name === 'a') {
      if (closing) closeAnchor();
      else {
        closeAnchor();
        const attrs = h.slice(lt, Math.min(gt, lt + 5000));
        const hm = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
        anchor = { start: parts.length, url: hm ? resolveHref(hm[1] ?? hm[2] ?? hm[3] ?? '', baseUrl) : null };
      }
    } else if (BLOCK.has(name)) {
      // inside a link label everything is collapsed to one line anyway
      parts.push('\n');
    }
  }
  closeAnchor();
  const text = parts.join('')
    .split('\n')
    .map((l) => l.replace(/[ \t\r\f\v ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}
