import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOllamaRemover } from '../src/core/ollama-remove';
import type { OllamaInstallState, OllamaPullState } from '../src/shared/types';

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

function setup(opts: { phase?: OllamaInstallState['phase']; pull?: OllamaPullState['phase']; startedByApp?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ollama-remove-'));
  roots.push(root);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  // Things that must survive: a program elsewhere and a user's models folder.
  const outsideBin = path.join(root, 'usr-bin-ollama');
  fs.writeFileSync(outsideBin, 'binary');
  const userModels = path.join(root, 'home-ollama');
  fs.mkdirSync(path.join(userModels, 'models'), { recursive: true });
  fs.writeFileSync(path.join(userModels, 'models', 'blob'), 'x');
  const folder = path.join(dataDir, 'ollama');
  fs.mkdirSync(path.join(folder, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'bin', 'ollama'), 'program', { mode: 0o755 });
  fs.mkdirSync(path.join(folder, 'models', 'manifests', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'models', 'manifests', 'lib', 'm1'), '{}');
  let stops = 0;
  const remover = createOllamaRemover({
    dataDir,
    installer: { status: () => ({ phase: opts.phase ?? 'done', receivedBytes: 0, totalBytes: 0 }) },
    models: { pullStatus: () => ({ phase: opts.pull ?? 'idle', model: null, status: '', completedBytes: 0, totalBytes: 0 }) },
    localServer: { status: async () => ({ startedByApp: opts.startedByApp ?? false }), stop: async () => { stops++; } },
  });
  return { root, dataDir, folder, outsideBin, userModels, remover, stops: () => stops };
}

describe('ollama remove', () => {
  it('plans and deletes only the app folder', async () => {
    const s = setup();
    const plan = await s.remover.plan();
    expect(plan.removable).toBe(true);
    expect(plan.folder).toBe(s.folder);
    expect(plan.items).toEqual([`Folder ${s.folder}`, 'Installed program', 'Downloaded models (1)']);
    expect(plan.bytes).toBeGreaterThan(0);
    await s.remover.remove({ confirm: true });
    expect(fs.existsSync(s.folder)).toBe(false);
    expect(fs.existsSync(s.dataDir)).toBe(true);
    expect(fs.readFileSync(s.outsideBin, 'utf8')).toBe('binary');
    expect(fs.existsSync(path.join(s.userModels, 'models', 'blob'))).toBe(true);
    expect((await s.remover.plan()).removable).toBe(false);
  });

  it('also removes a leftover ollama.partial folder, but never follows a link', async () => {
    const s = setup();
    const partial = path.join(s.dataDir, 'ollama.partial');
    fs.mkdirSync(path.join(partial, 'unpacked'), { recursive: true });
    fs.writeFileSync(path.join(partial, 'unpacked', 'big'), 'xxxx');
    const plan = await s.remover.plan();
    expect(plan.items).toContain(`Unfinished download ${partial}`);
    await s.remover.remove({ confirm: true });
    expect(fs.existsSync(partial)).toBe(false);

    const s2 = setup();
    const link = path.join(s2.dataDir, 'ollama.partial');
    fs.symlinkSync(s2.userModels, link);
    expect((await s2.remover.plan()).items.some((i) => i.startsWith('Unfinished'))).toBe(false);
    await s2.remover.remove({ confirm: true });
    expect(fs.existsSync(path.join(s2.userModels, 'models', 'blob'))).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('refuses a symlinked folder and leaves the target alone', async () => {
    const s = setup();
    const target = path.join(s.root, 'elsewhere');
    fs.renameSync(s.folder, target);
    fs.symlinkSync(target, s.folder);
    const plan = await s.remover.plan();
    expect(plan.removable).toBe(false);
    await expect(s.remover.remove({ confirm: true })).rejects.toThrow(/not a plain folder/);
    expect(fs.existsSync(path.join(target, 'bin', 'ollama'))).toBe(true);
  });

  it('works when the data dir is reached through a link, and still deletes only the folder', async () => {
    const s = setup();
    // dataDir itself is a link: realpath(folder) is under the real data dir, so this is fine and still only deletes the folder.
    const link = path.join(s.root, 'datalink');
    fs.symlinkSync(s.dataDir, link);
    const r = createOllamaRemover({
      dataDir: link,
      installer: { status: () => ({ phase: 'idle', receivedBytes: 0, totalBytes: 0 }) },
      models: { pullStatus: () => ({ phase: 'idle', model: null, status: '', completedBytes: 0, totalBytes: 0 }) },
      localServer: { status: async () => ({ startedByApp: false }), stop: async () => {} },
    });
    await r.remove({ confirm: true });
    expect(fs.existsSync(s.folder)).toBe(false);
    expect(fs.existsSync(s.dataDir)).toBe(true);
  });

  it('refuses when nothing is installed', async () => {
    const s = setup();
    fs.rmSync(s.folder, { recursive: true });
    await expect(s.remover.remove({ confirm: true })).rejects.toThrow(/Nothing installed/);
  });

  it('refuses without confirm: true', async () => {
    const s = setup();
    await expect(s.remover.remove({} as { confirm: true })).rejects.toThrow(/confirmation/);
    expect(fs.existsSync(s.folder)).toBe(true);
  });

  it('refuses while installing or pulling', async () => {
    for (const phase of ['downloading', 'verifying', 'unpacking'] as const) {
      const s = setup({ phase });
      expect((await s.remover.plan()).removable).toBe(false);
      await expect(s.remover.remove({ confirm: true })).rejects.toThrow('Cancel the download first');
      expect(fs.existsSync(s.folder)).toBe(true);
    }
    const p = setup({ pull: 'pulling' });
    await expect(p.remover.remove({ confirm: true })).rejects.toThrow('Cancel the download first');
    expect(fs.existsSync(p.folder)).toBe(true);
  });

  it('stops the server only if the app started it', async () => {
    const mine = setup({ startedByApp: true });
    expect((await mine.remover.plan()).willStopServer).toBe(true);
    await mine.remover.remove({ confirm: true });
    expect(mine.stops()).toBe(1);
    const theirs = setup({ startedByApp: false });
    expect((await theirs.remover.plan()).willStopServer).toBe(false);
    await theirs.remover.remove({ confirm: true });
    expect(theirs.stops()).toBe(0);
    expect(fs.existsSync(theirs.folder)).toBe(false);
  });
});
