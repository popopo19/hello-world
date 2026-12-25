import { describe, expect, it } from 'vitest';
import type { AppState } from '../src/shared/api';
import type { AgentInstance, WaitReason } from '../src/shared/types';
import { columnText, groupStatusText, groupStatusTitle, headerText, projectRailStatus, shownAgent, shownStatus, soloRailStatus, statusText, statusTitle, waitWordsFor } from '../src/renderer/labels';
import { statusCounts } from '../src/shared/groups';
import { overview } from '../src/renderer/overview';

const why: WaitReason = { cause: 'approval', short: 'Approval: run commands', text: 'Waiting for your approval: run commands' };

describe('statusText / statusTitle', () => {
  it('a waiting agent with a reason says what it waits for, in full on hover', () => {
    const a = { status: 'waiting-for-approval' as const, waiting: why };
    expect(statusText(a)).toBe('Approval: run commands');
    expect(statusTitle(a)).toBe('Waiting for your approval: run commands');
  });
  it('a waiting agent without a reason falls back to Needs you', () => {
    const a = { status: 'waiting-for-approval' as const };
    expect(statusText(a)).toBe('Needs you');
    expect(statusTitle(a)).toBeUndefined();
  });
  it('a running agent with a reason shows it (blocked on a reply, or queued)', () => {
    const reply: WaitReason = { cause: 'call_reply', short: 'Reply from Engineer 2', text: 'Waiting for Engineer 2 to reply' };
    expect(statusText({ status: 'running', waiting: reply })).toBe('Reply from Engineer 2');
    expect(statusTitle({ status: 'running', waiting: reply })).toBe(reply.text);
  });
  it('a folder-access wait and a paused-only agent', () => {
    const access: WaitReason = { cause: 'access', short: 'Approval: folder access', text: 'Waiting for your approval to open a folder or file outside its own' };
    expect(statusText({ status: 'waiting-for-approval', waiting: access })).toBe('Approval: folder access');
    const paused: WaitReason = { cause: 'paused', short: 'Paused', text: 'Paused: waiting for you to continue it' };
    expect(statusText({ status: 'paused', waiting: paused })).toBe('Paused');
    expect(waitWordsFor([{ name: 'A', status: 'paused', waiting: paused }])).toBe('Waiting for you');
  });
  it('idle, paused and reasonless running agents keep their plain word', () => {
    expect(statusText({ status: 'running' })).toBe('Working');
    expect(statusText({ status: 'idle', waiting: why })).toBe('Idle');
    expect(statusText({ status: 'paused', waiting: why })).toBe('Paused');
    expect(statusTitle({ status: 'idle', waiting: why })).toBeUndefined();
  });
});

describe('waitWordsFor (project rail tooltip)', () => {
  it('says "Waiting for you" when only a paused agent is non-idle', () => {
    expect(waitWordsFor([{ name: 'A', status: 'paused' }, { name: 'B', status: 'idle' }])).toBe('Waiting for you');
  });
  it('names one waiting agent and counts several', () => {
    const w = { status: 'waiting-for-approval' as const, waiting: why };
    expect(waitWordsFor([{ name: 'A', ...w }])).toBe(`A: ${why.text}`);
    expect(waitWordsFor([{ name: 'A', ...w }, { name: 'B', ...w }])).toBe('2 agents waiting');
  });
});

describe('projectRailStatus', () => {
  const blocked = { name: 'A', status: 'waiting-for-approval' as const, waiting: why };
  const busy = { name: 'B', status: 'running' as const };
  it('keeps the reason when others are working', () => {
    expect(projectRailStatus([blocked, busy], 1, true)).toBe(`1 agent working, A: ${why.text}`);
    expect(projectRailStatus([blocked], 0, true)).toBe(`A: ${why.text}`);
  });
  it('says why a lone running agent is blocked or queued', () => {
    const queued: WaitReason = { cause: 'queued', short: 'Queued', text: 'Queued until a clone is free' };
    expect(projectRailStatus([{ ...busy, waiting: queued }], 1, false)).toBe(`1 agent working, B: ${queued.text}`);
  });
  it('falls back to the count, or Idle', () => {
    expect(projectRailStatus([busy, busy], 2, false)).toBe('2 agents working');
    expect(projectRailStatus([], 0, false)).toBe('Idle');
  });
});

describe('soloRailStatus (standalone rail tooltip)', () => {
  it('says why a running agent is blocked on a reply or queued', () => {
    const reply: WaitReason = { cause: 'call_reply', short: 'Reply from Engineer 2', text: 'Waiting for Engineer 2 to reply' };
    const queued: WaitReason = { cause: 'queued', short: 'Queued', text: 'Queued until a clone is free' };
    expect(soloRailStatus({ status: 'running', waiting: reply })).toBe(reply.text);
    expect(soloRailStatus({ status: 'running', waiting: queued })).toBe(queued.text);
  });
  it('falls back to the status word', () => {
    expect(soloRailStatus({ status: 'running' })).toBe('Working');
    expect(soloRailStatus({ status: 'waiting-for-approval' })).toBe('Waiting for you');
    expect(soloRailStatus({ status: 'idle', waiting: why })).toBe('Idle');
  });
});

describe('headerText', () => {
  it('shows the full sentence, keeping "Working, " for a group', () => {
    expect(headerText(why.short, why.text)).toBe(why.text);
    expect(headerText(`Working, ${why.short}`, why.text)).toBe(`Working, ${why.text}`);
    expect(headerText('Idle')).toBe('Idle');
  });
});

describe('group status text', () => {
  const head = { status: 'idle' as const, groupStatus: { total: 3, working: 0, waiting: 1, idle: 2 } };
  it('shows the reason when exactly one clone waits', () => {
    const members = [{ status: 'idle' as const }, { status: 'waiting-for-approval' as const, waiting: why }, { status: 'idle' as const }];
    expect(groupStatusText(head, members)).toBe('Approval: run commands');
    expect(groupStatusTitle(head, members)).toBe(why.text);
  });
  it('shows the reason of one working clone that is queued or blocked', () => {
    const queued: WaitReason = { cause: 'queued', short: 'Queued: all clones busy', text: 'Queued until a clone is free' } as WaitReason;
    const h = { status: 'running' as const, groupStatus: { total: 3, working: 2, waiting: 0, idle: 1 } };
    const members = [{ status: 'running' as const }, { status: 'running' as const, waiting: queued }, { status: 'idle' as const }];
    expect(groupStatusText(h, members)).toBe('Working, Queued: all clones busy');
    expect(groupStatusTitle(h, members)).toBe(queued.text);
    const solo = [{ status: 'running' as const, waiting: queued }, { status: 'idle' as const }, { status: 'idle' as const }];
    expect(groupStatusText({ ...h, groupStatus: { total: 3, working: 1, waiting: 0, idle: 2 } }, solo)).toBe(queued.short);
  });
  it('keeps the counts when several wait', () => {
    const h = { ...head, groupStatus: { total: 3, working: 0, waiting: 2, idle: 1 } };
    const w = { status: 'waiting-for-approval' as const, waiting: why };
    expect(groupStatusText(h, [w, w, { status: 'idle' }])).toBe('2 need you');
    expect(groupStatusTitle(h, [w, w, { status: 'idle' }])).toBeUndefined();
  });
});

describe('waiting for a reply', () => {
  const reply: WaitReason = { cause: 'call_reply', short: 'Reply from Lead', text: 'Waiting for Lead to reply' };
  const blocked = { status: 'running' as const, waiting: reply };
  const busy = { status: 'running' as const };
  const asking = { status: 'waiting-for-approval' as const, waiting: why };
  const idle = { status: 'idle' as const };
  const group = (members: { status: AgentInstance['status']; waiting?: WaitReason }[]) =>
    shownAgent({ status: members[0]!.status, groupStatus: statusCounts(members) }, members);

  it('single agent or clone: "Waiting" in the wait colour, full sentence in the header', () => {
    expect(columnText(blocked)).toBe('Waiting');
    expect(shownStatus(blocked)).toBe('waiting-for-approval');
    expect(headerText(columnText(blocked), statusTitle(blocked))).toBe(reply.text);
    expect(shownAgent(blocked, [blocked])).toEqual({ status: 'waiting-for-approval', text: 'Waiting', title: reply.text });
    expect(columnText(asking)).toBe(why.short);
    expect(shownStatus(busy)).toBe('running');
    expect(columnText({ status: 'idle', waiting: reply })).toBe('Idle');
  });
  it('group with one really working stays green', () => {
    const g = group([busy, blocked, idle]);
    expect(g).toEqual({ status: 'running', text: 'Working, Waiting', title: reply.text });
    expect(headerText(g.text, g.title)).toBe(`Working, ${reply.text}`);
    expect(group([busy, blocked, blocked])).toEqual({ status: 'running', text: 'Working' });
  });
  it('group with every non-idle clone blocked reads "Waiting"', () => {
    expect(group([blocked, idle])).toEqual({ status: 'waiting-for-approval', text: 'Waiting', title: reply.text });
    expect(group([blocked, blocked])).toEqual({ status: 'waiting-for-approval', text: 'Waiting', title: reply.text });
    const other = { ...blocked, waiting: { ...reply, text: 'Waiting for PM to reply' } };
    expect(group([blocked, other])).toEqual({ status: 'waiting-for-approval', text: 'Waiting', title: undefined });
  });
  it('mixed with approvals keeps "needs you"', () => {
    expect(group([blocked, asking])).toEqual({ status: 'waiting-for-approval', text: '1 needs you' });
    expect(group([busy, blocked, asking])).toEqual({ status: 'running', text: 'Working, 1 needs you' });
  });
  it('Dashboard changes the dot only, not words, counts or order', () => {
    const agents = [
      { id: 'a', projectId: 'p', name: 'A', ...blocked },
      { id: 'z', projectId: 'p', name: 'Z', ...asking },
    ] as AgentInstance[];
    const state = { projects: [{ id: 'p', name: 'P' }], agents, clones: [] } as unknown as AppState;
    const o = overview(state, [], [], '2026-12-10');
    expect(o.agentsUp.map((a) => [a.id, a.state, a.dot, a.words])).toEqual([['z', 'waiting', 'waiting', why.short], ['a', 'working', 'waiting', reply.short]]);
    const alone = overview({ ...state, agents: [agents[0]!] } as AppState, [], [], '2026-12-10');
    expect(alone.runningProjects[0]).toMatchObject({ working: 1, waiting: 0, dot: 'waiting' });
    const mixed = overview({ ...state, agents: [agents[0]!, { ...agents[0]!, id: 'b', waiting: undefined }] } as AppState, [], [], '2026-12-10');
    expect(mixed.runningProjects[0]!.dot).toBe('working');
  });
});

describe('home overview reasons', () => {
  it('carries the reason for a waiting agent', () => {
    const a = { id: 'a', projectId: 'p', name: 'A', status: 'waiting-for-approval', waiting: why } as AgentInstance;
    const state = { projects: [{ id: 'p', name: 'P' }], agents: [a], clones: [] } as unknown as AppState;
    const o = overview(state, [], [], '2026-12-10');
    expect(o.agentsUp[0]).toMatchObject({ words: 'Approval: run commands', title: why.text });
  });
});
