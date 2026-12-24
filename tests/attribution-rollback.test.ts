import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { makeRepo, setup, sh, template } from './helpers';

async function world() {
  const s = await setup();
  const second = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'QA', repoPath: makeRepo(path.join(s.dir, 'second')) });
  const rename = (id: string, name: string) => s.app.identities.save(id, { ...s.app.identities.get(id).config, name });
  return { ...s, second, rename };
}

describe('"Last changed by" follows the agent id', () => {
  it('tells same-named agents apart, follows a rename, and keeps the stored name on old rows', async () => {
    const s = await world();
    const { store, projectFiles } = s.app;
    const twin = await s.app.addAgent(s.project.id, s.t.id, 'Worker', { teamId: s.second.id });
    const nameOf = (id: string) => s.app.calls.displayName(id);
    const author = { id: twin.id, name: nameOf(twin.id) };
    const task = store.addTodo(s.project.id, 'T', '', author);
    projectFiles.agentWrite(s.project.id, author, 'n.txt', 'x');

    expect(store.getTodo(task.id)).toMatchObject({ lastChangedByAgent: 'Worker', lastChangedByAgentId: twin.id });
    expect(projectFiles.agentList(s.project.id, nameOf)).toContain('added by agent QA/Worker, last changed by agent QA/Worker');

    s.rename(twin.id, 'Tester');
    expect(store.getTodo(task.id).lastChangedByAgent).toBe('Tester');
    expect(store.getProjectFile(s.project.id, 'n.txt')!.lastChangedBy).toEqual({ kind: 'agent', name: 'Tester', agentId: twin.id });
    expect(projectFiles.agentRead(s.project.id, 'n.txt', nameOf)).toContain('last changed by agent Tester.');

    // The user's own change drops the agent again.
    projectFiles.rename(s.project.id, 'n.txt', 'm.txt');
    expect(store.getProjectFile(s.project.id, 'm.txt')!.lastChangedBy).toEqual({ kind: 'user', name: 'User' });
    expect(store.completeTodo(task.id)).toMatchObject({ lastChangedByAgent: null, lastChangedByAgentId: null });

    store.db.prepare("UPDATE todos SET last_changed_agent = 'Old name', last_changed_agent_id = NULL WHERE id = ?").run(task.id);
    expect(store.getTodo(task.id).lastChangedByAgent).toBe('Old name');
  });

  it('numbers the head of a group', async () => {
    const s = await world();
    const task = s.app.store.addTodo(s.project.id, 'T', '', { id: s.agent.id, name: 'Worker' });
    await s.app.setCloneCount(s.agent.id, 2);
    expect(s.app.store.getTodo(task.id).lastChangedByAgent).toBe('Worker 1');
  });
});

describe('a starter pack that fails partway', () => {
  const branches = (repo: string) => sh(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n').filter(Boolean).sort();
  async function packWorld() {
    const s = await world();
    const pack = s.app.teams.save({ id: null, name: 'Crew', members: [
      { ...template(), name: 'Alpha', id: null },
      { ...template(), name: 'Beta', id: null, clones: 3 },
      { ...template(), name: 'Gamma', id: null },
    ] });
    const repo = s.app.store.repoFor(s.agent).repoPath;
    const worktrees = () => sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
    const names = () => s.app.store.listInstances().map((a) => a.name).sort();
    return { ...s, pack, repo, worktrees, names };
  }

  it.each(['the head worktree', 'a clone worktree', 'a clone record'])('keeps nothing of the failed agent when %s fails', async (what) => {
    const s = await packWorld();
    const before = branches(s.repo);
    const trees = s.worktrees();
    if (what === 'a clone record') {
      const real = s.app.store.createClone.bind(s.app.store);
      let n = 0;
      vi.spyOn(s.app.store, 'createClone').mockImplementation((...a) => { if (++n === 2) throw new Error('disk full.'); return real(...a); });
    } else {
      const failing = what === 'the head worktree' ? 'Beta' : 'Beta 3';
      const real = s.app.workspaces.create.bind(s.app.workspaces);
      vi.spyOn(s.app.workspaces, 'create').mockImplementation((p, name) => (name === failing ? Promise.reject(new Error('disk full')) : real(p, name)));
    }
    await expect(s.app.addTeam(s.project.id, s.pack.id)).rejects.toThrow(
      'Could not add "Beta" from the starter pack Crew: disk full. Added: Alpha. Not added: Beta, Gamma. Nothing of "Beta" was kept. Add the starter pack again to try the rest.');
    expect(s.names()).toEqual(['Alpha', 'Worker']);
    expect(branches(s.repo).filter((b) => !before.includes(b))).toEqual([s.app.store.listInstances().find((a) => a.name === 'Alpha')!.branch]);
    expect(s.worktrees()).toBe(trees + 1);
    for (const a of s.app.store.listInstances()) expect(fs.existsSync(a.worktreePath)).toBe(true);

    vi.restoreAllMocks();
    const rest = await s.app.addTeam(s.project.id, s.pack.id);
    expect(rest.map((a) => a.name)).toEqual(['Beta', 'Gamma']);
    expect(s.names()).toEqual(['Alpha', 'Beta', 'Beta 2', 'Beta 3', 'Gamma', 'Worker']);
  });
});
