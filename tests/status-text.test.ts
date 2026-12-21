import { describe, expect, it } from 'vitest';
import type { AppState } from '../src/shared/api';
import type { AgentInstance, WaitReason } from '../src/shared/types';
import { groupStatusText, groupStatusTitle, statusText, statusTitle, waitWordsFor } from '../src/renderer/labels';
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

describe('home overview reasons', () => {
  it('carries the reason for a waiting agent', () => {
    const a = { id: 'a', projectId: 'p', name: 'A', status: 'waiting-for-approval', waiting: why } as AgentInstance;
    const state = { projects: [{ id: 'p', name: 'P' }], agents: [a], clones: [] } as unknown as AppState;
    const o = overview(state, [], [], '2026-12-10');
    expect(o.agentsUp[0]).toMatchObject({ words: 'Approval: run commands', title: why.text });
  });
});
