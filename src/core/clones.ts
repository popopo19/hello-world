import type { AgentInstance } from '../shared/types';
import type { Store } from './store';
import type { Workspaces } from './workspace/git';

/** An agent as the rest of the app knows it. */
export type Agent = AgentInstance;

/** No user-facing limit (user decision 2026-12-16). Only a safety ceiling: every clone makes a worktree and a branch. */
const SAFETY_MAX_CLONES = 1000;

export function isValidCloneCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= SAFETY_MAX_CLONES;
}

/**
 * A project agent can be a group of clones: real agents with their own worktree, branch, memory and history, but one shared identity,
 * settings and permissions (the group head's; see Store.syncGroup). Head: clone_of NULL, index 1. A clone: clone_of = head id.
 */

/** "<head name> <index>" when the group has more than one member, else just the head's name. */
export function cloneName(head: Pick<Agent, 'name'>, index: number, total: number): string {
  return total > 1 ? `${head.name} ${index}` : head.name;
}

/** Every name a new group of `n` writes: the head keeps the bare name, clones get "<name> <index>". */
export function groupNames(name: string, n: number): string[] {
  return [name, ...Array.from({ length: n - 1 }, (_, i) => cloneName({ name }, i + 2, n))];
}

/** Throws if the team (null: agents without a team) already uses one of `names`. Call before creating any worktree. */
export function refuseTakenNames(store: Store, projectId: string, teamId: string | null, names: string[], except?: ReadonlySet<string>): void {
  const hit = store.takenName(projectId, teamId, names, except);
  if (hit === null) return;
  throw new Error(teamId === null ? `The project already has an agent without a team named "${hit}".` : `This team already has an agent named "${hit}".`);
}

/** What the functions below work with. The orchestrator calls initClones once; tests call it with their own store. */
export interface ClonesContext {
  store: Store;
  workspaces: Workspaces;
  /** True while the agent is running or paused. Default: its stored status is not 'idle'. */
  isBusy?: (agentId: string) => boolean;
  /** Called after a clone was removed (free its attachments, announce it...). */
  onRemoved?: (agentId: string) => void;
  /** Keeps the agent's team folder from changing while its group grows or shrinks. Returns the release; throws if it is changing now. */
  hold?: (agent: Agent) => () => void;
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

/** Sets the group to `n` agents (1 or more). Growing adds clones; shrinking removes the highest-index clones, and refuses (throws) if one is running or holds work. */
export async function setCloneCount(headId: string, n: number): Promise<void> {
  const { store, hold } = need();
  const release = hold?.(store.getInstance(headId));
  try { await resize(headId, n); } finally { release?.(); }
}

async function resize(headId: string, n: number): Promise<void> {
  const { store, workspaces, onRemoved } = need();
  if (!isValidCloneCount(n)) throw new Error('The number of clones must be a whole number, 1 or more (and at most 1000).');
  const head = store.getInstance(headId);
  if (head.folderKind) throw new Error(`${head.name} is a standalone agent: it cannot have clones.`);
  if (head.cloneOf) throw new Error(`${head.name} is a clone: change the group from its head.`);
  const group = listGroup(headId);

  if (n > group.length) {
    // Names are by position (Store.syncGroup); the stored index only has to be unique, so continue after the highest one.
    const start = Math.max(0, ...group.map((a) => a.cloneIndex ?? 1)) + 1;
    const added = Array.from({ length: n - group.length }, (_, i) => cloneName(head, start + i, n));
    refuseTakenNames(store, head.projectId, head.teamId ?? null, added, new Set(group.map((a) => a.id)));
    for (let index = start, left = n - group.length; left > 0; index++, left--) {
      const view = store.repoFor(head);
      const tree = await workspaces.create(view, cloneName(head, index, n));
      try {
        store.createClone(headId, index, tree);
      } catch (e) {
        await workspaces.remove(view, tree, { discardUncommitted: true }).catch(() => {});
        await workspaces.deleteBranch(view, tree.branch).catch(() => {}); // made just above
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
