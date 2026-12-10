import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Team } from '../shared/types';
import type { Store } from './store';

const schema = z.strictObject({
  id: z.string().min(1).nullable(),
  name: z.string().trim().min(1, 'Give the team a name.'),
  members: z.array(z.strictObject({ templateId: z.string().min(1), name: z.string().trim().min(1, 'Give every agent a name.') })).min(1, 'Add at least one agent.')
    .refine((m) => new Set(m.map((x) => x.name.toLowerCase())).size === m.length, 'Each agent in a team needs a different name.'),
});

/** Sets of agents, kept in the library. */
export class Teams {
  constructor(private store: Store) {}

  private saved(): Team[] { return (this.store.getSetting('teams') as Team[] | undefined) ?? []; }

  /** Leaves out agents that have since been deleted from the library. */
  list(): Team[] {
    const templates = new Set(this.store.listTemplates().map((t) => t.id));
    return this.saved().map((t) => ({ ...t, members: t.members.filter((m) => templates.has(m.templateId)) })).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** id null = a new one. */
  save(input: { id: string | null; name: string; members: Team['members'] }): Team {
    const { id, name, members } = schema.parse(input);
    const all = this.saved();
    if (id !== null && !all.some((t) => t.id === id)) throw new Error('That team no longer exists.');
    if (all.some((t) => t.id !== id && t.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a team named "${name}".`);
    for (const m of members) this.store.requireTemplate(m.templateId);
    const team: Team = { id: id ?? randomUUID(), name, members };
    this.store.setSetting('teams', [...all.filter((t) => t.id !== id), team]);
    return team;
  }

  delete(id: string): void { this.store.setSetting('teams', this.saved().filter((t) => t.id !== id)); }
}
