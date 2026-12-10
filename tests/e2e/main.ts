/** The real app with a scripted agent, so the window can be tested without a model. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RuntimeAdapter, RuntimeContext, RuntimeEvent } from '../../src/core/runtime/types';
import { startApp } from '../../src/main/app';

class ScriptedAgent implements RuntimeAdapter {
  private stop = new AbortController();
  capabilities() { return { label: 'Claude Code', mcp: true, resume: true, requires: [], providers: ['anthropic'], notes: [], needsFileTools: false }; }
  resume(id: string, message: string, c: RuntimeContext) { return this.run(message, c, id); }
  cancel() { this.stop.abort(); }
  async *run(task: string, c: RuntimeContext, resumed?: string): AsyncGenerator<RuntimeEvent> {
    yield { type: 'session', sessionId: resumed ?? 'e2e-session' };
    yield { type: 'text', text: resumed ? 'Picking up where I left off.' : 'Starting.' };
    if (task === 'wait') await sleep(60_000, null, { signal: this.stop.signal });
    if (task === 'fail') throw new Error('The model is unavailable.');
    if (task === 'commit') {
      fs.writeFileSync(path.join(c.worktree, 'hello.txt'), 'hello\n');
      const client = new Client({ name: 'e2e', version: '1' });
      await client.connect(new StdioClientTransport({ command: '/usr/bin/node', args: [path.join(import.meta.dirname, '../mcp/bridge.mjs'), c.mcpSocket] }));
      const args = { message: 'Add hello', reason: 'The file is ready.' };
      yield { type: 'tool_use', id: 't1', tool: 'mcp__friendship__git_commit', input: args };
      const r: any = await client.callTool({ name: 'git_commit', arguments: args });
      await client.close();
      yield { type: 'tool_result', id: 't1', output: r.content[0].text, isError: !!r.isError };
    }
    yield { type: 'text', text: 'All finished.' };
    yield { type: 'done', ok: true, output: 'All finished.' };
  }
}

void startApp({ runtimes: { 'claude-code': () => new ScriptedAgent() }, pickFolder: async () => process.env.E2E_REPO! });
