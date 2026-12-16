import { describe, expect, it } from 'vitest';
import { groupCount, groupInstances, groupState, groupWords } from '../src/shared/groups';
import type { AgentInstance, InstanceStatus } from '../src/shared/types';

const a = (id: string, status: InstanceStatus, extra: Partial<AgentInstance> = {}): AgentInstance =>
  ({ id, projectId: 'p', templateId: 't', name: id, status, worktreePath: '', gitDir: '', branch: '', overrides: { modes: {}, commands: [] },
    templatePermissions: { modes: {}, commands: [] }, templateConfig: {} as never, ...extra });

describe('agent groups', () => {
  it('lists only heads, with the clones under them and the group counts', () => {
    const { heads, clones } = groupInstances([a('e', 'running', { cloneIndex: 1 }), a('e2', 'idle', { cloneOf: 'e', cloneIndex: 2 }), a('e3', 'waiting-for-approval', { cloneOf: 'e', cloneIndex: 3 }), a('solo', 'idle')]);
    expect(heads.map((h) => h.id)).toEqual(['e', 'solo']);
    expect(clones.map((c) => c.id)).toEqual(['e2', 'e3']);
    const e = heads[0]!;
    expect(e.cloneCount).toBe(3);
    expect(e.groupStatus).toEqual({ total: 3, working: 1, waiting: 1, idle: 1 });
    expect(e.clones!.map((c) => c.index)).toEqual([1, 2, 3]);
    expect(groupCount(e)).toBe('(1/3)');
    expect(groupWords(e)).toBe('Working, 1 needs you');
    expect(groupCount(heads[1]!)).toBe('');
  });

  it('shows yellow when something waits and nothing works, neutral when all idle', () => {
    const waiting = groupInstances([a('e', 'idle'), a('e2', 'waiting-for-approval', { cloneOf: 'e' })]).heads[0]!;
    expect(groupState(waiting)).toBe('waiting');
    expect(groupWords(waiting)).toBe('1 needs you');
    expect(groupState(groupInstances([a('e', 'idle'), a('e2', 'idle', { cloneOf: 'e' })]).heads[0]!)).toBe('idle');
  });
});
