import path from 'node:path';
import type { Approvals } from '../approvals';
import type { Store } from '../store';
import type { AccessMode, AgentInstance, AuditEntry, Capability, PermissionSet } from '../../shared/types';
import { access, commandAccess, effectivePermissions } from './capabilities';
import { programsToAllow } from './commands';
import { Yolo } from './yolo';
import { checkPath, type PathCheck, projectFolder } from './paths';
import type { ReadGrants } from './read-grants';

export type Action =
  | { kind: 'file'; op: 'read' | 'write'; path: string; tool: string }
  | { kind: 'command'; command: string; network: boolean; reason: string }
  /** preApproved: the user's own allow-list covers it, so "ask" passes without a prompt. "Never" still blocks. */
  /** across: a call between a standalone agent and a project agent. It asks the user every time, whatever is allowed, YOLO or not. */
  | { kind: 'capability'; capability: Capability; summary: string; reason: string; preApproved?: boolean; /** merge_branch with a target: the branch merged into */ target?: string;
    /** The whole text where the summary shows only part of it: an approval agent is given this too. */ full?: string;
    across?: { standaloneId: string; projectId: string; caller: string; callee: string } }
  /** Asking to use a folder or file outside the sandbox. Approved once, it is remembered. */
  | { kind: 'access'; path: string; write: boolean; reason: string };

export type Verdict = { ok: true } | { ok: false; message: string };

const blocked = (message: string): Verdict => ({ ok: false, message });
/** What only an agent in a project can do. */
export const NEEDS_A_PROJECT: Capability[] = [
  'merge', 'git_commit', 'read_default_branch', 'list_agents', 'ask_agent', 'assign_task', 'get_task_status', 'update_project_doc', 'read_todos',
  'read_project_files', 'write_project_files', 'edit_todos',
];

/** Of those, what a standalone agent can do once it is connected to a project. */
export const LINKABLE: Capability[] = ['list_agents', 'ask_agent', 'assign_task', 'get_task_status'];

/**
 * The single place that decides whether an agent may do something.
 * Hard rules first (never grantable), then grants, then the user.
 */
export class PermissionGate {
  constructor(private store: Store, private approvals: Approvals, private grants: ReadGrants) {}

  async authorize(runId: string, action: Action, signal?: AbortSignal): Promise<Verdict> {
    const run = this.store.getRun(runId);
    const instance = this.store.getInstance(run.instanceId);
    let refusal: string | null = null;
    if (action.kind === 'access') {
      // From here on it is about the real location, which is what the user is shown.
      const v = this.grants.vet(instance.id, action.path.startsWith('~') ? action.path : path.resolve(instance.worktreePath, action.path), action.write);
      if (v.ok) action = { ...action, path: v.path }; else refusal = v.reason;
    }
    // Reading in another agent's worktree: the prompt and the audit log name whose it is.
    const peer = action.kind === 'file' ? this.peerOf(instance, action, runId) : undefined;
    const summary = action.kind === 'file' && peer ? `${action.tool} ${action.path} (in ${peer}'s worktree, read-only)` : describe(action);
    const log = (outcome: AuditEntry['outcome'], detail = '', autoAllowed = false) =>
      this.store.audit({ instanceId: instance.id, runId, action: summary, outcome, detail, ...(autoAllowed ? { autoAllowed } : {}) });

    const hardRule = (): { ok: true } | { ok: false; message: string } | null => {
      if (action.kind === 'file') {
        const c = this.checkFile(instance, action, runId);
        if (c.ok || !/outside your worktree|read-only for you/.test(c.message) || access(this.permissions(runId), 'read_extra') === 'deny') return c;
        return { ok: false, message: `${c.message} If you need it, ask the user with request_access.` };
      }
      if (action.kind !== 'access') return null;
      if (refusal) return { ok: false, message: `Blocked: ${refusal}` };
      const v = this.grants.vet(instance.id, action.path, action.write); // again: a link may have been swapped in
      return v.ok && v.path !== action.path ? { ok: false, message: 'Blocked: that path changed while you waited.' } : v.ok ? v : { ok: false, message: `Blocked: ${v.reason}` };
    };
    const stop = (): Verdict | null => {
      if (signal?.aborted || this.store.getRun(runId).status !== 'running') return blocked('Blocked: this run has ended.');
      const rule = hardRule();
      if (rule && !rule.ok) return blocked(rule.message);
      const off = this.missing(runId, action).filter((m) => m.access === 'deny');
      return off.length ? blocked(`Blocked: the user has turned off ${off.map((m) => m.capability).join(', ')} for you.`) : null;
    };
    const refuse = (v: Verdict & { ok: false }) => { log('blocked', v.message); return v; };

    // A standalone agent has no project: nothing here can be granted, not by the user and not by YOLO.
    // Except talking to agents, once the user has connected it to a project.
    const linked = action.kind === 'capability' && LINKABLE.includes(action.capability) && this.store.linksOf(instance.id).length > 0;
    if (instance.folderKind && action.kind === 'capability' && NEEDS_A_PROJECT.includes(action.capability) && !linked) {
      return refuse({ ok: false, message: `Blocked: ${action.capability.replaceAll('_', ' ')} is not available to a standalone agent (it has no project, branches or other agents).` });
    }
    const early = stop();
    if (early && !early.ok) return refuse(early);

    const needs = this.missing(runId, action);
    const missing = needs.map((m) => m.capability);
    if (!missing.length) { log('allowed'); return { ok: true }; }

    if (action.kind === 'capability' && action.preApproved && needs.every((n) => n.access === 'ask')) {
      log('allowed', `pre-approved by the project's merge allow-list: ${missing.join(', ')}`); // no grant is saved
      return { ok: true };
    }

    const across = action.kind === 'capability' ? action.across : undefined;
    if (!across && this.yolo.has(instance.projectId) && yoloCovers(needs)) {
      const late = stop(); // decided; check again that nothing was revoked meanwhile
      if (late && !late.ok) return refuse(late);
      log('allowed', `auto-allowed (YOLO): ${missing.join(', ')}`, true);
      return { ok: true };
    }

    const target: Action = action;
    const ask = () => this.approvals.request({
      kind: 'permission', projectId: instance.projectId, instanceId: instance.id, runId, summary,
      reason: 'reason' in action ? action.reason : '',
      payload: {
        missing, action: target,
        ...(across ? { caller: across.caller, callee: across.callee, onceOnly: true } : {}),
        ...(target.kind === 'command' ? { programs: programsToAllow(this.permissions(runId).commands, target.command) } : {}),
      },
    }, signal);
    const stale = (d: Awaited<ReturnType<typeof ask>>) => d.approved && !!d.auto && !this.yolo.has(instance.projectId);
    let decision = await ask();
    // Released by YOLO, but YOLO was switched off before we got here: it is the user's call again.
    if (stale(decision)) decision = await ask();
    if (stale(decision)) return refuse({ ok: false, message: 'Blocked: waiting for the user to decide.' });
    const by = decision.by;
    if (!decision.approved) {
      if (by) {
        log('denied', `denied by agent ${by.name}: ${by.reason}`);
        return blocked(`Denied by the agent ${by.name} (not the user): ${summary}. ${by.reason}`);
      }
      log('denied', decision.message ?? '');
      return blocked(`Denied by the user: ${summary}.${decision.message ? ` ${decision.message}` : ''}`);
    }
    // The world may have changed while we waited (revoked, cancelled, path swapped for a symlink).
    const late = stop();
    if (late && !late.ok) return refuse(late);
    if (by) { // an agent's approval is for this one action: no grant and no command is saved, whatever its scope says
      log('approved', `approved by agent ${by.name}: ${by.reason}`);
      return { ok: true };
    }
    if (decision.auto) { // released by YOLO mode: leaves no grant behind
      log('allowed', `auto-allowed (YOLO): ${missing.join(', ')}`, true);
      return { ok: true };
    }
    if (action.kind === 'access') {
      const v = this.grants.vet(instance.id, action.path, action.write);
      if (!v.ok) return refuse({ ok: false, message: `Blocked: ${v.reason}` });
      this.grants.approve(instance.id, v, action.write);
      log('approved', `remembered: ${action.write ? 'read and write' : 'read-only'} ${v.kind}`);
      this.recheckPending();
      return { ok: true };
    }
    if (decision.scope === 'always' && !across) this.remember(instance.id, runId, action, missing);
    if (decision.addCommand && action.kind === 'command') this.addCommand(instance.id, decision.addCommand);
    log('approved', `${decision.scope}: ${missing.join(', ')}${decision.addCommand ? `; added command: ${decision.addCommand}` : ''}`);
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
        if (action.kind === 'file' && !this.checkFile(instance, action, r.runId).ok) continue;
        const needs = this.missing(r.runId, action);
        if (needs.length && yoloCovers(needs) && !(action.kind === 'capability' && action.across)) this.approvals.resolve(r.id, { approved: true, scope: 'once', auto: true });
      } catch { /* leave it for the user */ }
    }
  }


  /** Read fresh every time, so a revoked grant takes effect in the middle of a run. */
  permissions(runId: string): PermissionSet {
    // The agent's own saved permissions as they are now (not the version the run started with), so a grant or a change
    // made in the Identity tab applies at once, even in the middle of a run.
    const instance = this.store.getInstance(this.store.getRun(runId).instanceId);
    return effectivePermissions(instance.templatePermissions, instance.overrides);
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

  private checkFile(instance: AgentInstance, a: Extract<Action, { kind: 'file' }>, runId: string): PathCheck {
    // A standalone agent has no project folder to read: only its own folder.
    const shared = instance.folderKind ? null : projectFolder(this.store.repoFor(instance).repoPath, instance.worktreePath);
    // Read-only grants chosen by the user for this agent, checked fresh on every action.
    // Other agents' worktrees in reach (read-only). Offered to the path check only when the permission is not Never.
    const peers = access(this.permissions(runId), 'read_worktrees') === 'deny' ? [] : this.grants.peers(instance.id);
    const c = checkPath(instance.worktreePath, a.path, a.op, shared, this.grants.active(instance.id, runId), peers);
    // Claude Code's own tools open files where the app cannot check what was actually opened, so other worktrees are not
    // mounted for them: only the app's read_file and list_files reach there.
    if (c.ok && c.peer && (a.tool === 'Read' || a.tool === 'Grep' || a.tool === 'Glob')) {
      return { ok: false, message: `Blocked: ${a.tool} cannot open other agents' worktrees. Use the read_file tool to read a file (or see an image) there, and list_files to find files.` };
    }
    return c;
  }

  private peerOf(instance: AgentInstance, a: Extract<Action, { kind: 'file' }>, runId: string): string | undefined {
    try { const c = this.checkFile(instance, a, runId); return c.ok ? c.peer : undefined; } catch { return undefined; }
  }

  private missing(runId: string, action: Action): { capability: Capability; access: AccessMode }[] {
    const p = this.permissions(runId);
    const needs: { capability: Capability; access: AccessMode }[] = [];
    switch (action.kind) {
      case 'file': {
        const capability = action.op === 'read' ? 'read_files' : 'write_files';
        const instanceId = this.store.getRun(runId).instanceId;
        const where = this.checkFile(this.store.getInstance(instanceId), action, runId);
        // Files the user attached to this very message are theirs to give: no Extra read access needed (this run only).
        const lent = where.ok && !!where.extra && action.op === 'read' && this.grants.isLent(instanceId, runId, where.path);
        // Approved when the agent asked: not asked again, though "Never" still blocks.
        const settled = (c: Capability): AccessMode => (where.ok && where.approved && access(p, c) === 'ask' ? 'allow' : access(p, c));
        needs.push({ capability, access: settled(capability) });
        if (where.ok && where.shared) needs.push({ capability: 'read_project', access: access(p, 'read_project') });
        if (where.ok && where.peer) needs.push({ capability: 'read_worktrees', access: access(p, 'read_worktrees') });
        if (where.ok && where.extra && !lent) needs.push({ capability: 'read_extra', access: settled('read_extra') });
        break;
      }
      case 'access': {
        const { instanceId } = this.store.getRun(runId);
        const off = (['read_extra', 'read_files', ...(action.write ? ['write_files' as const] : [])] as const).filter((c) => access(p, c) === 'deny');
        if (off.length) needs.push(...off.map((capability) => ({ capability, access: 'deny' as const })));
        // Always the user's call the first time, even where Extra read access is Allow: nobody has seen this path yet.
        else if (!this.grants.approved(instanceId, action.path, action.write)) needs.push({ capability: 'read_extra', access: 'ask' });
        break;
      }
      case 'command':
        needs.push({ capability: 'run_commands', access: commandAccess(p, action.command) });
        if (action.network) needs.push({ capability: 'network', access: access(p, 'network') });
        break;
      case 'capability': {
        const mode = access(p, action.capability);
        // Never "allow" across a connection, so no grant and no recheck can answer for the user.
        needs.push({ capability: action.capability, access: action.across && mode === 'allow' ? 'ask' : mode });
      }
    }
    return needs.filter((n) => n.access !== 'allow');
  }

  private addCommand(instanceId: string, command: string): void {
    this.store.updateOwnPermissions(instanceId, (p) => { if (!p.commands.includes(command)) p.commands.push(command); });
    this.recheckPending();
  }

  private remember(instanceId: string, runId: string, action: Action, missing: Capability[]): void {
    const current = this.permissions(runId).commands;
    this.store.updateOwnPermissions(instanceId, (p) => {
      for (const capability of missing) {
        // "Always" on a command allows the programs it runs, however they are used. Never the network along with them.
        if (capability === 'network' && missing.includes('run_commands')) continue;
        if (capability === 'run_commands' && action.kind === 'command') {
          // One ending in " *" would be saved as a wildcard, which is more than was approved.
          const programs = programsToAllow(current, action.command);
          if (programs) p.commands.push(...programs.map((x) => `${x} *`).filter((e) => !p.commands.includes(e)));
          else if (!action.command.trim().endsWith(' *')) p.commands.push(action.command.trim());
        } else p.modes[capability] = 'allow';
      }
    });
    this.recheckPending();
  }
}

/** YOLO allows what would only have asked. Never what is turned off, never network, and never extra read access. */
function yoloCovers(needs: { capability: Capability; access: AccessMode }[]): boolean {
  return needs.every((n) => n.access === 'ask' && n.capability !== 'network' && n.capability !== 'read_extra' && n.capability !== 'read_worktrees');
}

function describe(a: Action): string {
  switch (a.kind) {
    case 'file': return `${a.tool} ${a.path}`;
    case 'command': return `run${a.network ? ' with network' : ''}: ${a.command}`;
    case 'capability': return a.summary;
    case 'access': return `${a.write ? 'read and write' : 'read'} ${a.path}`;
  }
}
