import { z } from 'zod';
import type { Project } from '../shared/types';
import { git } from './workspace/git';

/** Branches that are always protected. Never stored, so they can never be removed. */
export function builtInBranches(project: Pick<Project, 'defaultBranch'>): string[] {
  return [...new Set(['main', 'master', project.defaultBranch].filter(Boolean))];
}

/** Why a name is not a plain branch name, or null when it is. */
export function branchNameProblem(name: string): string | null {
  if (!name) return 'A branch name cannot be empty.';
  if (name.startsWith('-')) return `"${name}": a branch name cannot start with "-".`;
  if (name.startsWith('/') || name.endsWith('/')) return `"${name}": a branch name cannot start or end with "/".`;
  if (name.startsWith('refs/')) return `"${name}": give the plain branch name, without "refs/".`;
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return `"${name}" is not a valid branch name.`;
  if (name.endsWith('.lock') || name.endsWith('.') || name === '@') return `"${name}" is not a valid branch name.`;
  if (/[\s\x00-\x1f\x7f~^:?*[\\]/.test(name)) return `"${name}": a branch name cannot contain spaces, control characters or any of ~ ^ : ? * [ \\.`;
  return null;
}

const names = z.array(z.string().max(200)).max(50);
const settingsSchema = z.strictObject({ protectedBranches: names, mergeTargets: names });

/** Checks and cleans the window's lists: trimmed, de-duplicated, plain names, no built-ins in either, no overlap between them. */
export function parseBranchSettings(project: Pick<Project, 'defaultBranch'>, input: unknown): { protectedBranches: string[]; mergeTargets: string[] } {
  const s = settingsSchema.parse(input);
  const clean = (list: string[]) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of list) {
      const n = raw.trim();
      const p = branchNameProblem(n);
      if (p) throw new Error(p);
      if (seen.has(n.toLowerCase())) continue; // same name, or differs only in case: keep the first spelling
      seen.add(n.toLowerCase());
      out.push(n);
    }
    return out;
  };
  const protectedBranches = clean(s.protectedBranches);
  const mergeTargets = clean(s.mergeTargets);
  const builtIn = builtInBranches(project).map((b) => b.toLowerCase());
  const protectedLower = protectedBranches.map((b) => b.toLowerCase());
  for (const n of protectedBranches) {
    if (builtIn.includes(n.toLowerCase())) throw new Error(`"${n}" is always protected; it does not need to be added.`);
  }
  for (const n of mergeTargets) {
    if (builtIn.includes(n.toLowerCase())) throw new Error(`"${n}" is a built-in protected branch and cannot be a pre-approved merge target.`);
    if (protectedLower.includes(n.toLowerCase())) throw new Error(`"${n}" is protected, so it cannot be a pre-approved merge target.`);
  }
  return { protectedBranches, mergeTargets };
}

/** Local branches the user can pick from: no agent branches, no built-in or already-protected ones. */
export async function pickableBranches(project: Project): Promise<string[]> {
  const out = await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], { cwd: project.repoPath });
  const skip = new Set([...builtInBranches(project), ...project.protectedBranches]);
  return out.split('\n').filter((b) => b && !b.startsWith('agents/') && !skip.has(b)).slice(0, 200);
}
