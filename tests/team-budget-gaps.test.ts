import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeEvent } from '../src/shared/types';
import { migrate } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import { setOrgTeamBudget } from '../src/core/team-budget';
import { FakeRuntime, makeRepo, setup } from './helpers';

/** The first segment ends "out of budget" without having spent anything; the next one succeeds. */
class TripsFirst extends FakeRuntime {
  private n = 0;
  constructor() { super(async () => ''); }
  override async *run(): AsyncGenerator<RuntimeEvent> {
    yield { type: 'session', sessionId: 's' };
    if (this.n++ === 0) { yield { type: 'done', ok: false, output: '', error: 'budget', outOfBudget: true }; return; }
    yield { type: 'done', ok: true, output: 'done' };
  }
  override resume() { return this.run(); }
}

describe('runtime trips over budget before any level is used up', () => {
  it('only a team budget applies: asks about the tightest level and does not throw', async () => {
    const rt = new TripsFirst();
    const s = await setup({ runtime: () => rt });
    const root = s.app.orgTeams.list(s.project.id)[0]!;
    const A = await s.app.orgTeams.create({ projectId: s.project.id, parentTeamId: root.id, name: 'A', repoPath: makeRepo(path.join(s.dir, 'A')) });
    await s.app.orgTeams.moveAgent(s.agent.id, A.id);
    setOrgTeamBudget(s.app.store, A.id, 10); // nothing spent, project has no budget, no task budget
    const { finished } = s.app.startRun(s.agent.id, 'x');
    await vi.waitFor(() => expect(s.app.approvals.list()).toHaveLength(1));
    expect(s.app.approvals.list()[0]).toMatchObject({ kind: 'budget', payload: { scope: 'team', teamName: 'A', spent: 0, budget: 10 } });
    s.app.approvals.resolve(s.app.approvals.list()[0]!.id, { approved: true, scope: 'once' });
    expect((await finished).status).toBe('succeeded');
  });
});

describe('usage_records team backfill migration', () => {
  it('fills team_id and team_path from the agent\'s current team; floating and unknown rows stay NULL', () => {
    const db = new Database(':memory:');
    migrate(db, MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes('usage_by_team'))));
    const ins = (sql: string, ...a: unknown[]) => db.prepare(sql).run(...a);
    ins("INSERT INTO agent_templates (id, current_version) VALUES ('t', 1)");
    ins("INSERT INTO template_versions (template_id, version, config, created_at) VALUES ('t', 1, '{}', 1)");
    ins("INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p', 'P', 'p', '/r', 'main', 1)");
    ins("INSERT INTO org_teams (id, project_id, parent_team_id, name, repo_path, default_branch, created_at) VALUES ('root','p',NULL,'Root','/r','main',1)");
    ins("INSERT INTO org_teams (id, project_id, parent_team_id, name, repo_path, default_branch, created_at) VALUES ('mid','p','root','Mid','/m','main',1)");
    ins("INSERT INTO org_teams (id, project_id, parent_team_id, name, repo_path, default_branch, created_at) VALUES ('leaf','p','mid','Leaf','/l','main',1)");
    const inst = (id: string, team: string | null) => ins(
      "INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at, team_id) VALUES (?, 'p', 't', ?, '/w', '/g', 'b', '{}', 1, ?)", id, id, team);
    inst('inLeaf', 'leaf'); inst('inRoot', 'root'); inst('floater', null);
    const run = (id: string, inst: string) => ins("INSERT INTO runs (id, instance_id, template_id, template_version, input, status, started_at) VALUES (?, ?, 't', 1, 'x', 'succeeded', 1)", id, inst);
    run('r1', 'inLeaf'); run('r2', 'inRoot'); run('r3', 'floater');
    const use = (id: string, runId: string | null) => ins("INSERT INTO usage_records (id, run_id, model, input_tokens, output_tokens, cached_tokens, cost_usd, created_at) VALUES (?, ?, 'm', 1, 1, 0, 1, 1)", id, runId);
    use('u1', 'r1'); use('u2', 'r2'); use('u3', 'r3'); use('u4', null);

    migrate(db);

    const row = (id: string) => db.prepare('SELECT team_id, team_path FROM usage_records WHERE id = ?').get(id);
    expect(row('u1')).toEqual({ team_id: 'leaf', team_path: ',leaf,mid,root,' });
    expect(row('u2')).toEqual({ team_id: 'root', team_path: ',root,' });
    expect(row('u3')).toEqual({ team_id: null, team_path: null });
    expect(row('u4')).toEqual({ team_id: null, team_path: null });
  });
});
