import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createChat, OpenAiResponsesChat } from '../src/core/runtime/models';

interface Seen { path: string; body: any }
let server: http.Server | undefined;

async function serve(status: number, reply: unknown): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = http.createServer((req, res) => {
    let t = '';
    req.on('data', (d) => (t += d));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', body: JSON.parse(t) });      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}
afterEach(() => { server?.close(); server = undefined; });

const tools = [
  { name: 'read', description: 'Read a file', schema: { type: 'object', properties: {} } },
  { name: 'write', description: 'Write a file', schema: { type: 'object', properties: { path: { type: 'string' }, note: { type: 'string' } }, required: ['path'] } },
];
const sig = () => new AbortController().signal;

describe('OpenAI Responses', () => {
  it('uses /responses and converts messages, tools and the answer', async () => {
    const { url, seen } = await serve(200, {
      status: 'completed',
      output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', content: [{ type: 'output_text', text: 'Looking.' }] },
        { type: 'function_call', call_id: 'c2', name: 'read', arguments: '{"path":"a"}' },
      ],
      usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 7 },
    });
    const chat = new OpenAiResponsesChat({ provider: 'openai', model: 'gpt-6.2-sol', apiKey: 'k', baseUrl: url }, 'be brief', tools);
    chat.addUser('hi');
    chat.messages.push({ role: 'assistant', content: 'ok', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] });
    chat.addResults([{ id: 'c1', output: 'data', isError: false }]);
    const turn = await chat.step(sig());
    expect(seen[0]!.path).toBe('/v1/responses');
    expect(seen[0]!.body).toEqual({
      model: 'gpt-6.2-sol', instructions: 'be brief', store: false,
      input: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'ok' },
        { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'data' },
      ],
      tools: [
        { type: 'function', name: 'read', description: 'Read a file', parameters: tools[0]!.schema, strict: false },
        { type: 'function', name: 'write', description: 'Write a file', parameters: tools[1]!.schema, strict: false },
      ],
    });
    expect(JSON.stringify(seen[0]!.body)).not.toContain('reasoning');
    expect(turn.text).toBe('Looking.');
    expect(turn.calls).toEqual([{ id: 'c2', name: 'read', input: { path: 'a' } }]);
    expect(turn.usage).toEqual({ model: 'gpt-6.2-sol', inputTokens: 60, cachedTokens: 40, outputTokens: 7, costUsd: null });
    expect(chat.unanswered()).toEqual(['c2']);
  });

  it('createChat picks Responses only for openai without a custom base URL', () => {
    expect(createChat({ provider: 'openai', model: 'm', apiKey: 'k' }, 's', [])).toBeInstanceOf(OpenAiResponsesChat);
    expect(createChat({ provider: 'openai', model: 'm', apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1' }, 's', [])).not.toBeInstanceOf(OpenAiResponsesChat);
    expect(createChat({ provider: 'openrouter', model: 'm', apiKey: 'k' }, 's', [])).not.toBeInstanceOf(OpenAiResponsesChat);
  });

  it('other providers and custom base URLs stay on /chat/completions without reasoning_effort', async () => {
    for (const provider of ['openai', 'ollama', 'openrouter']) {
      const { url, seen } = await serve(200, { choices: [{ message: { content: 'yo' }, finish_reason: 'stop' }] });
      const chat = createChat({ provider, model: 'm', apiKey: 'k', baseUrl: url }, 's', tools);
      chat.addUser('hi');
      expect((await chat.step(sig())).text).toBe('yo');
      expect(seen[0]!.path).toBe('/v1/chat/completions');
      expect(seen[0]!.body.input).toBeUndefined();
      expect(JSON.stringify(seen[0]!.body)).not.toContain('reasoning');
      server!.close();
    }
  });

  it('shows the real message of a 400', async () => {
    const msg = "Function tools with reasoning_effort are not supported for gpt-6.2-sol in /v1/chat/completions.";
    const { url } = await serve(400, { error: { message: msg } });
    const chat = new OpenAiResponsesChat({ provider: 'openai', model: 'm', apiKey: 'k', baseUrl: url }, 's', []);
    chat.addUser('hi');
    await expect(chat.step(sig())).rejects.toThrow(msg);
  });

  it('reports an answer cut off by max_output_tokens', async () => {
    const { url } = await serve(200, { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] });
    const chat = new OpenAiResponsesChat({ provider: 'openai', model: 'm', apiKey: 'k', baseUrl: url }, 's', []);
    chat.addUser('hi');
    await expect(chat.step(sig())).rejects.toThrow('The model ran out of room for its answer.');
  });
});
