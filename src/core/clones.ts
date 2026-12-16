import type { AgentInstance } from '../shared/types';
import type { Store } from './store';
import type { Workspaces } from './workspace/git';

/** An agent as the rest of the app knows it. */
export type Agent = AgentInstance;

export const MAX_CLONES = 8;

/**
 * A project agent can be a group of clones: real agents with their own worktree, branch, memory and history, but one shared identity,
 * settings and permissions (the group head's; see Store.syncGroup). Head: clone_of NULL, index 1. A clone: clone_of = head id.
 */

/** "<head name> <index>" when the group has more than one member, else just the head's name. */
export function cloneName(head: Pick<Agent, 'name'>, index: number, total: number): string {
  return total > 1 ? `${head.name} ${index}` : head.name;
}

/** What the functions below work with. The orchestrator calls initClones once; tests call it with their own store. */
export interface ClonesContext {
  store: Store;
  workspaces: Workspaces;
  /** True while the agent is running or paused. Default: its stored status is not 'idle'. */
  isBusy?: (agentId: string) => boolean;
  /** Called after a clone was removed (free its attachments, announce it...). */
  onRemoved?: (agentId: string) => void;
}
let ctx: ClonesContext | undefined;
export function initClones(c: ClonesContext): void { ctx = c; }
function need(): ClonesContext {
  if (!ctx) throw new Error('Clones are not set up: call initClones first.');
  return ctx;
}

/** Head first, then the clones by index. */
export function listGroup(headId: string): Agent[] {
  const { store } = need();
  return store.groupIds(headId).map((id) => store.getInstance(id));
}

/** The group head of an agent; the agent itself when it is not a clone. */
export function headOf(agentId: string): Agent {
  const { store } = need();
  return store.getInstance(store.headIdOf(agentId));
}

export function clonesContext(): ClonesContext { return need(); }

export function busy(a: Agent): boolean {
  const c = need();
  return a.status !== 'idle' || !!c.isBusy?.(a.id) || c.store.hasRunningCallTo(a.id);
}

/** working: running. waiting: waiting for an approval, or paused. idle: the rest. */
export function groupStatus(headId: string): { total: number; working: number; waiting: number; idle: number } {
  const g = listGroup(headId);
  const s = { total: g.length, working: 0, waiting: 0, idle: 0 };
  for (const a of g) {
    if (a.status === 'running' || need().isBusy?.(a.id) && a.status === 'idle') s.working++;
    else if (a.status === 'waiting-for-approval' || a.status === 'paused') s.waiting++;
    else s.idle++;
  }
  return s;
}

/** The first clone (by index) that is not running and has no running call or task; null when all are busy. */
export function pickIdleClone(headId: string): Agent | null {
  return listGroup(headId).find((a) => !busy(a)) ?? null;
}

/** Copies the head's identity, runtime, model, budget, permissions, commands, extra read access and reach to every clone. */
export function syncSharedSettings(headId: string): void {
  need().store.syncGroup(headId);
}

/** Sets the group to `n` agents (1 to 8). Growing adds clones; shrinking removes the highest-index clones, and refuses (throws) if one is running or holds work. */
export async function setCloneCount(headId: string, n: number): Promise<void> {
  const { store, workspaces, onRemoved } = need();
  if (!Number.isInteger(n) || n < 1 || n > MAX_CLONES) throw new Error(`A group has 1 to ${MAX_CLONES} agents.`);
  const head = store.getInstance(headId);
  if (head.folderKind) throw new Error(`${head.name} is a standalone agent: it cannot have clones.`);
  if (head.cloneOf) throw new Error(`${head.name} is a clone: change the group from its head.`);
  const group = listGroup(headId);

  if (n > group.length) {
    // Names are by position (Store.syncGroup); the stored index only has to be unique, so continue after the highest one.
    const start = Math.max(0, ...group.map((a) => a.cloneIndex ?? 1)) + 1;
    for (let index = start, left = n - group.length; left > 0; index++, left--) {
      const view = store.repoFor(head);
      const tree = await workspaces.create(view, cloneName(head, index, n));
      try {
        store.createClone(headId, index, tree);
      } catch (e) {
        await workspaces.remove(view, tree, { discardUncommitted: true }).catch(() => {});
        throw e;
      }
    }
    return;
  }
  if (n === group.length) return;

  const victims = group.slice(n);
  const view = store.repoFor(head);
  const problems: string[] = [];
  for (const v of victims) {
    if (busy(v)) { problems.push(`${v.name} is running or waiting; stop it first`); continue; }
    try {
      const p = await workspaces.progress(view, v);
      if (p.ahead > 0) problems.push(`${v.name} has ${p.ahead} unmerged commit${p.ahead === 1 ? '' : 's'} on ${v.branch}; merge or discard them first`);
      if (p.dirty) problems.push(`${v.name} has uncommitted changes in its worktree; commit or discard them first`);
    } catch (e) {
      problems.push(`${v.name}: cannot tell whether it has unmerged work (${(e as Error).message})`);
    }
  }
  if (problems.length) throw new Error(`Cannot reduce ${head.name} to ${n}: ${problems.join('; ')}. Nothing was removed.`);

  for (const v of victims.reverse()) {
    if (busy(v)) throw new Error(`Cannot reduce ${head.name} to ${n}: ${v.name} started running. Stop it first.`);
    await workspaces.remove(view, v, { discardUncommitted: false });
    store.deleteInstance(v.id);
    onRemoved?.(v.id);
  }
  store.syncGroup(headId);
}
