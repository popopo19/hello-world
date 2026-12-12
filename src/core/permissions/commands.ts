/**
 * Which programs a command line runs, so allowing "ls" allows every use of ls, on its own or as part of a longer line.
 * This decides what asks the user. What a command can reach is the sandbox's job, whatever it runs.
 */

interface Word { text: string; /** Quoted, so never a keyword. */ quoted: boolean; /** Has a $ or a pattern in it: not known until it runs. */ dynamic: boolean }
/** One program and its arguments. program: null = it cannot be told from the text. */
interface Step { program: string | null; words: string[] }

/** Shell built-ins that only steer the line they are in. They need no entry next to a real program. */
const BUILTINS = new Set(['cd', 'echo', 'printf', 'pwd', 'true', 'false', 'test', '[', ':', 'set', 'export', 'exit', 'wait', 'sleep', 'read', 'break', 'continue', 'local', 'return', 'shift', 'unset']);
const LEADING = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{']);
const CLOSING = new Set(['done', 'fi', '}']);
/** Programs whose job is to run another one, and their options that take a value. */
const WRAPPERS: Record<string, string[]> = {
  timeout: ['-k', '-s'], env: ['-u', '-C'], nohup: [], time: [], nice: ['-n'], stdbuf: ['-i', '-o', '-e'], command: [], exec: ['-a'],
  xargs: ['-I', '-n', '-P', '-d', '-L', '-a', '-s', '-E'],
};
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;

/** null = too unusual to understand, so it is treated as not covered by anything. */
function parse(src: string, depth = 0): Word[][] | null {
  if (depth > 8) return null;
  const steps: Word[][] = [];
  let words: Word[] = [], cur = '', started = false, quoted = false, dynamic = false, redirect = false;
  const heredocs: { end: string; plain: boolean; tabs: boolean }[] = [];
  const word = () => {
    if (started && !redirect) words.push({ text: cur, quoted, dynamic });
    if (started) redirect = false;
    cur = ''; started = quoted = dynamic = false;
  };
  const step = () => { word(); redirect = false; if (words.length) steps.push(words); words = []; };
  const nested = (inner: string) => { const r = parse(inner, depth + 1); if (!r) return false; steps.push(...r); return true; };
  /** The text of a ( ... ) that starts at i, and where it ends. */
  const balanced = (i: number): [string, number] | null => {
    let level = 0, q = '';
    for (let j = i; j < src.length; j++) {
      const ch = src[j]!;
      if (ch === '\\' && q !== "'") { j++; continue; }
      if (q) { if (ch === q) q = ''; continue; }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === '(') level++;
      else if (ch === ')' && --level === 0) return [src.slice(i + 1, j), j];
    }
    return null;
  };
  /** A $(...), `...` or ${...} at i. Returns the index of its last character, or null. */
  const substitution = (i: number): number | null => {
    if (src[i] === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== '`') j += src[j] === '\\' ? 2 : 1;
      return j < src.length && nested(src.slice(i + 1, j)) ? j : null;
    }
    if (src[i + 1] === '(') {
      const b = balanced(i + 1);
      if (!b) return null;
      if (src[i + 2] === '(') return /[`]|\$\(/.test(b[0]) ? null : b[1]; // arithmetic
      return nested(b[0]) ? b[1] : null;
    }
    if (src[i + 1] === '{') {
      const end = src.indexOf('}', i);
      return end < 0 || /[`]|\$\(/.test(src.slice(i, end)) ? null : end;
    }
    return i;
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i]!, next = src[i + 1];
    if (c === '\\') { if (next === undefined) return null; i++; if (next !== '\n') { cur += next; started = true; quoted = true; } continue; }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return null;
      if (cur.endsWith('$')) return null; // $'...' has rules of its own
      cur += src.slice(i + 1, end); started = quoted = true; i = end; continue;
    }
    if (c === '"') {
      started = quoted = true;
      let j = i + 1;
      for (; j < src.length && src[j] !== '"'; j++) {
        if (src[j] === '\\') { j++; cur += src[j] ?? ''; continue; }
        if (src[j] === '`' || src[j] === '$') {
          const at = substitution(j);
          if (at === null) return null;
          cur += src[j]; dynamic = true; j = at; continue;
        }
        cur += src[j];
      }
      if (j >= src.length) return null;
      i = j; continue;
    }
    if (c === '$' || c === '`') {
      const at = substitution(i);
      if (at === null) return null;
      cur += c; started = dynamic = true; i = at; continue;
    }
    if (c === '#' && !started) { while (i + 1 < src.length && src[i + 1] !== '\n') i++; continue; }
    if ((c === '<' || c === '>') && next === '(') {
      const b = balanced(i + 1);
      if (!b || !nested(b[0])) return null;
      cur += c; started = dynamic = true; i = b[1]; continue;
    }
    if (c === '<' && next === '<' && src[i + 2] !== '<') {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/.exec(src.slice(i));
      if (!m) return null;
      word();
      heredocs.push({ end: (m[2] ?? m[3] ?? m[4])!, plain: m[4] !== undefined && !m[0].includes('\\'), tabs: !!m[1] });
      i += m[0].length - 1; continue;
    }
    if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      if (/^\d+$/.test(cur) && !quoted) { cur = ''; started = false; } // 2>
      word();
      while (i + 1 < src.length && '<>&|'.includes(src[i + 1]!)) { i++; if (src[i] === '&') break; }
      redirect = true; continue;
    }
    if (c === '\n' && heredocs.length) {
      step();
      for (const h of heredocs.splice(0)) {
        for (;;) {
          const end = src.indexOf('\n', i + 1);
          const line = src.slice(i + 1, end < 0 ? undefined : end);
          i = end < 0 ? src.length : end;
          if ((h.tabs ? line.replace(/^\t+/, '') : line) === h.end) break;
          if (h.plain && /`|\$\(/.test(line)) return null;
          if (end < 0) return null;
        }
      }
      continue;
    }
    if (';&|\n()'.includes(c)) { step(); continue; }
    if (c === ' ' || c === '\t') { word(); continue; }
    if (c === '\r' || c === '\0') return null;
    if ('*?['.includes(c)) dynamic = true;
    cur += c; started = true;
  }
  if (heredocs.length) return null;
  step();
  return steps;
}

function steps(command: string): Step[] | null {
  const parsed = parse(command);
  if (!parsed) return null;
  const found: Step[] = [];
  for (const line of parsed) {
    let w = [...line];
    const bare = () => w[0] && !w[0].quoted ? w[0].text : '';
    let wrapper: string | null = null;
    for (;;) {
      if (LEADING.has(bare())) w.shift();
      else if (w[0] && ASSIGNMENT.test(w[0].text)) w.shift();
      else if (!wrapper && (bare() === 'for' || CLOSING.has(bare()))) w = []; // the list of a loop, or the end of a block
      else if (bare() === 'case' || bare() === 'select' || bare() === 'function') return null;
      else if (w[0] && !w[0].dynamic && Object.hasOwn(WRAPPERS, w[0].text)) {
        const name = wrapper = w.shift()!.text;
        while (w[0] && (w[0].text.startsWith('-') || ASSIGNMENT.test(w[0].text) || /^\d+(\.\d+)?[smhd]?$/.test(w[0].text))) {
          if (WRAPPERS[name]!.includes(w.shift()!.text)) w.shift();
        }
      } else break;
    }
    if (!w.length) { if (wrapper) found.push({ program: wrapper, words: [wrapper] }); continue; }
    const known = !w[0]!.dynamic || w[0]!.text === '[' || w[0]!.text === '[[';
    found.push({ program: known && w[0]!.text ? w[0]!.text : null, words: w.map((x) => x.text) });
  }
  return found;
}

const covers = (entry: string, s: Step) => {
  if (s.program === null) return false;
  const e = entry.trim();
  if (!e.endsWith(' *')) return e === s.words.join(' ');
  return e.slice(0, -2).trim().split(/\s+/).every((part, i) => s.words[i] === part);
};

/** What in this command the entries do not cover. null = it cannot be understood. [] = covered. */
function uncovered(entries: string[], command: string): Step[] | null {
  const all = steps(command);
  if (!all) return null;
  const real = all.filter((s) => s.program === null || !BUILTINS.has(s.program));
  // A line of built-ins alone is judged like anything else.
  return (real.length ? real : all).filter((s) => !entries.some((e) => covers(e, s)));
}

/**
 * Is the whole command allowed by these entries? An entry is an exact command line, or ends in " *" and then allows that program (and
 * any words it names) with any arguments. Every program in a longer line must be allowed: "ls *" does not allow "ls; curl x".
 */
export function commandAllowed(entries: string[], command: string): boolean {
  const c = command.trim();
  if (entries.some((e) => e.trim() === c)) return true;
  const left = uncovered(entries, c);
  return !!left && !left.length && !!steps(c)!.length;
}
export const commandMatches = (entry: string, command: string): boolean => commandAllowed([entry], command);

/** The programs to allow so this command, and any other use of them, runs without asking. null = only this exact line can be allowed. */
export function programsToAllow(entries: string[], command: string): string[] | null {
  const left = uncovered(entries, command.trim());
  if (!left?.length || left.some((s) => s.program === null || !/^[\w.\/+@:-]+$|^\[\[?$/.test(s.program))) return null;
  return [...new Set(left.map((s) => s.program!))];
}
