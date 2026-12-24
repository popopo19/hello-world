import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { makeRepo, setup } from './helpers';

const gitOut = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

async function world() {
  const s = await setup({ loop: async () => 'done' });
  let next: string | null = null;
  const h = createHandlers(s.app, { keys: {} as never, pickFolder: async () => next, changed: () => {} }) as any;
  const pick = (p: string | null) => { next = p; return h.pickTeamLocation() as Promise<string | null>; };
  const place = fs.realpathSync(fs.mkdtempSync(path.join(s.dir, 'place-')));
  const req = (repoPath: string, newFolder: string, name = 'New') => ({ projectId: s.project.id, parentTeamId: null, name, repoPath, newFolder });
  return { s, h, pick, place, req };
}

describe('a new folder for a new team', () => {
  it('is made in the picked location, with git init and an empty first commit', async () => {
    const w = await world();
    expect(await w.pick(w.place)).toBe(w.place);
    const team = await w.h.createOrgTeam(w.req(w.place, 'fresh'));
    const dir = path.join(w.place, 'fresh');
    expect(team).toMatchObject({ repoPath: dir, defaultBranch: 'main' });
    expect(gitOut(dir, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(gitOut(dir, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('');
  });

  it('is only made in a location picked for it', async () => {
    const w = await world();
    await expect(w.h.createOrgTeam(w.req(w.place, 'fresh'))).rejects.toThrow(/folder picker/);
    // The project's own folder is exempt from picking for an existing folder, not as a place for a new one.
    await expect(w.h.createOrgTeam(w.req(w.s.project.repoPath, 'fresh'))).rejects.toThrow(/folder picker/);
    // A location is not thereby a team folder.
    await w.pick(w.place);
    await expect(w.h.createOrgTeam({ projectId: w.s.project.id, parentTeamId: null, name: 'X', repoPath: w.place })).rejects.toThrow(/folder picker/);
    expect(await w.pick(null)).toBeNull();
    expect(fs.readdirSync(w.place)).toEqual([]);
  });

  it('says plainly that a location inside a repository cannot be used, and makes nothing', async () => {
    const w = await world();
    const repo = makeRepo(path.join(w.place, 'repo'));
    const before = fs.readdirSync(repo);
    await expect(w.pick(repo)).rejects.toThrow(/A new team folder cannot be made in .* inside the git repository/);
    await expect(w.s.app.createOrgTeam(w.req(repo, 'sub'))).rejects.toThrow(/inside the git repository/);
    expect(fs.readdirSync(repo)).toEqual(before);
  });

  it('leaves no folder behind when the team is refused, and never reuses a folder', async () => {
    const w = await world();
    await w.pick(w.place);
    await w.h.createOrgTeam(w.req(w.place, 'one', 'Taken'));
    // The first team's folder is now a repository, so nothing can be made inside it either.
    await expect(w.h.createOrgTeam(w.req(w.place, 'two', 'Taken'))).rejects.toThrow(/already a team named/);
    for (const bad of ['', '.hidden', 'a/b', '..']) await expect(w.h.createOrgTeam(w.req(w.place, bad))).rejects.toThrow();
    await expect(w.h.createOrgTeam(w.req(w.place, 'one'))).rejects.toThrow(/already used by the team Taken/);
    fs.mkdirSync(path.join(w.place, 'there'));
    await expect(w.h.createOrgTeam(w.req(w.place, 'there'))).rejects.toThrow(/already exists/);
    expect(fs.readdirSync(w.place).sort()).toEqual(['one', 'there']);
    expect(fs.readdirSync(path.join(w.place, 'there'))).toEqual([]);
  });

  it('records what picking a new subfolder of a repository as an existing folder does today: the repository itself is offered', async () => {
    const w = await world();
    const repo = makeRepo(path.join(w.place, 'repo'));
    fs.mkdirSync(path.join(repo, 'new'));
    const got = await w.s.app.inspectTeamFolder(path.join(repo, 'new'));
    expect(got).toMatchObject({ kind: 'repo', repo: { path: repo } });
  });
});
