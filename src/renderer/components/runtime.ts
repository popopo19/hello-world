import { PROVIDERS, type PermissionSet, type RuntimeInfo, type Settings, type SettingsView } from '../../shared/types';
import { AVAILABLE } from '../labels';

export const MODELS: Record<string, string[]> = { anthropic: ['haiku', 'sonnet', 'opus', 'fable'] };

export const providersFor = (r: RuntimeInfo | undefined, s: Settings): { id: string; name: string }[] =>
  [...Object.entries(PROVIDERS).map(([id, name]) => ({ id, name: name as string })), ...s.servers]
    .filter((p) => !r || r.providers === 'any' || r.providers.includes(p.id));

const names = (ids: string[]) => ids.map((id) => (AVAILABLE.find((a) => a.id === id)?.label ?? id).toLowerCase()).join(', ');

/** What will not work about this combination, so it does not fail silently. */
export function warnings(r: RuntimeInfo | undefined, runtimeId: string, provider: string, modes: PermissionSet['modes'], view: SettingsView): string[] {
  if (!r) return [`The runtime "${runtimeId}" is not available.`];
  const out = [...r.notes];
  const granted = AVAILABLE.map((a) => a.id).filter((id) => modes[id] === 'allow');
  const lacking = r.requires.filter((id) => modes[id] !== 'allow');
  if (lacking.length) out.push(`${r.label} cannot ask before each action, so it only runs if you allow: ${names(lacking)}.`);
  const useless = r.mcp ? [] : granted.filter((id) => !r.requires.includes(id));
  if (useless.length) out.push(`${r.label} cannot use these, so allowing them does nothing: ${names(useless)}.`);
  if (!providersFor(r, view.settings).some((p) => p.id === provider)) out.push(`${r.label} cannot use the model provider "${provider}".`);
  // Claude Code and Codex can use their own login instead.
  else if (r.providers === 'any' && Object.hasOwn(PROVIDERS, provider) && !view.keys.includes(provider)) {
    out.push(`Add your ${PROVIDERS[provider as keyof typeof PROVIDERS]} API key in Settings first.`);
  }
  return out;
}
