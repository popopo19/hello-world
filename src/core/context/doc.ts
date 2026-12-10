export const SECTIONS = ['Design', 'Context', 'Decisions'] as const;
export type Section = (typeof SECTIONS)[number];

export const emptyDoc = (name: string) => `# ${name}\n\n## Design\n\n## Context\n\n## Decisions\n`;

const heading = (s: string) => new RegExp(`^## ${s}[ \\t]*$`, 'm');

/** Splits around one section's body, adding the section if it is missing. */
function locate(doc: string, section: Section): { before: string; body: string; after: string } {
  const m = heading(section).exec(doc);
  if (!m) return { before: `${doc.trimEnd()}\n\n## ${section}\n`, body: '', after: '' };
  const start = m.index + m[0].length;
  const next = /^## /m.exec(doc.slice(start));
  const end = next ? start + next.index : doc.length;
  return { before: doc.slice(0, start) + '\n', body: doc.slice(start, end).trim(), after: doc.slice(end) };
}
const join = (p: { before: string; after: string }, body: string) =>
  `${p.before}\n${body.trim()}\n${p.after ? `\n${p.after}` : ''}`;

/** "## " inside new text would start a section of its own, so demote it. */
const nested = (s: string) => s.replace(/^(#{1,2}) /gm, '### ');

export function replaceSection(doc: string, section: Section, content: string): string {
  return join(locate(doc, section), nested(content));
}

/** Decisions are only ever added to, each with what, when, who and why. */
export function addDecision(doc: string, d: { what: string; who: string; why: string; date: string }): string {
  const p = locate(doc, 'Decisions');
  const flat = (s: string) => s.trim().replace(/\s*\n\s*/g, ' ');
  return join(p, `${p.body}\n- **${flat(d.what)}** (${d.date}, ${flat(d.who)}). Why: ${flat(d.why)}`);
}
