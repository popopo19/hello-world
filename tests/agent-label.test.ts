import { describe, expect, it } from 'vitest';
import { agentLabel, packNames, teamLabel, type LabelAgent, type LabelTeam } from '../src/shared/agent-label';
import { waitReason } from '../src/core/waiting';

const team = (id: string, name: string, parentTeamId: string | null = null, projectId = 'p'): LabelTeam => ({ id, name, parentTeamId, projectId });
const agent = (id: string, name: string, teamId: string | null, projectId = 'p'): LabelAgent => ({ id, name, teamId, projectId });

describe('agentLabel', () => {
  const teams = [team('a', 'Front'), team('b', 'Back')];

  it('is the plain name when no other agent of the project has it', () => {
    const all = [agent('1', 'Lead', 'a'), agent('2', 'Engineer', 'b'), agent('3', 'Lead', 'x', 'other')];
    expect(agentLabel(all[0]!, all, teams)).toBe('Lead');
  });

  it('adds the team, or "no team", when the name repeats (ignoring case)', () => {
    const all = [agent('1', 'Lead', 'a'), agent('2', 'lead', 'b'), agent('3', 'Lead', null)];
    expect(all.map((a) => agentLabel(a, all, teams))).toEqual(['Lead (Front)', 'lead (Back)', 'Lead (no team)']);
  });

  it('compares the stored name but prints the shown one', () => {
    const all = [agent('1', 'Engineer 2', 'a'), agent('2', 'Engineer 2', 'b')];
    expect(agentLabel(all[0]!, all, teams, 'Engineer')).toBe('Engineer (Front)');
  });

  it('uses the team path when team names repeat too', () => {
    const nested = [team('a', 'Web'), team('b', 'App'), team('a1', 'Core', 'a'), team('b1', 'Core', 'b')];
    const all = [agent('1', 'Lead', 'a1'), agent('2', 'Lead', 'b1')];
    expect(all.map((a) => agentLabel(a, all, nested))).toEqual(['Lead (Web/Core)', 'Lead (App/Core)']);
    expect(teamLabel('a', nested)).toBe('Web');
  });
});

describe('what a starter pack would add to a team', () => {
  const members = [{ name: 'Lead' }, { name: 'Engineer' }];
  const all = [agent('1', 'lead', 'a'), agent('2', 'Engineer', null), agent('3', 'Engineer', 'b', 'other')];

  it('only counts the names of the target team', () => {
    expect(packNames(members, all, 'p', 'a')).toEqual({ fresh: ['Engineer'], already: ['Lead'] });
    expect(packNames(members, all, 'p', 'b')).toEqual({ fresh: ['Lead', 'Engineer'], already: [] });
  });

  it('treats agents with no team as one group', () => {
    expect(packNames(members, all, 'p', null)).toEqual({ fresh: ['Lead'], already: ['Engineer'] });
  });
});

it('a long labelled name in a waiting reason keeps its team', () => {
  const r = waitReason('me', [], [{ calleeName: 'Principal Integration Engineer (Frontend)', queued: false, group: false }]);
  expect(r!.short).toMatch(/^Reply from .+… \(Frontend\)$/);
  expect(r!.short.length).toBeLessThanOrEqual(40);
  expect(r!.text).toBe('Waiting for Principal Integration Engineer (Frontend) to reply');
});
