import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Store } from '../store';
import { MAX_READ_PATHS, type PermissionSet, type ReadGrant } from '../../shared/types';
import { access } from './capabilities';
import { scanGrant } from '../sandbox/bwrap';
import { checkReadGrant, type PeerRoot, realLocation, type ReadRoot, writeRefusal } from './paths';

const inside = (root: string, p: string) => {
  const rel = path.relative(root, p);
  return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
};

/**
 * Extra access: the folders and files ONE agent may use outside its sandbox. The user picks them (read-only), or the agent asks for
 * one with request_access and the user approves it, once. Nothing is added without the user. Every use checks again.
 */
export class ReadGrants {
  /** `scanLimit`: how many entries a granted folder may hold before it is "too large to check" (for tests; the default is for real use). */
  constructor(private store: Store, private dataDir: string, private scanLimit?: number) {}

  /** A folder too big to check for secrets cannot be mounted, so it is not usable anywhere. Cached (see scanGrant). */
  private tooLarge(g: { path: string; kind: 'folder' | 'file' }): boolean {
    return g.kind === 'folder' && !scanGrant(g.path, { limit: this.scanLimit }).complete;
  }

  /** Set by calls: an agent's name, as "Team/Name" when it is shared. */
  private ownerLabel?: (instanceId: string) => string;
  setOwnerLabel(fn: (instanceId: string) => string): void { this.ownerLabel = fn; }

  /** Folders that belong to agents, none of which may be granted (this agent's own is redundant). */
  private others(instanceId: string): { path: string; owner: string }[] {
    return [...this.store.listInstances(), ...this.store.listStandalone()]
      .map((i) => ({ path: i.worktreePath, owner: i.id === instanceId ? 'this agent' : `the agent ${this.ownerLabel?.(i.id) ?? i.name}` }));
  }

  private check(instanceId: string, target: string) {
    return checkReadGrant(target, { dataDir: this.dataDir, others: this.others(instanceId) });
  }

  /** For the window: everything granted, including what is missing or no longer allowed. */
  list(instanceId: string): ReadGrant[] {
    return this.store.listReadPaths(instanceId).map((g) => {
      const missing = !fs.existsSync(g.path);
      const c = missing ? null : this.check(instanceId, g.path);
      const refused = c && !c.ok ? c.reason : null;
      return {
        path: g.path, kind: g.kind, addedAt: g.addedAt, ...(g.approved ? { approved: true } : {}), ...(g.write ? { write: true } : {}), missing, refused, tooLarge: !missing && !refused && this.tooLarge(g),
        gitRepo: g.kind === 'folder' && !missing && fs.lstatSync(path.join(g.path, '.git'), { throwIfNoEntry: false }) !== undefined,
      };
    });
  }

  /** Folders of files the user attached to one message (private copies made by the app), by run id. Never stored: gone with the run. */
  private lent = new Map<string, { instanceId: string; path: string }>();
  lend(runId: string, instanceId: string, folder: string): void { this.lent.set(runId, { instanceId, path: folder }); }
  unlend(runId: string): void { this.lent.delete(runId); }
  /** Only for the run the files were attached to: another run of the same agent does not get them. */
  private lentRoots(instanceId: string, runId?: string): ReadRoot[] {
    const l = runId ? this.lent.get(runId) : undefined;
    return l && l.instanceId === instanceId ? [{ path: l.path, kind: 'folder' as const, approved: true }] : [];
  }
  /** Is this real path inside what was attached to this run? */
  isLent(instanceId: string, runId: string, real: string): boolean {
    return this.lentRoots(instanceId, runId).some((r) => inside(r.path, real));
  }

  /** What may be read right now, as real locations: checked fresh, so a removal or a swapped link takes effect at once. */
  active(instanceId: string, runId?: string): ReadRoot[] {
    const roots: ReadRoot[] = this.lentRoots(instanceId, runId);
    for (const g of this.store.listReadPaths(instanceId)) {
      const c = this.check(instanceId, g.path);
      if (c.ok && !this.tooLarge(c)) {
        roots.push({ path: c.path, kind: c.kind, ...(g.approved ? { approved: true } : {}), ...(g.write && !writeRefusal(c.path) ? { write: true } : {}) });
      }
    }
    return roots;
  }

  /** Set by the orchestrator: the agents `instance` can reach, with their worktrees (calls.reachable, the same reach as read_agent_work). */
  private reachOf?: (instanceId: string) => { path: string; owner: string }[];
  setPeerSource(fn: (instanceId: string) => { path: string; owner: string }[]): void { this.reachOf = fn; }

  /**
   * The worktrees of OTHER agents in reach, as real locations, checked now. Taken from the app's records, never from the agent.
   * Each must be a real folder inside the app's worktrees folder (a worktree swapped for a link elsewhere is dropped) and not the agent's own.
   * Does not look at the permission: the gate does.
   */
  peers(instanceId: string): PeerRoot[] {
    if (!this.reachOf) return [];
    const base = realLocation(path.join(this.dataDir, 'worktrees'));
    const own = realLocation(this.store.getInstance(instanceId).worktreePath);
    if (!base) return [];
    const out: PeerRoot[] = [];
    for (const c of this.reachOf(instanceId)) {
      const real = realLocation(c.path);
      if (!real || real === own || !inside(base, real) || real === base) continue;
      try { if (!fs.statSync(real).isDirectory()) continue; } catch { continue; }
      out.push({ path: real, owner: c.owner });
    }
    return out;
  }

  /**
   * Would a search rooted at `real` (a real location) read other agents' worktrees: rooted inside one, or above the folder that
   * holds them all. Not limited to current peers, because a running sandbox keeps what was mounted at its start.
   */
  walksWorktrees(instanceId: string, real: string): boolean {
    const base = realLocation(path.join(this.dataDir, 'worktrees'));
    const own = realLocation(this.store.getInstance(instanceId).worktreePath);
    if (!base || (own && inside(own, real))) return false;
    return inside(base, real) || inside(real, base);
  }

  /** What a sandbox may mount for Claude Code at run start: peers' worktrees, read-only, only when the permission is Allow (Ask must prompt on use). */
  peerMounts(instanceId: string, p: PermissionSet): ReadRoot[] {
    return access(p, 'read_worktrees') === 'allow' ? this.peers(instanceId).map((r) => ({ path: r.path, kind: 'folder' as const })) : [];
  }

  /** What a sandbox may mount. `asked` = leave out what still asks on each read (a command cannot be asked about file by file). */
  mounts(instanceId: string, p: PermissionSet, asked = false, runId?: string): ReadRoot[] {
    const mode = access(p, 'read_extra');
    // What the user attached to this message is theirs to give, even when extra read access is off.
    if (mode === 'deny') return this.lentRoots(instanceId, runId);
    const write = access(p, 'write_files') !== 'deny';
    return this.active(instanceId, runId).filter((r) => !asked || mode === 'allow' || r.approved)
      .map((r) => ({ path: r.path, kind: r.kind, ...(r.write && write ? { write: true } : {}) }));
  }

  /** May the agent even ask for this? The real location, or why not. */
  vet(instanceId: string, requested: string, write: boolean): { ok: true; path: string; kind: 'folder' | 'file' } | { ok: false; reason: string } {
    const at = requested === '~' || requested.startsWith('~/') ? path.join(os.homedir(), requested.slice(1)) : requested;
    if (path.isAbsolute(at) && !at.includes('\0') && !fs.existsSync(at)) return { ok: false, reason: `${at} does not exist. To create it, ask for write access to its folder.` };
    const c = this.check(instanceId, at);
    if (!c.ok) return c;
    const no = this.projectRefusal(instanceId, c) ?? (write ? writeRefusal(c.path) : null);
    if (no) return { ok: false, reason: no };
    if (this.tooLarge(c)) return { ok: false, reason: `Refused: ${c.path} has too many files to check for secrets. Ask for a smaller folder.` };
    const existing = this.store.listReadPaths(instanceId);
    if (existing.length >= MAX_READ_PATHS && !existing.some((g) => g.path === c.path)) {
      return { ok: false, reason: `You already have ${MAX_READ_PATHS} extra paths, which is the most allowed. The user can remove one.` };
    }
    return c;
  }

  /** Has the user already approved this, so there is nothing to ask? `real` is from vet. */
  approved(instanceId: string, real: string, write: boolean): boolean {
    return this.active(instanceId).some((g) => g.approved && (!write || g.write) && (g.kind === 'folder' ? inside(g.path, real) : g.path === real));
  }

  /** The user said yes. */
  approve(instanceId: string, v: { path: string; kind: 'folder' | 'file' }, write: boolean): void {
    if (!this.approved(instanceId, v.path, write)) this.store.approveReadPath(instanceId, v.path, v.kind, write);
  }

  /** Not the agent's project: that is read through read_project, which can be Never. A grant must not get round it. */
  private projectRefusal(instanceId: string, c: { path: string; kind: 'folder' | 'file' }): string | null {
    const instance = this.store.getInstance(instanceId);
    if (instance.folderKind) return null;
    const repo = realLocation(this.store.repoFor(instance).repoPath);
    return repo && (inside(repo, c.path) || (c.kind === 'folder' && inside(c.path, repo)))
      ? `${c.path} is, is inside or contains this agent's project folder (${repo}). The project folder has its own permission, "Read your project folder", so it cannot be added here.` : null;
  }

  /** `picked` is what the native picker returned. Throws, saying why, if it is refused. */
  add(instanceId: string, picked: string): ReadGrant {
    this.store.getInstance(instanceId); // must exist
    const existing = this.store.listReadPaths(instanceId);
    if (existing.length >= MAX_READ_PATHS) throw new Error(`An agent can have at most ${MAX_READ_PATHS} extra paths. Remove one first.`);
    const c = this.check(instanceId, picked);
    if (!c.ok) throw new Error(c.reason);
    const no = this.projectRefusal(instanceId, c);
    if (no) throw new Error(no);
    for (const g of existing) {
      const there = realLocation(g.path) ?? g.path;
      if (there === c.path) throw new Error(`${c.path} is already granted.`);
      if (g.kind === 'folder' && inside(there, c.path)) throw new Error(`${c.path} is inside ${there}: a parent is already granted.`);
      if (c.kind === 'folder' && inside(c.path, there)) throw new Error(`${c.path} contains ${there}, which is already granted. Remove that one first.`);
    }
    this.store.addReadPath(instanceId, c.path, c.kind);
    return this.list(instanceId).find((g) => g.path === c.path)!;
  }

  remove(instanceId: string, target: string): void {
    if (!this.store.removeReadPath(instanceId, target)) throw new Error('That path is not in this agent\'s list.');
  }
}
