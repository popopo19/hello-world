import type { AgentInstance } from '../shared/types';
import { busy, clonesContext, headOf, listGroup, setCloneCount } from './clones';
import { ownGitDir } from './workspace/git';

/**
 * "Clone one more" and "delete one clone" for a clone group (see clones.ts). The logic is here; the orchestrator adds the guard
 * (a team or project being deleted) and the window's change notice.
 */

export interface CloneInfo {
  standalone: boolean;
  groupSize: number;
  isGroup: boolean;
  isHead: boolean;
  canClone: boolean;
  cloneDisabledReason?: string;
  canDeleteOne: boolean;
  deleteOneBlockers: string[];
  groupBlockers: string[];
  groupCloneCount: number;
}

/** Returns a plain reason when the agent's team or project is being deleted. */
export type CloneGuard = (agent: AgentInstance) => string | null;

/** Why this one agent cannot be removed without losing something. Empty list = safe. Same checks as shrinking the group. */
export async function removalBlockers(a: AgentInstance): Promise<string[]> {
  const { store, workspaces } = clonesContext();
  const out: string[] = [];
  if (a.status === 'waiting-for-approval' || a.status === 'paused') out.push(`${a.name} is waiting for approval or paused; answer or stop it first`);
  else if (busy(a)) out.push(`${a.name} is running; stop it first`);
  try {
    const view = store.repoFor(headOf(a.id));
    if (!ownGitDir(view.repoPath)) return out; // removing it then touches nothing on disk (Workspaces.remove)
    const p = await workspaces.progress(view, a);
    if (p.ahead > 0) out.push(`${a.name} has ${p.ahead} unmerged commit${p.ahead === 1 ? '' : 's'} on ${a.branch}; merge or discard them first`);
    if (p.dirty) out.push(`${a.name} has uncommitted changes in its worktree; commit or discard them first`);
  } catch (e) {
    out.push(`${a.name}: cannot tell whether it has unmerged work (${(e as Error).message})`);
  }
  return out;
}

export async function cloneInfo(agentId: string, guard?: CloneGuard): Promise<CloneInfo> {
  const a = clonesContext().store.getInstance(agentId);
  if (a.folderKind) {
    return { standalone: true, groupSize: 1, isGroup: false, isHead: true, canClone: false, cloneDisabledReason: 'A standalone agent cannot have clones.',
      canDeleteOne: false, deleteOneBlockers: [], groupBlockers: [], groupCloneCount: 0 };
  }
  const head = headOf(agentId);
  const group = listGroup(head.id);
  const isGroup = group.length > 1;
  const reason = guard?.(a) ?? undefined;
  const deleteOneBlockers = isGroup ? await removalBlockers(a) : [];
  const groupBlockers = isGroup ? (await Promise.all(group.map(removalBlockers))).flat() : [];
  return {
    standalone: false, groupSize: group.length, isGroup, isHead: !a.cloneOf, canClone: !reason,
    ...(reason ? { cloneDisabledReason: reason } : {}),
    canDeleteOne: isGroup && deleteOneBlockers.length === 0, deleteOneBlockers, groupBlockers, groupCloneCount: group.length - 1,
  };
}

/** Same as raising the group's count by one. The original becomes the head of a group of 2; the new clone takes the next free number. */
export async function cloneOne(agentId: string, guard?: CloneGuard): Promise<{ ok: true; cloneId: string } | { ok: false; reason: string }> {
  const { store } = clonesContext();
  const a = store.getInstance(agentId);
  if (a.folderKind) return { ok: false, reason: 'A standalone agent cannot have clones.' };
  const refusal = guard?.(a);
  if (refusal) return { ok: false, reason: refusal };
  const head = headOf(agentId);
  const before = listGroup(head.id);
  try {
    await setCloneCount(head.id, before.length + 1);
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
  const known = new Set(before.map((x) => x.id));
  const created = listGroup(head.id).find((x) => !known.has(x.id));
  if (!created) return { ok: false, reason: 'The clone was not created.' };
  store.audit({ instanceId: head.id, runId: null, action: `clone added: ${created.name}`, outcome: 'allowed',
    detail: `By the user, from ${a.name}. The group now has ${before.length + 1} agents.` });
  return { ok: true, cloneId: created.id };
}

/**
 * Deletes only this agent of a group: its worktree goes, its branch stays, its memory and history stay readable. Nobody is renumbered.
 * A head is replaced by the lowest-numbered remaining clone (it takes the head's name; settings, permissions, reach and extra read
 * access are the group's, already copied to every clone). Nothing is removed if any check fails.
 */
export async function deleteClone(agentId: string, guard?: CloneGuard): Promise<{ ok: true } | { ok: false; reasons: string[] }> {
  const { store, hold } = clonesContext();
  const a = store.getInstance(agentId);
  if (a.folderKind) return { ok: false, reasons: ['A standalone agent has no clones.'] };
  const refusal = guard?.(a);
  if (refusal) return { ok: false, reasons: [refusal] };
  const release = hold?.(a);
  try { return await removeOne(a); } finally { release?.(); }
}

async function removeOne(a: AgentInstance): Promise<{ ok: true } | { ok: false; reasons: string[] }> {
  const { store, workspaces, onRemoved } = clonesContext();
  const agentId = a.id;
  const head = headOf(agentId);
  const group = listGroup(head.id);
  if (group.length < 2) return { ok: false, reasons: [`${a.name} is not part of a group; delete the agent instead.`] };
  const reasons = await removalBlockers(a);
  if (reasons.length) return { ok: false, reasons };

  const view = store.repoFor(head);
  if (busy(store.getInstance(agentId))) return { ok: false, reasons: [`${a.name} started running; stop it first`] };
  if (a.cloneOf) {
    try {
      await workspaces.remove(view, a, { discardUncommitted: false });
    } catch (e) {
      return { ok: false, reasons: [(e as Error).message] };
    }
    store.deleteInstance(a.id);
    store.syncGroup(head.id);
    store.audit({ instanceId: head.id, runId: null, action: `clone deleted: ${a.name}`, outcome: 'allowed',
      detail: `By the user. Its branch ${a.branch} was kept; the group now has ${group.length - 1} agent${group.length === 2 ? '' : 's'}.` });
  } else {
    const next = group[1]!; // lowest index among the remaining clones
    // Promote first: if the database change fails, the head still has its worktree. Then remove the old worktree.
    try {
      store.promoteClone(a.id, next.id);
    } catch (e) {
      return { ok: false, reasons: [(e as Error).message] };
    }
    try {
      await workspaces.remove(view, a, { discardUncommitted: false });
    } catch (e) {
      store.audit({ instanceId: next.id, runId: null, action: 'group head deleted: old worktree left behind', outcome: 'allowed',
        detail: `${a.name}'s worktree ${a.worktreePath} could not be removed (${(e as Error).message}); remove it by hand.` });
    }
    store.audit({ instanceId: next.id, runId: null, action: `group head deleted, ${next.name} is the new head`, outcome: 'allowed',
      detail: `By the user. ${a.name} (branch ${a.branch} kept) was removed; ${next.name} took its name and the group's shared settings.` });
  }
  onRemoved?.(a.id);
  return { ok: true };
}
