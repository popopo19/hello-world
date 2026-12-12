import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOllamaModelManager, validateModelName, type OllamaModelManager } from '../src/core/ollama-models.js';

let server: http.Server;
let mgr: OllamaModelManager;
let models: { name: string; size: number }[];
let pullHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
let deleted: string[];
let tagsHandler: ((req: http.IncomingMessage, res: http.ServerResponse) => void) | null;
let deleteStatus: number;
let port: number;

const readBody = (req: http.IncomingMessage) => new Promise<string>((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); };

beforeEach(async () => {
  models = [{ name: 'llama3:8b', size: 4000 }];
  deleted = [];
  tagsHandler = null;
  deleteStatus = 200;
  pullHandler = (_q, res) => res.end();
  server = http.createServer(async (req, res) => {
    if (req.url === '/api/tags' && tagsHandler) return tagsHandler(req, res);
    if (req.url === '/api/tags') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ models: models.map((m) => ({ name: m.name, size: m.size, modified_at: '2026-01-01T00:00:00Z', digest: 'abc' })) }));
    }
    if (req.url === '/api/show') {
      const b = JSON.parse(await readBody(req));
      if (!['llama3:8b', 'tinyllama', 'tinyllama:latest'].includes(b.model)) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'model not found' })); }
      return res.end(JSON.stringify({
        details: { family: 'llama', parameter_size: '8B', quantization_level: 'Q4_0', format: 'gguf' },
        model_info: { 'llama.context_length': 8192 }, capabilities: ['completion', 'tools'], license: 'MIT',
      }));
    }
    if (req.url === '/api/delete' && req.method === 'DELETE') {
      deleted.push(JSON.parse(await readBody(req)).model);
      if (deleteStatus !== 200) { res.statusCode = deleteStatus; return res.end(JSON.stringify({ error: 'model not found' })); }
      return res.end();
    }
    if (req.url === '/api/pull') return pullHandler(req, res);
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  mgr = createOllamaModelManager({ baseUrl: `http://127.0.0.1:${port}`, stallMs: 150 });
});
afterEach(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });

describe('ollama model manager', () => {
  it('lists models', async () => {
    expect(await mgr.list()).toEqual([{ name: 'llama3:8b', sizeBytes: 4000, modifiedAt: '2026-01-01T00:00:00Z', digest: 'abc' }]);
  });

  it('shows details', async () => {
    expect(await mgr.show('llama3:8b')).toEqual({
      name: 'llama3:8b', sizeBytes: 4000, family: 'llama', parameterSize: '8B', quantization: 'Q4_0', format: 'gguf',
      contextLength: 8192, capabilities: ['completion', 'tools'], license: 'MIT',
    });
    await expect(mgr.show('nope')).rejects.toThrow('model not found');
  });

  it('pulls with progress then success', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    pullHandler = async (_q, res) => {
      res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n');
      res.write(JSON.stringify({ status: 'pulling x', digest: 'sha:1', total: 100, completed: 40 }) + '\n');
      await gate;
      res.write(JSON.stringify({ status: 'pulling x', digest: 'sha:1', total: 100, completed: 100 }) + '\n');
      res.end(JSON.stringify({ status: 'success' }) + '\n');
    };
    mgr.pull('llama3:8b');
    expect(() => mgr.pull('other')).toThrow('already running');
    await until(() => mgr.pullStatus().completedBytes === 40);
    expect(mgr.pullStatus()).toMatchObject({ phase: 'pulling', model: 'llama3:8b', completedBytes: 40, totalBytes: 100 });
    release();
    await until(() => mgr.pullStatus().phase !== 'pulling');
    expect(mgr.pullStatus()).toMatchObject({ phase: 'done', completedBytes: 100, totalBytes: 100 });
  });

  it('cancels a pull', async () => {
    pullHandler = (_q, res) => { res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n'); };
    mgr.pull('llama3:8b');
    await until(() => mgr.pullStatus().status === 'pulling manifest');
    mgr.pullCancel();
    expect(mgr.pullStatus().phase).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 50));
    expect(mgr.pullStatus().phase).toBe('cancelled');
    pullHandler = (_q, res) => res.end(JSON.stringify({ status: 'success' }) + '\n');
    mgr.pull('llama3:8b'); // a new pull is allowed afterwards
    await until(() => mgr.pullStatus().phase === 'done');
  });

  it('reports a stream error line', async () => {
    pullHandler = (_q, res) => res.end(JSON.stringify({ error: 'pull model manifest: file does not exist' }) + '\n');
    mgr.pull('missing');
    await until(() => mgr.pullStatus().phase !== 'pulling');
    expect(mgr.pullStatus()).toMatchObject({ phase: 'error', error: 'pull model manifest: file does not exist' });
  });

  it('reports a stream that ends without success', async () => {
    pullHandler = (_q, res) => res.end(JSON.stringify({ status: 'pulling manifest' }) + '\n');
    mgr.pull('llama3:8b');
    await until(() => mgr.pullStatus().phase !== 'pulling');
    expect(mgr.pullStatus().phase).toBe('error');
  });

  it('removes a model and reports freed bytes', async () => {
    expect(await mgr.remove('llama3:8b')).toEqual({ freedBytes: 4000 });
    expect(deleted).toEqual(['llama3:8b']);
  });

  it('treats a name with no tag as :latest', async () => {
    models = [{ name: 'tinyllama:latest', size: 700 }, { name: 'tinyllama:1b', size: 5 }];
    expect((await mgr.show('tinyllama')).sizeBytes).toBe(700);
    expect(await mgr.remove('tinyllama')).toEqual({ freedBytes: 700 });
    expect(deleted).toEqual(['tinyllama:latest']);
  });

  it('adds :latest to a registry name with a port but no tag', async () => {
    models = [{ name: 'localhost:5000/team/m:latest', size: 9 }];
    expect(await mgr.remove('localhost:5000/team/m')).toEqual({ freedBytes: 9 });
    expect(deleted).toEqual(['localhost:5000/team/m:latest']);
  });

  it('refuses to remove a missing model', async () => {
    await expect(mgr.remove('ghost')).rejects.toThrow('Model not found');
    expect(deleted).toEqual([]);
  });

  it('rejects invalid names', async () => {
    for (const n of ['', 'a'.repeat(201), 'a b', 'a\nb', '-x', 'a..b', 'a\\b', 'a;b']) {
      expect(() => validateModelName(n), JSON.stringify(n)).toThrow();
    }
    expect(validateModelName('hf.co/user/Model_1:Q4_K_M')).toBe('hf.co/user/Model_1:Q4_K_M');
    await expect(mgr.show('-x')).rejects.toThrow();
    await expect(mgr.remove('a b')).rejects.toThrow();
    expect(() => mgr.pull('a..b')).toThrow();
    expect(deleted).toEqual([]);
  });

  it('fails a pull that stalls', async () => {
    pullHandler = (_q, res) => { res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n'); };
    mgr.pull('llama3:8b');
    await until(() => mgr.pullStatus().phase !== 'pulling');
    expect(mgr.pullStatus()).toMatchObject({ phase: 'error' });
    expect(mgr.pullStatus().error).toMatch(/stalled/i);
  });

  it('does not stall while data keeps arriving', async () => {
    pullHandler = async (_q, res) => {
      for (let i = 0; i < 5; i++) { res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n'); await new Promise((r) => setTimeout(r, 80)); }
      res.end(JSON.stringify({ status: 'success' }) + '\n');
    };
    mgr.pull('llama3:8b');
    await until(() => mgr.pullStatus().phase !== 'pulling');
    expect(mgr.pullStatus().phase).toBe('done');
  });

  it('close cancels a pull and blocks later pulls', async () => {
    pullHandler = (_q, res) => { res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n'); };
    mgr.pull('llama3:8b');
    await until(() => mgr.pullStatus().status === 'pulling manifest');
    mgr.close();
    expect(mgr.pullStatus().phase).toBe('cancelled');
    expect(() => mgr.pull('llama3:8b')).toThrow(/closed/);
  });

  it('fails a pull with a line over 1 MB', async () => {
    pullHandler = (_q, res) => { res.write('x'.repeat(1024 * 1024 + 10)); res.write('\n'); };
    mgr.pull('llama3:8b');
    await until(() => mgr.pullStatus().phase !== 'pulling');
    expect(mgr.pullStatus()).toMatchObject({ phase: 'error' });
    expect(mgr.pullStatus().error).toMatch(/too long/);
  });

  it('refuses a JSON response over 4 MB', async () => {
    tagsHandler = (_q, res) => res.end('{"models":[],"pad":"' + 'x'.repeat(4 * 1024 * 1024 + 10) + '"}');
    await expect(mgr.list()).rejects.toThrow(/too large/);
  });

  it('refuses a redirect', async () => {
    tagsHandler = (_q, res) => { res.statusCode = 302; res.setHeader('location', `http://127.0.0.1:${port}/api/other`); res.end(); };
    await expect(mgr.list()).rejects.toThrow();
  });

  it('reports Model not found when delete returns 404 for a listed model', async () => {
    deleteStatus = 404;
    await expect(mgr.remove('llama3:8b')).rejects.toThrow('Model not found');
    expect(deleted).toEqual(['llama3:8b']);
  });

  it('refuses a non-loopback address', () => {
    expect(() => createOllamaModelManager({ baseUrl: 'http://example.com:11434' })).toThrow(/loopback/);
    expect(() => createOllamaModelManager({ baseUrl: 'http://192.168.1.5:11434' })).toThrow(/loopback/);
  });
});
