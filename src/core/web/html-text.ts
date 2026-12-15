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

function stripTags(s: string): string {
  return s.replace(/<[^>]*>/g, '');
}

export function htmlToText(html: string, baseUrl: string): { title: string; text: string } {
  let h = html.replace(/<!--[\s\S]*?-->/g, '');
  const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(h);
  const title = t ? decodeEntities(stripTags(t[1]!)).replace(/\s+/g, ' ').trim() : '';
  h = h.replace(/<(script|style|noscript|svg|head|template)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  h = h.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_m, attrs: string, inner: string) => {
    const hm = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const url = hm ? resolveHref(hm[1] ?? hm[2] ?? hm[3] ?? '', baseUrl) : null;
    const label = stripTags(inner).replace(/\s+/g, ' ').trim();
    if (!url) return label;
    return label && label !== url ? `${label} (${url})` : url;
  });
  h = h.replace(/<br\s*\/?>|<\/?(p|div|section|article|header|footer|nav|main|aside|ul|ol|li|tr|table|h[1-6]|blockquote|pre|form|figure|figcaption|dl|dt|dd|hr|details|summary)\b[^>]*>/gi, '\n');
  h = decodeEntities(stripTags(h));
  const text = h
    .split('\n')
    .map((l) => l.replace(/[ \t\r\f\v ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}
