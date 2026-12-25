import type { Approvals } from './approvals';
import type { Orchestrator } from './orchestrator';
import type { SettingsStore } from './settings';
import type { Store } from './store';
import { effectivePermissions } from './permissions/capabilities';
import { type AgentInstance, type Call, type CallTimeline, REPORT_PREFIX, type Reach, reachOf, type Run } from '../shared/types';

/**
 * Whether `callee` is within `reach` of `caller` (the caller's reach decides; the callee's never blocks).
 * team: the same team (a floating agent: other floating agents). siblings: also the caller's sub-teams at any depth and the
 * teams with the same parent (root teams: other root teams), but only those sibling teams' own agents, not their descendants;
 * a floating agent's siblings reach is the same as team. org: every agent in the project.
 */
export function inReach(teams: { id: string; parentTeamId: string | null }[], caller: { teamId?: string | null }, callee: { teamId?: string | null }, reach: Reach): boolean {
  if (reach === 'org') return true;
  const from = caller.teamId ?? null;
  const to = callee.teamId ?? null;
  if (from === null || to === null) return from === to;
  if (from === to) return true;
  if (reach === 'team') return false;
  const parent = new Map(teams.map((t) => [t.id, t.parentTeamId]));
  if (!parent.has(from) || !parent.has(to)) return false;
  if (parent.get(from) === parent.get(to)) return true; // a sibling team (root teams share the null parent)
  const seen = new Set<string>();
  for (let t = parent.get(to) ?? null; t && !seen.has(t); t = parent.get(t) ?? null) {
    if (t === from) return true; // a sub-team of the caller's team
    seen.add(t);
  }
  return false;
}

/** What calls and the orchestrator need from src/core/clones.ts (agent groups: a head and its clones). */
export interface CloneApi {
  headOf(agentId: string): AgentInstance;
  /** The head first, then its clones. A plain agent is a group of one. */
  listGroup(headId: string): AgentInstance[];
  pickIdleClone(headId: string): AgentInstance | null;
  cloneName(head: AgentInstance, index: number, total: number): string;
}
/** Used until a real one is set: every agent is its own group of one. */
export const noClones = (store: Pick<Store, 'getInstance'>): CloneApi => ({
  headOf: (id) => store.getInstance(id),
  listGroup: (id) => [store.getInstance(id)],
  pickIdleClone: () => null,
  cloneName: (head, index) => `${head.name} ${index}`,
});

/** The agent a name meant when it was resolved. Held by id, so later renames or new agents cannot change who it is. */
export interface CallTarget {
  id: string;
  /** Meant as a whole group: its first idle clone takes the work. */
  group: boolean;
  /** What the agent typed, for messages. */
  name: string;
}

/** One agent or group a caller can name. `self` entries are the caller and its own group: resolvable, never callable. */
interface Callable {
  target: AgentInstance; group: boolean; self: boolean; plain: string[]; path: string[];
  /** Set for an agent on the other side of a standalone connection: its name saying where it belongs. */
  across?: string;
}

const exactKey = (s: string) => s.split('/').map((p) => p.trim().toLowerCase()).join('/');
/**
 * Ignores spacing and punctuation but keeps the letters, marks and digits of every script, in full. A leading "/" stays.
 * Null (matches nothing) if any other part has none of them.
 */
const looseKey = (s: string) => {
  const parts = s.split('/').map((p) => p.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, ''));
  return parts.every((p, i) => p || (i === 0 && parts.length > 1 && !s.split('/')[0]!.trim())) ? parts.join('/') : null;
};
/** "Team/Name", then "Parent/Team/Name", and so on. An agent with no team has the path "floating". */
const qualified = (path: string[], name: string) => path.map((_, k) => [...path.slice(-(k + 1)), name].join('/'));
/** The qualified forms, then the full path as "/Team/Name", which starts at the root teams: the one way to say a root team only. */
const forms = (path: string[], name: string) => [...qualified(path, name), ['', ...path, name].join('/')];

/**
 * Who a name means: an id, else exact matches, else the same with spaces and punctuation ignored. A qualifier is never
 * dropped: the whole string has to match. A plain name means the agent in the caller's own team before any other, but a
 * string that is both a name containing "/" and a qualified form means neither.
 */
function lookup(all: Callable[], ownTeam: string | null, name: string): Callable[] {
  const id = name.trim();
  const byId = all.filter((c) => c.target.id === id || (!c.across && c.target.branch === id)); // both are one agent's alone
  if (byId.length) return [byId.find((c) => !c.group) ?? byId[0]!]; // a grouped head's id means that clone, not the group
  for (const key of [exactKey, looseKey]) {
    const wanted = key(name);
    if (wanted === null) continue;
    const plain = all.filter((c) => c.plain.some((n) => key(n) === wanted));
    const own = plain.filter((c) => !c.across && (c.target.teamId ?? null) === ownTeam);
    const longer = all.filter((c) => !plain.includes(c) && c.plain.some((n) => forms(c.path, n).some((q) => key(q) === wanted)));
    const clash = name.includes('/') && longer.length > 0;
    // Across a connection a name is never settled by preferring one's own team.
    const hits = own.length && !clash && !plain.some((c) => c.across) && !longer.some((c) => c.across) ? own : [...plain, ...longer];
    if (hits.length) return hits;
  }
  return [];
}

/** Ended by the user, so the caller is not woken up to work around it. */
class StoppedByUser extends Error {}

/**
 * Agents calling agents: guards, busy agents, and watching how much they talk.
 * Every refusal is an Error whose message the calling agent sees.
 */
export class Calls {
  /** Who is waiting on whom right now. */
  private waitingOn = new Map<string, Set<string>>();
  /** When the user last said an agent may keep talking; counting restarts there. */
  private commReset = new Map<string, number>();
  /** Tasks whose reply is being worked on, including what the callee handed on to others. */
  private held = new Set<string>();
  private reporting = new Set<string>();
  /** Calls made to one clone by its own name: they skip the group queue. Not kept across a restart, like the calls themselves. */
  private direct = new Set<string>();
  /** Who is waiting on whom inside one group (by agent id), kept apart from the group-level graph. */
  private siblingWaits = new Map<string, Set<string>>();
  /** Calls being delivered, so a rewind can cancel them, and why one was cancelled. */
  private controllers = new Map<string, AbortController>();
  private cancelled = new Map<string, string>();
  /**
   * Standalone runs that serve a chain from one project (run id to project id): they may only call into that project, whatever
   * other connections the agent has. A run the user started is not in here. Memory only: no such run outlives the app.
   */
  private scope = new Map<string, string>();
  /**
   * Work waiting for a clone of a busy group, first in first out per group (by head id). Not kept across a restart:
   * a waiting call dies with the app, like any call being delivered.
   */
  private queues = new Map<string, object[]>();
  /** Clones picked for work that has not started yet, so two waiting calls never pick the same one. */
  private reserved = new Set<string>();

  constructor(private app: Orchestrator, private store: Store, private approvals: Approvals, private settings: SettingsStore, private clones: () => CloneApi = () => noClones(store)) {
    app.readGrants?.setOwnerLabel((id) => this.displayName(id));
  }

  private head(id: string): AgentInstance { return this.clones().headOf(id); }
  /** The name shown for an agent: its own, as "Team/Name" when another agent in the project has the same one. */
  displayName(id: string): string {
    return this.label(id, this.rawName(id));
  }
  /** The unqualified name: "Engineer 2" when the agent is one of several in a group. */
  rawName(id: string): string {
    try {
      const head = this.head(id);
      const group = this.clones().listGroup(head.id);
      const at = group.findIndex((a) => a.id === id);
      if (group.length > 1 && at >= 0) return this.clones().cloneName(head, group[at]!.cloneIndex ?? at + 1, group.length);
    } catch { /* removed agent: fall back to the name kept for it */ }
    return this.store.instanceName(id);
  }
  /** Team names from the root down to the agent's team. */
  private teamPaths(projectId: string): (teamId: string | null | undefined) => string[] {
    const teams = new Map(this.app.orgTeams.list(projectId).map((t) => [t.id, t]));
    return (teamId) => {
      const path: string[] = [];
      for (let t = teamId ? teams.get(teamId) : undefined; t && path.length <= teams.size; t = t.parentTeamId ? teams.get(t.parentTeamId) : undefined) path.unshift(t.name);
      return path.length ? path : ['floating'];
    };
  }
  /** `name` of agent `id`, qualified as far as it takes to tell it from others in the project with the same name. */
  private label(id: string, name: string): string {
    let agent: AgentInstance;
    try { agent = this.store.getInstance(id); } catch { return name; }
    if (agent.folderKind) return name;
    const others = this.store.db.prepare(
      'SELECT team_id FROM agent_instances WHERE project_id = ? AND id != ? AND deleted_at IS NULL AND folder_kind IS NULL AND (name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE)',
    ).all(agent.projectId, id, name, agent.name) as { team_id: string | null }[];
    // Names containing "/" can read like a qualified form.
    const literal = this.store.db.prepare(
      "SELECT name FROM agent_instances WHERE project_id = ? AND id != ? AND deleted_at IS NULL AND folder_kind IS NULL AND name LIKE '%/%'",
    ).all(agent.projectId, id) as { name: string }[];
    if (!others.length && !literal.length) return name;
    const pathOf = this.teamPaths(agent.projectId);
    const theirs = new Set([...literal.map((o) => exactKey(o.name)), ...others.flatMap((o) => forms(pathOf(o.team_id), name).map(exactKey))]);
    // A unique name stays as it is unless it reads like one of those.
    if (!others.length && !theirs.has(exactKey(name))) return name;
    const path = pathOf(agent.teamId);
    return forms(path, name).find((q) => !theirs.has(exactKey(q))) ?? qualified(path, name).at(-1)!;
  }
  /** Whether the two are on different sides of a standalone connection (within a project they never are). */
  isAcross(a: string, b: string): boolean {
    return this.store.instanceHome(a)?.projectId !== this.store.instanceHome(b)?.projectId;
  }
  /** The name of an agent saying where it belongs. */
  private crossName(id: string, name?: string): string {
    const home = this.store.instanceHome(id);
    if (!home) return 'a deleted agent';
    if (home.standalone) return `${this.store.instanceName(id)} (standalone)`;
    return `${name ?? this.displayName(id)} (project ${this.store.getProject(home.projectId).name})`;
  }
  /** How `id` is named in anything that concerns it and `other`. */
  shown(id: string, other: string): string {
    return this.isAcross(id, other) ? this.crossName(id) : this.displayName(id);
  }
  /** Who answered a call: the clone that ran it, once there is one. */
  private calleeName(c: Call): string {
    try { if (c.runId) return this.shown(this.store.getRun(c.runId).instanceId, c.callerId); } catch { /* the run is gone */ }
    return this.shown(c.calleeId, c.callerId);
  }
  /** A call across a connection that the user has since removed (or whose standalone agent or project is gone). */
  private severed(c: Call): boolean {
    if (!this.isAcross(c.callerId, c.calleeId)) return false;
    const standalone = this.store.instanceHome(c.callerId)?.standalone ? c.callerId : c.calleeId;
    return !this.store.linksOf(standalone).includes(c.projectId);
  }
  /**
   * The agents on the other side of the caller's connections. Kept apart from reachable(), which also feeds branch and
   * worktree access: across a connection there is only text. `runId`: the run asking, whose chain may narrow them.
   */
  private linked(caller: AgentInstance, runId?: string): AgentInstance[] {
    if (caller.folderKind) {
      const only = runId === undefined ? undefined : this.scope.get(runId);
      const projects = new Set(this.store.linksOf(caller.id).filter((p) => only === undefined || p === only));
      return projects.size ? this.store.listInstances().filter((i) => projects.has(i.projectId)) : [];
    }
    return this.store.linkedTo(this.store.getInstance(caller.id).projectId).map((id) => this.store.getInstance(id));
  }

  /**
   * The agents `caller` may call or read, by its reach. Nobody else is ever shown to it. Every clone is its own entry; reach is
   * decided by the group head on both sides (clones share the head's reach and team), so a clone is never reachable when its group is not.
   * A clone sees its sibling clones (not itself).
   */
  reachable(caller: AgentInstance): AgentInstance[] {
    if (caller.folderKind) return [];
    const fresh = this.store.getInstance(caller.id);
    const from = this.head(fresh.id);
    const reach = reachOf(effectivePermissions(from.templatePermissions, from.overrides));
    const teams = this.app.orgTeams.list(fresh.projectId);
    const out: AgentInstance[] = [];
    for (const h of this.store.listInstances()) {
      if (h.projectId !== fresh.projectId || h.folderKind || this.head(h.id).id !== h.id || !inReach(teams, from, h, reach)) continue;
      for (const m of this.clones().listGroup(h.id)) if (m.id !== fresh.id) out.push(m);
    }
    return out;
  }

  /** Every agent and group `caller` can name (reachable ones and itself): a group name goes to its first idle clone, a clone's own name to that clone. */
  private callables(caller: AgentInstance, link?: { runId?: string }): Callable[] {
    const me = this.store.getInstance(caller.id);
    const own = this.head(me.id);
    const paths = new Map<string, ReturnType<Calls['teamPaths']>>();
    const pathOf = (a: AgentInstance) => {
      if (a.folderKind && a.id !== me.id) return ['standalone'];
      if (!paths.has(a.projectId)) paths.set(a.projectId, this.teamPaths(a.projectId));
      return paths.get(a.projectId)!(a.teamId);
    };
    const out: Callable[] = [];
    const add = (target: AgentInstance, group: boolean, self: boolean, ...plain: string[]) => {
      // The group entry carries the group's name, not one clone's.
      const across = target.projectId === me.projectId ? undefined : this.crossName(target.id, group ? this.label(target.id, target.name) : undefined);
      out.push({ target, group, self, plain: across ? [...plain, across] : plain, path: pathOf(target), ...(across ? { across } : {}) });
    };
    const grouped = this.clones().listGroup(own.id).length > 1;
    add(me, !grouped, true, this.rawName(me.id), ...(grouped && me.id === own.id ? [] : [me.name])); // a head's stored name is the group's
    if (grouped) add(own, true, true, own.name);
    const seen = new Set([own.id]);
    for (const m of [...this.reachable(me), ...(link ? this.linked(me, link.runId) : [])]) {
      const h = this.head(m.id);
      if (this.clones().listGroup(h.id).length < 2) { add(m, true, false, m.name); continue; }
      add(m, false, false, this.rawName(m.id));
      if (!seen.has(h.id)) { seen.add(h.id); add(h, true, false, h.name); }
    }
    return out;
  }

  /** The shortest way for this caller to name exactly `entry`: the plain name, else a qualified one, else the id. */
  private reference(all: Callable[], ownTeam: string | null, entry: Callable): string {
    const name = entry.plain[0]!;
    return [...(entry.across ? [entry.across] : [name, ...forms(entry.path, name)])].find((r) => { const hits = lookup(all, ownTeam, r); return hits.length === 1 && hits[0] === entry; }) ?? entry.target.id;
  }

  /** Who a name means (see lookup). A name that fits more than one agent is refused, never guessed. Only reachable agents are considered. */
  resolve(caller: AgentInstance, name: string, link?: { runId?: string }): { agent: AgentInstance; group: boolean; self: boolean } | undefined {
    const all = this.callables(caller, link);
    const ownTeam = this.head(caller.id).teamId ?? null;
    const hits = lookup(all, ownTeam, name);
    if (hits.length > 1) {
      const list = hits.map((h) => `${h.across ?? forms(h.path, h.plain[0]!).find((q) => lookup(all, ownTeam, q).length === 1) ?? qualified(h.path, h.plain[0]!).at(-1)}${h.group && this.clones().listGroup(h.target.id).length > 1 ? ' (group)' : ''}, id ${h.target.id}`);
      throw new Error(`"${name}" fits more than one agent you can reach: ${list.join('; ')}. Use one of those names or ids to say which.`);
    }
    return hits[0] && { agent: hits[0].target, group: hits[0].group, self: hits[0].self };
  }

  /** The agent to call by this name, fixed by id from here on. */
  target(caller: AgentInstance, name: string, runId?: string): CallTarget {
    // A standalone agent the user has connected to nothing has nobody, whatever the permissions say.
    if (caller.folderKind && !this.store.linksOf(caller.id).length) throw new Error('A standalone agent has no other agents to call.');
    const found = this.resolve(caller, name, { runId });
    // The same message whether the agent does not exist or is out of reach, so a name never leaks.
    if (!found) throw this.notCallable(name);
    // A clone calling its own group name (or its own name) is calling itself; a sibling clone by its own name is fine.
    if (found.self) throw new Error('You cannot call yourself.');
    return { id: found.agent.id, group: found.group, name };
  }
  private notCallable(name: string): Error {
    return new Error(`There is no agent named "${name}" that you can call. Use list_agents to see who you can call.`);
  }
  /** A resolved target as it is now: refused if it is gone or out of reach. */
  private current(caller: AgentInstance, t: CallTarget, runId: string): { agent: AgentInstance; group: boolean } {
    const hits = this.callables(caller, { runId }).filter((c) => !c.self && c.target.id === t.id);
    const hit = hits.find((c) => c.group === t.group) ?? hits[0];
    if (!hit) throw this.notCallable(t.name);
    return { agent: hit.target, group: hit.group };
  }
  /** Who the user is told is meant. */
  targetName(t: CallTarget, callerId: string): string {
    const head = this.head(t.id);
    if (!(t.group && this.clones().listGroup(head.id).length > 1)) return this.shown(t.id, callerId);
    const name = this.label(head.id, head.name);
    return this.isAcross(head.id, callerId) ? this.crossName(head.id, name) : name;
  }

  /**
   * Picks a clone of `headId`'s group to take work, waiting first in first out while all are busy. A group of one is
   * returned at once (the usual busy-agent rules then apply). Release when the work has started or been given up.
   */
  async claimClone(headId: string, signal: AbortSignal): Promise<{ clone: AgentInstance; release: () => void }> {
    const api = this.clones();
    const take = (): AgentInstance | null => {
      const group = api.listGroup(headId);
      if (group.length < 2) return group[0] ?? null;
      const first = api.pickIdleClone(headId);
      const c = first && !this.reserved.has(first.id) ? first : group.find((a) => !this.reserved.has(a.id) && !this.app.isBusy(a.id));
      return c ?? null;
    };
    const queue = this.queues.get(headId) ?? [];
    this.queues.set(headId, queue);
    const me = {};
    queue.push(me);
    try {
      for (;;) {
        if (signal.aborted) throw new Error('The call was cancelled.');
        if (queue[0] === me) {
          const clone = take();
          if (clone) {
            const solo = api.listGroup(headId).length < 2;
            if (!solo) this.reserved.add(clone.id);
            return { clone, release: () => { this.reserved.delete(clone.id); this.app.changed(); } };
          }
        }
        await this.nextChange(signal, 1000); // a clone freed, one was added or removed, or the next in line gave up
      }
    } finally {
      queue.splice(queue.indexOf(me), 1);
      if (!queue.length) this.queues.delete(headId);
      this.app.changed();
    }
  }

  /** An agent by name, only if `caller` can reach it (or it is the caller itself and `self` is set). Out of reach looks the same as missing. */
  findReachable(caller: AgentInstance, name: string, self = false): AgentInstance | undefined {
    const found = this.resolve(caller, name);
    if (!found?.self) return found?.agent;
    // The caller's own group name stands for the caller only if it is the head.
    return self && found.agent.id === caller.id ? found.agent : undefined;
  }

  /** Each reachable clone is its own entry with its own name and status; `group` is the name that reaches the whole group. */
  listAgents(projectId: string, exceptId: string, runId?: string): { id: string; name: string; group: string | null; description: string; status: string; team: string | null }[] {
    const caller = this.store.getInstance(exceptId);
    const all = this.callables(caller, { runId });
    const ids = new Set([projectId, ...all.filter((c) => !c.target.folderKind).map((c) => c.target.projectId)]);
    const teams = new Map([...ids].flatMap((p) => this.app.orgTeams.list(p)).map((t) => [t.id, t.name]));
    const ownTeam = this.head(caller.id).teamId ?? null;
    return all.filter((c) => !c.self && (!c.group || this.clones().listGroup(c.target.id).length < 2)).map((entry) => {
      const i = entry.target;
      const head = this.head(i.id);
      const grouped = head.id !== i.id || this.clones().listGroup(head.id).length > 1;
      const group = all.find((c) => c.group && c.target.id === head.id);
      return {
        id: i.id, name: this.reference(all, ownTeam, entry),
        // The caller's own group cannot be called, so its name is only information.
        group: !grouped ? null : group && !group.self ? this.reference(all, ownTeam, group) : head.name,
        description: this.store.getTemplate(i.templateId).description,
        status: i.status === 'idle' && this.app.isBusy(i.id) ? 'running' : i.status, team: (i.teamId && teams.get(i.teamId)) || null,
      };
    });
  }

  /** Waits for the reply. Aborting the signal (the caller stopped) stops the work too. */
  async ask(callerRunId: string, name: string | CallTarget, message: string, reason: string, signal: AbortSignal): Promise<string> {
    return this.deliver(this.open('ask', callerRunId, name, message, reason), signal);
  }

  /** Returns once the task is accepted. It outlives the run that assigned it. */
  assign(callerRunId: string, name: string | CallTarget, task: string, reason: string): string {
    const call = this.open('task', callerRunId, name, task, reason);
    this.deliver(call, new AbortController().signal).catch(() => {}); // recorded on the call
    return call.id;
  }

  taskStatus(callerId: string, taskId: string, runId?: string): Pick<Call, 'status' | 'reply' | 'error'> {
    const call = this.store.getCall(taskId);
    const only = runId === undefined ? undefined : this.scope.get(runId);
    if (!call || call.kind !== 'task' || call.callerId !== callerId || (only !== undefined && call.projectId !== only)) throw new Error('You have not assigned a task with that id.');
    if (call.endedAt !== null) this.store.setReport(call.id, 'given'); // it knows now
    return { status: call.status, reply: call.reply, error: call.error };
  }

  /** What the user sees: who called whom, and how much they have been talking. */
  timeline(projectId: string): CallTimeline {
    this.store.getRealProject(projectId);
    const { commWindowMin } = this.settings.get();
    const pairs = new Map<string, CallTimeline['pairs'][number]>();
    for (const p of this.store.commPairs(projectId, Date.now() - commWindowMin * 60_000)) {
      const ids = [p.callerId, p.calleeId].sort() as [string, string];
      const pair = pairs.get(ids.join()) ?? { messages: 0, tokens: 0 };
      pairs.set(ids.join(), { ...pair, names: [this.shown(ids[0], ids[1]), this.shown(ids[1], ids[0])], messages: pair.messages + p.messages, tokens: pair.tokens + p.tokens });
    }
    return {
      calls: this.store.listCalls(projectId).map((c) => ({ ...c, caller: this.shown(c.callerId, c.calleeId), callee: this.calleeName(c) })),
      agents: this.store.listInstances().filter((i) => i.projectId === projectId).map((i) => {
        const { factor: _, ...talk } = this.talk(i);
        return { id: i.id, name: this.displayName(i.id), ...talk };
      }),
      pairs: [...pairs.values()].sort((a, b) => b.messages - a.messages),
      windowMin: commWindowMin,
    };
  }

  /** How much an agent has talked lately, against its limits. */
  private talk(agent: AgentInstance) {
    const s = this.settings.get();
    const factor = (this.store.getSetting(`commLimit:${agent.id}`) as number | undefined) ?? 1;
    const since = Math.max(Date.now() - s.commWindowMin * 60_000, this.commReset.get(agent.id) ?? 0);
    return { ...this.store.commTotals(agent.id, since), factor, maxMessages: s.commMaxMessages * factor, maxTokens: s.commMaxTokens * factor };
  }

  /** Checks the guards and records the call, whether or not it is allowed. */
  private open(kind: Call['kind'], callerRunId: string, to: string | CallTarget, message: string, reason: string): Call {
    const callerRun = this.store.getRun(callerRunId);
    const caller = this.store.getInstance(callerRun.instanceId);
    const own = this.head(caller.id);
    const found = this.current(caller, typeof to === 'string' ? this.target(caller, to, callerRunId) : to, callerRunId);
    const callee = found.agent;
    const calleeGroup = this.head(callee.id).id;
    const sibling = calleeGroup === own.id; // a clone of the caller's own group, called by its own name

    const parent = this.store.callForRun(callerRunId);
    const depth = (parent?.depth ?? 0) + 1;
    const call = this.store.createCall({
      // Across a connection the call belongs to the project, whichever side it is on, so the project's timeline has it.
      projectId: caller.folderKind ? callee.projectId : caller.projectId, callerId: caller.id, calleeId: callee.id, kind, message, reason, depth,
      parentCallId: parent?.id ?? null, callerRunId,
    });
    if (!found.group) this.direct.add(call.id);
    const who = this.shown(callee.id, caller.id);
    const audit = (outcome: 'allowed' | 'blocked', detail: string) => {
      if (!this.isAcross(caller.id, callee.id)) return;
      this.store.audit({ instanceId: caller.id, runId: callerRunId, outcome, detail: detail.slice(0, 500),
        action: `${this.shown(caller.id, callee.id)} ${kind === 'ask' ? 'asks' : 'gives a task to'} ${who}` });
    };
    const { maxCallDepth } = this.settings.get();
    try {
      for (let c = parent; c; c = c.parentCallId ? this.store.getCall(c.parentCallId) : undefined) {
        if (sibling ? c.callerId === callee.id : this.head(c.callerId).id === calleeGroup) throw new Error(`Refused: ${who} is already waiting on work that led to you, so calling it back would loop.`);
      }
      if (sibling ? this.reaches(callee.id, caller.id, new Set(), this.siblingWaits) : this.reaches(calleeGroup, own.id)) throw new Error(`Refused: ${who} is waiting on you, so this would deadlock.`);
      if (depth > maxCallDepth) throw new Error(`Refused: calls can only be ${maxCallDepth} deep. Do this part yourself, or finish and report what is left.`);
    } catch (e) {
      this.direct.delete(call.id);
      audit('blocked', (e as Error).message);
      this.fail(call, e as Error);
      throw e;
    }
    audit('allowed', message);
    this.app.changed();
    return call;
  }

  /** Cancels calls the user's rewind made pointless. The reason is what the agents see. */
  cancel(calls: Call[], reason: string): void {
    for (const c of calls) {
      const live = this.controllers.get(c.id);
      if (live) { this.cancelled.set(c.id, reason); live.abort(); }
      else this.fail(c, new Error(reason)); // not being delivered by this process
    }
  }

  /** Calls across a connection that are being delivered now and match. Take them before deleting what they are matched by. */
  crossing(match: (c: Call) => boolean): Call[] {
    return [...this.controllers.keys()].flatMap((id) => {
      const c = this.store.getCall(id);
      return c && this.isAcross(c.callerId, c.calleeId) && match(c) ? [c] : [];
    });
  }
  /** The connection these used is gone: they are cancelled, and requests still waiting on the user for it are refused. */
  disconnected(calls: Call[], gone: (standaloneId: string, projectId: string) => boolean): void {
    const reason = 'The user removed the connection between these agents.';
    this.cancel(calls, reason);
    for (const r of this.approvals.list()) {
      const across = (r.payload.action as { across?: { standaloneId: string; projectId: string } } | undefined)?.across;
      if (r.kind === 'permission' && across && gone(across.standaloneId, across.projectId)) this.approvals.resolve(r.id, { approved: false, message: reason });
    }
  }
  /** An agent is being removed. */
  forget(agentId: string): void {
    const home = this.store.instanceHome(agentId);
    this.disconnected(this.crossing((c) => c.callerId === agentId || c.calleeId === agentId), (standaloneId) => !!home?.standalone && standaloneId === agentId);
  }
  /** What the permission gate needs to know about a call across a connection; undefined for one within a project. */
  across(caller: AgentInstance, t: CallTarget): { standaloneId: string; projectId: string; caller: string; callee: string } | undefined {
    if (!this.isAcross(caller.id, t.id)) return undefined;
    const other = this.store.getInstance(t.id);
    const [standalone, member] = caller.folderKind ? [caller, other] : [other, caller];
    return { standaloneId: standalone.id, projectId: member.projectId, caller: this.shown(caller.id, t.id), callee: this.targetName(t, caller.id) };
  }

  private async deliver(call: Call, callerSignal: AbortSignal): Promise<string> {
    const caller = this.store.getInstance(call.callerId);
    const target = this.store.getInstance(call.calleeId); // the group's head, or the clone itself when it was called by its own name
    const direct = this.direct.has(call.id);
    const head = direct ? this.head(target.id) : target; // the group; the clone that takes the work is picked below unless direct
    const sibling = direct && head.id === this.head(caller.id).id;
    let callee = target;
    const timeout = new AbortController();
    const cancel = new AbortController();
    this.controllers.set(call.id, cancel);
    const signal = AbortSignal.any([callerSignal, timeout.signal, this.app.closing, cancel.signal]);
    const { callTimeoutMin } = this.settings.get();
    let askingUser = false;
    let elapsed = 0;
    let release = () => {};
    const callerGroup = this.head(caller.id).id;
    // Time spent waiting for the user, or for a clone to be free, does not count.
    const clock = call.kind === 'ask' ? setInterval(() => {
      if (cancel.signal.aborted || askingUser || this.waitingOnUser(head.id)) return; // cancelled: its agents may be gone
      elapsed += 1;
      if (elapsed >= callTimeoutMin * 60) timeout.abort();
    }, 1000) : undefined;
    const setWait = (on: boolean) => sibling ? this.wait(caller.id, target.id, on, this.siblingWaits) : this.wait(callerGroup, head.id, on);
    if (call.kind === 'ask') setWait(true); else this.held.add(call.id);
    const asking = async <T>(fn: () => Promise<T>) => { askingUser = true; try { return await fn(); } finally { askingUser = false; } };

    try {
      await asking(async () => {
        await this.checkTalk(caller, call, signal);
        await this.checkTalk(target, call, signal);
        if (direct) return; // that clone, with the usual busy rules in reach()
        if (this.clones().listGroup(head.id).length > 1) {
          this.store.updateCall(call.id, { status: 'queued' });
          this.app.changed();
        }
        const claim = await this.claimClone(head.id, signal);
        callee = claim.clone;
        release = claim.release;
      });
      const runs = [await this.reach(call, caller, callee, signal, asking, release)];
      if (call.kind === 'task') await this.followUp(call, callee, runs, signal);
      // A reply finished just as the connection was removed does not cross it.
      if (cancel.signal.aborted) throw new Error('The call was cancelled.');
      const run = runs.at(-1)!;
      const tokens = runs.reduce((n, r) => n + this.store.runTokens(r.id), 0);
      this.store.updateCall(call.id, { tokens });
      const who = this.shown(callee.id, caller.id);
      if (timeout.signal.aborted) throw new Error(`${who} did not finish within ${callTimeoutMin} minutes, so it was stopped.`);
      if (run.status === 'cancelled') throw new StoppedByUser(`${who} was stopped.`);
      if (run.status !== 'succeeded') throw new Error(`${who} failed${run.error ? `: ${run.error}` : '.'}`);
      const reply = [run.output?.trim() || '(no reply)', await this.workNote(callee, caller.id)].filter(Boolean).join('\n\n');
      if (call.kind === 'ask' && this.store.getReport(call.id) !== null) {
        // The real answer was already passed up while the work note was read; the early one must not overwrite it.
        if (this.store.getCall(call.id)?.endedAt == null) this.store.updateCall(call.id, { endedAt: Date.now() });
      } else {
        this.store.updateCall(call.id, { status: 'done', reply, endedAt: Date.now() });
      }
      if (call.kind === 'task') this.store.setReport(call.id, 'due');
      return reply;
    } catch (e) {
      const rewound = this.cancelled.get(call.id);
      const error = rewound ? new StoppedByUser(rewound) : timeout.signal.aborted ? new Error(`Timed out: ${this.shown(callee.id, caller.id)} did not answer within ${callTimeoutMin} minutes.`) : e as Error;
      this.fail(call, error);
      if (call.kind === 'task') this.store.setReport(call.id, rewound || e instanceof StoppedByUser ? 'later' : 'due');
      throw error;
    } finally {
      this.controllers.delete(call.id);
      this.cancelled.delete(call.id);
      this.direct.delete(call.id);
      clearInterval(clock);
      release();
      if (call.kind === 'ask') setWait(false); else this.held.delete(call.id);
      this.app.changed();
      void this.reportBack(caller.id);
      void this.reportBack(callee.id); // anything it handed on that its own reply did not wait for
    }
  }

  /** A task is not done until the work its agent handed on is, and the agent has seen the results. */
  private async followUp(call: Call, callee: AgentInstance, runs: Run[], signal: AbortSignal): Promise<void> {
    while (runs.at(-1)!.status === 'succeeded') {
      const open = this.store.openTasks(call.id);
      if (!open.length) return;
      const ended = open.filter((t) => t.endedAt !== null);
      if (!ended.length || this.app.isBusy(callee.id)) { await this.nextChange(signal); continue; }
      runs.push(await this.tell(callee.id, ended, signal, call.id));
    }
  }

  private nextChange(signal: AbortSignal, maxMs?: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = maxMs ? setTimeout(() => onChange(), maxMs) : undefined;
      const done = () => { clearTimeout(timer); this.app.off('changed', onChange); this.app.off('free', onChange); signal.removeEventListener('abort', onAbort); };
      const onChange = () => { done(); resolve(); };
      const onAbort = () => { done(); reject(new Error('The call was cancelled.')); };
      if (signal.aborted) return onAbort();
      this.app.on('changed', onChange);
      if (maxMs) this.app.on('free', onChange);
      signal.addEventListener('abort', onAbort);
    });
  }

  /** Wakes an agent when work it gave out has ended, so it can carry on and answer whoever asked it. */
  private async reportBack(agentId: string): Promise<void> {
    if (this.reporting.has(agentId)) return; // it looks again before it stops
    this.reporting.add(agentId);
    try {
      while (!this.app.closing.aborted) {
        const due = this.wakeFor(agentId);
        if (!due.length) return;
        if (this.app.isBusy(agentId)) { await this.app.whenFree(agentId, this.app.closing); continue; }
        // One project at a time, so a standalone agent's report run holds one project's replies and may call only into it.
        const { parentCallId, projectId } = due[0]!;
        const run = await this.tell(agentId, due.filter((c) => c.parentCallId === parentCallId && c.projectId === projectId), this.app.closing, parentCallId);
        if (parentCallId && run.status === 'succeeded' && !this.store.openTasks(parentCallId).length) await this.passUp(parentCallId, run);
      }
    } catch { /* it is told at the start of its next task instead */ } finally {
      this.reporting.delete(agentId);
    }
  }

  private wakeFor(agentId: string): Call[] {
    return this.store.untold(agentId, 'due').filter((c) => {
      if (c.parentCallId && this.held.has(c.parentCallId)) return false; // followUp tells it
      // The user stopped it, or removed the connection since: it is not woken for this.
      if (this.severed(c) || (c.callerRunId && this.store.getRun(c.callerRunId).status === 'cancelled')) {
        this.store.setReport(c.id, 'later');
        return false;
      }
      return true;
    });
  }

  /** The call was answered before all the work was done: tell its caller how the rest went. */
  private async passUp(callId: string, run: Run): Promise<void> {
    if (this.store.getReport(callId) === 'later') return;
    const call = this.store.getCall(callId);
    if (!call || this.severed(call)) return;
    const reply = [run.output?.trim() || '(no reply)', await this.workNote(this.store.getInstance(call.calleeId), call.callerId)].filter(Boolean).join('\n\n');
    this.store.updateCall(callId, { status: 'done', reply, error: null });
    this.store.setReport(callId, 'due');
    this.app.changed();
    void this.reportBack(call.callerId);
  }

  /** Continues the conversation the work was given out in. */
  private tell(agentId: string, calls: Call[], signal: AbortSignal, answering: string | null): Promise<Run> {
    const { callerRunId } = calls.at(-1)!;
    const boss = answering ? this.shown(this.store.getCall(answering)!.callerId, agentId) : 'the user';
    const standalone = !!this.store.getInstance(agentId).folderKind;
    return this.app.runForCall(agentId, `${this.describe(calls)}\n\n` +
      `Check the result and carry on with what you were asked to do. Finish with a short report for ${boss}, which is delivered automatically.`, {
      interrupt: false, signal, sessionId: (callerRunId && this.store.getRun(callerRunId).sessionId) || undefined,
      onRun: (runId) => {
        if (standalone) this.scope.set(runId, calls[0]!.projectId); // these replies came from there
        for (const c of calls) this.store.setReport(c.id, 'given');
        if (answering) this.store.updateCall(answering, { runId });
        this.app.changed();
      },
    });
  }

  private describe(calls: Call[]): string {
    const names = [...new Set(calls.map((c) => this.calleeName(c)))].join(' and ');
    return `${REPORT_PREFIX}${names} ${calls.every((c) => c.status === 'done') ? 'finished' : 'ended'} the work you gave out.\n\n` + calls.map((c) =>
      `**${this.calleeName(c)}** was asked: ${c.message.slice(0, 500)}\n\n${c.status === 'done' ? `Its reply:\n\n${c.reply}` : `It did not finish: ${c.error}`}`).join('\n\n---\n\n');
  }

  /** Results an agent has missed, to go with the user's next message. Call given() once it has them. */
  missed(agentId: string): { text: string; given: () => void } | null {
    const calls = [...this.store.untold(agentId, 'later'), ...this.store.untold(agentId, 'due').filter((c) => !c.parentCallId)]
      .filter((c) => !this.severed(c)); // nothing comes across a connection the user has removed
    if (!calls.length) return null;
    return { text: `${this.describe(calls)}\n\n---\n\nThe user's message:\n\n`, given: () => { for (const c of calls) this.store.setReport(c.id, 'given'); } };
  }

  /** Gets the callee working on it: at once if free, otherwise however the user decides. */
  private async reach(call: Call, callerAgent: AgentInstance, calleeAgent: AgentInstance, signal: AbortSignal, asking: <T>(fn: () => Promise<T>) => Promise<T>, release: () => void = () => {}): Promise<Run> {
    const caller = { ...callerAgent, name: this.shown(callerAgent.id, calleeAgent.id) };
    const callee = { ...calleeAgent, name: this.shown(calleeAgent.id, callerAgent.id) };
    const from = this.isAcross(caller.id, callee.id) ? 'an agent the user connected you with (not the user). Only text passes between you: neither can open the other\'s files or branches' : 'another agent on this project (not the user)';
    const prompt = `${call.kind === 'ask' ? 'A question' : 'A task'} from ${caller.name}, ${from}:\n\n${call.message}\n\n` +
      `Why: ${call.reason}\n\nWork only in your own ${callee.folderKind ? 'folder' : 'worktree'}. Finish with a short reply for ${caller.name}: what you did or found, and whether you changed ${callee.folderKind ? 'files' : 'code'}. ` +
      `That reply is delivered automatically, so do not message ${caller.name} to report.`;
    const start = (interrupt: boolean) => this.app.runForCall(callee.id, prompt, {
      interrupt, signal,
      onRun: (runId) => { if (callee.folderKind) this.scope.set(runId, call.projectId); release(); this.store.updateCall(call.id, { status: 'running', runId }); this.app.changed(); },
    });
    let queued = false;
    for (;;) {
      if (signal.aborted) throw new Error('The call was cancelled.');
      if (!this.app.isBusy(callee.id)) return start(false);
      if (queued) { await this.app.whenFree(callee.id, signal); continue; }

      const freed = new AbortController();
      const stop = new AbortController();
      void this.app.whenFree(callee.id, AbortSignal.any([signal, stop.signal])).then(() => freed.abort(), () => {});
      const decision = await asking(() => this.approvals.request({
        kind: 'interrupt', projectId: caller.projectId, instanceId: caller.id, runId: call.kind === 'ask' ? call.callerRunId : null,
        summary: `${caller.name} wants to interrupt ${callee.name}`, reason: call.reason,
        payload: { caller: caller.name, callee: callee.name, message: call.message, callId: call.id },
      }, AbortSignal.any([signal, freed.signal])));
      stop.abort();
      if (freed.signal.aborted && !decision.approved) continue; // nobody left to disturb
      if (!decision.approved) throw new StoppedByUser(`${callee.name} is busy, and the user declined to interrupt it.${decision.message ? ` ${decision.message}` : ''}`);
      if (decision.scope !== 'queue') return start(true);
      queued = true;
      this.store.updateCall(call.id, { status: 'queued' });
      this.app.changed();
    }
  }

  /** Pauses the conversation when an agent has talked too much lately. */
  private async checkTalk(agent: AgentInstance, call: Call, signal: AbortSignal): Promise<void> {
    const { factor, messages, tokens, maxMessages, maxTokens } = this.talk(agent);
    if (messages <= maxMessages && tokens <= maxTokens) return;
    const who = this.shown(agent.id, agent.id === call.callerId ? call.calleeId : call.callerId);
    const decision = await this.approvals.request({
      kind: 'communication', projectId: this.store.instanceHome(call.callerId)!.projectId, instanceId: call.callerId, runId: call.kind === 'ask' ? call.callerRunId : null,
      summary: `${who} has had ${messages} messages (${tokens.toLocaleString('en')} tokens) with other agents recently`,
      reason: call.reason, payload: { agent: who, messages, tokens, message: call.message },
    }, signal);
    if (!decision.approved) throw new StoppedByUser(`The user stopped this conversation.${decision.message ? ` ${decision.message}` : ''}`);
    if (decision.scope === 'always') this.store.setSetting(`commLimit:${agent.id}`, factor * 2);
    this.commReset.set(agent.id, Date.now());
  }

  private async workNote(callee: AgentInstance, callerId?: string): Promise<string> {
    if (callerId && this.isAcross(callee.id, callerId)) return ''; // text only: no branch or work note
    const project = this.store.repoFor(callee);
    const { ahead, dirty } = await this.app.workspaces.progress(project, callee).catch(() => ({ ahead: 0, dirty: false }));
    if (!ahead && !dirty) return '';
    const parts = [ahead && `${ahead} commit${ahead === 1 ? '' : 's'} not yet in ${project.defaultBranch}`, dirty && 'uncommitted changes'].filter(Boolean);
    return `[${this.displayName(callee.id)}'s branch ${callee.branch} has ${parts.join(' and ')}. read_agent_work shows what is committed.]`;
  }

  private fail(call: Call, error: Error): void {
    this.store.updateCall(call.id, { status: 'failed', error: error.message, endedAt: Date.now() });
    this.app.changed();
  }

  /** Read-only, live: the ask_agent calls this agent is blocked on right now (in memory; gone once the call ends, fails or is cancelled). */
  asksOf(agentId: string): { calleeName: string; queued: boolean; group: boolean }[] {
    const out: { calleeName: string; queued: boolean; group: boolean }[] = [];
    for (const id of this.controllers.keys()) {
      const c = this.store.getCall(id);
      if (!c || c.kind !== 'ask' || c.callerId !== agentId || c.endedAt !== null) continue;
      // A stopped caller is no longer waiting, even if the call it made is still being delivered.
      try { if (!c.callerRunId || this.store.getRun(c.callerRunId).status !== 'running') continue; } catch { continue; }
      let group = false;
      try { group = this.clones().listGroup(this.head(c.calleeId).id).length > 1 && !this.direct.has(c.id); } catch { /* removed agent */ }
      out.push({ calleeName: this.calleeName(c), queued: c.status === 'queued', group });
    }
    return out;
  }

  private wait(from: string, to: string, on: boolean, graph = this.waitingOn): void {
    const set = graph.get(from) ?? new Set();
    if (on) set.add(to); else set.delete(to);
    graph.set(from, set);
  }
  private reaches(from: string, target: string, seen = new Set<string>(), graph = this.waitingOn): boolean {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return [...(graph.get(from) ?? [])].some((n) => this.reaches(n, target, seen, graph));
  }
  private waitingOnUser(id: string, seen = new Set<string>()): boolean {
    if (seen.has(id)) return false;
    seen.add(id);
    const group = new Set(this.clones().listGroup(this.head(id).id).map((a) => a.id)); // its clones too
    return this.approvals.list().some((a) => group.has(a.instanceId ?? '') || a.instanceId === id) || [...(this.waitingOn.get(id) ?? [])].some((n) => this.waitingOnUser(n, seen));
  }
}
