import type { AgentInstance, OrgTeam } from './types';

/** Agent names are unique only within a team (floating agents are one group), so a list that mixes teams needs to say which. */
export type LabelAgent = Pick<AgentInstance, 'id' | 'name' | 'projectId' | 'teamId'>;
export type LabelTeam = Pick<OrgTeam, 'id' | 'name' | 'parentTeamId' | 'projectId'>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The team's name, or "Parent/Team" when another team of the project has that name too. '' if the team is not known. */
export function teamLabel(teamId: string, teams: LabelTeam[]): string {
  const team = teams.find((t) => t.id === teamId);
  if (!team) return '';
  if (!teams.some((t) => t.id !== team.id && t.projectId === team.projectId && same(t.name, team.name))) return team.name;
  const names = [team.name];
  for (let p = teams.find((t) => t.id === team.parentTeamId); p; p = teams.find((t) => t.id === p!.parentTeamId)) names.unshift(p.name);
  return names.join('/');
}

/**
 * The name to show where agents of several teams appear together: plain, unless another agent of the same project has the same stored
 * name; then "Name (Team)" or "Name (no team)". `shown` is what to print instead of the stored name (a clone's or group's name).
 */
export function agentLabel(agent: LabelAgent, agents: LabelAgent[], teams: LabelTeam[], shown: string = agent.name): string {
  if (!agent.projectId || !agents.some((a) => a.id !== agent.id && a.projectId === agent.projectId && same(a.name, agent.name))) return shown;
  if (!agent.teamId) return `${shown} (no team)`;
  const team = teamLabel(agent.teamId, teams);
  return team ? `${shown} (${team})` : shown;
}

/** agentLabel over the window's state. An id that is not there (a removed agent) keeps the given name. */
export function labeller(state: { agents: AgentInstance[]; clones: AgentInstance[]; orgTeams: LabelTeam[] }) {
  const all = [...state.agents, ...state.clones];
  return (id: string, shown?: string): string => {
    const agent = all.find((a) => a.id === id);
    return agent ? agentLabel(agent, all, state.orgTeams, shown) : shown ?? '';
  };
}

/** Which of a starter pack's members a team (null = the floating agents) still lacks, and which names it already has. */
export function packNames(members: { name: string }[], agents: LabelAgent[], projectId: string, teamId: string | null): { fresh: string[]; already: string[] } {
  const taken = new Set(agents.filter((a) => a.projectId === projectId && (a.teamId ?? null) === teamId).map((a) => a.name.toLowerCase()));
  const names = members.map((m) => m.name);
  return { fresh: names.filter((n) => !taken.has(n.toLowerCase())), already: names.filter((n) => taken.has(n.toLowerCase())) };
}
