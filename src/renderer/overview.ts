import type { AppState } from '../shared/api';
import type { InstanceStatus, StandaloneAgent, UsageRow } from '../shared/types';

/** What the home dashboard shows, worked out from the app's state. Pure, so it is unit tested. */
export interface AgentUp { id: string; name: string; state: 'working' | 'waiting'; standalone: boolean; projectId: string; place: string }
export interface RunningProject { id: string; name: string; working: number; waiting: number }
export interface SpendLine { key: string; label: string; cost: number; standalone: boolean }
export interface BudgetWarning { projectId: string; name: string; spent: number; budget: number; over: boolean }
export interface Overview {
  agentsUp: AgentUp[];
  runningProjects: RunningProject[];
  usage: { today: number; allTime: number; lines: SpendLine[]; moreLines: number; warnings: BudgetWarning[] };
}

export const STANDALONE_PLACE = 'Standalone';
const MAX_LINES = 4;
const NEAR = 0.8; // warn from 80% of a budget

const upState = (s: InstanceStatus): AgentUp['state'] | null => (s === 'running' ? 'working' : s === 'waiting-for-approval' ? 'waiting' : null);

/** Local date as YYYY-MM-DD, the same form as UsageRow.day. */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function overview(state: AppState, standalone: StandaloneAgent[], usage: UsageRow[], today: string): Overview {
  const agentsUp: AgentUp[] = [];
  const projects = new Map<string, RunningProject>();
  for (const a of state.agents) {
    const s = upState(a.status);
    if (!s) continue;
    const project = state.projects.find((p) => p.id === a.projectId);
    agentsUp.push({ id: a.id, name: a.name, state: s, standalone: false, projectId: a.projectId, place: project?.name ?? 'Unknown project' });
    if (project) {
      const r = projects.get(project.id) ?? { id: project.id, name: project.name, working: 0, waiting: 0 };
      r[s === 'working' ? 'working' : 'waiting']++;
      projects.set(project.id, r);
    }
  }
  for (const a of standalone) {
    const s = upState(a.status);
    if (s) agentsUp.push({ id: a.id, name: a.name, state: s, standalone: true, projectId: '', place: STANDALONE_PLACE });
  }
  // Waiting first: those need the user.
  agentsUp.sort((a, b) => Number(b.state === 'waiting') - Number(a.state === 'waiting') || a.name.localeCompare(b.name));
  const runningProjects = [...projects.values()].sort((a, b) => Number(b.waiting > 0) - Number(a.waiting > 0) || a.name.localeCompare(b.name));

  const spend = new Map<string, SpendLine>();
  let todayCost = 0, allTime = 0;
  for (const r of usage) {
    allTime += r.costUsd;
    if (r.day === today) todayCost += r.costUsd;
    const solo = r.standalone === true;
    const key = solo ? '\0standalone' : r.projectId;
    const line = spend.get(key) ?? { key, label: solo ? 'Standalone agents' : (state.projects.find((p) => p.id === r.projectId)?.name ?? 'Unknown'), cost: 0, standalone: solo };
    line.cost += r.costUsd;
    spend.set(key, line);
  }
  const sorted = [...spend.values()].sort((a, b) => b.cost - a.cost || a.label.localeCompare(b.label));
  const warnings: BudgetWarning[] = [];
  for (const p of state.projects) {
    if (p.budgetUsd === null || p.budgetUsd <= 0) continue;
    const spent = usage.filter((r) => r.projectId === p.id && r.standalone !== true).reduce((n, r) => n + r.costUsd, 0);
    if (spent >= p.budgetUsd * NEAR) warnings.push({ projectId: p.id, name: p.name, spent, budget: p.budgetUsd, over: spent >= p.budgetUsd });
  }
  return { agentsUp, runningProjects, usage: { today: todayCost, allTime, lines: sorted.slice(0, MAX_LINES), moreLines: Math.max(0, sorted.length - MAX_LINES), warnings } };
}
