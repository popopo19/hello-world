import { describe, expect, it } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { setup, sh } from './helpers';

const handlers = (s: Awaited<ReturnType<typeof setup>>) =>
  createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;

describe('project branch settings', () => {
  it('defaults to empty lists, including for rows made before the columns existed', async () => {
    const s = await setup();
    expect(s.project.protectedBranches).toEqual([]);
    expect(s.project.mergeTargets).toEqual([]);
    s.app.store.db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('old','Old','old','/x','main',1)`).run();
    expect(s.app.store.getProject('old')).toMatchObject({ protectedBranches: [], mergeTargets: [] });
  });

  it('round-trips, trims and de-duplicates, and audits the names', async () => {
    const s = await setup();
    sh(s.repo, 'branch', 'release');
    sh(s.repo, 'branch', 'staging');
    const h = handlers(s);
    const before = await h.projectBranchSettings(s.project.id);
    expect(before.builtIn).toEqual(['main', 'master']);
    expect(before.branches.sort()).toEqual(['release', 'staging']);
    await h.setProjectBranchSettings(s.project.id, { protectedBranches: [' release ', 'release'], mergeTargets: ['staging'] });
    const after = await h.projectBranchSettings(s.project.id);
    expect(after).toMatchObject({ protectedBranches: ['release'], mergeTargets: ['staging'], branches: ['staging'] });
    expect(s.app.store.getProject(s.project.id)).toMatchObject({ protectedBranches: ['release'], mergeTargets: ['staging'] });
    const log = s.app.store.db.prepare(`SELECT detail FROM audit_log WHERE action = 'branch settings changed'`).all() as { detail: string }[];
    expect(log[0]!.detail).toMatch(/release.*staging/);
  });

  it('compares names case-insensitively but keeps the stored spelling', async () => {
    const s = await setup();
    const h = handlers(s);
    const set = (protectedBranches: string[], mergeTargets: string[] = []) => h.setProjectBranchSettings(s.project.id, { protectedBranches, mergeTargets });
    for (const n of ['Main', 'MASTER', s.project.defaultBranch.toUpperCase()]) {
      await expect(set([n])).rejects.toThrow(/always protected/);
      await expect(set([], [n])).rejects.toThrow(/built-in protected/);
    }
    await expect(set(['Release'], ['release'])).rejects.toThrow(/is protected/);
    await set(['Release', 'release', 'RELEASE'], ['Staging', 'staging']);
    expect(s.app.store.getProject(s.project.id)).toMatchObject({ protectedBranches: ['Release'], mergeTargets: ['Staging'] });
  });

  it('rejects bad names, unknown keys, big lists and bad shapes', async () => {
    const s = await setup();
    const h = handlers(s);
    const set = (protectedBranches: unknown, mergeTargets: unknown = [], extra = {}) => h.setProjectBranchSettings(s.project.id, { protectedBranches, mergeTargets, ...extra });
    for (const bad of ['', '  ', '-x', 'a..b', 'a b', 'a\tb', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a@{b', 'x.lock', '/a', 'a/', 'refs/heads/a', 'a\nb']) {
      await expect(set([bad])).rejects.toThrow();
      await expect(set([], [bad])).rejects.toThrow();
    }
    await expect(set(['a'], [], { other: 1 })).rejects.toThrow();
    await expect(set(['x'.repeat(201)])).rejects.toThrow();
    await expect(set(Array.from({ length: 51 }, (_, i) => `b${i}`))).rejects.toThrow();
    await expect(set('main')).rejects.toThrow();
    await expect(h.setProjectBranchSettings(s.project.id, { protectedBranches: [] })).rejects.toThrow();
    expect(s.app.store.getProject(s.project.id).protectedBranches).toEqual([]);
  });

  it('never stores built-ins, and refuses protected branches as merge targets', async () => {
    const s = await setup();
    const h = handlers(s);
    for (const n of ['main', 'master']) {
      await expect(h.setProjectBranchSettings(s.project.id, { protectedBranches: [n], mergeTargets: [] })).rejects.toThrow(/always protected/);
      await expect(h.setProjectBranchSettings(s.project.id, { protectedBranches: [], mergeTargets: [n] })).rejects.toThrow(/built-in/);
    }
    await expect(h.setProjectBranchSettings(s.project.id, { protectedBranches: ['dev'], mergeTargets: ['dev'] })).rejects.toThrow(/protected/);
    expect(await h.projectBranchSettings(s.project.id)).toMatchObject({ protectedBranches: [], mergeTargets: [] });
  });

  it('lists no agent branches and refuses standalone ids', async () => {
    const s = await setup();
    const h = handlers(s);
    expect((await h.projectBranchSettings(s.project.id)).branches.some((b: string) => b.startsWith('agents/'))).toBe(false);
    await expect(h.projectBranchSettings('nope')).rejects.toThrow();
  });
});
