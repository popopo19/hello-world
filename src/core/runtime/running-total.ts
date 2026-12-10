import fs from 'node:fs';
import path from 'node:path';
import type { Usage } from '../../shared/types';

type Seen = Record<string, { input: number; cached: number; output: number; cost: number }>;

/**
 * Command-line agents report a session's running total, so a resumed session must not be charged
 * for its past again. Remembers what each session had used, and returns only what is new.
 */
export function sinceLast(stateDir: string, session: string, total: Usage): Usage {
  const file = path.join(stateDir, 'usage-totals.json');
  let seen: Seen = {};
  try { seen = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first time */ }
  const key = `${session} ${total.model}`;
  const past = seen[key] ?? { input: 0, cached: 0, output: 0, cost: 0 };
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({
    ...seen, [key]: { input: total.inputTokens, cached: total.cachedTokens, output: total.outputTokens, cost: total.costUsd ?? 0 },
  }));
  return {
    model: total.model,
    inputTokens: Math.max(0, total.inputTokens - past.input),
    cachedTokens: Math.max(0, total.cachedTokens - past.cached),
    outputTokens: Math.max(0, total.outputTokens - past.output),
    costUsd: total.costUsd === null ? null : Math.max(0, total.costUsd - past.cost),
  };
}
