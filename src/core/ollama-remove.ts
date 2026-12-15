// Removes the Ollama that hello world installed: the folder <data dir>/ollama and nothing else.
// A program found elsewhere on the machine and the user's own models (~/.ollama) are never touched.
import fs from 'node:fs';
import path from 'node:path';
import type { OllamaRemovePlan, OllamaInstallState, OllamaPullState } from '../shared/types';

export interface OllamaRemoverDeps {
  dataDir: string;
  installer: { status(): OllamaInstallState };
  models: { pullStatus(): OllamaPullState };
  localServer: { status(): Promise<{ startedByApp: boolean }>; stop(): Promise<unknown> };
}

export interface OllamaRemover {
  plan(): Promise<OllamaRemovePlan>;
  remove(opts: { confirm: true }): Promise<void>;
}

const BUSY: OllamaInstallState['phase'][] = ['downloading', 'verifying', 'unpacking'];

/** Total size and the number of files under a folder. Links are counted as themselves, never followed. */
function measure(dir: string): { bytes: number } {
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop() as string;
    let names: string[] = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      const p = path.join(d, n);
      try {
        const st = fs.lstatSync(p);
        if (st.isDirectory()) stack.push(p); else bytes += st.size;
      } catch { /* vanished */ }
    }
  }
  return { bytes };
}

function countFiles(dir: string): number {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) stack.push(path.join(d, e.name)); else if (e.isFile()) n++;
    }
  }
  return n;
}

export function createOllamaRemover(deps: OllamaRemoverDeps): OllamaRemover {
  const folder = path.join(deps.dataDir, 'ollama');

  /** The folder's problem, or null if it is exactly the real directory the app made. */
  function folderProblem(): string | null {
    let st: fs.Stats;
    try { st = fs.lstatSync(folder); } catch { return 'Nothing installed by hello world was found.'; }
    if (st.isSymbolicLink() || !st.isDirectory()) return 'Not removing: the Ollama folder is not a plain folder (it is a link or a file).';
    let realData: string; let realFolder: string;
    try { realData = fs.realpathSync(deps.dataDir); realFolder = fs.realpathSync(folder); } catch { return 'Not removing: the Ollama folder could not be checked.'; }
    if (realFolder === realData || realFolder !== path.join(realData, 'ollama')) return 'Not removing: the Ollama folder is not where the app made it.';
    return null;
  }

  /** Leftover of a crashed install: removed only if it is a real directory, never a link. */
  const partial = path.join(deps.dataDir, 'ollama.partial');
  function partialIsPlain(): boolean {
    try { const st = fs.lstatSync(partial); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
  }

  function busyProblem(): string | null {
    if (BUSY.includes(deps.installer.status().phase) || deps.models.pullStatus().phase === 'pulling') return 'Cancel the download first.';
    return null;
  }

  async function plan(): Promise<OllamaRemovePlan> {
    const problem = folderProblem();
    if (problem) return { removable: false, folder, bytes: 0, items: [], reason: problem, willStopServer: false };
    const items = [`Folder ${folder}`];
    try {
      const st = fs.statSync(path.join(folder, 'bin', 'ollama'));
      if (st.isFile()) items.push('Installed program');
    } catch { /* no program */ }
    const manifests = path.join(folder, 'models', 'manifests');
    const n = fs.existsSync(manifests) ? countFiles(manifests) : 0;
    if (n > 0) items.push(`Downloaded models (${n})`);
    let willStopServer = false;
    try { willStopServer = (await deps.localServer.status()).startedByApp; } catch { /* unknown: treat as no */ }
    let bytes = measure(folder).bytes;
    if (partialIsPlain()) { items.push(`Unfinished download ${partial}`); bytes += measure(partial).bytes; }
    const busy = busyProblem();
    return { removable: busy === null, folder, bytes, items, ...(busy ? { reason: busy } : {}), willStopServer };
  }

  async function remove(opts: { confirm: true }): Promise<void> {
    if (opts?.confirm !== true) throw new Error('Removing Ollama needs confirmation.');
    const first = await plan();
    if (!first.removable) throw new Error(first.reason ?? 'Ollama cannot be removed.');
    // Only a server this app started is stopped; one the user runs stays up.
    if (first.willStopServer) await deps.localServer.stop();
    // Check again right before deleting: things may have changed while the server stopped.
    const problem = folderProblem() ?? busyProblem();
    if (problem) throw new Error(problem);
    fs.rmSync(folder, { recursive: true, force: true });
    if (partialIsPlain()) fs.rmSync(partial, { recursive: true, force: true });
  }

  return { plan, remove };
}
