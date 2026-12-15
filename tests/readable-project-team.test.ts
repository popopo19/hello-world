import path from 'node:path';
import { expect, it } from 'vitest';
import type { RuntimeContext } from '../src/core/runtime/types';
import { makeRepo, setup } from './helpers';

it('an agent in a non-root team is shown its team folder, not the legacy project folder', async () => {
  let seen: RuntimeContext | undefined;
  const w = await setup({ loop: async (c) => { seen = c; return 'done'; } });
  const root = w.app.listOrgTeams(w.project.id)[0]!;
  const sub = makeRepo(path.join(w.dir, 'sub-team'));
  const team = await w.app.createOrgTeam({ projectId: w.project.id, parentTeamId: root.id, name: 'Sub', repoPath: sub });
  const agent = await w.app.addAgent(w.project.id, w.t.id, 'Sub worker', { teamId: team.id });

  const { finished } = w.app.startRun(agent.id, 'go');
  expect((await finished).status).toBe('succeeded');
  expect(seen?.projectFolder).toBe(sub);
  expect(seen?.projectFolder).not.toBe(w.repo);
});
