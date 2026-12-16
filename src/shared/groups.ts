import type { AgentInstance, CloneInfo, GroupStatus } from './types';

/** Counts of a group's members by what they are doing. */
export function statusCounts(members: { status: AgentInstance['status'] }[]): GroupStatus {
  const g: GroupStatus = { total: members.length, working: 0, waiting: 0, idle: 0 };
  for (const m of members) {
    if (m.status === 'running') g.working++;
    else if (m.status === 'waiting-for-approval') g.waiting++;
    else g.idle++;
  }
  return g;
}

/** Splits all agents into heads (decorated with their group) and clones. A clone whose head is missing is kept as a head so it is never hidden. */
export function groupInstances(all: AgentInstance[]): { heads: AgentInstance[]; clones: AgentInstance[] } {
  const ids = new Set(all.map((a) => a.id));
  const isClone = (a: AgentInstance) => !!a.cloneOf && ids.has(a.cloneOf);
  const clones = all.filter(isClone).sort((a, b) => (a.cloneIndex ?? 0) - (b.cloneIndex ?? 0));
  const heads = all.filter((a) => !isClone(a)).map((h) => {
    const members = [h, ...clones.filter((c) => c.cloneOf === h.id)];
    const infos: CloneInfo[] = members.map((m, i) => ({ id: m.id, name: m.name, status: m.status, index: m.cloneIndex ?? i + 1 }));
    return { ...h, cloneCount: members.length, groupStatus: statusCounts(members), clones: infos };
  });
  return { heads, clones };
}

/** "(1/4)" when the agent is a group of more than one; '' for a normal agent. */
export const groupCount = (a: Pick<AgentInstance, 'groupStatus'>): string =>
  a.groupStatus && a.groupStatus.total > 1 ? `(${a.groupStatus.working}/${a.groupStatus.total})` : '';

/** The group's one status for its dot: working beats waiting beats idle. */
export function groupState(a: Pick<AgentInstance, 'status' | 'groupStatus'>): 'working' | 'waiting' | 'idle' {
  const g = a.groupStatus ?? statusCounts([a]);
  return g.working > 0 ? 'working' : g.waiting > 0 ? 'waiting' : 'idle';
}

/** "Working", "Working, 1 needs you", "Waiting for you" or "Nothing running" for a head with its group. */
export function groupWords(a: Pick<AgentInstance, 'status' | 'groupStatus'>): string {
  const g = a.groupStatus ?? statusCounts([a]);
  if (g.working > 0) return g.waiting > 0 ? `Working, ${g.waiting} need${g.waiting === 1 ? 's' : ''} you` : 'Working';
  return g.waiting > 0 ? (g.total > 1 ? `${g.waiting} need${g.waiting === 1 ? 's' : ''} you` : 'Waiting for you') : 'Nothing running';
}
