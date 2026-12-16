import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { aiderArgs, aiderModel, parseAiderUsage } from '../src/core/runtime/aider';
import { BuiltinRuntime } from '../src/core/runtime/builtin';
import { CodexRuntime, codexArgs, parseCodexLine } from '../src/core/runtime/codex';
import { createChat } from '../src/core/runtime/models';
import { sinceLast } from '../src/core/runtime/running-total';
import type { RuntimeContext } from '../src/core/runtime/types';
import { editAgent, perms, setup, tempDir } from './helpers';

/** A model server that says what it is told to. */
async function server(answer: (body: any, n: number) => { status?: number; body: unknown }) {
  const seen: any[] = [];
  const s = http.createServer((req, res) => {
    let text = '';
    req.on('data', (d) => (text += d)).on('end', () => {
      const body = JSON.parse(text);
      seen.push({ ...body, auth: req.headers.authorization, url: req.url });
      const a = answer(body, seen.length);
      res.writeHead(a.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  onTestFinished(() => { s.closeAllConnections(); s.close(); });
  return { seen, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1` };
}
const says = (content: string) => ({ body: { choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3 } } });
const calls = (...c: [string, unknown][]) => ({
  body: {
    choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: c.map(([name, args], i) => ({ id: `c${i}`, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } })) } }],
    usage: { prompt_tokens: 10, completion_tokens: 3 },
  },
});

async function withModel(answer: Parameters<typeof server>[0], permissions = perms({ read_files: 'allow', write_files: 'allow' })) {
  const srv = await server(answer);
  const s = await setup({ permissions, runtime: () => new BuiltinRuntime(), complete: async () => ({ text: 'note', usage: [] }) });
  s.app.settings.set({ ...s.app.settings.get(), servers: [{ id: 'mine', name: 'Mine', baseUrl: srv.url, free: true }] });
  editAgent(s.app, s.agent.id, { provider: 'mine', model: 'llama' });
  return { ...s, ...srv, go: (text = 'go', resume?: string) => s.app.startRun(s.agent.id, text, resume).finished };
}

describe('built-in runtime', () => {
  it('reads the project folder when allowed', async () => {
    let repo = '';
    const t = await withModel((_b, n) => [calls(['list_files', { path: repo }], ['read_file', { path: `${repo}/new.txt` }], ['write_file', { path: `${repo}/new.txt`, content: 'no' }]), says('ok')][n - 1]!,
      perms({ read_files: 'allow', read_project: 'allow', write_files: 'allow' }));
    repo = t.repo;
    fs.writeFileSync(path.join(repo, 'new.txt'), 'fresh');
    await t.go();
    const [list, read, write] = t.seen[1].messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content);
    expect(list.split('\n').sort()).toEqual([`${repo}/.hello/PROJECT.md`, `${repo}/a.txt`, `${repo}/new.txt`]);
    expect(read).toBe('fresh');
    expect(write).toContain('only read');
    expect(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8')).toBe('fresh');
  });
  it('works a task through with a local model, for free', async () => {
    const t = await withModel((_b, n) => [
      calls(['list_files', {}], ['read_file', { path: 'a.txt' }]),
      calls(['edit_file', { path: 'a.txt', old_text: 'original', new_text: 'better' }]),
      calls(['write_file', { path: 'new/dir/b.txt', content: 'b' }]),
      says('All done.'),
    ][n - 1]!);
    const run = await t.go();
    expect(run).toMatchObject({ status: 'succeeded', output: 'All done.' });
    expect(fs.readFileSync(path.join(t.agent.worktreePath, 'a.txt'), 'utf8')).toBe('better\n');
    expect(fs.readFileSync(path.join(t.agent.worktreePath, 'new/dir/b.txt'), 'utf8')).toBe('b');
    const results = t.seen[1].messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content);
    expect(results).toEqual(['a.txt', 'original\n']);
    expect(t.seen[0].tools.map((x: any) => x.function.name)).not.toContain('permission_prompt');
    expect(t.app.store.usageRows()).toMatchObject([{ model: 'llama', inputTokens: 40, outputTokens: 12, costUsd: 0 }]);
  });
  it('is held to the same permissions', async () => {
    const t = await withModel((_b, n) => n === 1
      ? calls(['write_file', { path: '../../escape.txt', content: 'x' }], ['write_file', { path: 'ok.txt', content: 'x' }], ['read_file', { path: '.git' }])
      : says('ok'), perms({ read_files: 'allow' }));
    t.app.approvals.on('requested', (r) => t.app.approvals.resolve(r.id, { approved: false }));
    await t.go();
    const [escape, ungranted] = t.seen[1].messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content);
    expect(escape).toContain('outside your worktree');
    expect(ungranted).toContain('Denied by the user');
    expect(fs.existsSync(path.join(t.agent.worktreePath, 'ok.txt'))).toBe(false);
  });
  it('copes with a model that calls tools badly', async () => {
    const t = await withModel((_b, n) => n === 1 ? calls(['nope', {}], ['read_file', '{broken'], ['read_file', { wrong: 1 }], ['read_file', { path: 'missing' }]) : says('sorry'));
    expect((await t.go()).status).toBe('succeeded');
    const results = t.seen[1].messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content);
    expect(results).toHaveLength(4);
    for (const r of results) expect(r).toMatch(/^Error/);
  });
  it('continues a conversation', async () => {
    const t = await withModel((_b, n) => says(`answer ${n}`));
    const first = await t.go('one');
    await t.go('two', first.id);
    expect(t.seen[1].messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });
  it('recovers a conversation stopped in the middle of a tool call', async () => {
    const t = await withModel((_b, n) => n === 1 ? calls(['run_command', { command: 'ls', reason: 'r' }]) : says('fine'));
    const running = t.app.startRun(t.agent.id, 'go');
    await vi.waitFor(() => expect(t.app.approvals.list()).toHaveLength(1));
    await t.app.cancelRun(t.agent.id);
    const first = await running.finished;
    expect(first.status).toBe('cancelled');
    expect((await t.go('again', first.id)).output).toBe('fine');
    const last = t.seen[1].messages;
    expect(last.filter((m: any) => m.role === 'tool')).toHaveLength(1);
  });
  it.each([
    [401, { error: { message: 'no' } }, /rejected the API key/], [429, { error: { message: 'slow down' } }, /rate limiting.*slow down/], [500, { error: 'oops' }, /500.*oops/],
  ])('fails clearly on %i', async (status, body, message) => {
    const t = await withModel(() => ({ status, body }));
    const run = await t.go();
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(message);
  });
  it('fails clearly when the server is off, or the key is missing', async () => {
    const t = await withModel(() => says(''));
    t.app.settings.set({ ...t.app.settings.get(), servers: [{ id: 'mine', name: 'Mine', baseUrl: 'http://127.0.0.1:1/v1', free: true }] });
    expect((await t.go()).error).toMatch(/Could not reach 127.0.0.1:1.*running/);
    for (const [provider, message] of [['openai', /openai API key/], ['anthropic', /Anthropic API key/], ['gone', /Unknown model provider/]] as const) {
      editAgent(t.app, t.agent.id, { provider });
      expect((await t.go()).error).toMatch(message);
    }
  });
});

describe('Anthropic models', () => {
  it('work through the official SDK, and keep thinking only in an unchanged conversation', async () => {
    const seen: any[] = [];
    const s = http.createServer((req, res) => {
      let text = '';
      req.on('data', (d) => (text += d)).on('end', () => {
        seen.push(JSON.parse(text));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type: string, o: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
        send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 7 } } });
        send('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig' } });
        send('content_block_stop', { index: 0 });
        send('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 't1', name: 'read_file', input: {} } });
        send('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' } });
        send('content_block_stop', { index: 1 });
        send('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } });
        send('message_stop', {});
        res.end();
      });
    }).listen(0, '127.0.0.1');
    await new Promise((r) => s.once('listening', r));
    onTestFinished(() => { s.closeAllConnections(); s.close(); });
    const chat = createChat({ provider: 'anthropic', model: 'haiku', apiKey: 'k', baseUrl: `http://127.0.0.1:${(s.address() as AddressInfo).port}` }, 'sys', [{ name: 'read_file', description: 'd', schema: { type: 'object' } }]);
    chat.addUser('hi');
    const turn = await chat.step(new AbortController().signal);
    expect(turn).toEqual({ text: '', calls: [{ id: 't1', name: 'read_file', input: { path: 'a' } }], usage: { model: 'claude-haiku-5-5', inputTokens: 5, cachedTokens: 7, outputTokens: 9, costUsd: null } });
    expect(seen[0]).toMatchObject({ model: 'claude-haiku-5-5', system: 'sys', cache_control: { type: 'ephemeral' } });
    expect(chat.unanswered()).toEqual(['t1']);
    chat.addResults([{ id: 't1', output: 'x', isError: false }]);
    expect(chat.messages[1].content[0].type).toBe('thinking');
    chat.forgetReasoning();
    expect(chat.messages[1].content.map((b: any) => b.type)).toEqual(['tool_use']);
  });
});

describe('custom server cost', () => {
  const step = async (free: boolean | undefined) => {
    const srv = await server(() => says('hi'));
    const chat = createChat({ provider: 'mine', model: 'm', baseUrl: srv.url, free }, 's', []);
    chat.addUser('x');
    return (await chat.step(new AbortController().signal)).usage.costUsd;
  };
  it('is 0 only when the server is marked free', async () => {
    expect(await step(true)).toBe(0);
    expect(await step(false)).toBeNull();
    expect(await step(undefined)).toBeNull();
  });
  it('refuses a free server that is not on this computer', () => {
    expect(() => createChat({ provider: 'mine', model: 'm', baseUrl: 'https://api.example.com/v1', free: true }, 's', [])).toThrow(/not on this computer/);
    expect(() => createChat({ provider: 'mine', model: 'm', baseUrl: 'https://api.example.com/v1', free: false }, 's', [])).not.toThrow();
    expect(() => createChat({ provider: 'mine', model: 'm', baseUrl: 'http://[::1]:11434/v1', free: true }, 's', [])).not.toThrow();
  });
  it('is refused when saving settings', async () => {
    const { SettingsStore, isLoopbackUrl } = await import('../src/core/settings');
    expect(['http://localhost:1/v1', 'http://127.0.0.1:1/v1', 'http://127.9.9.9/v1', 'http://[::1]:1/v1'].every(isLoopbackUrl)).toBe(true);
    expect(['https://example.com', 'http://10.0.0.1', 'http://127.0.0.1.evil.com', 'http://localhost.evil.com', 'http://127.0.0.1@evil.com/', 'http://0.0.0.0'].some(isLoopbackUrl)).toBe(false);
    const t = await setup({ permissions: perms() });
    const s = new SettingsStore(t.app.store);
    const server = { id: 'mine', name: 'Mine', baseUrl: 'https://api.example.com/v1', free: true };
    expect(() => s.set({ ...s.get(), servers: [server] })).toThrow(/localhost/);
    s.set({ ...s.get(), servers: [{ ...server, free: false }] });
    t.app.store.setSetting('app', { servers: [{ id: 'old', name: 'Old', baseUrl: 'http://localhost:1/v1' }] });
    expect(s.get().servers).toEqual([{ id: 'old', name: 'Old', baseUrl: 'http://localhost:1/v1', free: false }]);
  });
});

const context: RuntimeContext = {
  worktree: '/w', systemPrompt: 'Be "nice"\nalways', model: 'gpt-x', mcpSocket: '/s', stateDir: '/d', provider: 'openai', permissions: perms(), toolPaths: [],
};

describe('codex', () => {
  it('is left with no way to act except our tools', () => {
    const args = codexArgs(context);
    for (const f of ['shell_tool', 'unified_exec', 'hooks']) expect(args[args.indexOf(f) - 1]).toBe('--disable');
    expect(args).toContain('sandbox_mode="read-only"');
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('developer_instructions="Be \\"nice\\"\\nalways"');
    expect(codexArgs(context, 'abc').slice(0, 2)).toEqual(['exec', 'resume']);
    expect(codexArgs(context, 'abc').slice(-3)).toEqual(['--', 'abc', '-']);
  });
  it('reads its events', () => {
    const p = (m: object) => parseCodexLine(JSON.stringify(m), 'gpt-x');
    expect(p({ type: 'thread.started', thread_id: 't' }).events).toEqual([{ type: 'session', sessionId: 't' }]);
    expect(p({ type: 'item.completed', item: { id: 'i', type: 'mcp_tool_call', tool: 'read_file', result: { content: [{ type: 'text', text: 'hi' }] }, error: null } }).events)
      .toEqual([{ type: 'tool_result', id: 'i', output: 'hi', isError: false }]);
    expect(p({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 80, output_tokens: 14 } }))
      .toEqual({ finished: true, events: [{ type: 'usage', usage: { model: 'gpt-x', inputTokens: 120, cachedTokens: 80, outputTokens: 14, costUsd: null } }] });
    expect(p({ type: 'turn.failed', error: { message: 'nope' } }).error).toBe('nope');
    expect(parseCodexLine('junk', 'm').events).toEqual([]);
  });

  /** A fake sandboxed CLI: each call plays the next script of JSON lines, then exits. */
  function fake(...scripts: { lines: object[]; code?: number; stderr?: string }[]) {
    const argvs: string[][] = [];
    const cli = {
      cancelled: false,
      cancel() {},
      async *lines(_s: unknown, argv: string[]) {
        argvs.push(argv);
        const s = scripts[argvs.length - 1]!;
        for (const l of s.lines) yield JSON.stringify(l);
        return { code: s.code ?? 0, stderr: s.stderr ?? '' };
      },
    };
    vi.stubEnv('HOME', tempDir());
    onTestFinished(() => { vi.unstubAllEnvs(); });
    return { argvs, rt: new CodexRuntime({ cli: cli as any, binary: '/usr/bin/codex' }), ctx: { ...context, stateDir: tempDir(), worktree: tempDir() } };
  }
  const collect = async (g: AsyncGenerator<any>) => { const out: any[] = []; for await (const e of g) out.push(e); return out; };
  const ok = [{ type: 'thread.started', thread_id: 'new' }, { type: 'item.completed', item: { type: 'agent_message', text: 'hi' } }, { type: 'turn.completed', usage: {} }];

  it('starts a new conversation when the old one is gone', async () => {
    const { argvs, rt, ctx } = fake(
      { lines: [{ type: 'thread.started', thread_id: 'x' }, { type: 'turn.failed', error: { message: 'thread/resume failed: no rollout found for thread id x (code -32600)' } }], code: 1 },
      { lines: ok },
    );
    const events = await collect(rt.resume('x', 'go', ctx));
    expect(argvs).toHaveLength(2);
    expect(argvs[0]).toContain('resume');
    expect(argvs[1]).not.toContain('resume');
    expect(events.find((e) => e.type === 'session')).toEqual({ type: 'session', sessionId: 'new' });
    expect(events.some((e) => e.type === 'text' && /could not be resumed/.test(e.text))).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'done', ok: true, output: 'hi' });
  });
  it('reports any other resume failure as it is', async () => {
    const { argvs, rt, ctx } = fake({ lines: [{ type: 'turn.failed', error: { message: 'model not found' } }], code: 1 });
    const events = await collect(rt.resume('x', 'go', ctx));
    expect(argvs).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'done', ok: false, error: 'model not found' });
  });
  it('records no session for a run that fails with no output', async () => {
    const { rt, ctx } = fake({ lines: [{ type: 'thread.started', thread_id: 'dead' }, { type: 'turn.failed', error: { message: 'boom' } }], code: 1 });
    const events = await collect(rt.run('go', ctx));
    expect(events.some((e) => e.type === 'session')).toBe(false);
    expect(events.at(-1)).toMatchObject({ ok: false, error: 'boom' });
  });
});

it('a resumed session is charged only for what is new', () => {
  const dir = tempDir();
  const total = (n: number) => ({ model: 'm', inputTokens: n, cachedTokens: n, outputTokens: n, costUsd: n / 100 });
  expect(sinceLast(dir, 'a', total(10)).inputTokens).toBe(10);
  expect(sinceLast(dir, 'a', total(25))).toMatchObject({ inputTokens: 15, costUsd: 0.15 });
  expect(sinceLast(dir, 'b', total(5)).outputTokens).toBe(5);
});

describe('aider', () => {
  it('cannot run commands or commit', () => {
    for (const a of ['--no-suggest-shell-commands', '--no-auto-test', '--no-auto-lint', '--no-auto-commits', '--load=/dev/null', '--no-notifications']) expect(aiderArgs(context)).toContain(a);
  });
  it('names models the way Aider expects', () => {
    expect(aiderModel(context)).toBe('openai/gpt-x');
    expect(aiderModel({ provider: 'mine', model: 'llama', baseUrl: 'http://x' })).toBe('openai/llama');
  });
  it('reads its usage', () => {
    expect(parseAiderUsage('x\nTokens: 4.2k sent, 1.2k cache hit, 310 received. Cost: $0.02 message, $0.05 session.', context))
      .toEqual({ model: 'gpt-x', inputTokens: 3000, cachedTokens: 1200, outputTokens: 310, costUsd: 0.05 });
    expect(parseAiderUsage('nothing', context)).toBeNull();
  });
  it('only runs where acting without asking has been allowed', async () => {
    const { AiderRuntime } = await import('../src/core/runtime/aider');
    const s = await setup({ runtime: () => new AiderRuntime(), permissions: perms({ read_files: 'allow' }) });
    expect(() => s.app.startRun(s.agent.id, 'x')).toThrow(/only runs if you allow: write files, read default branch/);
    expect(s.app.store.getInstance(s.agent.id).status).toBe('idle');
  });
});
