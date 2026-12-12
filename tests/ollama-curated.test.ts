import { describe, expect, it } from 'vitest';
import os from 'node:os';
import { CURATED_MODELS, computeFit, createOllamaCurated, freeDiskBytesFor, detectGpu } from '../src/core/ollama-curated';
import type { OllamaModelManager } from '../src/core/ollama-models';

const GB = 1024 ** 3;
const m = { downloadBytes: 5 * GB, approxMemoryGb: 7 };

describe('curated list', () => {
  it('has 5-6 well-formed, unique models', () => {
    expect(CURATED_MODELS.length).toBeGreaterThanOrEqual(5);
    expect(CURATED_MODELS.length).toBeLessThanOrEqual(6);
    expect(new Set(CURATED_MODELS.map((x) => x.name)).size).toBe(CURATED_MODELS.length);
    for (const x of CURATED_MODELS) {
      expect(x.name).toMatch(/^[a-z0-9.\-]+:[a-z0-9.\-]+$/);
      expect(x.label && x.note).toBeTruthy();
      expect(x.downloadBytes).toBeGreaterThan(1e9);
      expect(x.approxMemoryGb * GB).toBeGreaterThan(x.downloadBytes);
    }
  });
});

describe('computeFit', () => {
  it('passes with room', () => {
    expect(computeFit(m, { freeDiskBytes: 50 * GB, totalRamBytes: 16 * GB, gpu: 'cpu' })).toEqual({ freeDiskBytes: 50 * GB, totalRamBytes: 16 * GB, gpu: 'cpu', diskOk: true, ramOk: true });
  });
  it('fails disk with under 10% headroom and fails ram', () => {
    const f = computeFit(m, { freeDiskBytes: 5.2 * GB, totalRamBytes: 6 * GB, gpu: 'gpu' });
    expect(f.diskOk).toBe(false);
    expect(f.ramOk).toBe(false);
  });
  it('disk is unknown (null) when it cannot be read', () => {
    expect(computeFit(m, { freeDiskBytes: null, totalRamBytes: 16 * GB, gpu: 'unknown' }).diskOk).toBeNull();
  });
});

const mgr = (show: () => Promise<{ capabilities: string[] }>) => ({ show } as unknown as OllamaModelManager);

describe('createOllamaCurated', () => {
  it('returns a fit for every curated model, tolerating failing probes', async () => {
    const c = createOllamaCurated({
      models: () => mgr(async () => ({ capabilities: [] })),
      fit: { freeDiskBytes: async () => { throw new Error('x'); }, totalRamBytes: () => 8 * GB, gpu: async () => { throw new Error('y'); } },
    });
    const r = await c.curated();
    expect(Object.keys(r.fits).sort()).toEqual(r.models.map((x) => x.name).sort());
    const f = r.fits['qwen3:8b']!;
    expect(f.diskOk).toBeNull();
    expect(f.gpu).toBe('unknown');
    expect(f.ramOk).toBe(true);
    expect(r.fits['mistral-nemo:12b']!.ramOk).toBe(false);
  });
  it('capabilities: tools, no tools, unknown, server down', async () => {
    const mk = (show: () => Promise<{ capabilities: string[] }>) => createOllamaCurated({ models: () => mgr(show) });
    expect(await mk(async () => ({ capabilities: ['completion', 'tools'] })).capabilities('a')).toEqual({ supportsTools: true });
    expect(await mk(async () => ({ capabilities: ['completion'] })).capabilities('a')).toEqual({ supportsTools: false });
    expect(await mk(async () => ({ capabilities: [] })).capabilities('a')).toEqual({ supportsTools: null });
    expect(await mk(async () => { throw new Error('down'); }).capabilities('a')).toEqual({ supportsTools: null });
    expect(await createOllamaCurated({ models: () => { throw new Error('none'); } }).capabilities('a')).toEqual({ supportsTools: null });
  });
});

describe('machine probes', () => {
  it('free disk uses the nearest existing parent, null never throws', async () => {
    const v = await freeDiskBytesFor(os.tmpdir() + '/does/not/exist/yet');
    expect(v === null || v >= 0).toBe(true);
  });
  it('detectGpu: gpu only when a smi probe succeeds; a drm card alone is unknown', async () => {
    const none = async () => false;
    const cards = async () => ['card0', 'renderD128'];
    expect(await detectGpu({ probe: async (c) => c === 'nvidia-smi', readdir: cards })).toBe('gpu');
    expect(await detectGpu({ probe: async (c) => c === 'rocm-smi', readdir: cards })).toBe('gpu');
    expect(await detectGpu({ probe: none, readdir: cards })).toBe('unknown');
    expect(await detectGpu({ probe: none, readdir: async () => ['version'] })).toBe('cpu');
    expect(await detectGpu({ probe: none, readdir: async () => { throw new Error('x'); } })).toBe('unknown');
  });

  it('detectGpu returns a known value', async () => {
    expect(['gpu', 'cpu', 'unknown']).toContain(await detectGpu());
  });
});
