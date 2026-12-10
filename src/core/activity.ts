import fs from 'node:fs';
import path from 'node:path';
import type { Orchestrator } from './orchestrator';
import type { Action } from './permissions/gate';
import type { GraphEventRow, GroupRow } from './store';
import type { Store } from './store';
import {
  type ActivityGraph, type AgentInstance, type Call, type GraphEdge, type GraphEventKind, type GraphNode, REPORT_PREFIX, type RestorePreview, type Run,
} from '../shared/types';

export const checkpointRef = (agentId: string, n: number) => `refs/friendship/checkpoints/${agentId}/${n}`;
const discardedRef = (agentId: string) => `refs/friendship/discarded/${agentId}/${Date.now()}`;

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The one-line summary of a group, built from what happened. No model is involved. */
export function summarize(events: Pick<GraphEventRow, 'kind' | 'target'>[]): string {
  const count = (k: GraphEventKind) => events.filter((e) => e.kind === k);
  const files = (k: GraphEventKind) => new Set(count(k).map((e) => e.target ?? '')).size;
  const parts: string[] = [];
  if (files('read')) parts.push(`read ${plural(files('read'), 'file')}`);
  if (files('write')) parts.push(`created ${plural(files('write'), 'file')}`);
  if (files('update')) parts.push(`edited ${plural(files('update'), 'file')}`);
  if (files('delete')) parts.push(`deleted ${plural(files('delete'), 'file')}`);
  if (count('command').length) parts.push(`ran ${plural(count('command').length, 'command')}`);
  if (count('commit').length) parts.push(count('commit').length === 1 ? 'committed' : `committed ${count('commit').length} times`);
  if (count('call').length) parts.push(`asked ${plural(count('call').length, 'question')}`);
  if (count('task').length) parts.push(`handed out ${plural(count('task').length, 'task')}`);
  if (count('message').length) parts.push(`posted ${plural(count('message').length, 'message')}`);
  if (!parts.length) return 'No actions';
  return parts.join(', ').replace(/^./, (c) => c.toUpperCase());
}

/** What an allowed action looks like on the graph. null = not shown (it is not something an agent did to the world). */
function eventFor(action: Action, worktree: string): { kind: GraphEventKind; label: string; target: string | null } | null {
  switch (action.kind) {
    case 'file': {
      const abs = path.resolve(worktree, action.path);
      const rel = path.relative(worktree, abs);
      const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : action.path;
      if (action.op === 'read') return { kind: 'read', label: `${['Glob', 'Grep', 'list_files'].includes(action.tool) ? 'Searched' : 'Read'} ${shown}`, target: shown };
      const edit = action.tool === 'Edit' || action.tool === 'edit_file' || fs.existsSync(abs);
      return { kind: edit ? 'update' : 'write', label: `${edit ? 'Edited' : 'Created'} ${shown}`, target: shown };
    }
    case 'command': {
      const first = action.command.trim().split(/\s+/)[0] ?? '';
      const del = ['rm', 'rmdir', 'unlink'].includes(first);
      return { kind: del ? 'delete' : 'command', label: `${del ? 'Deleted with' : 'Ran'}: ${clip(action.command, 200)}`, target: del ? action.command.trim().split(/\s+/).slice(1).filter((a) => !a.startsWith('-')).join(' ') || null : null };
    }
    case 'capability':
      switch (action.capability) {
        case 'git_commit': return { kind: 'commit', label: `Committed: ${clip(action.summary.replace(/^git commit: /, ''), 200)}`, target: null };
        case 'merge': return { kind: 'commit', label: clip(action.summary.replace(/^./, (c) => c.toUpperCase()), 200), target: null };
        case 'read_default_branch': case 'read_board': case 'recall':
          return { kind: 'read', label: clip(action.summary.replace(/^./, (c) => c.toUpperCase()), 200), target: null };
        case 'post_update': return { kind: 'message', label: clip(action.summary.replace(/^post to the message board: /, 'Posted: '), 200), target: null };
        case 'update_project_doc': return { kind: 'update', label: clip(action.summary.replace(/^./, (c) => c.toUpperCase()), 200), target: 'project doc' };
        default: return null; // asking and handing out tasks are recorded by recordCall; the rest leave no mark on the world
      }
  }
}

/** The activity graph, checkpoints and rewinding. Everything here is done by the app; no agent tool reaches it. */
export class Activity {
  constructor(private app: Orchestrator, private store: Store) {}

  private touched(instanceId: string): void {
    this.app.emit('graph', this.store.getInstance(instanceId).projectId, instanceId);
  }

  /** A run starts a group. */
  open(run: Run): void {
    this.store.createGroup(run.instanceId, run.id, run.input);
    this.touched(run.instanceId);
  }

  /** An allowed action. Called by the gate, after it has said yes. */
  record(runId: string, action: Action): void {
    const group = this.store.groupForRun(runId);
    if (!group || group.closedAt !== null) return;
    const instance = this.store.getInstance(group.instanceId);
    const e = eventFor(action, instance.worktreePath);
    if (!e) return;
    this.store.addGraphEvent({ groupId: group.id, instanceId: instance.id, kind: e.kind, label: e.label, target: e.target, targetInstanceId: null, callId: null });
    this.touched(instance.id);
  }

  /** A question or task that passed the call guards. */
  recordCall(call: Call): void {
    if (!call.callerRunId) return;
    const group = this.store.groupForRun(call.callerRunId);
    if (!group || group.closedAt !== null) return;
    const callee = this.store.instanceName(call.calleeId);
    this.store.addGraphEvent({
      groupId: group.id, instanceId: call.callerId, kind: call.kind === 'task' ? 'task' : 'call', target: callee, targetInstanceId: call.calleeId, callId: call.id,
      label: `${call.kind === 'task' ? 'Gave' : 'Asked'} ${callee}${call.kind === 'task' ? ' a task' : ''}: ${clip(call.message, 160)}`,
    });
    this.touched(call.callerId);
  }

  /** A run ended: the group closes, and the worktree is saved as its checkpoint. Never throws. */
  async close(runId: string): Promise<void> {
    const group = this.store.groupForRun(runId);
    if (!group || group.closedAt !== null) return;
    const instance = this.store.getInstance(group.instanceId);
    const summary = summarize(this.store.groupEvents(group.id));
    try {
      const n = this.store.nextCheckpointNumber(instance.id);
      const ref = checkpointRef(instance.id, n);
      const snap = await this.app.workspaces.snapshot(instance, ref, `Checkpoint ${n}: ${clip(group.request, 100)}`);
      this.store.addCheckpoint({
        instanceId: instance.id, groupId: group.id, ref: () => ref, commitSha: snap.commit, branchHead: snap.head,
        sessionRef: this.store.getRun(runId).sessionId, eventSeq: this.store.conversationPosition(instance.id),
      });
    } catch (e) {
      // No checkpoint for this group, but the run is not affected.
      this.store.audit({ instanceId: instance.id, runId, action: 'save checkpoint', outcome: 'blocked', detail: (e as Error).message });
    }
    this.store.closeGroup(group.id, summary);
    this.touched(instance.id);
  }

  /** After a crash: close groups the dead process left open. Their worktrees are as they were; the last checkpoint is still there. */
  recover(): void {
    for (const g of this.store.openGroups()) this.store.closeGroup(g.id, `${summarize(this.store.groupEvents(g.id))} (the app closed during this)`);
  }

  // The graph

  private label(g: GroupRow): string {
    const call = this.store.callForRun(g.runId);
    const automatic = g.request.startsWith(REPORT_PREFIX);
    const asker = call && this.store.instanceName(call.callerId);
    const request = automatic ? 'Automatic report' : call ? `${asker} asked: ${clip(call.message, 80)}` : clip(g.request, 80);
    return `${request} — ${g.summary ?? summarize(this.store.groupEvents(g.id))}`;
  }

  private build(agents: AgentInstance[]): ActivityGraph {
    const nodes: GraphNode[] = [{ id: 'user', kind: 'user', label: 'You', at: 0 }];
    const edges: GraphEdge[] = [];
    const edge = (kind: GraphEdge['kind'], from: string, to: string, fromDiscarded?: boolean) =>
      edges.push({ id: `${kind}:${from}>${to}`, from, to, kind, ...(fromDiscarded ? { fromDiscarded } : {}) });
    const calls: { event: GraphEventRow; discarded: boolean }[] = [];
    const eventNode = (e: GraphEventRow, g: GroupRow, discarded: boolean): GraphNode => ({
      id: `event:${e.id}`, kind: 'event', agentId: e.instanceId, label: e.label, eventKind: e.kind, groupId: g.id, at: e.at, ...(discarded ? { discarded } : {}),
    });
    for (const a of agents) {
      nodes.push({ id: `agent:${a.id}`, kind: 'agent', agentId: a.id, label: a.name, at: 0 });
      let previous: string | undefined;
      for (const g of this.store.listGroups(a.id, true)) {
        const events = this.store.groupEvents(g.id);
        if (g.discarded) {
          // Hidden, except a call or task it made, which the other agent's work still hangs from.
          for (const e of events.filter((x) => x.callId)) calls.push({ event: e, discarded: true });
          continue;
        }
        const cp = this.store.checkpointForGroup(g.id);
        const running = g.closedAt === null;
        nodes.push({
          id: `group:${g.id}`, kind: 'group', agentId: a.id, label: this.label(g), groupId: g.id, at: g.createdAt,
          ...(cp && !cp.discarded ? { checkpointId: cp.id } : {}), ...(running ? { running } : {}),
        });
        edge('contains', `agent:${a.id}`, `group:${g.id}`);
        if (!this.store.callForRun(g.runId) && !g.request.startsWith(REPORT_PREFIX)) edge('request', 'user', `group:${g.id}`);
        if (previous) edge('next', previous, `group:${g.id}`);
        previous = `group:${g.id}`;
        let last: string | undefined;
        for (const e of events) {
          nodes.push(eventNode(e, g, false));
          edge('contains', `group:${g.id}`, `event:${e.id}`);
          if (last) edge('next', last, `event:${e.id}`);
          last = `event:${e.id}`;
          if (e.callId) calls.push({ event: e, discarded: false });
        }
      }
    }
    const ids = new Set(nodes.map((n) => n.id));
    for (const { event, discarded } of calls) {
      const call = this.store.getCall(event.callId!);
      const target = call?.runId ? this.store.groupForRun(call.runId) : undefined;
      if (!call || !target || target.discarded || !ids.has(`group:${target.id}`)) continue;
      if (discarded) {
        const g = this.store.getGroup(event.groupId)!;
        nodes.push(eventNode(event, g, true));
      }
      edge(call.kind === 'task' ? 'task' : 'call', `event:${event.id}`, `group:${target.id}`, discarded);
    }
    return { nodes, edges };
  }

  projectGraph(projectId: string): ActivityGraph {
    return this.build(this.store.listInstances().filter((i) => i.projectId === projectId));
  }

  /** One agent's graph, with the other end of its calls so they are not left dangling. */
  agentGraph(agentId: string): ActivityGraph {
    const agent = this.store.getInstance(agentId);
    const all = this.projectGraph(agent.projectId);
    const mine = new Set(all.nodes.filter((n) => n.kind === 'user' || n.agentId === agentId).map((n) => n.id));
    const keep = new Set(mine);
    for (const e of all.edges) {
      if (e.kind !== 'call' && e.kind !== 'task') continue;
      const other = mine.has(e.from) ? e.to : mine.has(e.to) ? e.from : null;
      if (other) keep.add(other);
    }
    for (const n of all.nodes.filter((x) => keep.has(x.id) && x.kind === 'group' && x.agentId !== agentId)) keep.add(`agent:${n.agentId}`);
    return { nodes: all.nodes.filter((n) => keep.has(n.id)), edges: all.edges.filter((e) => keep.has(e.from) && keep.has(e.to)) };
  }

  // Restoring

  private resolve(agentId: string, checkpointId: string) {
    const instance = this.store.getInstance(agentId);
    const cp = this.store.getCheckpoint(checkpointId);
    // A checkpoint is only ever used on the agent that made it, so one agent (or project) cannot be pointed at another's.
    if (!cp || cp.instanceId !== instance.id) throw new Error('That checkpoint does not belong to this agent.');
    if (cp.discarded) throw new Error('That checkpoint was rewound away earlier.');
    if (cp.ref !== checkpointRef(instance.id, cp.n)) throw new Error('That checkpoint is not valid.');
    return { instance, project: this.store.getProject(instance.projectId), cp, group: this.store.getGroup(cp.groupId)! };
  }

  /** Calls that rewinding would cancel: others' calls waiting for this agent, and its own unfinished questions. */
  private inFlight(agentId: string): Call[] {
    return this.store.openCallsOf(agentId).filter((c) => (c.calleeId === agentId && c.status !== 'running') || (c.callerId === agentId && c.kind === 'ask'));
  }

  private laterGroups(agentId: string, group: GroupRow): GroupRow[] {
    return this.store.listGroups(agentId).filter((g) => g.seq > group.seq);
  }

  async preview(agentId: string, checkpointId: string): Promise<RestorePreview> {
    const { instance, project, cp, group } = this.resolve(agentId, checkpointId);
    const later = this.laterGroups(agentId, group);
    const filesChanged = (await this.app.workspaces.changedSince(instance, cp.commitSha)).length;
    const commitsLost = await this.app.workspaces.commitsSince(project, instance, cp.branchHead);
    const handedTasks = later.flatMap((g) => this.store.groupEvents(g.id)).filter((e) => e.kind === 'task').length;
    const callsInFlight = this.inFlight(agentId).length;
    const agentRunning = this.app.isBusy(agentId);
    return {
      groupsLost: later.length, filesChanged, commitsLost, handedTasks, callsInFlight, agentRunning,
      description: `${instance.name} goes back to: ${this.label(group)}. ` +
        `${plural(later.length, 'later step')} (${plural(filesChanged, 'file')} changed, ${plural(commitsLost, 'commit')} on its branch) will be hidden; ` +
        `commits and files stay recoverable under refs/friendship/discarded/. ${agentRunning ? `${instance.name} is running and will be stopped first. ` : ''}` +
        `${handedTasks ? `${plural(handedTasks, 'task')} it handed to other agents will carry on. ` : ''}` +
        `${callsInFlight ? `${plural(callsInFlight, 'call')} in progress will be cancelled.` : ''}`.trim(),
    };
  }

  /** The newest checkpoint still standing: where to go back to after a crash or a bad run. */
  lastCheckpoint(agentId: string) { return this.store.lastCheckpoint(this.store.getInstance(agentId).id); }

  async restore(agentId: string, checkpointId: string, o: { confirm: unknown; stopFirst?: boolean }): Promise<void> {
    if (o.confirm !== true) throw new Error('Restoring discards later work, so it needs the user to confirm.');
    const { instance, project, cp, group } = this.resolve(agentId, checkpointId);
    if (this.app.isBusy(agentId) && !o.stopFirst) throw new Error(`${instance.name} is running. Stop it first.`);
    await this.app.exclusive(agentId, async () => {
      if (o.stopFirst) await this.app.cancelRun(agentId);
      if (this.store.getInstance(agentId).status !== 'idle') throw new Error(`${instance.name} could not be stopped.`);
      if ((await this.app.workspaces.refTarget(instance, cp.ref)) !== cp.commitSha) throw new Error('That checkpoint is no longer in the repository.');
      await this.app.workspaces.rewind(instance, { snapshot: cp.commitSha, branchHead: cp.branchHead, backupRef: discardedRef(instance.id) });

      const lostTasks = this.laterGroups(agentId, group).flatMap((g) => this.store.groupEvents(g.id)).filter((e) => e.kind === 'task');
      const lost = this.store.discardAfter(instance.id, group.seq);
      const cancelled = this.inFlight(agentId);
      this.app.calls.cancel(cancelled, `${instance.name} was rewound to an earlier point by the user.`);
      for (const c of cancelled) {
        const other = c.callerId === agentId ? c.calleeId : c.callerId;
        this.store.addNotice(other, `A call between you and ${instance.name} was cancelled because the user rewound ${instance.name} to an earlier point ` +
          `(${c.kind === 'task' ? 'task' : 'question'}: ${clip(c.message, 200)}).`);
      }
      this.store.addNotice(instance.id, this.rewindNotice(instance, group, lost.length, lostTasks.length, cp.eventSeq));
      this.store.setFreshSession(instance.id, true);
      this.store.audit({
        instanceId: instance.id, runId: null, outcome: 'allowed', action: `restore checkpoint ${cp.n}`,
        detail: `By the user. Rewound to ${cp.ref}; ${plural(lost.length, 'group')} hidden; branch ${instance.branch} reset to ${cp.branchHead.slice(0, 8)} in ${project.name}.`,
      });
    });
    this.touched(agentId);
    this.app.changed();
  }

  /** What the agent is told before its next task: it has no memory of being rewound otherwise. */
  private rewindNotice(instance: AgentInstance, group: GroupRow, lostGroups: number, lostTasks: number, position: number): string {
    const dropped = new Set(this.store.listGroups(instance.id, true).filter((g) => g.discarded).map((g) => g.runId));
    const lines: string[] = [];
    for (const r of this.store.conversationUpTo(instance.id, position, dropped)) {
      if (!r.events.length) continue;
      lines.push(`User or caller: ${clip(r.input, 400)}`);
      for (const e of r.events) {
        if (e.type === 'text') lines.push(`You: ${clip(e.text, 400)}`);
        else if (e.type === 'tool_use') lines.push(`[you used ${e.tool}]`);
      }
    }
    const transcript = lines.join('\n').slice(-6000);
    return `The user rewound you to an earlier checkpoint, after: "${clip(group.request, 120)}". Your files and your branch ${instance.branch} are back to how they were then. ` +
      `${plural(lostGroups, 'later step')} of your work was discarded, including any commits on your branch since; do not assume any of it exists. ` +
      `${lostTasks ? `Tasks you handed to other agents in the discarded part may still be running or may report back; treat their results with care. ` : ''}` +
      `This is a new session. Your conversation up to that point, in short:\n${transcript || '(nothing)'}`;
  }
}
