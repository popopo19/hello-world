import fs from 'node:fs';
import path from 'node:path';
import type { Store } from '../store';
import { MAX_READ_PATHS, type ReadGrant } from '../../shared/types';
import { checkReadGrant, realLocation, type ReadRoot } from './paths';

const inside = (root: string, p: string) => {
  const rel = path.relative(root, p);
  return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel);
};

/**
 * Extra read access: the read-only folders and files the user chose for ONE agent. Only the user adds or removes them (from the
 * window, through the picker in the main process). Agents have no tool to see, add or widen them. Every use checks again.
 */
export class ReadGrants {
  constructor(private store: Store, private dataDir: string) {}

  /** Folders that belong to agents, none of which may be granted (this agent's own is redundant). */
  private others(instanceId: string): { path: string; owner: string }[] {
    return [...this.store.listInstances(), ...this.store.listStandalone()]
      .map((i) => ({ path: i.worktreePath, owner: i.id === instanceId ? 'this agent' : `the agent ${i.name}` }));
  }

  private check(instanceId: string, target: string) {
    return checkReadGrant(target, { dataDir: this.dataDir, others: this.others(instanceId) });
  }

  /** For the window: everything granted, including what is missing or no longer allowed. */
  list(instanceId: string): ReadGrant[] {
    return this.store.listReadPaths(instanceId).map((g) => {
      const missing = !fs.existsSync(g.path);
      const c = missing ? null : this.check(instanceId, g.path);
      return {
        path: g.path, kind: g.kind, addedAt: g.addedAt, missing, refused: c && !c.ok ? c.reason : null,
        gitRepo: g.kind === 'folder' && !missing && fs.lstatSync(path.join(g.path, '.git'), { throwIfNoEntry: false }) !== undefined,
      };
    });
  }

  /** What may be read right now, as real locations: checked fresh, so a removal or a swapped link takes effect at once. */
  active(instanceId: string): ReadRoot[] {
    const roots: ReadRoot[] = [];
    for (const g of this.store.listReadPaths(instanceId)) {
      const c = this.check(instanceId, g.path);
      if (c.ok) roots.push({ path: c.path, kind: c.kind });
    }
    return roots;
  }

  /** `picked` is what the native picker returned. Throws, saying why, if it is refused. */
  add(instanceId: string, picked: string): ReadGrant {
    this.store.getInstance(instanceId); // must exist
    const existing = this.store.listReadPaths(instanceId);
    if (existing.length >= MAX_READ_PATHS) throw new Error(`An agent can have at most ${MAX_READ_PATHS} extra paths. Remove one first.`);
    const c = this.check(instanceId, picked);
    if (!c.ok) throw new Error(c.reason);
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
