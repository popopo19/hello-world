/** The real app with a scripted agent, so the window can be tested without a model. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RuntimeAdapter, RuntimeContext, RuntimeEvent } from '../../src/core/runtime/types';
import { startApp } from '../../src/main/app';
import { REPORT_PREFIX } from '../../src/shared/types';

class ScriptedAgent implements RuntimeAdapter {
  private stop = new AbortController();
  capabilities() { return { label: 'Claude Code', mcp: true, resume: true, requires: [], providers: ['anthropic'], notes: [], needsFileTools: false }; }
  resume(id: string, message: string, c: RuntimeContext) { return this.run(message, c, id); }
  cancel() { this.stop.abort(); }
  async *run(input: string, c: RuntimeContext, resumed?: string): AsyncGenerator<RuntimeEvent> {
    // The project doc, memory and news come before the task.
    const task = input.includes(REPORT_PREFIX) ? 'report' : input.includes('another agent on this project') ? 'answer' : input.trim().split('\n').at(-1)!;
    // Files attached to the message: record what the agent could read, to check against after the run.
    if (input.includes('The user attached these files to this message.')) {
      const seen = (c.readPaths ?? []).filter((r) => r.path.includes('/attachments/runs/')).flatMap((r) => (r.kind === 'folder' ? fs.readdirSync(r.path).map((n) => [n, fs.readFileSync(path.join(r.path, n), 'utf8')]) : []));
      fs.writeFileSync(path.join(process.env.HELLO_WORLD_DATA_DIR!, 'e2e-attach-seen.json'), JSON.stringify({ seen, mentioned: input.includes('/attachments/runs/') }));
    }
    yield { type: 'session', sessionId: resumed ?? 'e2e-session' };
    yield { type: 'text', text: resumed ? 'Picking up where I left off.' : 'Starting.' };
    if (task === 'markdown') {
      for (const n of [1, 2, 3, 4]) {
        yield { type: 'tool_use', id: `r${n}`, tool: 'Read', input: { file_path: `src/file${n}.ts` } };
        yield { type: 'tool_result', id: `r${n}`, output: 'x', isError: false };
      }
      yield { type: 'text', text: [
        '# Plan', 'I read the **four files**. The bug is in `file2.ts`, which [the docs](https://example.com/) warn about, see [here](src/file2.ts).', '',
        '- [x] Find the bug', '- [ ] Fix it', '', '| File | Problem |', '|---|---|', '| `file2.ts` | Off by one |', '',
        '## The fix', '1. Change the constant', '2. Run the tests', '', '```ts', 'const a = 1;', '```', '', '> Check this first.', '',
        '<b>raw</b> ![a chart](https://example.com/x.png) [bad](javascript:alert(1))',
      ].join('\n') };
    }
    if (task === 'filelinks') {
      yield { type: 'text', text: 'Files: [the report](project-file:notes.md), [gone](<project-file:no such file.md>), <project-file:bin.dat>, ![pic](project-file:notes.md), [broken](project-file:%E0%A4%A) and [web](https://example.com/).' };
    }
    if (task === 'wait') await sleep(60_000, null, { signal: this.stop.signal });
    if (task === 'fail') throw new Error('The model is unavailable.');
    if (task === 'answer') { yield { type: 'done', ok: true, output: 'The answer is 42.' }; return; }
    if (task === 'report') { yield { type: 'text', text: 'Helper says the answer is 42.' }; yield { type: 'done', ok: true, output: 'Helper says the answer is 42.' }; return; }
    if (task === 'todo') {
      // Adds a task with long details, then renames it: each call asks the user first.
      const client = new Client({ name: 'e2e', version: '1' });
      await client.connect(new StdioClientTransport({ command: '/usr/bin/node', args: [path.join(import.meta.dirname, '../mcp/bridge.mjs'), c.mcpSocket] }));
      const addArgs = { title: 'Agent task', details: 'w'.repeat(1200) + ' LAST-WORDS' };
      yield { type: 'tool_use', id: 't1', tool: 'mcp__hello-world__add_todo', input: addArgs };
      const added: any = await client.callTool({ name: 'add_todo', arguments: addArgs });
      yield { type: 'tool_result', id: 't1', output: added.content[0].text, isError: !!added.isError };
      const id = /task (\S+) \(/.exec(added.content[0].text)?.[1];
      if (id) {
        const editArgs = { id, title: 'Agent task, renamed' };
        yield { type: 'tool_use', id: 't2', tool: 'mcp__hello-world__edit_todo', input: editArgs };
        const edited: any = await client.callTool({ name: 'edit_todo', arguments: editArgs });
        yield { type: 'tool_result', id: 't2', output: edited.content[0].text, isError: !!edited.isError };
      }
      await client.close();
    }
    if (task === 'askuser1' || task === 'askuser3' || task === 'askuserwait') {
      // ask_user: needs no permission. Its text is untrusted, so one option carries markup that must show as plain text.
      const client = new Client({ name: 'e2e', version: '1' });
      await client.connect(new StdioClientTransport({ command: '/usr/bin/node', args: [path.join(import.meta.dirname, '../mcp/bridge.mjs'), c.mcpSocket] }));
      const first = { question: task === 'askuser1' ? 'Which database?' : 'Which **database**?', options: ['SQLite', 'Postgres', '<b>raw</b> ![x](https://example.com/x.png)'] };
      const questions = task === 'askuser3' ? [first, { question: 'Add tests?', options: ['Yes', 'No'] }, { question: 'Name it?', options: ['Alpha', 'Beta'] }] : [first];
      yield { type: 'tool_use', id: 'q1', tool: 'mcp__hello-world__ask_user', input: { questions } };
      const r: any = await client.callTool({ name: 'ask_user', arguments: { questions } }).catch((e) => ({ content: [{ text: String(e) }], isError: true }));
      await client.close().catch(() => {});
      yield { type: 'tool_result', id: 'q1', output: r.content[0].text, isError: !!r.isError };
    }
    if (task === 'command' || task === 'netcommand' || task === 'commit' || task === 'ask' || task === 'assign' || task === 'access') {
      if (task === 'commit') fs.writeFileSync(path.join(c.worktree, 'hello.txt'), 'hello\n');
      const client = new Client({ name: 'e2e', version: '1' });
      await client.connect(new StdioClientTransport({ command: '/usr/bin/node', args: [path.join(import.meta.dirname, '../mcp/bridge.mjs'), c.mcpSocket] }));
      const name = task === 'command' || task === 'netcommand' ? 'run_command' : task === 'commit' ? 'git_commit' : task === 'assign' ? 'assign_task' : task === 'access' ? 'request_access' : 'ask_agent';
      const args = task === 'command' ? { command: 'echo one', reason: 'To see it.' } : task === 'netcommand' ? { command: 'echo net', network: true, reason: 'To fetch it.' } : task === 'commit' ? { message: 'Add hello', reason: 'The file is ready.' }
        : task === 'access' ? { path: process.env.E2E_READ!, access: 'read', reason: 'To read the guide.' }
        : task === 'assign' ? { name: 'Helper', task: 'Find the answer.', reason: 'The plan depends on it.' }
        : { name: 'Helper', message: 'What is the answer?', reason: 'The plan depends on it.' };
      yield { type: 'tool_use', id: 't1', tool: `mcp__hello-world__${name}`, input: args };
      const r: any = await client.callTool({ name, arguments: args });
      await client.close();
      yield { type: 'tool_result', id: 't1', output: r.content[0].text, isError: !!r.isError };
    }
    yield { type: 'usage', usage: { model: 'sonnet-e2e', inputTokens: 1200, outputTokens: 34, cachedTokens: 5, costUsd: 0.25 } };
    yield { type: 'text', text: 'All finished.' };
    yield { type: 'done', ok: true, output: 'All finished.' };
  }
}

/** Like Aider: cannot use our tools, and cannot ask. */
class LimitedAgent extends ScriptedAgent {
  override capabilities() { return { ...super.capabilities(), label: 'Limited', mcp: false, requires: ['write_files'] as never[] }; }
}

/** Stands in for the Built-in runtime: any provider, needs a model with tools. */
class BuiltinLikeAgent extends ScriptedAgent {
  override capabilities() { return { ...super.capabilities(), label: 'Built-in', providers: 'any' as never, needsFileTools: true }; }
}

void startApp({
  runtimes: { 'claude-code': () => new ScriptedAgent(), limited: () => new LimitedAgent(), builtin: () => new BuiltinLikeAgent() },
  // Not a real model, which would cost money.
  complete: async () => ({ text: 'Did the task.', usage: [] }),
  // Not the real keyring, and no real notifications.
  cipher: { problem: () => null, encrypt: (t) => Buffer.from([...t].reverse().join('')), decrypt: (d) => [...d.toString()].reverse().join('') },
  notify: (title) => fs.appendFileSync(path.join(process.env.HELLO_WORLD_DATA_DIR!, 'notified.txt'), title + '\n'),
  pickFolder: async (title) => {
    if (title?.includes('agent to work in')) return process.env.E2E_SOLO!;
    if (title?.includes('may read')) return process.env.E2E_READ!;
    if (title?.includes('where to create')) return process.env.E2E_NEWLOC!;
    // Team folders (organization teams, floating agents): a test names the next one by writing it to <data dir>/next-team-folder.txt; with no file the pick is cancelled.
    if (title?.includes('team folder')) {
      const f = path.join(process.env.HELLO_WORLD_DATA_DIR!, 'next-team-folder.txt');
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : null;
    }
    // A test can name the project folder the next pick returns, by writing it to this file.
    const next = path.join(process.env.HELLO_WORLD_DATA_DIR!, 'next-project-folder.txt');
    return fs.existsSync(next) ? fs.readFileSync(next, 'utf8').trim() : process.env.E2E_REPO!;
  },
  pickFile: async () => process.env.E2E_READ_FILE!,
});
