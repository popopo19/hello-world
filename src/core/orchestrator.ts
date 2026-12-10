import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Approvals } from './approvals';
import { openDb } from './db';
import { startRunServer } from './mcp/server';
import { effectivePermissions } from './permissions/capabilities';
import { PermissionGate } from './permissions/gate';
import { ClaudeCodeRuntime } from './runtime/claude-code';
import type { RuntimeAdapter, RuntimeEvent, RuntimeFactory } from './runtime/types';
import { Store } from './store';
import { uniqueSlug, Workspaces } from './workspace/git';
import {
  CAPABILITIES, type AgentInstance, type AgentTemplate, type ApprovalRequest, type PermissionSet, type Project, type Run, type StoredEvent,
} from '../shared/types';

interface ActiveRun { runId: string; runtime: RuntimeAdapter; abort: AbortController; finished: Promise<Run> }

export interface OrchestratorOptions {
  dataDir: string;
  runtimes?: Record<string, RuntimeFactory>;
  /** Looks up a provider's API key. Wired to safeStorage in milestone 2. */
  apiKey?: (provider: string) => string | undefined;
}

/** The app's core. Knows nothing about Electron. */
export class Orchestrator extends EventEmitter<{ event: [runId: string, StoredEvent]; status: [instanceId: string] }> {
  readonly store: Store;
  readonly approvals: Approvals;
  readonly workspaces: Workspaces;
  readonly gate: PermissionGate;
  private runtimes: Record<string, RuntimeFactory>;
  private active = new Map<string, ActiveRun>(); // by instance id

  constructor(private opts: OrchestratorOptions) {
    super();
    fs.mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
    this.store = new Store(openDb(path.join(opts.dataDir, 'friendship.db')));
    this.store.recover();
    this.approvals = new Approvals(this.store);
    this.workspaces = new Workspaces(path.join(opts.dataDir, 'worktrees'));
    this.gate = new PermissionGate(this.store, this.approvals);
    this.runtimes = opts.runtimes ?? { 'claude-code': () => new ClaudeCodeRuntime() };
    this.approvals.on('requested', (r) => this.syncStatus(r));
    this.approvals.on('resolved', (r) => this.syncStatus(r));
  }

  async createProject(name: string, repoPath: string, defaultBranch: string): Promise<Project> {
    const top = await this.workspaces.checkRepo(repoPath, defaultBranch);
    const taken = this.store.projectSlugs();
    return this.store.createProject({ name, repoPath: top, defaultBranch, slug: uniqueSlug(name, (s) => taken.includes(s)) });
  }

  async addAgent(projectId: string, templateId: string, name: string): Promise<AgentInstance> {
    const project = this.store.getProject(projectId);
    this.store.getTemplate(templateId);
    if (this.store.hasInstanceNamed(projectId, name)) throw new Error(`This project already has an agent named "${name}".`);
    const tree = await this.workspaces.create(project, name);
    try {
      return this.store.createInstance({ projectId, templateId, name, ...tree });
    } catch (e) {
      await this.workspaces.remove(project, tree, { discardUncommitted: true });
      throw e;
    }
  }

  async deleteAgent(instanceId: string, opts: { discardUncommitted: boolean }): Promise<void> {
    if (this.active.has(instanceId)) throw new Error('Stop this agent before deleting it.');
    const instance = this.store.getInstance(instanceId);
    await this.workspaces.remove(this.store.getProject(instance.projectId), instance, opts);
    this.store.deleteInstance(instanceId);
  }

  setOverrides(instanceId: string, overrides: PermissionSet): void {
    this.store.setOverrides(instanceId, overrides);
    this.gate.recheckPending();
  }

  /** Starts a run and returns at once. Pass resumeRunId to continue an earlier run's session. */
  startRun(instanceId: string, input: string, resumeRunId?: string): { run: Run; finished: Promise<Run> } {
    const instance = this.store.getInstance(instanceId);
    if (this.active.has(instanceId)) throw new Error(`${instance.name} is busy.`);
    if (instance.status === 'paused') throw new Error(`${instance.name} is paused.`);
    const template = this.store.getTemplate(instance.templateId);
    const runtime = this.runtimes[template.runtime]?.();
    if (!runtime) throw new Error(`Unknown runtime: ${template.runtime}`);
    const previous = resumeRunId ? this.store.getRun(resumeRunId) : undefined;
    if (previous && (previous.instanceId !== instanceId || !previous.sessionId)) throw new Error('That run cannot be resumed.');

    const run = this.store.createRun(instanceId, template, input);
    this.setStatus(instanceId, 'running');
    const abort = new AbortController();
    const entry: ActiveRun = { runId: run.id, runtime, abort, finished: undefined! };
    this.active.set(instanceId, entry);
    entry.finished = this.execute(entry, instance, template, input, previous?.sessionId ?? undefined);
    return { run, finished: entry.finished };
  }

  async cancelRun(instanceId: string): Promise<void> {
    const entry = this.active.get(instanceId);
    if (!entry) return;
    entry.abort.abort();
    entry.runtime.cancel();
    await entry.finished;
  }

  /** Stops every run; their sessions can be resumed later. */
  async shutdown(): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.cancelRun(id)));
    this.store.db.close();
  }

  private async execute(entry: ActiveRun, instance: AgentInstance, template: AgentTemplate, input: string, sessionId?: string): Promise<Run> {
    const { runId, runtime, abort } = entry;
    let result: Extract<RuntimeEvent, { type: 'done' }> | undefined;
    let error: string | null = null;
    const judged = new Set<string>();
    let server: Awaited<ReturnType<typeof startRunServer>> | undefined;
    try {
      const project = this.store.getProject(instance.projectId);
      server = await startRunServer({ runId, project, instance, gate: this.gate, workspaces: this.workspaces, signal: abort.signal, judged });
      if (!abort.signal.aborted) {
        const context = {
          worktree: instance.worktreePath,
          systemPrompt: this.systemPrompt(instance, template),
          model: template.model, mcpSocket: server.socketPath,
          stateDir: path.join(this.opts.dataDir, 'agents', instance.id),
          apiKey: this.opts.apiKey?.(template.provider),
        };
        const events = sessionId ? runtime.resume(sessionId, input, context) : runtime.run(input, context);
        for await (const event of events) {
          const stored = this.store.addRunEvent(runId, event);
          if (event.type === 'session') this.store.setRunSession(runId, event.sessionId);
          if (event.type === 'usage') this.store.addUsage(runId, event.usage);
          if (event.type === 'refused' && !judged.has(event.id)) {
            this.store.audit({
              instanceId: instance.id, runId, outcome: 'blocked',
              action: `${event.tool} ${JSON.stringify(event.input).slice(0, 500)}`, detail: 'Refused by the runtime.',
            });
          }
          if (event.type === 'done') result = event;
          this.emit('event', runId, stored);
        }
      }
    } catch (e) {
      error = (e as Error).message;
    }
    error ??= result?.error ?? (result ? null : 'The runtime stopped without a result.');
    const status = abort.signal.aborted ? 'cancelled' : result?.ok && !error ? 'succeeded' : 'failed';
    // Status first: from here the gate refuses anything still in flight.
    this.store.finishRun(runId, status, result?.output ?? null, status === 'succeeded' ? null : error);
    abort.abort();
    server?.close();
    this.active.delete(instance.id);
    this.setStatus(instance.id, 'idle');
    return this.store.getRun(runId);
  }

  private systemPrompt(instance: AgentInstance, template: AgentTemplate): string {
    const p = effectivePermissions(template.permissions, instance.overrides);
    const granted = CAPABILITIES.filter((c) => p.modes[c] === 'allow');
    return [
      template.systemPrompt,
      `You are "${instance.name}", an agent working in your own git worktree at ${instance.worktreePath} on branch ${instance.branch}. ` +
      'You can only write inside it.',
      `Permissions granted: ${granted.join(', ') || 'none'}.` +
      (p.commands.length ? ` Commands you may run: ${p.commands.join(' | ')}.` : '') +
      ' Anything else needs the user: just try it, and the user is asked. If something is blocked or denied, do not look for a way around it; ' +
      'continue without it or say what you need.',
    ].filter(Boolean).join('\n\n');
  }

  private setStatus(instanceId: string, status: AgentInstance['status']): void {
    this.store.setInstanceStatus(instanceId, status);
    this.emit('status', instanceId);
  }

  private syncStatus(r: ApprovalRequest): void {
    if (!this.active.has(r.instanceId)) return;
    const waiting = this.approvals.list().some((a) => a.instanceId === r.instanceId);
    this.setStatus(r.instanceId, waiting ? 'waiting-for-approval' : 'running');
  }
}
