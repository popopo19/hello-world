import { z } from 'zod';
import { parseTemplate } from './permissions/capabilities';
import type { Store } from './store';
import { isLocalOllama } from '../shared/local-ollama';
import type { AgentIdentity, IdentityChange, TemplateConfig } from '../shared/types';

/**
 * An agent's own settings, edited by the user in the window. Never reachable from an agent: nothing in mcp/ or the runtimes
 * imports this file, and YOLO is not consulted. Every agent owns an independent copy of its settings, made
 * when it was added; the library is never read or written here (see Store.setInstanceConfig).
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
    const { id: _id, version, ...config } = this.store.getTemplate(agent.templateId);
    return { agentId, agentName: agent.name, config, configVersion: version, running: this.isBusy(agentId) };
  }

  /** Saves the user's edit on this agent only. Takes effect from the next run; a run in progress keeps what it started with. */
  /** Save, after the same built-in-runtime rule the window applies: a local model known to lack tool support is refused. This is the path the window's call uses. */
  async saveChecked(agentId: string, input: unknown, supportsTools: (model: string) => Promise<boolean | null>, baseInstructions?: string): Promise<AgentIdentity> {
    const config = parseTemplate(input);
    if (config.runtime === 'builtin' && isLocalOllama(config.provider, this.servers()) && (await supportsTools(config.model.trim())) === false) {
      throw new Error(`The model “${config.model}” does not support tools, so the built-in runtime cannot use it.`);
    }
    // A form loaded before the instructions changed (an approved proposal) must not put the old ones back.
    const now = this.get(agentId).config.systemPrompt;
    if (baseInstructions !== undefined && now !== baseInstructions && config.systemPrompt !== now) {
      throw new Error('The instructions changed while you were editing. Open the tab again to see them.');
    }
    return this.save(agentId, config);
  }

  save(agentId: string, input: unknown): AgentIdentity {
    const config = parseTemplate(input);
    const before = this.get(agentId).config;
    const changes = describeChanges(before, config);
    if (JSON.stringify(before) === JSON.stringify(config)) throw new Error('Nothing has changed.');
    // The name is shared by a clone group (saving on any member changes all), so a renamed clone renames the group: the head gets the
    // name, clones "<name> <n>". The displayed name is the instance's own column, so it is written here as well as in the settings.
    const renamed = config.name !== before.name;
    if (renamed) {
      const clash = this.store.nameClash(agentId, config.name);
      const { folderKind, teamId } = this.store.getInstance(agentId);
      const where = folderKind ? 'in this project' : teamId ? 'in this team' : 'without a team';
      if (clash) throw new Error(`Another agent ${where} is already called ${clash}.`);
    }
    this.store.setInstanceConfig(agentId, config);
    if (renamed) this.store.renameGroup(this.store.headIdOf(agentId), config.name);
    // Their own entries: the summary below is cut when long, and these open other agents' files or decide for them.
    for (const [id, what] of [['read_worktrees', "read other agents' worktrees"], ['approve_requests', "approve other agents' requests"]] as const) {
      const was = before.permissions.modes[id] ?? 'ask', now = config.permissions.modes[id] ?? 'ask';
      if (was !== now) this.store.audit({ instanceId: agentId, runId: null, action: `${what}: ${was} → ${now}`, outcome: 'allowed', detail: 'By the user, in the window.' });
    }
    this.store.audit({ instanceId: agentId, runId: null, action: 'identity edited', outcome: 'allowed',
      detail: `By the user, in the window. ${summary(changes) || 'Allowed commands or minor settings changed.'}${this.isBusy(agentId) ? ' The agent was running; permission changes apply at once, other settings from its next run.' : ''}` });
    return this.get(agentId);
  }

}

export const identitySchemas = {
  id: z.tuple([z.strictObject({ agentId: z.string().min(1) })]),
  save: z.tuple([z.strictObject({ agentId: z.string().min(1), config: z.unknown(), baseInstructions: z.string().optional() })]),
};
