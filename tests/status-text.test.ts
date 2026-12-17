import { describe, expect, it } from 'vitest';
import type { AppState } from '../src/shared/api';
import type { AgentInstance, WaitReason } from '../src/shared/types';
import { groupStatusText, groupStatusTitle, statusText, statusTitle } from '../src/renderer/labels';
import { overview } from '../src/renderer/overview';

const why: WaitReason = { cause: 'approval', short: 'Approval: run command', text: 'Waiting for your approval: run command' };

describe('statusText / statusTitle', () => {
  it('a waiting agent with a reason says what it waits for, in full on hover', () => {
    const a = { status: 'waiting-for-approval' as const, waiting: why };
    expect(statusText(a)).toBe('Approval: run command');
    expect(statusTitle(a)).toBe('Waiting for your approval: run command');
  });
  it('a waiting agent without a reason falls back to Needs you', () => {
    const a = { status: 'waiting-for-approval' as const };
    expect(statusText(a)).toBe('Needs you');
    expect(statusTitle(a)).toBeUndefined();
  });
  it('an agent that is not waiting keeps its plain word, even with a stale reason', () => {
    expect(statusText({ status: 'running' })).toBe('Working');
    expect(statusText({ status: 'idle', waiting: why })).toBe('Idle');
    expect(statusTitle({ status: 'running', waiting: why })).toBeUndefined();
  });
});

describe('group status text', () => {
  const head = { status: 'idle' as const, groupStatus: { total: 3, working: 0, waiting: 1, idle: 2 } };
  it('shows the reason when exactly one clone waits', () => {
    const members = [{ status: 'idle' as const }, { status: 'waiting-for-approval' as const, waiting: why }, { status: 'idle' as const }];
    expect(groupStatusText(head, members)).toBe('Approval: run command');
    expect(groupStatusTitle(head, members)).toBe(why.text);
  });
  it('keeps the counts when several wait', () => {
    const h = { ...head, groupStatus: { total: 3, working: 0, waiting: 2, idle: 1 } };
    const w = { status: 'waiting-for-approval' as const, waiting: why };
    expect(groupStatusText(h, [w, w, { status: 'idle' }])).toBe('2 need you');
    expect(groupStatusTitle(h, [w, w, { status: 'idle' }])).toBeUndefined();
  });
});

describe('home overview reasons', () => {
  it('carries the reason for a waiting agent', () => {
    const a = { id: 'a', projectId: 'p', name: 'A', status: 'waiting-for-approval', waiting: why } as AgentInstance;
    const state = { projects: [{ id: 'p', name: 'P' }], agents: [a], clones: [] } as unknown as AppState;
    const o = overview(state, [], [], '2026-12-10');
    expect(o.agentsUp[0]).toMatchObject({ words: 'Approval: run command', title: why.text });
  });
});
