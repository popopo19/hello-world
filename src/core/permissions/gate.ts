import type { Approvals } from '../approvals';
import type { Store } from '../store';
import type { AccessMode, AgentInstance, AuditEntry, Capability, PermissionSet } from '../../shared/types';
import { access, commandAccess, effectivePermissions } from './capabilities';
import { checkPath, type PathCheck, projectFolder } from './paths';

export type Action =
  | { kind: 'file'; op: 'read' | 'write'; path: string; tool: string }
  | { kind: 'command'; command: string; network: boolean; reason: string }
  | { kind: 'capability'; capability: Capability; summary: string; reason: string };

export type Verdict = { ok: true } | { ok: false; message: string };

const blocked = (message: string): Verdict => ({ ok: false, message });

/**
 * The single place that decides whether an agent may do something.
 * Hard rules first (never grantable), then grants, then the user.
 */
export class PermissionGate {
  constructor(private store: Store, private approvals: Approvals) {}

  async authorize(runId: string, action: Action, signal?: AbortSignal): Promise<Verdict> {
    const run = this.store.getRun(runId);
    const instance = this.store.getInstance(run.instanceId);
    const summary = describe(action);
    const log = (outcome: AuditEntry['outcome'], detail = '') =>
      this.store.audit({ instanceId: instance.id, runId, action: summary, outcome, detail });

    const hardRule = () => action.kind === 'file' ? this.checkFile(instance, action) : null;
    const stop = (): Verdict | null => {
      if (signal?.aborted || this.store.getRun(runId).status !== 'running') return blocked('Blocked: this run has ended.');
      const rule = hardRule();
      if (rule && !rule.ok) return blocked(rule.message);
      const off = this.missing(runId, action).filter((m) => m.access === 'deny');
      return off.length ? blocked(`Blocked: the user has turned off ${off.map((m) => m.capability).join(', ')} for you.`) : null;
    };
    const refuse = (v: Verdict & { ok: false }) => { log('blocked', v.message); return v; };

    const early = stop();
    if (early && !early.ok) return refuse(early);

    const missing = this.missing(runId, action).map((m) => m.capability);
    if (!missing.length) { log('allowed'); this.allowed(runId, action); return { ok: true }; }

    const decision = await this.approvals.request({
      kind: 'permission', projectId: instance.projectId, instanceId: instance.id, runId, summary,
      reason: 'reason' in action ? action.reason : '',
      payload: { missing, action },
    }, signal);
    if (!decision.approved) {
      log('denied', decision.message ?? '');
      return blocked(`Denied by the user: ${summary}.${decision.message ? ` ${decision.message}` : ''}`);
    }
    // The world may have changed while we waited (revoked, cancelled, path swapped for a symlink).
    const late = stop();
    if (late && !late.ok) return refuse(late);
    if (decision.scope === 'always') this.remember(instance.id, action, missing);
    if (decision.addCommand && action.kind === 'command') this.addCommand(instance.id, decision.addCommand);
    log('approved', `${decision.scope}: ${missing.join(', ')}${decision.addCommand ? `; added command: ${decision.addCommand}` : ''}`);
    this.allowed(runId, action);
    return { ok: true };
  }

  /** Told of every action that was allowed (never denied, blocked or still waiting). Cannot affect the verdict. */
  onAllowed?: (runId: string, action: Action) => void;
  private allowed(runId: string, action: Action): void {
    try { this.onAllowed?.(runId, action); } catch { /* the graph is a record, not a gate */ }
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
    return checkPath(instance.worktreePath, a.path, a.op, projectFolder(this.store.getProject(instance.projectId).repoPath, instance.worktreePath));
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

function describe(a: Action): string {
  switch (a.kind) {
    case 'file': return `${a.tool} ${a.path}`;
    case 'command': return `run${a.network ? ' with network' : ''}: ${a.command}`;
    case 'capability': return a.summary;
  }
}
