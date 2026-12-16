import { describe, expect, it } from 'vitest';
import { deleteClone } from '../src/core/clone-actions';
import { initClones, listGroup, setCloneCount } from '../src/core/clones';
import type { RuntimeContext } from '../src/core/runtime/types';
import { FakeRuntime, perms, setup, withTools } from './helpers';

const talk = perms({ list_agents: 'allow', ask_agent: 'allow' });

describe('clone names keep their stored index after a clone is deleted', () => {
  it('list_agents, displayName and calls all say "Eng 4" when clone 3 is gone', async () => {
    let askWith: ((call: (n: string, a: object) => Promise<{ text: string; isError: boolean }>) => Promise<string>) | null = null;
    const s = await setup({
      permissions: talk,
      loop: (c: RuntimeContext, self: FakeRuntime) => {
        if (self.input.includes('another agent on this project')) return Promise.resolve(`answered by ${c.worktree.split('/').pop()}`);
        return withTools(c.mcpSocket, askWith!);
      },
    });
    initClones({ store: s.app.store, workspaces: s.app.workspaces, isBusy: (id) => s.app.isBusy(id) });
    const head = await s.app.addAgent(s.project.id, s.t.id, 'Eng');
    await s.app.addAgent(s.project.id, s.t.id, 'Caller');
    await setCloneCount(head.id, 4);
    const third = listGroup(head.id).find((a) => a.cloneIndex === 3)!;
    expect(await deleteClone(third.id)).toEqual({ ok: true });

    const group = listGroup(head.id);
    expect(group.map((a) => a.cloneIndex ?? 1)).toEqual([1, 2, 4]);
    const fourth = group[2]!;
    expect(s.app.calls.displayName(fourth.id)).toBe('Eng 4');
    expect(s.app.calls.displayName(group[1]!.id)).toBe('Eng 2');

    const caller = s.app.store.listInstances().find((i) => i.name === 'Caller')!;
    const names = s.app.calls.listAgents(s.project.id, caller.id).map((x) => x.name).sort();
    expect(names).toContain('Eng 4');
    expect(names).not.toContain('Eng 3');

    askWith = async (call) => (await call('ask_agent', { name: 'Eng 4', message: 'hi', reason: 'r' })).text;
    const out = (await s.app.startRun(caller.id, 'go').finished).output;
    expect(out).toContain(`answered by ${fourth.worktreePath.split('/').pop()}`);
  });
});
