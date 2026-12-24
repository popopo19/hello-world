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

  /** Makes git's checkout really fail in the worktree folder named `folder`, after running `first` there (a shell command). */
  function breakCheckout(repo: string, folder: string, first = 'true') {
    const script = path.join(repo, '.git', 'smudge.sh');
    fs.writeFileSync(script, `case "$PWD" in */${folder}) ${first}; exit 1;; esac\nexec cat\n`);
    fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '* filter=break\n');
    sh(repo, 'config', 'filter.break.smudge', `sh '${script}'`);
    sh(repo, 'config', 'filter.break.clean', 'cat'); // or "git status" would fail too
    sh(repo, 'config', 'filter.break.required', 'true');
    return () => sh(repo, 'config', '--remove-section', 'filter.break');
  }

  it.each(['beta', 'beta-3'])('leaves no branch or folder when "git worktree add" itself fails for %s', async (folder) => {
    const s = await packWorld();
    const before = branches(s.repo);
    const trees = s.worktrees();
    const repair = breakCheckout(s.repo, folder);
    await expect(s.app.addTeam(s.project.id, s.pack.id)).rejects.toThrow(/git worktree failed.*Nothing of "Beta" was kept\./s);
    expect(s.names()).toEqual(['Alpha', 'Worker']);
    const alpha = s.app.store.listInstances().find((a) => a.name === 'Alpha')!;
    expect(branches(s.repo).filter((b) => !before.includes(b))).toEqual([alpha.branch]);
    expect(s.worktrees()).toBe(trees + 1);
    expect(fs.existsSync(path.join(path.dirname(alpha.worktreePath), folder))).toBe(false);

    repair();
    expect((await s.app.addTeam(s.project.id, s.pack.id)).map((a) => a.name)).toEqual(['Beta', 'Gamma']);
  });

  it('never deletes a branch that was there before', async () => {
    const s = await packWorld();
    // "git branch agents/demo/beta" cannot be made while a branch sits below that name.
    sh(s.repo, 'branch', 'agents/demo/beta/mine');
    await expect(s.app.addTeam(s.project.id, s.pack.id)).rejects.toThrow('Nothing of "Beta" was kept.');
    expect(branches(s.repo)).toContain('agents/demo/beta/mine');
  });

  it.each([
    ['unmerged commits', 'git -c user.name=t -c user.email=t@t.invalid commit -q --allow-empty -m work', '1 unmerged commit on agents/demo/beta'],
    ['uncommitted changes', 'echo work > new.txt', 'uncommitted changes in its worktree'],
  ])('keeps a head that gained %s while its clones were being made', async (_what, work, reason) => {
    const s = await packWorld();
    // The head does its work just before the third agent's checkout fails.
    breakCheckout(s.repo, 'beta-3', `( cd ../beta && unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE && ${work} )`);
    await expect(s.app.addTeam(s.project.id, s.pack.id)).rejects.toThrow(
      `Added: Alpha. Not added: Gamma. Kept from "Beta", so that no work is lost: Beta (${reason}). Adding the starter pack again adds the rest, but skips "Beta"`);
    expect(s.names()).toEqual(['Alpha', 'Beta', 'Worker']);
    const beta = s.app.store.listInstances().find((a) => a.name === 'Beta')!;
    const p = await s.app.workspaces.progress(s.app.store.repoFor(beta), beta);
    expect(p.ahead > 0 || p.dirty).toBe(true);
    expect(branches(s.repo).filter((b) => b.includes('beta'))).toEqual(['agents/demo/beta']);
  });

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
