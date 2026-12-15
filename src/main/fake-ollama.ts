// Window-test stand-in for Ollama: an installer and a model manager that are pure in-memory timers.
// Never touches the network or spawns a process. Wired in by app.ts only when HELLO_WORLD_FAKE_OLLAMA=1 and HELLO_WORLD_E2E=1 are both set.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OllamaInstaller } from '../core/ollama-install';
import { validateModelName, type OllamaModelManager } from '../core/ollama-models';
import type { OllamaImporter } from '../core/ollama-import';
import type { OllamaImportProgress, OllamaInstallPlan,OllamaInstallState, OllamaModelInfo as ModelInfo, OllamaPullState as PullState } from '../shared/types';
type ModelManager = OllamaModelManager;

const GB = 1024 ** 3;
const INSTALL_STEPS = 10, INSTALL_STEP_MS = 100; // about 1 s
const PULL_STEPS = 10, PULL_STEP_MS = 200;       // about 2 s
const PULL_BYTES = 2 * GB;
const FAKE_PLAN = { version: 'v0.0.0-fake', sha256: 'f'.repeat(64), sizeBytes: 100 * 1024 * 1024 };

export function createFakeOllama(onProgress?: (p: OllamaImportProgress) => void) {
  // ----- installer -----
  // "Installed" means the fake binary file exists in <data dir>/ollama, so the real remover can delete it.
  const dataDir = process.env.HELLO_WORLD_DATA_DIR ?? '';
  const fakeBinary = join(dataDir, 'ollama', 'bin', 'ollama');
  const isInstalled = () => dataDir !== '' && existsSync(fakeBinary);
  let state: OllamaInstallState = { phase: 'idle', receivedBytes: 0, totalBytes: 0 };
  let timer: NodeJS.Timeout | null = null;
  let finish: (() => void) | null = null;
  let running: Promise<void> = Promise.resolve();

  const plan = (): OllamaInstallPlan => isInstalled()
    ? { alreadyInstalled: true, binaryPath: fakeBinary }
    : {
      alreadyInstalled: false, version: FAKE_PLAN.version, sha256: FAKE_PLAN.sha256, sizeBytes: FAKE_PLAN.sizeBytes,
      diskNeededBytes: FAKE_PLAN.sizeBytes * 8, url: 'https://github.com/ollama/ollama/fake', hosts: ['github.com'],
      file: 'ollama-linux-amd64.tar.zst', checksumSource: 'fake',
    };

  const installer: OllamaInstaller = {
    async plan() { return plan(); },
    async start(expected) {
      if (isInstalled()) throw new Error('Ollama is already installed.');
      if (expected.version !== FAKE_PLAN.version || expected.sha256 !== FAKE_PLAN.sha256) throw new Error('The newest release changed; review it first.');
      if (state.phase === 'downloading') throw new Error('An install is already running.');
      state = { phase: 'downloading', receivedBytes: 0, totalBytes: FAKE_PLAN.sizeBytes };
      running = new Promise<void>((resolve) => { finish = resolve; });
      let n = 0;
      timer = setInterval(() => {
        n++;
        state = { phase: 'downloading', receivedBytes: Math.round(FAKE_PLAN.sizeBytes * n / INSTALL_STEPS), totalBytes: FAKE_PLAN.sizeBytes };
        if (n >= INSTALL_STEPS) {
          clearInterval(timer!); timer = null;
          mkdirSync(join(dataDir, 'ollama', 'bin'), { recursive: true });
          writeFileSync(fakeBinary, '#!/bin/sh\n# fake ollama for window tests\n');
          state = { phase: 'done', receivedBytes: FAKE_PLAN.sizeBytes, totalBytes: FAKE_PLAN.sizeBytes };
          finish?.();
        }
      }, INSTALL_STEP_MS);
    },
    status() { return { ...state }; },
    cancel() {
      if (!timer) return;
      clearInterval(timer); timer = null;
      state = { phase: 'cancelled', receivedBytes: state.receivedBytes, totalBytes: state.totalBytes };
      finish?.();
    },
    done() { return running; },
  };

  // ----- models -----
  const mtime = '2026-01-01T00:00:00.000Z';
  const store = new Map<string, ModelInfo>([
    ['tinyllama:latest', { name: 'tinyllama:latest', sizeBytes: 1 * GB, modifiedAt: mtime, digest: 'sha256:tinyllama0000' }],
    ['notools-model:latest', { name: 'notools-model:latest', sizeBytes: 1 * GB, modifiedAt: mtime, digest: 'sha256:notools0000' }],
  ]);
  let pull: PullState = { phase: 'idle', model: null, status: '', completedBytes: 0, totalBytes: 0 };
  let pullTimer: NodeJS.Timeout | null = null;
  const stopPull = () => { if (pullTimer) clearInterval(pullTimer); pullTimer = null; };

  const normalize = (name: string) => (name.includes(':') ? name : `${name}:latest`);
  const key = (name: string) => normalize(validateModelName(name));

  const models: ModelManager = {
    async list() { return [...store.values()].map((m) => ({ ...m })); },
    async show(name) {
      const m = store.get(key(name));
      if (!m) throw new Error(`No model named ${name}.`);
      return {
        name: m.name, sizeBytes: m.sizeBytes, family: 'llama', parameterSize: '1.1B', quantization: 'Q4_0', format: 'gguf',
        contextLength: 2048, capabilities: m.name.includes('notools') ? ['completion'] : ['completion', 'tools'], license: 'Fake license for tests.',
      };
    },
    pull(name) {
      if (pull.phase === 'pulling') throw new Error('A download is already running.');
      const full = key(name);
      pull = { phase: 'pulling', model: full, status: 'pulling manifest', completedBytes: 0, totalBytes: PULL_BYTES };
      let n = 0;
      const failAt = full.includes('bogus') ? 3 : -1;
      pullTimer = setInterval(() => {
        n++;
        if (n === failAt) {
          stopPull();
          pull = { ...pull, phase: 'error', status: 'error', error: `pull model manifest: file does not exist (${full})` };
          return;
        }
        pull = { ...pull, status: 'downloading', completedBytes: Math.round(PULL_BYTES * n / PULL_STEPS) };
        if (n >= PULL_STEPS) {
          stopPull();
          store.set(full, { name: full, sizeBytes: PULL_BYTES, modifiedAt: new Date().toISOString(), digest: `sha256:${full}` });
          pull = { ...pull, phase: 'done', status: 'success', completedBytes: PULL_BYTES };
        }
      }, PULL_STEP_MS);
    },
    pullStatus() { return { ...pull }; },
    pullCancel() {
      if (pull.phase !== 'pulling') return;
      stopPull();
      pull = { ...pull, phase: 'cancelled', status: 'cancelled' };
    },
    async remove(name) {
      const k = key(name);
      const m = store.get(k);
      if (!m) throw new Error(`No model named ${name}.`);
      if (k.includes('locked')) throw new Error(`Could not delete ${k}: the file is in use.`);
      store.delete(k);
      return { freedBytes: m.sizeBytes };
    },
    close() { stopPull(); },
  };

  // Import of the user's own .gguf (window tests only). The picker always "chooses" the same fake file.
  // A name containing "notools" gets a model without tools; importing over an existing name needs overwrite.
  // Backend wiring (main/app.ts) should hand these to the import handlers when the fake is on.
  // Same shape as OllamaImporter; progress goes out as 'ollama:import-progress' events through onProgress.
  let importing = false, importCancelled = false;
  const importer: OllamaImporter = {
    async pick() {
      return { token: 'fake-token', fileName: 'my-model.gguf', sizeBytes: 1 * GB, freeBytes: 100 * GB, suggestedName: 'my-model', ownServer: false };
    },
    async start(arg) {
      if (importing) throw new Error('IMPORT_FAILED: An import is already running.');
      let full: string;
      try { full = key(arg.name); } catch { throw new Error('BAD_NAME: That model name is not allowed.'); }
      if (store.has(full) && !arg.overwrite) throw new Error(`NAME_EXISTS: A model called "${full}" already exists.`);
      importing = true; importCancelled = false;
      try {
        for (let n = 1; n <= PULL_STEPS; n++) {
          await new Promise((r) => setTimeout(r, PULL_STEP_MS));
          if (importCancelled) throw new Error('CANCELLED: The import was cancelled.');
          onProgress?.({ kind: 'import', name: full, completed: Math.round(GB * n / PULL_STEPS), total: GB, status: 'uploading' });
        }
        store.set(full, { name: full, sizeBytes: GB, modifiedAt: new Date().toISOString(), digest: `sha256:${full}` });
        const toolsSupported = !full.includes('notools');
        return {
          name: full, capabilities: toolsSupported ? ['completion', 'tools'] : ['completion'], toolsSupported,
          ...(toolsSupported ? {} : { note: 'This model has no tool support.' }),
        };
      } finally { importing = false; }
    },
    cancel() { if (importing) importCancelled = true; },
  };

  // ----- local server: not installed until the fake install finishes, and up only after "Start Ollama" -----
  let up = false;
  const server = {
    findBinary: (): string | null => (isInstalled() ? fakeBinary : null),
    fetch: async () => ({ ok: up }),
    spawn: () => {
      up = true;
      const exitHandlers: Array<() => void> = [];
      return {
        kill: () => { up = false; exitHandlers.forEach((h) => h()); return true; },
        once: (event: string, h: () => void) => { if (event === 'exit') exitHandlers.push(h); },
      };
    },
  };

  return { installer, models, server, importer };
}
