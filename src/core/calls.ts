import type { Approvals } from './approvals';
import type { Orchestrator } from './orchestrator';
import type { SettingsStore } from './settings';
import type { Store } from './store';
import { slugify } from './workspace/git';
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
  /** Calls being delivered, so a rewind can cancel them, and why one was cancelled. */
  private controllers = new Map<string, AbortController>();
  private cancelled = new Map<string, string>();
  /**
   * Work waiting for a clone of a busy group, first in first out per group (by head id). Not kept across a restart:
   * a waiting call dies with the app, like any call being delivered.
   */
  private queues = new Map<string, object[]>();
  /** Clones picked for work that has not started yet, so two waiting calls never pick the same one. */
  private reserved = new Set<string>();

  constructor(private app: Orchestrator, private store: Store, private approvals: Approvals, private settings: SettingsStore, private clones: () => CloneApi = () => noClones(store)) {}

  private head(id: string): AgentInstance { return this.clones().headOf(id); }
  /** The name the user sees: "Engineer 2" when the agent is one of several in a group. */
  displayName(id: string): string {
    try {
      const head = this.head(id);
      const group = this.clones().listGroup(head.id);
      const at = group.findIndex((a) => a.id === id);
      if (group.length > 1 && at >= 0) return this.clones().cloneName(head, at + 1, group.length);
    } catch { /* removed agent: fall back to the name kept for it */ }
    return this.store.instanceName(id);
  }
  /** Who answered a call: the clone that ran it, once there is one. */
  private calleeName(c: Call): string {
    try { if (c.runId) return this.displayName(this.store.getRun(c.runId).instanceId); } catch { /* the run is gone */ }
    return this.displayName(c.calleeId);
  }

  /** The agents `caller` may call or read, by its reach. Nobody else is ever shown to it. Clones are reached through their head. */
  reachable(caller: AgentInstance): AgentInstance[] {
    if (caller.folderKind) return [];
    const fresh = this.store.getInstance(caller.id);
    const reach = reachOf(effectivePermissions(fresh.templatePermissions, fresh.overrides));
    const teams = this.app.orgTeams.list(fresh.projectId);
    const mine = this.head(fresh.id).id;
    return this.store.listInstances().filter((i) => i.projectId === fresh.projectId && i.id !== fresh.id && !i.folderKind && this.head(i.id).id === i.id && i.id !== mine && inReach(teams, fresh, i, reach));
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
    const wanted = name.trim();
    const match = (i: AgentInstance) => i.name.toLowerCase() === wanted.toLowerCase() || slugify(i.name) === slugify(wanted.split('/').at(-1)!);
    if (self && match(caller)) return caller;
    return this.reachable(caller).find(match);
  }

  listAgents(projectId: string, exceptId: string): { name: string; description: string; status: string; team: string | null }[] {
    const caller = this.store.getInstance(exceptId);
    const teams = new Map(this.app.orgTeams.list(projectId).map((t) => [t.id, t.name]));
    return this.reachable(caller).map((i) => ({
      name: i.name, description: this.store.getTemplate(i.templateId).description, status: i.status, team: (i.teamId && teams.get(i.teamId)) || null,
    }));
  }

  /** Waits for the reply. Aborting the signal (the caller stopped) stops the work too. */
  async ask(callerRunId: string, name: string, message: string, reason: string, signal: AbortSignal): Promise<string> {
    return this.deliver(this.open('ask', callerRunId, name, message, reason), signal);
  }

  /** Returns once the task is accepted. It outlives the run that assigned it. */
  assign(callerRunId: string, name: string, task: string, reason: string): string {
    const call = this.open('task', callerRunId, name, task, reason);
    this.deliver(call, new AbortController().signal).catch(() => {}); // recorded on the call
    return call.id;
  }

  taskStatus(callerId: string, taskId: string): Pick<Call, 'status' | 'reply' | 'error'> {
    const call = this.store.getCall(taskId);
    if (!call || call.kind !== 'task' || call.callerId !== callerId) throw new Error('You have not assigned a task with that id.');
    if (call.endedAt !== null) this.store.setReport(call.id, 'given'); // it knows now
    return { status: call.status, reply: call.reply, error: call.error };
  }

  /** What the user sees: who called whom, and how much they have been talking. */
  timeline(projectId: string): CallTimeline {
    this.store.getRealProject(projectId);
    const names = new Map<string, string>();
    const name = (id: string) => {
      if (!names.has(id)) names.set(id, this.displayName(id));
      return names.get(id)!;
    };
    const { commWindowMin } = this.settings.get();
    const pairs = new Map<string, CallTimeline['pairs'][number]>();
    for (const p of this.store.commPairs(projectId, Date.now() - commWindowMin * 60_000)) {
      const ids = [p.callerId, p.calleeId].sort() as [string, string];
      const pair = pairs.get(ids.join()) ?? { names: [name(ids[0]), name(ids[1])], messages: 0, tokens: 0 };
      pairs.set(ids.join(), { ...pair, messages: pair.messages + p.messages, tokens: pair.tokens + p.tokens });
    }
    return {
      calls: this.store.listCalls(projectId).map((c) => ({ ...c, caller: name(c.callerId), callee: this.calleeName(c) })),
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
  private open(kind: Call['kind'], callerRunId: string, name: string, message: string, reason: string): Call {
    const callerRun = this.store.getRun(callerRunId);
    const caller = this.store.getInstance(callerRun.instanceId);
    // Standalone agents neither call nor can be called, whatever the permissions say.
    if (caller.folderKind) throw new Error('A standalone agent has no other agents to call.');
    // A clone calling its own group is calling itself.
    const own = this.head(caller.id);
    if (own.name.toLowerCase() === name.trim().toLowerCase() || slugify(own.name) === slugify(name)) throw new Error('You cannot call yourself.');
    const callee = this.findReachable(caller, name);
    // The same message whether the agent does not exist or is out of reach, so a name never leaks.
    if (!callee) throw new Error(`There is no agent named "${name}" that you can call. Use list_agents to see who you can call.`);

    const parent = this.store.callForRun(callerRunId);
    const depth = (parent?.depth ?? 0) + 1;
    const call = this.store.createCall({
      projectId: caller.projectId, callerId: caller.id, calleeId: callee.id, kind, message, reason, depth,
      parentCallId: parent?.id ?? null, callerRunId,
    });
    const { maxCallDepth } = this.settings.get();
    try {
      for (let c = parent; c; c = c.parentCallId ? this.store.getCall(c.parentCallId) : undefined) {
        if (this.head(c.callerId).id === callee.id) throw new Error(`Refused: ${callee.name} is already waiting on work that led to you, so calling it back would loop.`);
      }
      if (this.reaches(callee.id, own.id)) throw new Error(`Refused: ${callee.name} is waiting on you, so this would deadlock.`);
      if (depth > maxCallDepth) throw new Error(`Refused: calls can only be ${maxCallDepth} deep. Do this part yourself, or finish and report what is left.`);
    } catch (e) {
      this.fail(call, e as Error);
      throw e;
    }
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

  private async deliver(call: Call, callerSignal: AbortSignal): Promise<string> {
    const caller = this.store.getInstance(call.callerId);
    const head = this.store.getInstance(call.calleeId); // the group's head; the clone that takes the work is picked below
    let callee = head;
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
      if (askingUser || this.waitingOnUser(head.id)) return;
      elapsed += 1;
      if (elapsed >= callTimeoutMin * 60) timeout.abort();
    }, 1000) : undefined;
    if (call.kind === 'ask') this.wait(callerGroup, head.id, true); else this.held.add(call.id);
    const asking = async <T>(fn: () => Promise<T>) => { askingUser = true; try { return await fn(); } finally { askingUser = false; } };

    try {
      await asking(async () => {
        await this.checkTalk(caller, call, signal);
        await this.checkTalk(head, call, signal);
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
      const run = runs.at(-1)!;
      const tokens = runs.reduce((n, r) => n + this.store.runTokens(r.id), 0);
      this.store.updateCall(call.id, { tokens });
      const who = this.displayName(callee.id);
      if (timeout.signal.aborted) throw new Error(`${who} did not finish within ${callTimeoutMin} minutes, so it was stopped.`);
      if (run.status === 'cancelled') throw new StoppedByUser(`${who} was stopped.`);
      if (run.status !== 'succeeded') throw new Error(`${who} failed${run.error ? `: ${run.error}` : '.'}`);
      const reply = [run.output?.trim() || '(no reply)', await this.workNote(callee)].filter(Boolean).join('\n\n');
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
      const error = rewound ? new StoppedByUser(rewound) : timeout.signal.aborted ? new Error(`Timed out: ${this.displayName(callee.id)} did not answer within ${callTimeoutMin} minutes.`) : e as Error;
      this.fail(call, error);
      if (call.kind === 'task') this.store.setReport(call.id, rewound || e instanceof StoppedByUser ? 'later' : 'due');
      throw error;
    } finally {
      this.controllers.delete(call.id);
      this.cancelled.delete(call.id);
      clearInterval(clock);
      release();
      if (call.kind === 'ask') this.wait(callerGroup, head.id, false); else this.held.delete(call.id);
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
        const { parentCallId } = due[0]!;
        const run = await this.tell(agentId, due.filter((c) => c.parentCallId === parentCallId), this.app.closing, parentCallId);
        if (parentCallId && run.status === 'succeeded' && !this.store.openTasks(parentCallId).length) await this.passUp(parentCallId, run);
      }
    } catch { /* it is told at the start of its next task instead */ } finally {
      this.reporting.delete(agentId);
    }
  }

  private wakeFor(agentId: string): Call[] {
    return this.store.untold(agentId, 'due').filter((c) => {
      if (c.parentCallId && this.held.has(c.parentCallId)) return false; // followUp tells it
      if (c.callerRunId && this.store.getRun(c.callerRunId).status === 'cancelled') { // the user stopped it
        this.store.setReport(c.id, 'later');
        return false;
      }
      return true;
    });
  }

  /** The call was answered before all the work was done: tell its caller how the rest went. */
  private async passUp(callId: string, run: Run): Promise<void> {
    if (this.store.getReport(callId) === 'later') return;
    const call = this.store.getCall(callId)!;
    const reply = [run.output?.trim() || '(no reply)', await this.workNote(this.store.getInstance(call.calleeId))].filter(Boolean).join('\n\n');
    this.store.updateCall(callId, { status: 'done', reply, error: null });
    this.store.setReport(callId, 'due');
    this.app.changed();
    void this.reportBack(call.callerId);
  }

  /** Continues the conversation the work was given out in. */
  private tell(agentId: string, calls: Call[], signal: AbortSignal, answering: string | null): Promise<Run> {
    const { callerRunId } = calls.at(-1)!;
    const boss = answering ? this.displayName(this.store.getCall(answering)!.callerId) : 'the user';
    return this.app.runForCall(agentId, `${this.describe(calls)}\n\n` +
      `Check the result and carry on with what you were asked to do. Finish with a short report for ${boss}, which is delivered automatically.`, {
      interrupt: false, signal, sessionId: (callerRunId && this.store.getRun(callerRunId).sessionId) || undefined,
      onRun: (runId) => {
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
    const calls = [...this.store.untold(agentId, 'later'), ...this.store.untold(agentId, 'due').filter((c) => !c.parentCallId)];
    if (!calls.length) return null;
    return { text: `${this.describe(calls)}\n\n---\n\nThe user's message:\n\n`, given: () => { for (const c of calls) this.store.setReport(c.id, 'given'); } };
  }

  /** Gets the callee working on it: at once if free, otherwise however the user decides. */
  private async reach(call: Call, callerAgent: AgentInstance, calleeAgent: AgentInstance, signal: AbortSignal, asking: <T>(fn: () => Promise<T>) => Promise<T>, release: () => void = () => {}): Promise<Run> {
    const caller = { ...callerAgent, name: this.displayName(callerAgent.id) };
    const callee = { ...calleeAgent, name: this.displayName(calleeAgent.id) };
    const prompt = `${call.kind === 'ask' ? 'A question' : 'A task'} from ${caller.name}, another agent on this project (not the user):\n\n${call.message}\n\n` +
      `Why: ${call.reason}\n\nWork only in your own worktree. Finish with a short reply for ${caller.name}: what you did or found, and whether you changed code. ` +
      `That reply is delivered automatically, so do not message ${caller.name} to report.`;
    const start = (interrupt: boolean) => this.app.runForCall(callee.id, prompt, {
      interrupt, signal,
      onRun: (runId) => { release(); this.store.updateCall(call.id, { status: 'running', runId }); this.app.changed(); },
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
        kind: 'interrupt', projectId: call.projectId, instanceId: caller.id, runId: call.kind === 'ask' ? call.callerRunId : null,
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
    const decision = await this.approvals.request({
      kind: 'communication', projectId: call.projectId, instanceId: call.callerId, runId: call.kind === 'ask' ? call.callerRunId : null,
      summary: `${this.displayName(agent.id)} has had ${messages} messages (${tokens.toLocaleString('en')} tokens) with other agents recently`,
      reason: call.reason, payload: { agent: agent.name, messages, tokens, message: call.message },
    }, signal);
    if (!decision.approved) throw new StoppedByUser(`The user stopped this conversation.${decision.message ? ` ${decision.message}` : ''}`);
    if (decision.scope === 'always') this.store.setSetting(`commLimit:${agent.id}`, factor * 2);
    this.commReset.set(agent.id, Date.now());
  }

  private async workNote(callee: AgentInstance): Promise<string> {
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

  private wait(from: string, to: string, on: boolean): void {
    const set = this.waitingOn.get(from) ?? new Set();
    if (on) set.add(to); else set.delete(to);
    this.waitingOn.set(from, set);
  }
  private reaches(from: string, target: string, seen = new Set<string>()): boolean {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return [...(this.waitingOn.get(from) ?? [])].some((n) => this.reaches(n, target, seen));
  }
  private waitingOnUser(id: string, seen = new Set<string>()): boolean {
    if (seen.has(id)) return false;
    seen.add(id);
    const group = new Set(this.clones().listGroup(this.head(id).id).map((a) => a.id)); // its clones too
    return this.approvals.list().some((a) => group.has(a.instanceId ?? '') || a.instanceId === id) || [...(this.waitingOn.get(id) ?? [])].some((n) => this.waitingOnUser(n, seen));
  }
}
