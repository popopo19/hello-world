import type { Approvals } from '../approvals';
import type { Store } from '../store';
import type { AccessMode, AgentInstance, AuditEntry, Capability, PermissionSet } from '../../shared/types';
import { access, commandAccess, effectivePermissions } from './capabilities';
import { Yolo } from './yolo';
import { checkPath, type PathCheck, projectFolder } from './paths';
import type { ReadGrants } from './read-grants';

export type Action =
  | { kind: 'file'; op: 'read' | 'write'; path: string; tool: string }
  | { kind: 'command'; command: string; network: boolean; reason: string }
  | { kind: 'capability'; capability: Capability; summary: string; reason: string };

export type Verdict = { ok: true } | { ok: false; message: string };

const blocked = (message: string): Verdict => ({ ok: false, message });
/** What only an agent in a project can do. */
export const NEEDS_A_PROJECT: Capability[] = [
  'merge', 'git_commit', 'read_default_branch', 'list_agents', 'ask_agent', 'assign_task', 'get_task_status', 'post_update', 'read_board', 'update_project_doc',
];

/**
 * The single place that decides whether an agent may do something.
 * Hard rules first (never grantable), then grants, then the user.
 */
export class PermissionGate {
  constructor(private store: Store, private approvals: Approvals, private grants: ReadGrants) {}

  async authorize(runId: string, action: Action, signal?: AbortSignal): Promise<Verdict> {
    const run = this.store.getRun(runId);
    const instance = this.store.getInstance(run.instanceId);
    const summary = describe(action);
    const log = (outcome: AuditEntry['outcome'], detail = '', autoAllowed = false) =>
      this.store.audit({ instanceId: instance.id, runId, action: summary, outcome, detail, ...(autoAllowed ? { autoAllowed } : {}) });

    const hardRule = () => action.kind === 'file' ? this.checkFile(instance, action) : null;
    const stop = (): Verdict | null => {
      if (signal?.aborted || this.store.getRun(runId).status !== 'running') return blocked('Blocked: this run has ended.');
      const rule = hardRule();
      if (rule && !rule.ok) return blocked(rule.message);
      const off = this.missing(runId, action).filter((m) => m.access === 'deny');
      return off.length ? blocked(`Blocked: the user has turned off ${off.map((m) => m.capability).join(', ')} for you.`) : null;
    };
    const refuse = (v: Verdict & { ok: false }) => { log('blocked', v.message); return v; };

    // A standalone agent has no project: nothing here can be granted, not by the user and not by YOLO.
    if (instance.folderKind && action.kind === 'capability' && NEEDS_A_PROJECT.includes(action.capability)) {
      return refuse({ ok: false, message: `Blocked: ${action.capability.replaceAll('_', ' ')} is not available to a standalone agent (it has no project, branches, board or other agents).` });
    }
    const early = stop();
    if (early && !early.ok) return refuse(early);

    const needs = this.missing(runId, action);
    const missing = needs.map((m) => m.capability);
    if (!missing.length) { log('allowed'); this.allowed(runId, action); return { ok: true }; }

    if (this.yolo.has(instance.projectId) && yoloCovers(needs)) {
      const late = stop(); // decided; check again that nothing was revoked meanwhile
      if (late && !late.ok) return refuse(late);
      log('allowed', `auto-allowed (YOLO): ${missing.join(', ')}`, true);
      this.allowed(runId, action, { autoAllowed: true });
      return { ok: true };
    }

    const ask = () => this.approvals.request({
      kind: 'permission', projectId: instance.projectId, instanceId: instance.id, runId, summary,
      reason: 'reason' in action ? action.reason : '',
      payload: { missing, action },
    }, signal);
    const stale = (d: Awaited<ReturnType<typeof ask>>) => d.approved && !!d.auto && !this.yolo.has(instance.projectId);
    let decision = await ask();
    // Released by YOLO, but YOLO was switched off before we got here: it is the user's call again.
    if (stale(decision)) decision = await ask();
    if (stale(decision)) return refuse({ ok: false, message: 'Blocked: waiting for the user to decide.' });
    if (!decision.approved) {
      log('denied', decision.message ?? '');
      return blocked(`Denied by the user: ${summary}.${decision.message ? ` ${decision.message}` : ''}`);
    }
    // The world may have changed while we waited (revoked, cancelled, path swapped for a symlink).
    const late = stop();
    if (late && !late.ok) return refuse(late);
    if (decision.auto) { // released by YOLO mode: leaves no grant behind
      log('allowed', `auto-allowed (YOLO): ${missing.join(', ')}`, true);
      this.allowed(runId, action, { autoAllowed: true });
      return { ok: true };
    }
    if (decision.scope === 'always') this.remember(instance.id, action, missing);
    if (decision.addCommand && action.kind === 'command') this.addCommand(instance.id, decision.addCommand);
    log('approved', `${decision.scope}: ${missing.join(', ')}${decision.addCommand ? `; added command: ${decision.addCommand}` : ''}`);
    this.allowed(runId, action);
    return { ok: true };
  }

  /** YOLO mode, owned by the app. Memory only. */
  readonly yolo = new Yolo();

  /** Turning YOLO on: waiting requests of the project that YOLO would have allowed are released. */
  releaseYolo(projectId: string): void {
    for (const r of this.approvals.list()) {
      if (r.kind !== 'permission' || !r.runId || r.projectId !== projectId) continue;
      try {
        const action = r.payload.action as Action;
        const run = this.store.getRun(r.runId);
        if (run.status !== 'running') continue;
        const instance = this.store.getInstance(run.instanceId);
        if (action.kind === 'file' && !this.checkFile(instance, action).ok) continue;
        const needs = this.missing(r.runId, action);
        if (needs.length && yoloCovers(needs)) this.approvals.resolve(r.id, { approved: true, scope: 'once', auto: true });
      } catch { /* leave it for the user */ }
    }
  }

  /** Told of every action that was allowed (never denied, blocked or still waiting). Cannot affect the verdict. */
  onAllowed?: (runId: string, action: Action, how?: { autoAllowed?: boolean }) => void;
  private allowed(runId: string, action: Action, how?: { autoAllowed?: boolean }): void {
    try { this.onAllowed?.(runId, action, how); } catch { /* the graph is a record, not a gate */ }
  }

  /** Read fresh every time, so a revoked grant takes effect in the middle of a run. */
  permissions(runId: string): PermissionSet {
    const run = this.store.getRun(runId);
    return effectivePermissions(
      this.store.getTemplate(run.templateId, run.templateVersion).permissions,
      this.store.getInstance(run.instanceId).overrides);
  }

  /** Call after grants change: pending requests that are now granted no longer need the user. */
  recheckPending(): void {
    for (const r of this.approvals.list()) {
      if (r.kind !== 'permission' || !r.runId) continue;
      if (!this.missing(r.runId, r.payload.action as Action).length) {
        this.approvals.resolve(r.id, { approved: true, scope: 'once' });
      }
    }
  }

  private checkFile(instance: AgentInstance, a: Extract<Action, { kind: 'file' }>): PathCheck {
    // A standalone agent has no project folder to read: only its own folder.
    const shared = instance.folderKind ? null : projectFolder(this.store.getProject(instance.projectId).repoPath, instance.worktreePath);
    // Read-only grants chosen by the user for this agent, checked fresh on every action.
    return checkPath(instance.worktreePath, a.path, a.op, shared, a.op === 'read' ? this.grants.active(instance.id) : []);
  }

  private missing(runId: string, action: Action): { capability: Capability; access: AccessMode }[] {
    const p = this.permissions(runId);
    const needs: { capability: Capability; access: AccessMode }[] = [];
    switch (action.kind) {
      case 'file': {
        const capability = action.op === 'read' ? 'read_files' : 'write_files';
        needs.push({ capability, access: access(p, capability) });
        const where = this.checkFile(this.store.getInstance(this.store.getRun(runId).instanceId), action);
        if (where.ok && where.shared) needs.push({ capability: 'read_project', access: access(p, 'read_project') });
        if (where.ok && where.extra) needs.push({ capability: 'read_extra', access: access(p, 'read_extra') });
        break;
      }
      case 'command':
        needs.push({ capability: 'run_commands', access: commandAccess(p, action.command) });
        if (action.network) needs.push({ capability: 'network', access: access(p, 'network') });
        break;
      case 'capability':
        needs.push({ capability: action.capability, access: access(p, action.capability) });
    }
    return needs.filter((n) => n.access !== 'allow');
  }

  private addCommand(instanceId: string, command: string): void {
    const { overrides } = this.store.getInstance(instanceId);
    if (!overrides.commands.includes(command)) this.store.setOverrides(instanceId, { ...overrides, commands: [...overrides.commands, command] });
    this.recheckPending();
  }

  private remember(instanceId: string, action: Action, missing: Capability[]): void {
    const { overrides } = this.store.getInstance(instanceId);
    for (const capability of missing) {
      // "Always" on one command allows that exact command, not every command.
      if (capability === 'run_commands' && action.kind === 'command') {
        // One ending in " *" would be saved as a wildcard, which is more than was approved.
        if (!action.command.trim().endsWith(' *')) overrides.commands.push(action.command.trim());
      } else overrides.modes[capability] = 'allow';
    }
    this.store.setOverrides(instanceId, overrides);
    this.recheckPending();
  }
}

/** YOLO allows what would only have asked. Never what is turned off, never network, and never extra read access. */
function yoloCovers(needs: { capability: Capability; access: AccessMode }[]): boolean {
  return needs.every((n) => n.access === 'ask' && n.capability !== 'network' && n.capability !== 'read_extra');
}

function describe(a: Action): string {
  switch (a.kind) {
    case 'file': return `${a.tool} ${a.path}`;
    case 'command': return `run${a.network ? ' with network' : ''}: ${a.command}`;
    case 'capability': return a.summary;
  }
}
