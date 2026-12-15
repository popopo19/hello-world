import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { makeRepo, setup, template } from './helpers';

// Second review round: refusing adds while a team is deleted, project folders that overlap team / floating-agent folders,
// picked-only team folders, the starter pack wording and the delete result's `skipped`.

type H = Record<string, (...a: unknown[]) => any>;

describe('adding agents while the project\'s team is being deleted', () => {
  it('addAgent and addTeam refuse', async () => {
    const w = await setup();
    vi.spyOn(w.app.orgTeams, 'isDeleting').mockReturnValue(true);
    await expect(w.app.addAgent(w.project.id, w.t.id, 'Another')).rejects.toThrow("The project's team is being deleted.");
    w.app.teams.save({ id: null, name: 'Pack', members: [{ id: null, ...template(), name: 'Member' }] });
    await expect(w.app.addTeam(w.project.id, w.app.teams.list()[0]!.id)).rejects.toThrow("The project's team is being deleted.");
    expect(w.app.store.listInstances().filter((i) => i.projectId === w.project.id)).toHaveLength(1);
  });
});

describe('a new project cannot sit on, inside or around a team or floating agent folder', () => {
  it('refuses them, keeps no root team, and still allows a normal project', async () => {
    const w = await setup();
    const rootTeam = w.app.listOrgTeams(w.project.id)[0]!;
    const sub = makeRepo(path.join(w.dir, 'outer', 'sub'));
    await w.app.createOrgTeam({ projectId: w.project.id, parentTeamId: rootTeam.id, name: 'Sub', repoPath: sub });
    const countTeams = () => (w.app.store.db.prepare('SELECT COUNT(*) AS n FROM org_teams').get() as { n: number }).n;
    const before = countTeams();

    await expect(w.app.createProject('On', sub, 'main')).rejects.toThrow(/team Sub/);
    const inside = makeRepo(path.join(sub, 'inner'));
    await expect(w.app.createProject('In', inside, 'main')).rejects.toThrow();
    const around = makeRepo(path.join(w.dir, 'outer'));
    await expect(w.app.createProject('Around', around, 'main')).rejects.toThrow(/team Sub/);

    const own = makeRepo(path.join(w.dir, 'floaty'));
    await w.app.moveAgentToTeam({ instanceId: w.agent.id, teamId: null, repoPath: own });
    await expect(w.app.createProject('Float', own, 'main')).rejects.toThrow(/agent Worker/);
    await expect(w.app.createProjectFromPlainFolder('Float2', own)).rejects.toThrow(/agent Worker/);
    await expect(w.app.inspectProjectFolder(own)).rejects.toThrow(/agent Worker/);
    expect(countTeams()).toBe(before);
    expect(w.app.store.listProjects()).toHaveLength(1);

    // Adding the existing project's repository again is still allowed by the folder rules.
    await expect(w.app.inspectProjectFolder(w.repo)).resolves.toMatchObject({ kind: 'repo' });

    const ok = makeRepo(path.join(w.dir, 'fresh'));
    const p = await w.app.createProject('Fresh', ok, 'main', 'Crew');
    expect(w.app.listOrgTeams(p.id)).toHaveLength(1);
  });
});

describe('team folders must come from the picker', () => {
  it('createOrgTeam and moveAgentToTeam need a picked folder', async () => {
    const w = await setup();
    const sub = makeRepo(path.join(w.dir, 'picked'));
    const other = makeRepo(path.join(w.dir, 'unpicked'));
    let next: string | null = sub;
    const h = createHandlers(w.app, { keys: {} as never, pickFolder: async () => next, changed: () => {} }) as unknown as H;
    const root = w.app.listOrgTeams(w.project.id)[0]!;
    const req = (repoPath: string) => ({ projectId: w.project.id, parentTeamId: root.id, name: 'Sub', repoPath });

    await expect(h.createOrgTeam!(req(sub))).rejects.toThrow(/folder picker/);
    await expect(h.moveAgentToTeam!({ instanceId: w.agent.id, teamId: null, repoPath: sub })).rejects.toThrow(/folder picker/);
    expect(w.app.listOrgTeams(w.project.id)).toHaveLength(1);

    expect(await h.pickTeamFolder!()).toMatchObject({ kind: 'repo' });
    await expect(h.createOrgTeam!(req(other))).rejects.toThrow(/folder picker/);
    expect(await h.createOrgTeam!(req(sub))).toMatchObject({ name: 'Sub' });

    next = null;
    expect(await h.pickTeamFolder!()).toBeNull();
    next = other;
    await h.pickTeamFolder!();
    expect(await h.moveAgentToTeam!({ instanceId: w.agent.id, teamId: null, repoPath: other })).toMatchObject({ id: w.agent.id });
  });
});

describe('starter pack wording and delete result', () => {
  it('addTeam errors say starter pack', async () => {
    const w = await setup();
    await expect(w.app.addTeam(w.project.id, 'nope')).rejects.toThrow('That starter pack no longer exists.');
  });

  it('deleteOrgTeam passes `skipped` through', async () => {
    const w = await setup();
    const h = createHandlers(w.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as unknown as H;
    const done = { teams: [], agents: [], skipped: ['Worker: git failed'] };
    vi.spyOn(w.app.orgTeams, 'deletePreview').mockReturnValue({ teams: [], agents: [] });
    vi.spyOn(w.app.orgTeams, 'delete').mockResolvedValue(done);
    expect(await h.deleteOrgTeam!({ id: 't', confirm: true })).toEqual(done);
  });
});
