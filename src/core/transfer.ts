import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import type { ImportPreview, ImportResult, ImportItemPreview } from '../shared/api';
import { CAPABILITIES, type TemplateConfig } from '../shared/types';
import { parseTemplate } from './permissions/capabilities';
import { isValidCloneCount } from './clones';
import type { Store } from './store';
import type { Teams } from './teams';

/** Export and import of library agents and teams as a JSON file. Window only: no agent tool reaches this. */
export const EXPORT_FORMAT = 'hello-world-export';
export const EXPORT_VERSION = 1;
export const MAX_IMPORT_BYTES = 1024 * 1024;
export const MAX_IMPORT_MEMBERS = 20;
const MAX_PREVIEWS = 5;
const PREVIEW_TTL_MS = 10 * 60_000;

const text = (max: number) => z.string().max(max);
const modeSchema = z.enum(['allow', 'ask', 'deny']);
// Strict, with a size limit on everything. The same checks as a normal save (parseTemplate) run afterwards.
const configSchema = z.strictObject({
  name: text(200), description: text(5000), systemPrompt: text(100_000),
  runtime: text(200), provider: text(200), model: text(200),
  permissions: z.strictObject({
    modes: z.record(text(100), modeSchema).refine((m) => Object.keys(m).length <= CAPABILITIES.length + 10, 'Too many permissions.'),
    commands: z.array(text(1000)).max(500),
    reach: z.enum(['team', 'siblings', 'org']).optional(),
  }),
  budget: z.strictObject({ perTaskUsd: z.number().positive().max(1e9).optional(), perProjectUsd: z.number().positive().max(1e9).optional() }),
  expectedDurationMs: z.number().positive().max(1e12),
});
const fileSchema = z.discriminatedUnion('kind', [
  z.strictObject({ format: z.literal(EXPORT_FORMAT), version: z.literal(EXPORT_VERSION), kind: z.literal('agent'), agent: configSchema }),
  z.strictObject({
    format: z.literal(EXPORT_FORMAT), version: z.literal(EXPORT_VERSION), kind: z.literal('team'),
    // `clones` is checked by hand (isValidCloneCount) so a bad value gets a plain message; absent = 1.
    team: z.strictObject({ name: text(200), members: z.array(configSchema.extend({ clones: z.unknown().optional() })).min(1).max(MAX_IMPORT_MEMBERS) }),
  }),
]);

/** Builds from an explicit list of fields, so nothing else (ids, paths, keys) can ever leak into a file. */
export function configForExport(c: TemplateConfig): TemplateConfig {
  return {
    name: c.name, description: c.description, systemPrompt: c.systemPrompt,
    runtime: c.runtime, provider: c.provider, model: c.model,
    permissions: {
      modes: { ...c.permissions.modes }, commands: [...c.permissions.commands],
      ...(c.permissions.reach ? { reach: c.permissions.reach } : {}),
    },
    budget: {
      ...(c.budget.perTaskUsd !== undefined ? { perTaskUsd: c.budget.perTaskUsd } : {}),
      ...(c.budget.perProjectUsd !== undefined ? { perProjectUsd: c.budget.perProjectUsd } : {}),
    },
    expectedDurationMs: c.expectedDurationMs,
  };
}

/** Reads at most MAX_IMPORT_BYTES of a regular file; larger is refused without reading it all. */
export function readLimited(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('That is not a file.');
    if (st.size > MAX_IMPORT_BYTES) throw new Error('That file is too large to be a hello world export (1 MB at most).');
    const buf = Buffer.alloc(MAX_IMPORT_BYTES + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > MAX_IMPORT_BYTES) throw new Error('That file is too large to be a hello world export (1 MB at most).');
    return buf.subarray(0, n).toString('utf8');
  } finally { fs.closeSync(fd); }
}

type Member = TemplateConfig & { clones?: number };
type Parsed = { kind: 'agent'; config: TemplateConfig } | { kind: 'team'; teamName: string; members: Member[] };
interface Held { parsed: Parsed; at: number }

export class Transfer {
  private held = new Map<string, Held>();
  constructor(private store: Store, private teams: Teams) {}

  private template(id: string): TemplateConfig {
    if (!this.store.listTemplates().some((t) => t.id === id)) throw new Error('That agent no longer exists.');
    return configForExport(this.store.getTemplate(id));
  }

  /** The file's text for one library agent. */
  exportAgent(id: string): { json: string; name: string } {
    const agent = this.template(id);
    this.audit('export', 'agent: 1 agent');
    return { json: JSON.stringify({ format: EXPORT_FORMAT, version: EXPORT_VERSION, kind: 'agent', agent }, null, 2) + '\n', name: agent.name };
  }

  exportTeam(id: string): { json: string; name: string } {
    const team = this.teams.list().find((t) => t.id === id);
    if (!team) throw new Error('That starter pack no longer exists.');
    this.audit('export', `starter pack: ${team.members.length} agents`);
    return {
      json: JSON.stringify({ format: EXPORT_FORMAT, version: EXPORT_VERSION, kind: 'team', team: { name: team.name, members: team.members.map((m) => ({ ...configForExport(m), clones: m.clones ?? 1 })) } }, null, 2) + '\n', name: team.name,
    };
  }

  /** Checks untrusted file text and holds it in memory under a token. Nothing is saved. */
  preview(raw: string): ImportPreview {
    if (Buffer.byteLength(raw) > MAX_IMPORT_BYTES) throw new Error('That file is too large to be a hello world export (1 MB at most).');
    let json: unknown;
    try { json = JSON.parse(raw); } catch { throw new Error('That file is not a hello world export (it is not valid JSON).'); }
    const r = fileSchema.safeParse(json);
    if (!r.success) {
      const i = r.error.issues[0];
      throw new Error(`That file is not a valid hello world export: ${i?.path.join('.') || 'the file'}: ${i?.message ?? 'invalid'}.`);
    }
    let parsed: Parsed;
    try {
      parsed = r.data.kind === 'agent'
        ? { kind: 'agent', config: parseTemplate(r.data.agent) }
        : { kind: 'team', teamName: r.data.team.name.trim(), members: r.data.team.members.map(({ clones, ...m }) => {
          if (clones !== undefined && !isValidCloneCount(clones)) throw new Error(`the number of clones for ${m.name} must be a whole number from 1 to 1000`);
          return { ...parseTemplate(m), ...(clones !== undefined && clones > 1 ? { clones } : {}) };
        }) };
    } catch (e) {
      throw new Error(`That file is not a valid hello world export: ${e instanceof z.ZodError ? `${e.issues[0]?.path.join('.')}: ${e.issues[0]?.message}` : (e as Error).message}.`);
    }
    if (parsed.kind === 'team') {
      if (!parsed.teamName) throw new Error('That file is not a valid hello world export: the starter pack has no name.');
      if (new Set(parsed.members.map((m) => m.name.toLowerCase())).size !== parsed.members.length) throw new Error('That file is not a valid hello world export: two agents in the starter pack have the same name.');
    }
    const now = Date.now();
    for (const [k, h] of this.held) if (now - h.at > PREVIEW_TTL_MS) this.held.delete(k);
    while (this.held.size >= MAX_PREVIEWS) this.held.delete(this.held.keys().next().value!);
    const token = randomUUID();
    this.held.set(token, { parsed, at: now });
    const item = (c: Member): ImportItemPreview => ({
      ...(c.clones ? { clones: c.clones } : {}), name: c.name, description: c.description, runtime: c.runtime, provider: c.provider, model: c.model,
      systemPromptLength: c.systemPrompt.length, permissions: c.permissions, budget: c.budget,
    });
    const name = parsed.kind === 'agent' ? parsed.config.name : parsed.teamName;
    return {
      token, kind: parsed.kind, name, clash: this.clashes(parsed.kind, name), suggestedName: this.freeName(parsed.kind, `${name} imported`),
      items: parsed.kind === 'agent' ? [item(parsed.config)] : parsed.members.map(item),
    };
  }

  private taken(kind: 'agent' | 'team'): Set<string> {
    return new Set((kind === 'agent' ? this.store.listTemplates() : this.teams.list()).map((x) => x.name.toLowerCase()));
  }
  private clashes(kind: 'agent' | 'team', name: string): boolean { return this.taken(kind).has(name.trim().toLowerCase()); }
  private freeName(kind: 'agent' | 'team', base: string): string {
    const taken = this.taken(kind);
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
    return name;
  }

  /** Creates new library agent / team. Never overwrites: a taken name is refused (token stays valid so the user can pick another). */
  commit(token: string, choice: { action: 'import' | 'skip'; name?: string }): ImportResult {
    const h = this.held.get(token);
    if (!h || Date.now() - h.at > PREVIEW_TTL_MS) { this.held.delete(token); throw new Error('This import has expired. Choose the file again.'); }
    if (choice.action === 'skip') {
      this.held.delete(token);
      this.audit('import', 'skipped: 0 agents');
      return { agents: 0, teams: 0, skipped: true, name: '' };
    }
    const { parsed } = h;
    const wanted = (choice.name ?? (parsed.kind === 'agent' ? parsed.config.name : parsed.teamName)).trim();
    if (!wanted) throw new Error('Give it a name.');
    if (wanted.length > 200) throw new Error('That name is too long.');
    if (this.clashes(parsed.kind, wanted)) throw new Error(`There is already ${parsed.kind === 'agent' ? 'an agent' : 'a starter pack'} named "${wanted}". Choose another name.`);
    let result: ImportResult;
    if (parsed.kind === 'agent') {
      this.store.createTemplate({ ...parsed.config, name: wanted });
      result = { agents: 1, teams: 0, skipped: false, name: wanted };
    } else {
      this.teams.save({ id: null, name: wanted, members: parsed.members.map((m) => ({ ...structuredClone(m), id: null })) });
      result = { agents: parsed.members.length, teams: 1, skipped: false, name: wanted };
    }
    this.held.delete(token);
    this.audit('import', `${result.teams ? 'starter pack' : 'agent'}:${result.agents} agents`);
    return result;
  }

  private audit(action: string, counts: string): void {
    this.store.audit({ instanceId: '', runId: null, action: `${action} agents (library)`, outcome: 'allowed', detail: `By the user. ${counts}.` });
  }
}
