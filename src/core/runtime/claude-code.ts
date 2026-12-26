import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { BRIDGE } from '../mcp/bridge-path';
import { AGENT_TOOLS, FILE_TOOLS } from '../mcp/tools';
import { runtimeSandboxArgs } from '../sandbox/bwrap';
import { closedFds } from '../sandbox/close-fds';
import { findBinary } from './install';
import { sinceLast } from './running-total';
import type { Usage } from '../../shared/types';
import type { RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeEvent } from './types';

/** Tools the agent has. Bash is left out on purpose: commands go through our sandboxed run_command. */
export const CLAUDE_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep'];

export function claudeArgs(context: RuntimeContext, sessionId?: string): string[] {
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    // Ignore the user's own settings, hooks and MCP servers; confine file tools to the worktree.
    '--restricted', '--strict-mcp-config', '--disable-slash-commands',
    '--tools', CLAUDE_TOOLS.join(','),
    // "ask" sends every file tool to our permission handler. No handler, no access.
    '--permission-mode', 'manual',
    '--permission-prompt-tool', 'mcp__hello-world__permission_prompt',
    '--settings', JSON.stringify({
      permissions: { ask: CLAUDE_TOOLS, allow: [...AGENT_TOOLS, ...FILE_TOOLS].map((t) => `mcp__hello-world__${t}`) },
    }),
    '--mcp-config', JSON.stringify({
      mcpServers: { 'hello-world': { command: '/usr/bin/node', args: ['/opt/hello-world/bridge.mjs', '/opt/hello-world/mcp.sock'] } },
    }),
    // Resumed sessions get the current template's prompt, not the recorded one.
    '--system-prompt-snapshot', 'off',
    // Still asks our handler for each read; this only makes the folder reachable.
    ...(context.projectFolder ? [`--add-dir=${context.projectFolder}`] : []),
    ...(context.readPaths ?? []).map((g) => `--add-dir=${g.kind === 'folder' ? g.path : path.dirname(g.path)}`),
    `--model=${context.model}`,
    `--append-system-prompt=${context.systemPrompt}`,
    ...(context.maxCostUsd !== undefined ? [`--max-budget-usd=${context.maxCostUsd.toFixed(4)}`] : []),
    ...(sessionId ? [`--resume=${sessionId}`] : []),
  ];
}

export class ClaudeCodeRuntime implements RuntimeAdapter {
  private child?: ChildProcess;
  private cancelled = false;

  capabilities(): RuntimeCapabilities {
    return { label: 'Claude Code', mcp: true, resume: true, requires: [], providers: ['anthropic'], notes: [], needsFileTools: false, images: true };
  }
  run(task: string, context: RuntimeContext) { return this.start(task, context); }
  resume(sessionId: string, message: string, context: RuntimeContext) { return this.start(message, context, sessionId); }
  cancel(): void {
    this.cancelled = true;
    // Killing bwrap tears down its PID namespace, and everything in it.
    this.child?.kill('SIGKILL');
  }

  private async *start(input: string, context: RuntimeContext, sessionId?: string): AsyncGenerator<RuntimeEvent> {
    const sessions = path.join(context.stateDir, 'claude-sessions');
    fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
    const child = this.child = spawnClaude(claudeArgs(context, sessionId), {
      worktree: context.worktree, projectFolder: context.projectFolder, readRoots: context.readPaths, apiKey: context.apiKey,
      // The agent's sessions are kept apart from the user's.
      binds: [[sessions, path.join(os.homedir(), '.claude/projects')]],
      roBinds: [[BRIDGE, '/opt/hello-world/bridge.mjs'], [context.mcpSocket, '/opt/hello-world/mcp.sock']],
    });
    if (this.cancelled) child.kill('SIGKILL');

    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    const exit = new Promise<string>((done) => {
      child.on('error', (e) => done(e.message));
      child.on('close', (code, signal) => done(`Claude Code exited (${signal ?? code}).`));
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end(input);

    let finished = false;
    let session = sessionId ?? '';
    try {
      for await (const line of readline.createInterface({ input: child.stdout! })) {
        for (const event of parseClaudeLine(line)) {
          if (event.type === 'session') session = event.sessionId;
          yield event.type === 'usage' ? { type: 'usage', usage: sinceLast(context.stateDir, session, event.usage) } : event;
          if (event.type === 'done') finished = true;
        }
        if (finished) break;
      }
      if (!finished) {
        const why = await exit;
        yield { type: 'done', ok: false, output: '', error: this.cancelled ? 'Cancelled.' : [why, stderr.trim()].filter(Boolean).join('\n') };
      }
    } finally {
      if (finished) await Promise.race([exit, new Promise((r) => setTimeout(r, 5000).unref())]);
      child.kill('SIGKILL');
    }
  }
}

function spawnClaude(args: string[], o: {
  worktree?: string; projectFolder?: string; readRoots?: { path: string; kind: 'folder' | 'file' }[]; apiKey?: string; binds?: [string, string][]; roBinds?: [string, string][];
}): ChildProcess {
  const home = os.homedir();
  const config = path.join(home, '.claude');
  // The CLI rewrites ~/.claude.json, so it gets a throwaway copy.
  const globalConfig = fs.openSync(path.join(home, '.claude.json'), 'r');
  try {
    return spawn(...closedFds('/usr/bin/bwrap', runtimeSandboxArgs({
      worktree: o.worktree,
      projectFolder: o.projectFolder,
      readRoots: o.readRoots,
      files: [[3, path.join(home, '.claude.json')]],
      // ~/.claude must be writable for login refresh.
      binds: [[config, config], ...(o.binds ?? [])],
      roBinds: [[claudeBinary(), '/opt/hello-world/claude'], ...(o.roBinds ?? [])],
      env: {
        DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ENABLE_TOOL_SEARCH: 'false',
        // A tool call may wait on the user for days.
        MCP_TOOL_TIMEOUT: String(2 ** 31 - 1),
        ...(o.apiKey ? { ANTHROPIC_API_KEY: o.apiKey } : {}),
      },
    }, ['/opt/hello-world/claude', ...args]), { env: {}, keep: [3] }), { stdio: ['pipe', 'pipe', 'pipe', globalConfig], env: {} });
  } finally {
    fs.closeSync(globalConfig);
  }
}

/** One question to a model, with no tools, files or saved session. */
export async function claudeComplete(prompt: string, model: string, apiKey?: string, signal?: AbortSignal, system?: string): Promise<{ text: string; usage: Usage[] }> {
  const child = spawnClaude(['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config',
    '--disable-slash-commands', '--no-session-persistence', '--tools', '', `--model=${model}`,
    ...(system ? [`--append-system-prompt=${system}`] : [])], { apiKey });
  const kill = () => child.kill('SIGKILL');
  const timer = setTimeout(kill, 90_000);
  signal?.addEventListener('abort', kill);
  try {
    if (signal?.aborted) kill();
    child.on('error', () => {});
    child.stdin!.on('error', () => {});
    child.stderr!.resume();
    child.stdin!.end(prompt);
    const usage: Usage[] = [];
    for await (const line of readline.createInterface({ input: child.stdout! })) {
      for (const e of parseClaudeLine(line)) {
        if (e.type === 'usage') usage.push(e.usage);
        if (e.type === 'done') {
          if (!e.ok) throw new Error(e.error);
          return { text: e.output, usage };
        }
      }
    }
    throw new Error('Claude Code gave no answer.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', kill);
    kill();
  }
}

function claudeBinary(): string {
  const found = findBinary('claude');
  if (!found) throw new Error('Claude Code is not installed, or "claude" is not on PATH.');
  return found;
}

/** One line of stream-json to zero or more events. Unknown messages are ignored. */
export function parseClaudeLine(line: string): RuntimeEvent[] {
  let m: any;
  try { m = JSON.parse(line); } catch { return []; }
  const content: any[] = Array.isArray(m?.message?.content) ? m.message.content : [];
  switch (m?.type) {
    case 'system':
      return m.subtype === 'init' ? [{ type: 'session', sessionId: m.session_id }] : [];
    case 'assistant':
      return content.flatMap((c): RuntimeEvent[] =>
        c.type === 'text' ? [{ type: 'text', text: c.text }]
        : c.type === 'tool_use' ? [{ type: 'tool_use', id: c.id, tool: c.name, input: c.input }] : []);
    case 'user':
      return content.flatMap((c): RuntimeEvent[] =>
        c.type === 'tool_result' ? [{ type: 'tool_result', id: c.tool_use_id, output: flatten(c.content), isError: !!c.is_error }] : []);
    case 'result': {
      const usage = Object.entries<any>(m.modelUsage ?? {}).map(([model, u]): RuntimeEvent => ({
        type: 'usage',
        usage: {
          model, costUsd: u.costUSD ?? null, outputTokens: u.outputTokens ?? 0, cachedTokens: u.cacheReadInputTokens ?? 0,
          inputTokens: (u.inputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0),
        },
      }));
      const ok = !m.is_error && m.subtype === 'success';
      const output = typeof m.result === 'string' ? m.result : '';
      const refused = (m.permission_denials ?? []).map((d: any): RuntimeEvent =>
        ({ type: 'refused', id: d.tool_use_id, tool: d.tool_name, input: d.tool_input }));
      return [...usage, ...refused, ok ? { type: 'done', ok, output } : { type: 'done', ok, output, error: output || m.errors?.join('\n') || m.subtype || 'Failed.',
        ...(m.subtype === 'error_max_budget_usd' ? { outOfBudget: true } : {}) }];
    }
    default: return [];
  }
}

function flatten(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((c) => c?.text ?? `[${c?.type}]`).join('\n') : '';
}
