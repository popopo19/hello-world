import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Team, TeamMember, TemplateConfig } from '../shared/types';
import { parseTemplate } from './permissions/capabilities';
import { isValidCloneCount } from './clones';
import type { Store } from './store';

const schema = z.strictObject({
  id: z.string().min(1).nullable(),
  name: z.string().trim().min(1, 'Give the starter pack a name.'),
  members: z.array(z.looseObject({ id: z.string().min(1).nullable() })).min(1, 'Add at least one agent.'),
});

/** Sets of agents, kept in the library. Each member is its own copy of an agent's config, not a link to a library agent. */
export class Teams {
  constructor(private store: Store) {}

  private saved(): Team[] { return (this.store.getSetting('teams') as Team[] | undefined) ?? []; }

  list(): Team[] {
    return this.saved().sort((a, b) => a.name.localeCompare(b.name));
  }

  /** id null = a new one. A member with id null is new. Each member's config is checked like a library agent's, and kept exactly as given. */
  save(input: { id: string | null; name: string; members: (TemplateConfig & { id: string | null; clones?: number })[] }): Team {
    const { id, name, members: raw } = schema.parse(input);
    const members: TeamMember[] = raw.map((m) => {
      const { id: memberId, clones, ...config } = m as typeof m & { clones?: unknown };
      if (clones !== undefined && !isValidCloneCount(clones)) throw new Error(`The number of clones for ${typeof config.name === 'string' ? config.name : 'an agent'} must be a whole number from 1 to 1000.`);
      return { ...parseTemplate(config), id: memberId ?? randomUUID(), ...(clones !== undefined && clones > 1 ? { clones } : {}) };
    });
    if (new Set(members.map((m) => m.name.toLowerCase())).size !== members.length) throw new Error('Each agent in a starter pack needs a different name.');
    // A group of clones shows as "<name> 1".."<name> N": none of those may equal another member's name or another group's clone name.
    const used = new Map<string, string>(members.map((m) => [m.name.toLowerCase(), m.name]));
    for (const m of members) {
      for (let i = 1; i <= (m.clones ?? 1) && (m.clones ?? 1) > 1; i++) {
        const derived = `${m.name} ${i}`;
        const other = used.get(derived.toLowerCase());
        if (other !== undefined) throw new Error(`The clones of ${m.name} would be named "${derived}", which is already the name of ${other === derived ? 'another agent' : `"${other}"`} in this starter pack. Rename one of them.`);
        used.set(derived.toLowerCase(), derived);
      }
    }
    if (new Set(members.map((m) => m.id)).size !== members.length) throw new Error('Each agent in a starter pack needs its own id.');
    const all = this.saved();
    if (id !== null && !all.some((t) => t.id === id)) throw new Error('That starter pack no longer exists.');
    if (all.some((t) => t.id !== id && t.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a starter pack named "${name}".`);
    const team: Team = { id: id ?? randomUUID(), name, members };
    this.store.setSetting('teams', [...all.filter((t) => t.id !== id), team]);
    return team;
  }

  /** Only the saved team goes. Agents already added to projects are separate copies and are not touched. Audit-logged. */
  delete(id: string): void {
    const team = this.saved().find((t) => t.id === id);
    this.store.setSetting('teams', this.saved().filter((t) => t.id !== id));
    if (team) this.store.audit({ instanceId: '', runId: null, action: `delete starter pack: ${team.name}`, outcome: 'allowed', detail: `By the user. ${team.members.length} member settings removed from the starter pack; no agent in any project was changed.` });
  }

  /** Saves a copy named "<name> copy" (then "copy 2"...). Members get new ids and share nothing with the original. */
  duplicate(id: string): Team {
    const all = this.saved();
    const original = all.find((t) => t.id === id);
    if (!original) throw new Error('That starter pack no longer exists.');
    const taken = new Set(all.map((t) => t.name.toLowerCase()));
    let name = `${original.name} copy`;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${original.name} copy ${n}`;
    const members: TeamMember[] = structuredClone(original.members).map((m) => ({ ...m, id: randomUUID() }));
    const team: Team = { id: randomUUID(), name, members };
    this.store.setSetting('teams', [...all, team]);
    this.store.audit({ instanceId: '', runId: null, action: `starter pack duplicated: ${original.name}`, outcome: 'allowed', detail: `By the user. New starter pack "${name}" with ${members.length} agent${members.length === 1 ? '' : 's'}.` });
    return team;
  }
}
