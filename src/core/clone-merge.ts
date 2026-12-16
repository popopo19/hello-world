import type { Db } from './db';

/**
 * Turns old numbered agents ("Engineer 1".."Engineer 4") into one clone group, when they are the same agent in all but name.
 * Only sets agent_instances.clone_of / clone_index and renames the head. Never touches branches, worktrees, memory, runs,
 * usage or approvals. Safe to run on every start: a merged group is no longer a candidate.
 */
export interface MergeMember { id: string; name: string; cloneIndex: number }
export interface MergeGroup {
  projectId: string; teamId: string | null;
  /** The group name: the head's new name. */
  base: string;
  headId: string;
  /** Head first (cloneIndex 1), then the clones in order. */
  members: MergeMember[];
}
export type SkipReason = 'settings-differ' | 'running' | 'name-taken';
export interface MergeSkip {
  projectId: string; teamId: string | null; base: string;
  agents: { id: string; name: string }[];
  reason: SkipReason;
  /** settings-differ: the settings that differ, e.g. "model", "permissions.modes", "instructions", "overrides", "extraReadAccess". */
  differing: string[];
  /** One human sentence for a report. */
  detail: string;
}
export interface MergePlan { merges: MergeGroup[]; skipped: MergeSkip[] }

interface Row { id: string; project_id: string; team_id: string | null; name: string; status: string; template_id: string; overrides: string; repo_path: string | null; repo_default_branch: string | null }

const NAME = /^(.+) (\d+)$/;

function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, canon(x)]));
  }
  return v;
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const parse = (s: string | undefined): Record<string, unknown> => { try { const v = JSON.parse(s ?? '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

/** Everything that defines an agent apart from its name and id: its saved settings, its exceptions and its extra read access. */
function settingsOf(db: Db, r: Row): Record<string, unknown> {
  const cfg = db.prepare(
    `SELECT v.config FROM agent_templates t JOIN template_versions v ON v.template_id = t.id AND v.version = t.current_version WHERE t.id = ?`,
  ).get(r.template_id) as { config: string } | undefined;
  const c = parse(cfg?.config);
  delete c.id; delete c.name;
  const paths = db.prepare(`SELECT path, kind, approved, writable FROM agent_read_paths WHERE instance_id = ? ORDER BY path`).all(r.id);
  return { ...c, overrides: parse(r.overrides), extraReadAccess: paths, repoPath: r.repo_path, repoDefaultBranch: r.repo_default_branch };
}

function differing(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (same(a[k], b[k])) continue;
    const x = a[k], y = b[k];
    if (k === 'permissions' && x && y && typeof x === 'object' && typeof y === 'object') {
      const xo = x as Record<string, unknown>, yo = y as Record<string, unknown>;
      for (const s of new Set([...Object.keys(xo), ...Object.keys(yo)])) if (!same(xo[s], yo[s])) out.push(`permissions.${s}`);
    } else out.push(k);
  }
  return out.sort();
}

/** Read-only preview. */
export function planCloneMerge(db: Db): MergePlan {
  const rows = db.prepare(
    `SELECT id, project_id, team_id, name, status, template_id, overrides, repo_path, repo_default_branch FROM agent_instances
     WHERE deleted_at IS NULL AND folder_kind IS NULL AND clone_of IS NULL ORDER BY created_at, id`,
  ).all() as Row[];
  const live2 = db.prepare(`SELECT id, project_id, name FROM agent_instances WHERE deleted_at IS NULL`).all() as { id: string; project_id: string; name: string }[];
  const live = live2;
  const taken = new Set(live.map((r) => `${r.project_id}\u0000${r.name}`));

  const groups = new Map<string, { base: string; list: { row: Row; n: number }[] }>();
  for (const row of rows) {
    const m = NAME.exec(row.name);
    if (!m) continue;
    const key = [row.project_id, row.team_id ?? '', m[1]].join('\u0000');
    const g = groups.get(key) ?? { base: m[1]!, list: [] };
    g.list.push({ row, n: Number(m[2]) });
    groups.set(key, g);
  }

  const plan: MergePlan = { merges: [], skipped: [] };
  for (const g of groups.values()) {
    if (g.list.length < 2) continue;
    const list = [...g.list].sort((a, b) => a.n - b.n || (a.row.id < b.row.id ? -1 : 1));
    const first = list[0]!.row;
    const base = { projectId: first.project_id, teamId: first.team_id, base: g.base, agents: list.map((x) => ({ id: x.row.id, name: x.row.name })) };

    const busy = list.filter((x) => x.row.status === 'running' || x.row.status === 'waiting-for-approval');
    if (busy.length) {
      plan.skipped.push({ ...base, reason: 'running', differing: [], detail: `${busy.map((x) => x.row.name).join(', ')} is working; will be merged on a later start.` });
      continue;
    }
    const s0 = settingsOf(db, first);
    const diff = new Set<string>();
    for (const x of list.slice(1)) for (const d of differing(s0, settingsOf(db, x.row))) diff.add(d);
    if (diff.size) {
      const d = [...diff].sort();
      plan.skipped.push({ ...base, reason: 'settings-differ', differing: d, detail: `Not merged: ${g.base} agents differ in ${d.join(', ')}.` });
      continue;
    }
    if (taken.has(`${first.project_id}\u0000${g.base}`)) {
      plan.skipped.push({ ...base, reason: 'name-taken', differing: [], detail: `Not merged: another agent in the project is already named "${g.base}".` });
      continue;
    }
    // Renumber to 1..n in order (names are by position, see Store.syncGroup). A new name must not belong to an agent outside the group.
    const memberIds = new Set(list.map((x) => x.row.id));
    const clash = live2.find((r) => !memberIds.has(r.id) && r.project_id === first.project_id && list.some((_, i) => i > 0 && r.name === `${g.base} ${i + 1}`));
    if (clash) {
      plan.skipped.push({ ...base, reason: 'name-taken', differing: [], detail: `Not merged: another agent in the project is already named "${clash.name}".` });
      continue;
    }
    const members: MergeMember[] = list.map((x, i) => ({ id: x.row.id, name: i === 0 ? g.base : `${g.base} ${i + 1}`, cloneIndex: i + 1 }));
    plan.merges.push({ projectId: first.project_id, teamId: first.team_id, base: g.base, headId: first.id, members });
  }
  return plan;
}

/** Applies the merges of a plan, in one transaction. A group whose agents changed since the plan was made (running, renamed) is left alone. */
export function applyCloneMerge(db: Db, plan: MergePlan): { merged: number } {
  let merged = 0;
  db.transaction(() => {
    for (const g of plan.merges) {
      const ids = g.members.map((m) => m.id);
      const rows = db.prepare(`SELECT id, name, status, clone_of FROM agent_instances WHERE id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL`)
        .all(...ids) as { id: string; name: string; status: string; clone_of: string | null }[];
      const byId = new Map(rows.map((r) => [r.id, r]));
      const ok = rows.length === ids.length && rows.every((r) => r.clone_of === null && r.status !== 'running' && r.status !== 'waiting-for-approval');
      const head = byId.get(g.headId);
      if (!ok || !head) continue;
      // Head first (frees its old name), then ascending: each new name is at most the old number and earlier names are already gone, so the unique name index never clashes.
      db.prepare(`UPDATE agent_instances SET name = ?, clone_index = 1 WHERE id = ?`).run(g.base, g.headId);
      for (const m of g.members.slice(1)) {
        db.prepare(`UPDATE agent_instances SET clone_of = ?, clone_index = ?, name = ? WHERE id = ?`).run(g.headId, m.cloneIndex, `${g.base} ${m.cloneIndex}`, m.id);
      }
      merged++;
    }
  })();
  return { merged };
}

/**
 * The post-migration step: plan, apply, return the plan (for a one-time note about what was not merged).
 * Call once after openDb() on start (src/core/orchestrator.ts, right after `new Store(openDb(...))`'s db exists). Never throws.
 */
export function mergeNumberedAgents(db: Db): MergePlan {
  try {
    const plan = planCloneMerge(db);
    applyCloneMerge(db, plan);
    return plan;
  } catch {
    return { merges: [], skipped: [] };
  }
}
