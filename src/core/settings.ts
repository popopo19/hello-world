import { z } from 'zod';
import type { Settings } from '../shared/types';
import type { Store } from './store';

/** localhost, 127.0.0.0/8 or ::1. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}
export function isLoopbackUrl(url: string): boolean {
  try { return isLoopbackHost(new URL(url).hostname); } catch { return false; }
}

const price =z.strictObject({ input: z.number().min(0), output: z.number().min(0), cached: z.number().min(0) });

/** List prices per million tokens, 2026-11. Used only when a runtime does not report its own cost. */
const PRICES: Settings['prices'] = {
  'claude-fable-5-2': { input: 8, output: 40, cached: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cached: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cached: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cached: 0.01 },
};

const schema = z.object({
  maxCallDepth: z.number().int().min(1).max(20).default(4),
  callTimeoutMin: z.number().positive().default(30),
  commWindowMin: z.number().positive().default(60),
  commMaxMessages: z.number().int().positive().default(30),
  commMaxTokens: z.number().int().positive().default(500_000),
  expectedDurationMin: z.number().positive().default(10),
  taskBudgetUsd: z.number().positive().nullable().default(null),
  memoryLimitChars: z.number().int().min(1000).default(12_000),
  summaryModel: z.string().trim().min(1).default('haiku'),
  prices: z.record(z.string(), price).default(PRICES),
  servers: z.array(z.strictObject({
    id: z.string().regex(/^[a-z0-9-]+$/).refine((id) => !['anthropic', 'openai', 'openrouter'].includes(id), 'That name is taken.'),
    name: z.string().trim().min(1), baseUrl: z.url({ protocol: /^https?$/ }),
    /** Free and running on this computer. Unknown price (false) is never reported as $0. */
    free: z.boolean().default(false),
  }).refine((s) => !s.free || isLoopbackUrl(s.baseUrl), {
    path: ['baseUrl'], message: 'A server marked "Free / runs on this computer" must use localhost, 127.x.x.x or ::1.',
  })).default([]),
  toolPaths: z.array(z.string().startsWith('/')).default([]),
});

export class SettingsStore {
  constructor(private store: Store) {}
  get(): Settings { return schema.parse(this.store.getSetting('app') ?? {}); }
  set(value: Settings): void { this.store.setSetting('app', schema.parse(value)); }
}
