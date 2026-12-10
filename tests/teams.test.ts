import { describe, expect, it } from 'vitest';
import { setup, template } from './helpers';

describe('teams', () => {
  it('add their agents to a project, skipping any already there', async () => {
    const { app, project, t } = await setup(); // the project has a Worker
    const other = app.store.createTemplate({ ...template(), name: 'Other' });
    const team = app.teams.save({ id: null, name: 'Crew', members: [{ templateId: t.id, name: 'worker' }, { templateId: t.id, name: 'Worker 2' }, { templateId: other.id, name: 'Other' }] });
    expect((await app.addTeam(project.id, team.id)).map((a) => a.name)).toEqual(['Worker 2', 'Other']);
    expect(app.store.listInstances().map((i) => i.name)).toEqual(['Worker', 'Worker 2', 'Other']);
    await expect(app.addTeam(project.id, team.id)).rejects.toThrow(/already has every agent/);
  });
  it('are edited and deleted without touching agents', async () => {
    const { app, t } = await setup();
    const team = app.teams.save({ id: null, name: 'Crew', members: [{ templateId: t.id, name: 'A' }] });
    app.teams.save({ id: team.id, name: 'Squad', members: [{ templateId: t.id, name: 'B' }] });
    expect(app.teams.list()).toEqual([{ id: team.id, name: 'Squad', members: [{ templateId: t.id, name: 'B' }] }]);
    app.teams.delete(team.id);
    expect(app.teams.list()).toEqual([]);
    expect(app.store.listInstances()).toHaveLength(1);
  });
  it('refuse what makes no sense', async () => {
    const { app, t } = await setup();
    const member = (name: string, templateId = t.id) => ({ templateId, name });
    const save = (name: string, members: { templateId: string; name: string }[]) => () => app.teams.save({ id: null, name, members });
    save('Crew', [member('A')])();
    expect(save('crew', [member('A')])).toThrow(/already a team/);
    expect(save(' ', [member('A')])).toThrow(/name/);
    expect(save('X', [])).toThrow(/at least one/);
    expect(save('X', [member('A'), member('a')])).toThrow(/different name/);
    expect(save('X', [member('A', 'nope')])).toThrow(/library/);
  });
  it('forget agents deleted from the library', async () => {
    const { app, t } = await setup();
    const gone = app.store.createTemplate(template());
    app.teams.save({ id: null, name: 'Crew', members: [{ templateId: t.id, name: 'A' }, { templateId: gone.id, name: 'B' }] });
    app.deleteTemplate(gone.id);
    expect(app.teams.list()[0]!.members).toEqual([{ templateId: t.id, name: 'A' }]);
  });
});
