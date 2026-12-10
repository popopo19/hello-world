import type { Approvals } from './approvals';
import type { Orchestrator } from './orchestrator';
import type { SettingsStore } from './settings';
import type { Store } from './store';
import type { AgentInstance, Call, CallTimeline, Run } from '../shared/types';

/**
 * Agents calling agents: guards, busy agents, and watching how much they talk.
 * Every refusal is an Error whose message the calling agent sees.
 */
export class Calls {
  /** Who is waiting on whom right now. */
  private waitingOn = new Map<string, Set<string>>();
  /** When the user last said an agent may keep talking; counting restarts there. */
  private commReset = new Map<string, number>();

  constructor(private app: Orchestrator, private store: Store, private approvals: Approvals, private settings: SettingsStore) {}

  listAgents(projectId: string, exceptId: string): { name: string; description: string; status: string }[] {
    return this.store.listInstances().filter((i) => i.projectId === projectId && i.id !== exceptId).map((i) => ({
      name: i.name, description: this.store.getTemplate(i.templateId).description, status: i.status,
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
    return { status: call.status, reply: call.reply, error: call.error };
  }

  /** What the user sees: who called whom, and how much they have been talking. */
  timeline(projectId: string): CallTimeline {
    const names = new Map<string, string>();
    const name = (id: string) => {
      if (!names.has(id)) names.set(id, this.store.instanceName(id));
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
      calls: this.store.listCalls(projectId).map((c) => ({ ...c, caller: name(c.callerId), callee: name(c.calleeId) })),
      agents: this.store.listInstances().filter((i) => i.projectId === projectId).map((i) => {
        const { factor: _, ...talk } = this.talk(i);
        return { id: i.id, name: i.name, ...talk };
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
    const callee = this.store.listInstances().find((i) => i.projectId === caller.projectId && i.name.toLowerCase() === name.trim().toLowerCase());
    if (!callee) throw new Error(`There is no agent named "${name}" in this project. Use list_agents to see who is here.`);
    if (callee.id === caller.id) throw new Error('You cannot call yourself.');

    const parent = this.store.callForRun(callerRunId);
    const depth = (parent?.depth ?? 0) + 1;
    const call = this.store.createCall({
      projectId: caller.projectId, callerId: caller.id, calleeId: callee.id, kind, message, reason, depth,
      parentCallId: parent?.id ?? null, callerRunId,
    });
    const { maxCallDepth } = this.settings.get();
    try {
      for (let c = parent; c; c = c.parentCallId ? this.store.getCall(c.parentCallId) : undefined) {
        if (c.callerId === callee.id) throw new Error(`Refused: ${callee.name} is already waiting on work that led to you, so calling it back would loop.`);
      }
      if (this.reaches(callee.id, caller.id)) throw new Error(`Refused: ${callee.name} is waiting on you, so this would deadlock.`);
      if (depth > maxCallDepth) throw new Error(`Refused: calls can only be ${maxCallDepth} deep. Do this part yourself, or finish and report what is left.`);
    } catch (e) {
      this.fail(call, e as Error);
      throw e;
    }
    this.app.changed();
    return call;
  }

  private async deliver(call: Call, callerSignal: AbortSignal): Promise<string> {
    const caller = this.store.getInstance(call.callerId);
    const callee = this.store.getInstance(call.calleeId);
    const timeout = new AbortController();
    const signal = AbortSignal.any([callerSignal, timeout.signal, this.app.closing]);
    const { callTimeoutMin } = this.settings.get();
    let askingUser = false;
    let elapsed = 0;
    // Time spent waiting for the user does not count.
    const clock = call.kind === 'ask' ? setInterval(() => {
      if (askingUser || this.waitingOnUser(callee.id)) return;
      elapsed += 1;
      if (elapsed >= callTimeoutMin * 60) timeout.abort();
    }, 1000) : undefined;
    if (call.kind === 'ask') this.wait(caller.id, callee.id, true);
    const asking = async <T>(fn: () => Promise<T>) => { askingUser = true; try { return await fn(); } finally { askingUser = false; } };

    try {
      await asking(async () => {
        await this.checkTalk(caller, call, signal);
        await this.checkTalk(callee, call, signal);
      });
      const run = await this.reach(call, caller, callee, signal, asking);
      const tokens = this.store.runTokens(run.id);
      this.store.updateCall(call.id, { tokens });
      if (timeout.signal.aborted) throw new Error(`${callee.name} did not finish within ${callTimeoutMin} minutes, so it was stopped.`);
      if (run.status !== 'succeeded') throw new Error(`${callee.name} ${run.status === 'cancelled' ? 'was stopped' : 'failed'}${run.error ? `: ${run.error}` : '.'}`);
      const reply = [run.output?.trim() || '(no reply)', await this.workNote(callee)].filter(Boolean).join('\n\n');
      this.store.updateCall(call.id, { status: 'done', reply, endedAt: Date.now() });
      return reply;
    } catch (e) {
      const error = timeout.signal.aborted ? new Error(`Timed out: ${callee.name} did not answer within ${callTimeoutMin} minutes.`) : e as Error;
      this.fail(call, error);
      throw error;
    } finally {
      clearInterval(clock);
      if (call.kind === 'ask') this.wait(caller.id, callee.id, false);
      this.app.changed();
    }
  }

  /** Gets the callee working on it: at once if free, otherwise however the user decides. */
  private async reach(call: Call, caller: AgentInstance, callee: AgentInstance, signal: AbortSignal, asking: <T>(fn: () => Promise<T>) => Promise<T>): Promise<Run> {
    const prompt = `${call.kind === 'ask' ? 'A question' : 'A task'} from ${caller.name}, another agent on this project (not the user):\n\n${call.message}\n\n` +
      `Why: ${call.reason}\n\nWork only in your own worktree. Finish with a short reply for ${caller.name}: what you did or found, and whether you changed code.`;
    const start = (interrupt: boolean) => this.app.runForCall(callee.id, prompt, {
      interrupt, signal,
      onRun: (runId) => { this.store.updateCall(call.id, { status: 'running', runId }); this.app.changed(); },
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
      if (!decision.approved) throw new Error(`${callee.name} is busy, and the user declined to interrupt it.${decision.message ? ` ${decision.message}` : ''}`);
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
      summary: `${agent.name} has had ${messages} messages (${tokens.toLocaleString('en')} tokens) with other agents recently`,
      reason: call.reason, payload: { agent: agent.name, messages, tokens, message: call.message },
    }, signal);
    if (!decision.approved) throw new Error(`The user stopped this conversation.${decision.message ? ` ${decision.message}` : ''}`);
    if (decision.scope === 'always') this.store.setSetting(`commLimit:${agent.id}`, factor * 2);
    this.commReset.set(agent.id, Date.now());
  }

  private async workNote(callee: AgentInstance): Promise<string> {
    const project = this.store.getProject(callee.projectId);
    const { ahead, dirty } = await this.app.workspaces.progress(project, callee).catch(() => ({ ahead: 0, dirty: false }));
    if (!ahead && !dirty) return '';
    const parts = [ahead && `${ahead} commit${ahead === 1 ? '' : 's'} not yet in ${project.defaultBranch}`, dirty && 'uncommitted changes'].filter(Boolean);
    return `[${callee.name}'s branch ${callee.branch} has ${parts.join(' and ')}. read_agent_work shows what is committed.]`;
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
    return this.approvals.list().some((a) => a.instanceId === id) || [...(this.waitingOn.get(id) ?? [])].some((n) => this.waitingOnUser(n, seen));
  }
}
