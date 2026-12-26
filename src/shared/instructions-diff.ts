/** How a proposed change to an agent's instructions is shown to the user: every changed line, with what could hide marked. */

export type DiffRow =
  | { type: 'same'; count: number }
  /** no = line number in the old text (del) or the new one (add). */
  | { type: 'del' | 'add'; no: number; line: string }
  /** A run of empty or all-space lines, shown as one row that says how many. */
  | { type: 'del-blank' | 'add-blank'; no: number; count: number };

export interface Diff { rows: DiffRow[]; removed: number; added: number; warnings: string[] }

/** Above this many line pairs the changed block is shown as all removed, then all added. Nothing is left out. */
const MAX_PAIRS = 4_000_000;
/** Blank runs at least this long are shown as one counted row. */
const BLANK_RUN = 4;
const LONG_LINE = 300;
const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const blank = (l: string) => /^[\s\u2800]*$/u.test(l);

type Op = { type: 'same' | 'del' | 'add'; line: string };

function ops(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end), y = b.slice(start, b.length - end);
  const same = (lines: string[]): Op[] => lines.map((line) => ({ type: 'same', line }));
  const mid: Op[] = [];
  let i = 0, j = 0;
  if (x.length * y.length <= MAX_PAIRS) {
    // Longest common subsequence, from the back so the walk below goes forwards.
    const w = y.length + 1;
    const n = new Uint32Array((x.length + 1) * w);
    for (let p = x.length - 1; p >= 0; p--) {
      for (let q = y.length - 1; q >= 0; q--) n[p * w + q] = x[p] === y[q] ? n[(p + 1) * w + q + 1]! + 1 : Math.max(n[(p + 1) * w + q]!, n[p * w + q + 1]!);
    }
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) { mid.push({ type: 'same', line: x[i]! }); i++; j++; }
      else if (n[(i + 1) * w + j]! >= n[i * w + j + 1]!) mid.push({ type: 'del', line: x[i++]! });
      else mid.push({ type: 'add', line: y[j++]! });
    }
  }
  while (i < x.length) mid.push({ type: 'del', line: x[i++]! });
  while (j < y.length) mid.push({ type: 'add', line: y[j++]! });
  return [...same(a.slice(0, start)), ...mid, ...same(a.slice(a.length - end))];
}

export function diffInstructions(before: string, after: string): Diff {
  const lines = (t: string) => (t === '' ? [] : t.split('\n'));
  const all = ops(lines(before), lines(after));
  const rows: DiffRow[] = [];
  let oldNo = 0, newNo = 0, removed = 0, added = 0;
  for (let i = 0; i < all.length;) {
    const { type, line } = all[i]!;
    if (type === 'same') {
      let count = 0;
      while (all[i]?.type === 'same') { count++; i++; }
      oldNo += count; newNo += count;
      rows.push({ type: 'same', count });
      continue;
    }
    let count = 1;
    if (blank(line)) while (all[i + count]?.type === type && blank(all[i + count]!.line)) count++;
    const run = blank(line) && count >= BLANK_RUN;
    if (!run) count = 1;
    const no = type === 'del' ? oldNo + 1 : newNo + 1;
    if (type === 'del') { oldNo += count; removed += count; } else { newNo += count; added += count; }
    rows.push(run ? { type: `${type}-blank`, no, count } : { type, no, line });
    i += count;
  }
  const fresh = all.filter((o) => o.type === 'add').map((o) => o.line);
  const some = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`);
  const warnings: string[] = [];
  const blanks = fresh.filter(blank).length;
  if (blanks >= BLANK_RUN) warnings.push(`${blanks} of the added lines are blank. Check what comes after them.`);
  const trailing = fresh.filter((l) => /[\s\u2800]$/u.test(l)).length;
  if (trailing) warnings.push(`${some(trailing, 'One added line ends', 'added lines end')} in spaces.`);
  const longest = fresh.reduce((m, l) => Math.max(m, l.length), 0);
  if (longest > LONG_LINE) warnings.push(`The longest added line has ${longest} characters; it is wrapped below.`);
  if (RTL.test(before) || RTL.test(after)) warnings.push('Contains right-to-left letters. The changed lines below are shown left to right, in the order the characters are stored.');
  return { rows, removed, added, warnings };
}

export interface Segment { text: string; mark: boolean }

/** A line cut into plain text and markers for what would otherwise be unseen: tabs, odd or long spaces, trailing spaces, invisible characters. */
export function segments(line: string): Segment[] {
  const out: Segment[] = [];
  const unseen = /([\s\u2800]+$)|( {8,})|(\t)|((?! )[\s\u2800\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}])/gu;
  let at = 0;
  for (const m of line.matchAll(unseen)) {
    if (m.index > at) out.push({ text: line.slice(at, m.index), mark: false });
    const code = (c: string) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
    const text = m[1] !== undefined
      ? (/^ +$/.test(m[1]) ? `⟨${m[1].length} space${m[1].length === 1 ? '' : 's'} at the end⟩` : `⟨at the end: ${[...m[1]].map((c) => (c === ' ' ? 'space' : c === '\t' ? 'tab' : code(c))).join(' ')}⟩`)
      : m[2] !== undefined ? `⟨${m[2].length} spaces⟩` : m[3] !== undefined ? '⇥ ' : `⟨${code(m[4]!)}⟩`;
    out.push({ text, mark: true });
    at = m.index + m[0].length;
  }
  if (at < line.length) out.push({ text: line.slice(at), mark: false });
  return out;
}
