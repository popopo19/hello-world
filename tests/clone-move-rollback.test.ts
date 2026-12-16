import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeRepo, setup } from './helpers';

describe('moving a clone group', () => {
  it('a clone failing halfway leaves the whole group in the old team, and names the clone', async () => {
    const s = await setup();
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', undefined, 3);
    const before = s.app.clones.listGroup(head.id).map((a) => ({ id: a.id, name: a.name, teamId: a.teamId, worktreePath: a.worktreePath, branch: a.branch }));
    const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Second', repoPath: makeRepo(path.join(s.dir, 'second')) });
    const third = before[2]!;
    const app = s.app as unknown as { relocateAgent: (id: string, to: { teamId: string | null }, loss: unknown) => Promise<void> };
    const real = app.relocateAgent.bind(app);
    app.relocateAgent = async (id, to, loss) => {
      if (id === third.id && to.teamId === team.id) throw new Error('disk full');
      return real(id, to, loss);
    };
    const err = await s.app.moveAgentToTeam({ instanceId: head.id, teamId: team.id }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('disk full');
    expect((err as Error).message).toContain(head.name);
    const after = s.app.clones.listGroup(head.id);
    expect(after).toHaveLength(3);
    for (const a of after) {
      expect(a.teamId).toBe(before[0]!.teamId);
      expect(a.teamId).not.toBe(team.id);
      expect(s.app.store.repoFor(a).repoPath).toBe(s.app.store.repoFor(after[0]!).repoPath);
    }
  });

  it('with confirmed loss, says the work was discarded and the clones are fresh', async () => {
    const s = await setup();
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', undefined, 3);
    const group = s.app.clones.listGroup(head.id);
    const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Second', repoPath: makeRepo(path.join(s.dir, 'second')) });
    const wt = group[1]!.worktreePath;
    fs.writeFileSync(path.join(wt, 'work.txt'), 'unmerged');
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: wt });
    g('add', '.'); g('commit', '-m', 'unmerged work');
    const app = s.app as unknown as { relocateAgent: (id: string, to: { teamId: string | null }, loss: unknown) => Promise<void> };
    const real = app.relocateAgent.bind(app);
    app.relocateAgent = async (id, to, loss) => {
      if (id === group[2]!.id && to.teamId === team.id) throw new Error('disk full');
      return real(id, to, loss);
    };
    const err = await s.app.moveAgentToTeam({ instanceId: head.id, teamId: team.id, confirmLoss: true }).catch((e) => e as Error);
    const msg = (err as Error).message;
    expect(msg).toContain('disk full');
    expect(msg).toContain('recreated fresh in the old repository');
    expect(msg).toContain('already discarded');
    expect(msg).not.toContain('nothing moved');
    expect(msg).not.toContain('Nothing was deleted');
  });

  it('names the clones left behind when a rollback step fails too', async () => {
    const s = await setup();
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Engineer', undefined, 3);
    const group = s.app.clones.listGroup(head.id);
    const team = await s.app.createOrgTeam({ projectId: s.project.id, parentTeamId: null, name: 'Second', repoPath: makeRepo(path.join(s.dir, 'second')) });
    const app = s.app as unknown as { relocateAgent: (id: string, to: { teamId: string | null }, loss: unknown) => Promise<void> };
    const real = app.relocateAgent.bind(app);
    app.relocateAgent = async (id, to, loss) => {
      if (id === group[2]!.id && to.teamId === team.id) throw new Error('disk full');
      if (id === group[1]!.id && to.teamId !== team.id) throw new Error('cannot go back');
      return real(id, to, loss);
    };
    const err = await s.app.moveAgentToTeam({ instanceId: head.id, teamId: team.id }).catch((e) => e as Error);
    expect((err as Error).message).toContain(group[1]!.name);
    expect((err as Error).message).toContain('left in the new repository');
  });
});
