import type { Store } from './store';
import type { OrgTeam } from '../shared/types';

/** Budgets roll up: a team's budget is a slice of its parent's, and the project budget is the root.
 *  Spending is counted from the database at the moment of each check (usage_records of every agent in the team and its
 *  sub-teams), and the checks run synchronously, so two agents cannot both be judged against a stale total. What is NOT
 *  guaranteed: money already being spent by a model call that is still running is only counted when its usage is recorded,
 *  so a level can be overshot by what is in flight (the same as the project and task budgets before). */

/** Warn from this share of a level's budget. */
export const NEAR_BUDGET = 0.8;
/** The longest team doc the window can save, in characters. */
export const MAX_TEAM_DOC = 20_000;

type Row = Record<string, any>;

export interface TeamUsage { spentUsd: number; budgetUsd: number | null; remainingUsd: number | null; parentBudgetUsd: number | null; percent: number | null }

/** One budget that applies to an agent: a team in its chain, or the project. */
export interface BudgetLevel { kind: 'team' | 'project'; id: string; name: string; budgetUsd: number; spentUsd: number }

const one = (store: Store, sql: string, ...a: unknown[]): Row | undefined => store.db.prepare(sql).get(...a) as Row | undefined;
const all = (store: Store, sql: string, ...a: unknown[]): Row[] => store.db.prepare(sql).all(...a) as Row[];
const usd = (r: Row): number | null => JSON.parse(r.budget).usd ?? null;

function teamRow(store: Store, id: string): Row {
  const r = one(store, 'SELECT * FROM org_teams WHERE id = ?', id);
  if (!r) throw new Error('That team does not exist.');
  return r;
}

function fromRow(r: Row): OrgTeam {
  return { id: r.id, projectId: r.project_id, parentTeamId: r.parent_team_id, name: r.name, repoPath: r.repo_path, defaultBranch: r.default_branch,
    doc: r.doc, budget: { usd: usd(r) }, createdAt: r.created_at };
}

/** The team and its ancestors, nearest first. Stops if the data is somehow cyclic. */
export function teamChain(store: Store, teamId: string): Row[] {
  const out: Row[] = [];
  const seen = new Set<string>();
  let cur: Row | undefined = teamRow(store, teamId);
  while (cur && !seen.has(cur.id)) {
    out.push(cur);
    seen.add(cur.id);
    cur = cur.parent_team_id ? one(store, 'SELECT * FROM org_teams WHERE id = ?', cur.parent_team_id) : undefined;
  }
  return out;
}

/** Spend of all agents in the team and in every team below it. */
export function orgTeamSpentUsd(store: Store, teamId: string): number {
  teamRow(store, teamId);
  return one(store, `
    WITH RECURSIVE tree(id) AS (SELECT id FROM org_teams WHERE id = ? UNION SELECT t.id FROM org_teams t JOIN tree ON t.parent_team_id = tree.id)
    SELECT COALESCE(SUM(u.cost_usd), 0) n FROM usage_records u JOIN runs r ON r.id = u.run_id
      JOIN agent_instances i ON i.id = r.instance_id WHERE i.team_id IN (SELECT id FROM tree)`, teamId)!.n;
}

/** Every budget that limits an agent in this team, nearest first, ending with the project's. Levels without a budget are left out. */
export function teamBudgetLevels(store: Store, teamId: string | null | undefined, projectId: string): BudgetLevel[] {
  const levels: BudgetLevel[] = [];
  if (teamId) {
    for (const r of teamChain(store, teamId)) {
      const b = usd(r);
      if (b !== null) levels.push({ kind: 'team', id: r.id, name: r.name, budgetUsd: b, spentUsd: orgTeamSpentUsd(store, r.id) });
    }
  }
  const project = store.getProject(projectId);
  if (project.budgetUsd !== null) levels.push({ kind: 'project', id: project.id, name: project.name, budgetUsd: project.budgetUsd, spentUsd: store.projectCost(project.id) });
  return levels;
}

export function orgTeamUsage(store: Store, teamId: string): TeamUsage {
  const t = teamRow(store, teamId);
  const spentUsd = orgTeamSpentUsd(store, teamId);
  const budgetUsd = usd(t);
  const levels = teamBudgetLevels(store, teamId, t.project_id);
  const remainingUsd = levels.length ? Math.max(0, Math.min(...levels.map((l) => l.budgetUsd - l.spentUsd))) : null;
  const parentBudgetUsd = t.parent_team_id ? usd(teamRow(store, t.parent_team_id)) : store.getProject(t.project_id).budgetUsd;
  return { spentUsd, budgetUsd, remainingUsd, parentBudgetUsd, percent: budgetUsd ? (spentUsd / budgetUsd) * 100 : null };
}

/** Saving always succeeds for a valid amount; a slice larger than its parent's only returns a warning (spending is still capped by the parent). */
export function setOrgTeamBudget(store: Store, teamId: string, amount: number | null): { team: OrgTeam; warning: string | null } {
  const t = teamRow(store, teamId);
  if (amount !== null && (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0)) throw new Error('A budget must be more than $0, or empty for no budget.');
  store.db.prepare('UPDATE org_teams SET budget = ? WHERE id = ?').run(JSON.stringify(amount === null ? {} : { usd: amount }), teamId);
  let warning: string | null = null;
  if (amount !== null) {
    const parent = t.parent_team_id ? teamRow(store, t.parent_team_id) : null;
    const parentBudget = parent ? usd(parent) : store.getProject(t.project_id).budgetUsd;
    if (parentBudget !== null && amount > parentBudget) {
      const who = parent ? `its parent team ${parent.name}` : `the project ${store.getProject(t.project_id).name}`;
      warning = `$${amount.toFixed(2)} is more than the $${parentBudget.toFixed(2)} budget of ${who}. It is saved, but ${t.name} can never spend more than ${who} has left.`;
    }
  }
  return { team: fromRow(teamRow(store, teamId)), warning };
}

export function setOrgTeamDoc(store: Store, teamId: string, doc: string): OrgTeam {
  teamRow(store, teamId);
  if (typeof doc !== 'string') throw new Error('A team doc must be text.');
  if (doc.length > MAX_TEAM_DOC) throw new Error(`A team doc can be at most ${MAX_TEAM_DOC} characters (it is ${doc.length}).`);
  store.db.prepare('UPDATE org_teams SET doc = ? WHERE id = ?').run(doc, teamId);
  return fromRow(teamRow(store, teamId));
}

/** Spent per team (sub-teams rolled up), for the Dashboard. */
export function projectUsageByTeam(store: Store, projectId: string): { teamId: string; name: string; parentTeamId: string | null; spentUsd: number; budgetUsd: number | null }[] {
  const teams = all(store, 'SELECT * FROM org_teams WHERE project_id = ? ORDER BY created_at, rowid', projectId);
  const own = new Map<string, number>();
  for (const r of all(store, `SELECT i.team_id id, COALESCE(SUM(u.cost_usd), 0) n FROM usage_records u JOIN runs r ON r.id = u.run_id
      JOIN agent_instances i ON i.id = r.instance_id WHERE i.project_id = ? AND i.team_id IS NOT NULL GROUP BY i.team_id`, projectId)) own.set(r.id, r.n);
  const children = new Map<string | null, Row[]>();
  for (const t of teams) children.set(t.parent_team_id, [...(children.get(t.parent_team_id) ?? []), t]);
  const total = (t: Row, depth = 0): number => depth > 100 ? 0 : (own.get(t.id) ?? 0) + (children.get(t.id) ?? []).reduce((s, c) => s + total(c, depth + 1), 0);
  return teams.map((t) => ({ teamId: t.id, name: t.name, parentTeamId: t.parent_team_id, spentUsd: total(t), budgetUsd: usd(t) }));
}
