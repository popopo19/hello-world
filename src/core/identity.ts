import { z } from 'zod';
import { parseTemplate } from './permissions/capabilities';
import type { Store } from './store';
import { isLocalOllama } from '../shared/local-ollama';
import type { AgentIdentity, IdentityChange, TemplateConfig } from '../shared/types';

/**
 * An agent's own settings, edited by the user in the window. Never reachable from an agent: nothing in mcp/ or the runtimes
 * imports this file, and YOLO is not consulted. The library template is never written; the first save gives the agent a
 * hidden copy of its own (see Store.setInstanceConfig).
 */

const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s) || '(empty)';
const chars = (s: string) => `${s.length} characters`;

/** What differs, as short lines. Long text (instructions) is shown by length only, so nothing large reaches the audit log. */
export function describeChanges(before: TemplateConfig, after: TemplateConfig): IdentityChange[] {
  const out: IdentityChange[] = [];
  const text = (field: string, a: string, b: string) => { if (a !== b) out.push({ field, before: short(a), after: short(b) }); };
  text('Name', before.name, after.name);
  text('Description', before.description, after.description);
  if (before.systemPrompt !== after.systemPrompt) out.push({ field: 'Instructions', before: chars(before.systemPrompt), after: chars(after.systemPrompt) });
  text('Runtime', before.runtime, after.runtime);
  text('Provider', before.provider, after.provider);
  text('Model', before.model, after.model);
  const usd = (n?: number) => (n === undefined ? 'no limit' : `$${n}`);
  if (before.budget.perTaskUsd !== after.budget.perTaskUsd) out.push({ field: 'Task budget', before: usd(before.budget.perTaskUsd), after: usd(after.budget.perTaskUsd) });
  if (before.budget.perProjectUsd !== after.budget.perProjectUsd) out.push({ field: 'Project budget', before: usd(before.budget.perProjectUsd), after: usd(after.budget.perProjectUsd) });
  if (before.expectedDurationMs !== after.expectedDurationMs) out.push({ field: 'Expected minutes', before: String(before.expectedDurationMs / 60_000), after: String(after.expectedDurationMs / 60_000) });
  const ids = [...new Set([...Object.keys(before.permissions.modes), ...Object.keys(after.permissions.modes)])].sort();
  const changed = ids.filter((k) => (before.permissions.modes as Record<string, string>)[k] !== (after.permissions.modes as Record<string, string>)[k]);
  if (changed.length) {
    out.push({ field: 'Permissions', before: `${changed.length} differ`, after: short(changed.map((k) => `${k}: ${(before.permissions.modes as Record<string, string>)[k] ?? 'ask'} → ${(after.permissions.modes as Record<string, string>)[k] ?? 'ask'}`).join(', '), 200) });
  }
  if (JSON.stringify(before.permissions.commands) !== JSON.stringify(after.permissions.commands)) {
    out.push({ field: 'Allowed commands', before: `${before.permissions.commands.length}`, after: `${after.permissions.commands.length}` });
  }
  return out;
}

const summary = (c: IdentityChange[]) => c.map((x) => (x.field === 'Permissions' ? `Permissions (${x.after})` : `${x.field}: ${x.before} → ${x.after}`)).join('; ');

export class AgentIdentities {
  constructor(private store: Store, private isBusy: (id: string) => boolean, private servers: () => { id: string; baseUrl: string }[] = () => []) {}

  get(agentId: string): AgentIdentity {
    const agent = this.store.getInstance(agentId);
    const o = this.store.getOrigin(agentId);
    const own = this.store.getTemplate(agent.templateId);
    const { id: _id, version, ...config } = own;
    const origin = o.kind ?? 'unknown';
    const linked = origin === 'library' && o.templateId === agent.templateId && !this.store.isHiddenTemplate(agent.templateId);
    const present = origin === 'library' && o.templateId !== null && this.store.inLibrary(o.templateId);
    const lib = present ? this.store.getTemplate(o.templateId!) : null;
    const library = lib ? { name: lib.name, version: lib.version } : null;
    const notes: string[] = [];
    let canReset = false;
    let blocked: string | null = null;
    const label = (name: string | null, v: number | null) => `“${name ?? 'a library agent'}”${v !== null ? ` v${v}` : ''}`;
    if (origin === 'blank') { notes.push('Blank: this agent was made without a template.'); blocked = 'This agent was made blank, so there is no template to reset to.'; }
    else if (origin === 'team') { notes.push('Starter-pack-only: this agent was made from a starter pack’s own settings, not from a library agent.'); blocked = 'This agent came from a starter pack, not from a library agent, so there is no template to reset to.'; }
    else if (origin === 'unknown') { notes.push('Origin unknown: this agent was made before the app recorded where agents come from.'); blocked = 'The app does not know which template this agent came from.'; }
    else if (!lib) {
      notes.push(`Made from the library agent ${label(o.name, o.version)}, which is no longer in the library.`);
      blocked = 'The library agent this was made from has been deleted, so there is nothing to reset to.';
    } else if (linked) {
      notes.push(`Uses the library agent “${lib.name}” v${lib.version} directly. Changing it in the library changes this agent too. Saving here gives this agent a copy of its own.`);
      blocked = 'This agent has not been changed: it already uses the library agent’s settings.';
    } else {
      notes.push(`Made from the library agent ${label(o.name, o.version)}.`);
      if (o.name !== null && o.name !== lib.name) notes.push(`The library agent has since been renamed to “${lib.name}”.`);
      if (o.version === null) notes.push(`The library agent is now at v${lib.version}; the version when this agent was made is unknown.`);
      else if (o.version !== lib.version) notes.push(`The library agent has changed since: it was v${o.version} when this agent was made and is v${lib.version} now.`);
      else notes.push('The library agent has not changed since.');
      const differs = describeChanges(config, this.templateConfig(lib)).length > 0;
      if (!differs) blocked = 'This agent’s settings already match the library agent.';
      else canReset = true;
    }
    return {
      agentId, agentName: agent.name, config, configVersion: version, origin, sourceName: o.name, sourceVersion: o.version, library, linked, notes,
      canReset, resetBlockedReason: canReset ? null : blocked, running: this.isBusy(agentId),
    };
  }

  private templateConfig(t: TemplateConfig & { id?: string; version?: number }): TemplateConfig {
    const { id: _i, version: _v, ...c } = t;
    return c;
  }

  /** Saves the user's edit on this agent only. Takes effect from the next run; a run in progress keeps what it started with. */
  /** Save, after the same built-in-runtime rule the window applies: a local model known to lack tool support is refused. This is the path the window's call uses. */
  async saveChecked(agentId: string, input: unknown, supportsTools: (model: string) => Promise<boolean | null>): Promise<AgentIdentity> {
    const config = parseTemplate(input);
    if (config.runtime === 'builtin' && isLocalOllama(config.provider, this.servers()) && (await supportsTools(config.model.trim())) === false) {
      throw new Error(`The model “${config.model}” does not support tools, so the built-in runtime cannot use it.`);
    }
    return this.save(agentId, config);
  }

  save(agentId: string, input: unknown): AgentIdentity {
    const config = parseTemplate(input);
    const before = this.get(agentId).config;
    const changes = describeChanges(before, config);
    if (JSON.stringify(before) === JSON.stringify(config)) throw new Error('Nothing has changed.');
    this.store.setInstanceConfig(agentId, config);
    this.store.audit({ instanceId: agentId, runId: null, action: 'identity edited', outcome: 'allowed',
      detail: `By the user, in the window. ${summary(changes) || 'Allowed commands or minor settings changed.'}${this.isBusy(agentId) ? ' The agent was running; permission changes apply at once, other settings from its next run.' : ''}` });
    return this.get(agentId);
  }

  /** What Reset would change, for the confirmation dialog. Throws, saying why, if it cannot be done. */
  previewReset(agentId: string): IdentityChange[] {
    const view = this.get(agentId);
    if (!view.canReset) throw new Error(view.resetBlockedReason ?? 'Cannot reset this agent.');
    return describeChanges(view.config, this.templateConfig(this.store.getTemplate(this.store.getOrigin(agentId).templateId!)));
  }

  reset(agentId: string): AgentIdentity {
    const changes = this.previewReset(agentId);
    const o = this.store.getOrigin(agentId);
    const lib = this.store.getTemplate(o.templateId!);
    this.store.setInstanceConfig(agentId, this.templateConfig(lib));
    this.store.setOrigin(agentId, { kind: 'library', templateId: lib.id, version: lib.version, name: lib.name });
    this.store.audit({ instanceId: agentId, runId: null, action: 'identity reset to template', outcome: 'allowed',
      detail: `By the user, in the window. Reset to “${lib.name}” v${lib.version}. ${summary(changes)}${this.isBusy(agentId) ? ' The agent was running; permission changes apply at once, other settings from its next run.' : ''}` });
    return this.get(agentId);
  }
}

export const identitySchemas = {
  id: z.tuple([z.strictObject({ agentId: z.string().min(1) })]),
  save: z.tuple([z.strictObject({ agentId: z.string().min(1), config: z.unknown() })]),
  reset: z.tuple([z.strictObject({ agentId: z.string().min(1), confirm: z.literal(true) })]),
};
