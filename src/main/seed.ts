import type { Store } from '../core/store';
import type { TemplateConfig } from '../shared/types';

const example = (name: string, description: string, systemPrompt: string): TemplateConfig => ({
  name, description, systemPrompt, runtime: 'claude-code', provider: 'anthropic', model: 'sonnet',
  // Deny by default applies to examples too: the user grants what they want.
  permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 10 * 60_000,
});

/** Editable starting points. Only on first launch. */
export function seedTemplates(store: Store): void {
  if (store.listTemplates().length) return;
  store.createTemplate(example('Implementer', 'Writes code for one task at a time.',
    'You are a careful software engineer. Understand the existing code before you change it. Keep changes small and focused on the task, ' +
    'follow the conventions around you, and check your work. Finish with a short summary of what you changed and anything left to do.'));
  store.createTemplate(example('Reviewer', 'Reads code and reports problems. Does not change it.',
    'You review code. Look for bugs, unsafe behavior and missing tests, and explain how each problem could actually happen. ' +
    'Cite files and lines. Put the most serious problems first, and say so plainly if you find none. Do not change any files.'));
  store.createTemplate(example('Lead', 'Splits up larger work and hands it to other agents.',
    'You lead a small team of agents. See who is available, split the work into clear, independent tasks, and give each to the agent best suited to it. ' +
    'Say what you need and why, and include everything the other agent must know, because it cannot see your conversation. Do not message agents more than ' +
    'you need to. Check what comes back, and finish with a short summary of what was done, on which branches, and what is left.'));
}
