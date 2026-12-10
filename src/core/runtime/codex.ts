import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRIDGE } from '../mcp/bridge-path';
import { findBinary, installFolders } from './install';
import { SandboxedCli } from './process';
import type { Usage } from '../../shared/types';
import type { RuntimeAdapter, RuntimeCapabilities, RuntimeContext, RuntimeEvent } from './types';

/** Codex's own ways of acting, all off: it works only through our tools, which check permissions. */
const DISABLED = ['shell_tool', 'unified_exec', 'hooks', 'plugins', 'apps', 'multi_agent', 'browser_use', 'computer_use', 'image_generation'];

export function codexArgs(c: RuntimeContext, sessionId?: string): string[] {
  const config: Record<string, unknown> = {
    approval_policy: 'never', sandbox_mode: 'read-only', web_search: 'disabled', developer_instructions: c.systemPrompt,
    'mcp_servers.friendship.command': '/usr/bin/node',
    'mcp_servers.friendship.args': ['/opt/friendship/bridge.mjs', '/opt/friendship/mcp.sock'],
    'mcp_servers.friendship.required': true,
    // We decide, and a tool call may wait on the user for days.
    'mcp_servers.friendship.default_tools_approval_mode': 'approve',
    'mcp_servers.friendship.tool_timeout_sec': 2_000_000,
  };
  return [
    'exec', ...(sessionId ? ['resume'] : []),
    '--json', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    ...DISABLED.flatMap((f) => ['--disable', f]),
    // JSON strings, numbers and arrays are also valid TOML.
    ...Object.entries(config).flatMap(([k, v]) => ['-c', `${k}=${JSON.stringify(v)}`]),
    `--model=${c.model}`,
    ...(sessionId ? ['--', sessionId] : []), '-',
  ];
}

export class CodexRuntime implements RuntimeAdapter {
  private cli = new SandboxedCli();

  capabilities(): RuntimeCapabilities {
    return {
      label: 'Codex', mcp: true, resume: true, requires: [], providers: ['openai'], needsFileTools: true,
      notes: [...(findBinary('codex') ? [] : ['Codex is not installed. Install it with "npm install -g @openai/codex", then run "codex login".'])],
    };
  }
  run(task: string, c: RuntimeContext) { return this.start(task, c); }
  resume(sessionId: string, message: string, c: RuntimeContext) { return this.start(message, c, sessionId); }
  cancel(): void { this.cli.cancel(); }

  private async *start(input: string, c: RuntimeContext, sessionId?: string): AsyncGenerator<RuntimeEvent> {
    const binary = findBinary('codex');
    if (!binary) throw new Error('Codex is not installed. Install it with "npm install -g @openai/codex".');
    const home = path.join(os.homedir(), '.codex');
    const sessions = path.join(c.stateDir, 'codex-sessions');
    for (const d of [home, sessions]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

    const lines = this.cli.lines({
      worktree: c.worktree,
      // Our tools do the writing, from outside this sandbox.
      readOnly: true,
      env: { ...(c.apiKey ? { CODEX_API_KEY: c.apiKey } : {}) }, files: [],
      binds: [[home, home], [sessions, path.join(home, 'sessions')]],
      roBinds: [...installFolders(binary).map((p): [string, string] => [p, p]), [BRIDGE, '/opt/friendship/bridge.mjs'], [c.mcpSocket, '/opt/friendship/mcp.sock']],
    }, [...(binary.endsWith('.js') ? ['/usr/bin/node'] : []), binary, ...codexArgs(c, sessionId)], input);

    let output = '', error = '', thread = sessionId ?? '', finished = false;
    for (;;) {
      const { value, done } = await lines.next();
      if (done) {
        const ok = finished && !error;
        yield ok ? { type: 'done', ok, output }
          : { type: 'done', ok, output, error: this.cli.cancelled ? 'Cancelled.' : error || value.stderr || `Codex exited (${value.code}).` };
        return;
      }
      const line = parseCodexLine(value, c.model);
      for (const e of line.events) {
        if (e.type === 'session') thread = e.sessionId;
        if (e.type === 'text') output = e.text;
        yield e.type === 'usage' ? { type: 'usage', usage: sinceLast(path.join(c.stateDir, 'codex-usage.json'), thread, e.usage) } : e;
      }
      if (line.finished) finished = true;
      if (line.error) error = line.error;
    }
  }
}

/** Codex reports a thread's running total, so a resumed thread must not count its past again. */
export function sinceLast(file: string, thread: string, total: Usage): Usage {
  let seen: Record<string, [number, number, number]> = {};
  try { seen = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first time */ }
  const [input, cached, output] = seen[thread] ?? [0, 0, 0];
  fs.writeFileSync(file, JSON.stringify({ ...seen, [thread]: [total.inputTokens, total.cachedTokens, total.outputTokens] }));
  return {
    ...total, inputTokens: Math.max(0, total.inputTokens - input), cachedTokens: Math.max(0, total.cachedTokens - cached),
    outputTokens: Math.max(0, total.outputTokens - output),
  };
}

export function parseCodexLine(line: string, model: string): { events: RuntimeEvent[]; finished?: boolean; error?: string } {
  let m: any;
  try { m = JSON.parse(line); } catch { return { events: [] }; }
  const item = m?.item;
  switch (m?.type) {
    case 'thread.started': return { events: [{ type: 'session', sessionId: m.thread_id }] };
    case 'item.started':
      return { events: item?.type === 'mcp_tool_call' ? [{ type: 'tool_use', id: item.id, tool: item.tool, input: item.arguments }] : [] };
    case 'item.completed':
      if (item?.type === 'agent_message') return { events: [{ type: 'text', text: item.text }] };
      if (item?.type === 'mcp_tool_call') {
        const text = item.error?.message ?? (item.result?.content ?? []).map((x: any) => x.text ?? `[${x.type}]`).join('\n');
        return { events: [{ type: 'tool_result', id: item.id, output: text, isError: !!item.error || !!item.result?.is_error }] };
      }
      return { events: [] };
    case 'turn.completed': {
      const cached = m.usage?.cached_input_tokens ?? 0;
      return {
        finished: true,
        events: [{ type: 'usage', usage: { model, inputTokens: (m.usage?.input_tokens ?? 0) - cached, cachedTokens: cached, outputTokens: m.usage?.output_tokens ?? 0, costUsd: null } }],
      };
    }
    case 'turn.failed': return { events: [], error: m.error?.message ?? 'Codex failed.' };
    case 'error': return { events: [], error: undefined }; // retries report here; a real failure also sends turn.failed
    default: return { events: [] };
  }
}
