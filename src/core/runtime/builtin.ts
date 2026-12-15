import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createChat, type ToolDef } from './models';
import type { RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeEvent } from './types';

const MAX_STEPS = 200;
const FOREVER = 2 ** 31 - 1;

/** Our own agent loop, for any model. It can only act through the run's tools, so permissions apply to everything. */
export class BuiltinRuntime implements RuntimeAdapter {
  private abort = new AbortController();

  capabilities(): RuntimeCapabilities {
    return { label: 'Built-in', mcp: true, resume: true, requires: [], providers: 'any', notes: [], needsFileTools: true };
  }
  run(task: string, c: RuntimeContext) { return this.start(task, c); }
  resume(sessionId: string, message: string, c: RuntimeContext) { return this.start(message, c, sessionId); }
  cancel(): void { this.abort.abort(); }

  private async *start(input: string, c: RuntimeContext, resumeId?: string): AsyncGenerator<RuntimeEvent> {
    const { signal } = this.abort;
    const sessionId = resumeId ?? randomUUID();
    const dir = path.join(c.stateDir, 'builtin-sessions');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${sessionId}.json`);

    const client = new Client({ name: 'hello-world-builtin', version: '0.1.0' });
    await client.connect(await connectSocket(c.mcpSocket));
    try {
      const tools: ToolDef[] = (await client.listTools()).tools.filter((t) => t.name !== 'permission_prompt')
        .map((t) => ({ name: t.name, description: t.description ?? '', schema: t.inputSchema as Record<string, unknown> }));
      const chat = createChat(c, c.systemPrompt, tools);
      const setup = JSON.stringify([c.provider, c.model, c.systemPrompt, tools]);
      if (resumeId) {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (saved.provider !== c.provider) throw new Error('This conversation was with a different model provider. Start fresh instead.');
        chat.messages = saved.messages;
        if (saved.setup !== setup) chat.forgetReasoning();
        const lost = chat.unanswered();
        if (lost.length) chat.addResults(lost.map((id) => ({ id, output: 'Cancelled before it finished.', isError: true })));
      }
      const save = () => fs.writeFileSync(file, JSON.stringify({ provider: c.provider, setup, messages: chat.messages }), { mode: 0o600 });
      chat.addUser(input);
      save();
      yield { type: 'session', sessionId };

      for (let step = 0; step < MAX_STEPS; step++) {
        const turn = await chat.step(signal);
        save();
        if (turn.text) yield { type: 'text', text: turn.text };
        yield { type: 'usage', usage: turn.usage };
        if (!turn.calls.length) { yield { type: 'done', ok: true, output: turn.text }; return; }
        const results = [];
        for (const call of turn.calls) {
          yield { type: 'tool_use', id: call.id, tool: call.name, input: call.input };
          const r = signal.aborted ? { output: 'Cancelled.', isError: true } : await this.callTool(client, tools, call.name, call.input);
          results.push({ id: call.id, ...r });
          yield { type: 'tool_result', id: call.id, ...r };
        }
        chat.addResults(results);
        save();
        if (signal.aborted) throw new Error('Cancelled.');
      }
      yield { type: 'done', ok: false, output: '', error: `Stopped after ${MAX_STEPS} steps.` };
    } catch (e) {
      yield { type: 'done', ok: false, output: '', error: signal.aborted ? 'Cancelled.' : (e as Error).message };
    } finally {
      await client.close().catch(() => {});
    }
  }

  private async callTool(client: Client, tools: ToolDef[], name: string, input: Record<string, unknown> | null) {
    if (!tools.some((t) => t.name === name)) return { output: `There is no tool named "${name}".`, isError: true };
    if (!input) return { output: 'The arguments were not valid JSON. Try again.', isError: true };
    try {
      const r: any = await client.callTool({ name, arguments: input }, undefined, { timeout: FOREVER, signal: this.abort.signal });
      return { output: (r.content ?? []).map((x: any) => x.text ?? `[${x.type}]`).join('\n') as string, isError: !!r.isError };
    } catch (e) {
      return { output: (e as Error).message, isError: true };
    }
  }
}

async function connectSocket(file: string): Promise<Transport> {
  const socket = net.connect(file);
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const buffer = new ReadBuffer();
  const t: Transport = {
    start: async () => {
      socket.on('data', (d) => {
        buffer.append(d as Buffer);
        for (;;) {
          let m: JSONRPCMessage | null;
          try { m = buffer.readMessage(); } catch (e) { t.onerror?.(e as Error); continue; }
          if (!m) break;
          t.onmessage?.(m);
        }
      });
      socket.on('error', (e) => t.onerror?.(e));
      socket.on('close', () => t.onclose?.());
    },
    send: async (m) => { socket.write(serializeMessage(m)); },
    close: async () => { socket.destroy(); },
  };
  return t;
}
