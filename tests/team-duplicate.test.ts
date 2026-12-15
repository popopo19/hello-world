import { describe, expect, it } from 'vitest';
import { setup, template } from './helpers';

const member = (name: string, over: Partial<ReturnType<typeof template>> = {}) => ({ id: null, ...template(), name, ...over });

describe('duplicate team', () => {
  it('copies the members with new ids, leaves the original untouched, and keeps the two independent', async () => {
    const { app } = await setup();
    const orig = app.teams.save({ id: null, name: 'Crew', members: [member('A'), member('B')] });
    const before = structuredClone(orig);
    const copy = app.teams.duplicate(orig.id);
    expect(copy.id).not.toBe(orig.id);
    expect(copy.name).toBe('Crew copy');
    expect(copy.members.map((m) => m.name)).toEqual(['A', 'B']);
    for (const m of copy.members) expect(orig.members.map((o) => o.id)).not.toContain(m.id);
    const { id: _a, ...a1 } = copy.members[0]!;
    const { id: _b, ...a0 } = orig.members[0]!;
    expect(a1).toEqual(a0);
    expect(app.teams.list().find((t) => t.id === orig.id)).toEqual(before);
    // Editing the copy does not change the original, and the other way round.
    app.teams.save({ id: copy.id, name: 'Crew copy', members: [{ ...copy.members[0]!, name: 'Changed' }] });
    expect(app.teams.list().find((t) => t.id === orig.id)).toEqual(before);
    app.teams.save({ id: orig.id, name: 'Crew', members: [{ ...orig.members[0]!, description: "new words" }] });
    expect(app.teams.list().find((t) => t.id === copy.id)!.members[0]!.name).toBe('Changed');
    expect(app.teams.list().find((t) => t.id === copy.id)!.members[0]!.description).not.toBe("new words");
  });

  it('picks a unique name, ignoring case', async () => {
    const { app } = await setup();
    const t = app.teams.save({ id: null, name: 'Crew', members: [member('A')] });
    app.teams.save({ id: null, name: 'CREW COPY', members: [member('A')] });
    expect(app.teams.duplicate(t.id).name).toBe('Crew copy 2');
    expect(app.teams.duplicate(t.id).name).toBe('Crew copy 3');
    expect(app.teams.list()).toHaveLength(4);
  });

  it('refuses a missing team, and a later save with a taken name gives a clear error', async () => {
    const { app } = await setup();
    expect(() => app.teams.duplicate('nope')).toThrow(/no longer exists/);
    const t = app.teams.save({ id: null, name: 'Crew', members: [member('A')] });
    const copy = app.teams.duplicate(t.id);
    expect(() => app.teams.save({ id: copy.id, name: 'crew', members: copy.members })).toThrow(/already a starter pack named/);
    expect(app.teams.list()).toHaveLength(2);
  });

  it('is written to the audit log', async () => {
    const { app } = await setup();
    const t = app.teams.save({ id: null, name: 'Crew', members: [member('A')] });
    const seen: string[] = [];
    const audit = app.store.audit.bind(app.store);
    app.store.audit = (e) => { seen.push(e.action); audit(e); };
    app.teams.duplicate(t.id);
    expect(seen).toEqual(['starter pack duplicated: Crew']);
  });
});
