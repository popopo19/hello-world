import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeRepo, setup, sh } from './helpers';

const world = async () => {
  const s = await setup();
  const repo = makeRepo(path.join(s.dir, 'team-repo'));
  const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Second', repoPath: repo });
  const agent = await s.app.addAgent(s.project.id, s.t.id, 'Eng', { teamId: team.id }, 2);
  const group = () => s.app.clones.listGroup(agent.id);
  const branches = (cwd: string) => sh(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/agents').trim().split('\n').filter(Boolean);
  const change = (repoPath: string, newFolder?: string) => s.app.setOrgTeamFolder({ id: team.id, repoPath, newFolder });
  const state = () => JSON.stringify([s.app.orgTeams.get(team.id), group().map((a) => [a.worktreePath, a.gitDir, a.branch, fs.readdirSync(a.worktreePath)])]);
  return { ...s, repo, team, agent, group, branches, change, state };
};
const commitIn = (wt: string, file: string) => { fs.writeFileSync(path.join(wt, file), 'work\n'); sh(wt, 'add', '-A'); sh(wt, 'commit', '-qm', file); };

describe('changing a team\'s folder to a different repository', () => {
  it('gives every agent a fresh worktree there and removes the old ones', async () => {
    const w = await world();
    w.app.store.setTeamBranchSettings(w.team.id, { protectedBranches: ['release'], mergeTargets: ['dev'] });
    const next = makeRepo(path.join(w.dir, 'next'));
    const before = w.group();
    const t = await w.change(next);
    expect(t.repoPath).toBe(next);
    const view = w.app.store.repoForTeam(w.team.id);
    expect([view.protectedBranches, view.mergeTargets]).toEqual([['release'], []]);
    expect(w.group().map((a) => a.id)).toEqual(before.map((a) => a.id));
    for (const a of w.group()) expect(sh(a.worktreePath, 'rev-parse', '--git-common-dir').trim()).toBe(path.join(next, '.git'));
    for (const a of before) expect(fs.existsSync(a.worktreePath)).toBe(false);
    expect(w.branches(w.repo)).toEqual([]);
    expect(w.branches(next)).toHaveLength(2);
    expect(w.app.store.getRealProject(w.project.id).repoPath).toBe(w.project.repoPath); // not the root team
  });

  it('works for a new folder and a plain folder', async () => {
    const w = await world();
    const plain = path.join(w.dir, 'plain');
    fs.mkdirSync(plain);
    expect((await w.change(plain)).repoPath).toBe(plain);
    const holder = path.join(w.dir, 'holder');
    fs.mkdirSync(holder);
    expect((await w.change(holder, 'made')).repoPath).toBe(path.join(holder, 'made'));
    for (const a of w.group()) expect(sh(a.worktreePath, 'status', '--porcelain')).toBe('');
  });

  it('starts new sessions for moved agents and keeps their history; a reconnect keeps the sessions', async () => {
    const w = await world();
    const run = w.app.store.createRun(w.agent.id, w.app.store.getTemplate(w.agent.templateId), 'hi');
    w.app.store.setRunSession(run.id, 'old-session');
    w.app.store.finishRun(run.id, 'succeeded', 'done', null);
    const renamed = path.join(w.dir, 'renamed');
    fs.renameSync(w.repo, renamed);
    await w.change(renamed);
    expect(w.app.store.getRun(run.id).sessionId).toBe('old-session');
    await w.change(makeRepo(path.join(w.dir, 'next')));
    expect(w.app.store.listRuns(w.agent.id)).toMatchObject([{ id: run.id, input: 'hi', output: 'done', sessionId: null }]);
  });

  it('refuses work that would be left behind, naming the agents, and changes nothing', async () => {
    const w = await world();
    const [a, b] = w.group();
    commitIn(a!.worktreePath, 'done.txt');
    fs.writeFileSync(path.join(b!.worktreePath, 'loose.txt'), 'x');
    const plain = path.join(w.dir, 'plain');
    fs.mkdirSync(plain);
    const before = w.state();
    const err = await w.change(plain).then(() => '', (e: Error) => e.message);
    expect(err).toContain(`${a!.name}: merge or discard 1 commit`);
    expect(err).toContain(`${b!.name}: commit and merge, or discard`);
    await expect(w.change(plain, 'never')).rejects.toThrow(/left behind/);
    expect(fs.existsSync(path.join(plain, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(plain, 'never'))).toBe(false);
    expect(w.state()).toBe(before);
  });

  it('refuses gitignored files too', async () => {
    const w = await world();
    const wt = w.group()[0]!.worktreePath;
    fs.appendFileSync(path.join(w.repo, '.git', 'info', 'exclude'), '.env\n');
    fs.writeFileSync(path.join(wt, '.env'), 'x');
    await expect(w.change(makeRepo(path.join(w.dir, 'next')))).rejects.toThrow(/gitignored/);
  });

  it('refuses while an agent runs, and blocks runs and new agents while it works', async () => {
    const w = await world();
    const next = makeRepo(path.join(w.dir, 'next'));
    const run = w.app.startRun(w.agent.id, 'go');
    await expect(w.change(next)).rejects.toThrow(/Stop Eng.*running/);
    await w.app.cancelRun(w.agent.id);
    await run.finished;
    const changing = w.change(next);
    expect(() => w.app.startRun(w.agent.id, 'go')).toThrow(/being changed/);
    await expect(w.app.addAgent(w.project.id, w.t.id, 'Late', { teamId: w.team.id })).rejects.toThrow(/being changed/);
    await changing;
    // And the other way round: an agent being added holds the change off.
    const adding = w.app.addAgent(w.project.id, w.t.id, 'Late', { teamId: w.team.id });
    await expect(w.change(w.repo)).rejects.toThrow(/still being done/);
    await adding;
  });

  it('refuses the same folder and another team\'s folder', async () => {
    const w = await world();
    await expect(w.change(w.repo)).rejects.toThrow(/already the team's folder/);
    await expect(w.change(w.repo + '/')).rejects.toThrow(/already the team's folder/);
    await expect(w.change(w.project.repoPath)).rejects.toThrow(/already used by the team Demo/);
  });

  it('a failure part way leaves everything as it was', async () => {
    const w = await world();
    const next = makeRepo(path.join(w.dir, 'next'));
    const ws = (w.app as unknown as { workspaces: { create: (p: unknown, n: string) => Promise<unknown> } }).workspaces;
    const real = ws.create.bind(ws);
    let n = 0;
    ws.create = async (p, name) => { if (++n === 2) throw new Error('disk full'); return real(p, name); };
    const before = w.state();
    await expect(w.change(next)).rejects.toThrow(/not changed: disk full/);
    expect(w.state()).toBe(before);
    expect(w.branches(next)).toEqual([]);
    expect(sh(next, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
    expect(w.branches(w.repo)).toHaveLength(2);
  });

  it('takes the project\'s folder along for the root team only', async () => {
    const w = await setup();
    const root = w.app.listOrgTeams(w.project.id)[0]!;
    const next = makeRepo(path.join(w.dir, 'next'));
    await w.app.setOrgTeamFolder({ id: root.id, repoPath: next });
    expect(w.app.store.getRealProject(w.project.id).repoPath).toBe(next);
    expect(w.app.store.repoFor(w.agent.id).repoPath).toBe(next);
  });
});

describe('reconnecting a moved folder', () => {
  const moved = async () => {
    const w = await world();
    const [a, b] = w.group();
    commitIn(a!.worktreePath, 'done.txt');
    fs.writeFileSync(path.join(b!.worktreePath, 'loose.txt'), 'uncommitted');
    const to = path.join(w.dir, 'renamed');
    fs.renameSync(w.repo, to);
    return { ...w, to };
  };

  it('keeps branches, commits and uncommitted files, whatever the worktree .git files say', async () => {
    const w = await moved();
    const before = w.group();
    fs.writeFileSync(path.join(before[0]!.worktreePath, '.git'), `gitdir: ${path.join(w.to, '.git', 'worktrees', path.basename(before[1]!.gitDir))}\n`);
    const t = await w.change(w.to);
    expect([t.repoPath, t.defaultBranch]).toEqual([w.to, 'main']);
    const [a, b] = w.group();
    expect([a!.branch, a!.worktreePath, b!.branch]).toEqual([before[0]!.branch, before[0]!.worktreePath, before[1]!.branch]);
    expect(sh(a!.worktreePath, 'symbolic-ref', '--short', 'HEAD').trim()).toBe(a!.branch);
    expect(sh(a!.worktreePath, 'log', '-1', '--format=%s').trim()).toBe('done.txt');
    expect(sh(b!.worktreePath, 'status', '--porcelain')).toContain('loose.txt');
    expect(a!.gitDir.startsWith(path.join(w.to, '.git'))).toBe(true);
    await w.app.mergeAsUser(a!.id);
    expect(sh(w.to, 'log', '--format=%s', 'main')).toContain('done.txt');
  });

  it('replaces a symlink at .git without writing through it', async () => {
    const w = await moved();
    const [a, b] = w.group();
    const outside = path.join(w.dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'victim'), 'keep');
    for (const [wt, to] of [[a!.worktreePath, path.join(outside, 'victim')], [b!.worktreePath, outside]] as const) {
      fs.rmSync(path.join(wt, '.git'));
      fs.symlinkSync(to, path.join(wt, '.git'));
    }
    await w.change(w.to);
    expect(fs.readdirSync(outside)).toEqual(['victim']);
    expect(fs.readFileSync(path.join(outside, 'victim'), 'utf8')).toBe('keep');
    for (const x of w.group()) expect(fs.lstatSync(path.join(x.worktreePath, '.git')).isFile()).toBe(true);
    expect(sh(w.group()[1]!.worktreePath, 'status', '--porcelain')).toContain('loose.txt');
  });

  it('refuses a folder at .git, changing nothing', async () => {
    const w = await moved();
    const [a, b] = w.group();
    const link = path.join(a!.worktreePath, '.git');
    const other = fs.readFileSync(link, 'utf8');
    fs.rmSync(path.join(b!.worktreePath, '.git'));
    fs.mkdirSync(path.join(b!.worktreePath, '.git'));
    const before = w.state();
    await expect(w.change(w.to)).rejects.toThrow(/folder where its git link should be/);
    expect(w.state()).toBe(before);
    expect(fs.readFileSync(link, 'utf8')).toBe(other);
    expect(fs.readdirSync(path.join(b!.worktreePath, '.git'))).toEqual([]);
  });

  it('writes nothing for a forged extra worktree record', async () => {
    const w = await moved();
    const plain = path.join(w.dir, 'outside-plain');
    const linked = path.join(w.dir, 'outside-linked');
    const victim = path.join(w.dir, 'victim');
    fs.mkdirSync(plain);
    fs.mkdirSync(linked);
    fs.writeFileSync(victim, 'keep');
    fs.symlinkSync(victim, path.join(linked, '.git'));
    for (const [name, folder] of [['x', plain], ['y', linked]] as const) {
      const record = path.join(w.to, '.git', 'worktrees', name);
      fs.mkdirSync(record);
      fs.writeFileSync(path.join(record, 'gitdir'), `${path.join(folder, '.git')}\n`);
      fs.writeFileSync(path.join(record, 'commondir'), '../..\n');
      fs.writeFileSync(path.join(record, 'HEAD'), 'ref: refs/heads/main\n');
    }
    await w.change(w.to);
    expect(fs.readdirSync(plain)).toEqual([]);
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
    expect(fs.lstatSync(path.join(linked, '.git')).isSymbolicLink()).toBe(true);
  });

  it('refuses when the default branch was renamed, then works once it is back', async () => {
    const w = await moved();
    sh(w.to, 'branch', '-m', 'main', 'trunk');
    const before = w.state();
    const link = path.join(w.group()[0]!.worktreePath, '.git');
    const content = fs.readFileSync(link, 'utf8');
    await expect(w.change(w.to)).rejects.toThrow(/no branch "main"/);
    expect(w.state()).toBe(before);
    expect(fs.readFileSync(link, 'utf8')).toBe(content);
    sh(w.to, 'branch', '-m', 'trunk', 'main');
    await w.change(w.to);
  });

  it('refuses while an agent is paused', async () => {
    const w = await moved();
    const paused = w.group()[1]!;
    w.app.store.setInstanceStatus(paused.id, 'paused');
    const before = w.state();
    await expect(w.change(w.to)).rejects.toThrow(/paused/);
    expect(w.state()).toBe(before);
  });

  it('refuses any other folder, without touching it', async () => {
    const w = await moved();
    const other = makeRepo(path.join(w.dir, 'other'));
    const plain = path.join(w.dir, 'plain');
    fs.mkdirSync(plain);
    const before = w.app.orgTeams.get(w.team.id);
    await expect(w.change(other)).rejects.toThrow(/missing.*Choose the folder the repository was moved to/);
    await expect(w.change(plain)).rejects.toThrow(/moved to/);
    await expect(w.change(plain, 'made')).rejects.toThrow(/moved to/);
    expect(fs.existsSync(path.join(plain, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(plain, 'made'))).toBe(false);
    expect(w.app.orgTeams.get(w.team.id)).toEqual(before);
    await w.change(w.to);
  });

  it('a copy is a different repository while the original is still there', async () => {
    const w = await world();
    const copy = path.join(w.dir, 'copy');
    fs.cpSync(w.repo, copy, { recursive: true });
    commitIn(w.group()[0]!.worktreePath, 'only-here.txt');
    await expect(w.change(copy)).rejects.toThrow(/left behind/);
  });

  it('the doc copy does not recreate a moved project folder', async () => {
    const w = await setup();
    const to = path.join(w.dir, 'renamed');
    fs.renameSync(w.repo, to);
    await w.app.syncDoc(w.project.id);
    expect(fs.existsSync(w.repo)).toBe(false);
    await w.app.setOrgTeamFolder({ id: w.app.listOrgTeams(w.project.id)[0]!.id, repoPath: to });
    expect(w.app.store.getRealProject(w.project.id).repoPath).toBe(to);
  });
});
