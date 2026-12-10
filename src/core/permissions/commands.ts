/** Anything that lets one command line do more than run one program with literal arguments. */
const SHELL_SYNTAX = /[;&|`$<>(){}\[\]*?~!#\\'"\r\n\0]/;

/**
 * An allowlist entry is either an exact command line, or ends in " *" and then matches that
 * command with any plain arguments. Wildcards never match shell syntax, so "npm test *" does
 * not allow "npm test; curl ...".
 */
export function commandMatches(entry: string, command: string): boolean {
  const e = entry.trim();
  const c = command.trim();
  if (!e.endsWith(' *')) return e === c;
  const prefix = e.slice(0, -2);
  if (c === prefix) return true;
  return c.startsWith(prefix + ' ') && !SHELL_SYNTAX.test(c.slice(prefix.length));
}
