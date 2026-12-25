import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { OllamaFit, OllamaCuratedModel } from '../shared/types.js';
import type { OllamaModelManager } from './ollama-models.js';
import { closedFds } from './sandbox/close-fds.js';

/**
 * Recommended models that support tool calling. Window-only; no agent or MCP path uses this.
 * downloadBytes: checked 2026-12-12 against the real registry, as config.size + sum(layers[].size) of
 * https://registry.ollama.ai/v2/library/<model>/manifests/<tag>.
 * approxMemoryGb: download size plus roughly 1.5-2 GB for the context cache at the app's 16k context, rounded up.
 */
export const CURATED_MODELS: OllamaCuratedModel[] = [
  { name: 'llama3.2:3b', label: 'Llama 3.2 3B', downloadBytes: 2019393189, approxMemoryGb: 4, note: 'Smallest and fastest; fine for simple tasks.' },
  { name: 'qwen3:4b', label: 'Qwen3 4B', downloadBytes: 2497293931, approxMemoryGb: 5, note: 'Small, with good tool use for its size.' },
  { name: 'qwen3:8b', label: 'Qwen3 8B', downloadBytes: 5225388164, approxMemoryGb: 7, note: 'A good balance for most computers with 16 GB of memory.' },
  { name: 'qwen2.5-coder:7b', label: 'Qwen2.5 Coder 7B', downloadBytes: 4683087561, approxMemoryGb: 7, note: 'Tuned for writing code.' },
  { name: 'llama3.1:8b', label: 'Llama 3.1 8B', downloadBytes: 4920753328, approxMemoryGb: 7, note: 'A well-tested general model.' },
  { name: 'mistral-nemo:12b', label: 'Mistral Nemo 12B', downloadBytes: 7071713227, approxMemoryGb: 10, note: 'Larger and stronger; wants 16 GB or more.' },
];

const GB = 1024 ** 3;

export interface FitDeps {
  freeDiskBytes: () => Promise<number | null>;
  totalRamBytes: () => number;
  gpu: () => Promise<'gpu' | 'cpu' | 'unknown'>;
}

/** Pure decision from the machine's facts. */
export function computeFit(m: Pick<OllamaCuratedModel, 'downloadBytes' | 'approxMemoryGb'>, facts: { freeDiskBytes: number | null; totalRamBytes: number; gpu: 'gpu' | 'cpu' | 'unknown' }): OllamaFit {
  return {
    freeDiskBytes: facts.freeDiskBytes,
    totalRamBytes: facts.totalRamBytes,
    gpu: facts.gpu,
    // 10% headroom: the registry size is the download, and Ollama needs a little scratch space.
    diskOk: facts.freeDiskBytes === null ? null : facts.freeDiskBytes >= m.downloadBytes * 1.1,
    ramOk: facts.totalRamBytes >= m.approxMemoryGb * GB,
  };
}

/** Where Ollama keeps models: OLLAMA_MODELS, else ~/.ollama/models. */
export function ollamaModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OLLAMA_MODELS && path.isAbsolute(env.OLLAMA_MODELS) ? env.OLLAMA_MODELS : path.join(os.homedir(), '.ollama', 'models');
}

/** Free bytes on the disk holding `dir`, using the nearest existing parent. Null if it cannot be read. */
export async function freeDiskBytesFor(dir: string): Promise<number | null> {
  let d = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    try {
      const s = await fs.promises.statfs(d);
      const v = Number(s.bavail) * Number(s.bsize);
      return Number.isFinite(v) ? v : null;
    } catch {
      const up = path.dirname(d);
      if (up === d) return null;
      d = up;
    }
  }
  return null;
}

function probe(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile(...closedFds(cmd, args), { timeout: 3000, windowsHide: true }, (err) => resolve(!err));
    } catch { resolve(false); }
  });
}

/**
 * Best effort. 'gpu' only when nvidia-smi or rocm-smi succeeds. A DRM card alone
 * may be an integrated or display-only device, so it gives 'unknown'. Never throws.
 */
export async function detectGpu(
  deps: { probe?: typeof probe; readdir?: (p: string) => Promise<string[]> } = {},
): Promise<'gpu' | 'cpu' | 'unknown'> {
  const run = deps.probe ?? probe;
  const readdir = deps.readdir ?? ((p: string) => fs.promises.readdir(p));
  try {
    if (await run('nvidia-smi', ['-L'])) return 'gpu';
    if (await run('rocm-smi', ['--showid'])) return 'gpu';
    let cards: string[] | null = null;
    try { cards = await readdir('/sys/class/drm'); } catch { /* not readable */ }
    if (cards === null) return 'unknown';
    return cards.some((c) => /^card\d+$/.test(c)) ? 'unknown' : 'cpu';
  } catch {
    return 'unknown';
  }
}

export interface OllamaCurated {
  curated(): Promise<{ models: OllamaCuratedModel[]; fits: Record<string, OllamaFit> }>;
  capabilities(name: string): Promise<{ supportsTools: boolean | null }>;
}

export function createOllamaCurated(deps: { models: () => OllamaModelManager; fit?: Partial<FitDeps>; modelsDir?: string }): OllamaCurated {
  const fit: FitDeps = {
    freeDiskBytes: deps.fit?.freeDiskBytes ?? (() => freeDiskBytesFor(deps.modelsDir ?? ollamaModelsDir())),
    totalRamBytes: deps.fit?.totalRamBytes ?? (() => os.totalmem()),
    gpu: deps.fit?.gpu ?? detectGpu,
  };
  return {
    async curated() {
      const safe = async <T>(f: () => Promise<T>, d: T): Promise<T> => { try { return await f(); } catch { return d; } };
      const facts = {
        freeDiskBytes: await safe(fit.freeDiskBytes, null),
        totalRamBytes: fit.totalRamBytes(),
        gpu: await safe(fit.gpu, 'unknown' as const),
      };
      const fits: Record<string, OllamaFit> = {};
      for (const m of CURATED_MODELS) fits[m.name] = computeFit(m, facts);
      return { models: CURATED_MODELS.map((m) => ({ ...m })), fits };
    },
    async capabilities(name) {
      try {
        const d = await deps.models().show(name);
        // Ollama's /api/show lists "capabilities" (e.g. ["completion","tools"]). An older server omits it: unknown.
        if (d.capabilities.length === 0) return { supportsTools: null };
        return { supportsTools: d.capabilities.includes('tools') };
      } catch {
        return { supportsTools: null };
      }
    },
  };
}
