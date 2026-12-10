import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { Action, PermissionGate, Verdict } from '../permissions/gate';
import { access } from '../permissions/capabilities';
import { runCommand } from '../sandbox/bwrap';
import type { Workspaces } from '../workspace/git';
import type { AgentInstance, Project } from '../../shared/types';

export interface RunServices {
  runId: string;
  project: Project;
  instance: AgentInstance;
  gate: PermissionGate;
  workspaces: Workspaces;
  signal: AbortSignal;
  /** Tool calls the permission gate has already judged and logged. */
  judged: Set<string>;
}

const text = (s: string, isError = false) => ({ content: [{ type: 'text' as const, text: s }], isError });

/** Maps a Claude Code file tool call to the actions it needs. null = a tool we do not know, so refuse it. */
export function claudeToolActions(tool: string, input: Record<string, unknown>): Action[] | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const file = (op: 'read' | 'write', p: string): Action => ({ kind: 'file', op, path: p, tool });
  switch (tool) {
    case 'Read': return [file('read', str(input.file_path))];
    case 'Write':
    case 'Edit': return [file('write', str(input.file_path))];
    case 'Grep': return [file('read', str(input.path) || '.')];
    case 'Glob': {
      // A pattern can itself be absolute or climb out; check its fixed leading part.
      const dir = str(input.path) || '.';
      const fixed = str(input.pattern).split('/').slice(0, -1);
      const wild = fixed.findIndex((s) => /[*?[{]/.test(s));
      if (fixed.slice(wild < 0 ? fixed.length : wild).includes('..')) return null;
      const lead = fixed.slice(0, wild < 0 ? undefined : wild).join('/');
      return [file('read', str(input.pattern).startsWith('/') ? lead || '/' : path.join(dir, lead))];
    }
    default: return null;
  }
}

/**
 * The tools one run can use, on a socket only that run's sandbox can see.
 * The socket is the run's identity, so agents never say who they are.
 */
export async function startRunServer(s: RunServices): Promise<{ socketPath: string; close: () => void }> {
  // Short path: unix socket paths are limited to 107 bytes.
  const dir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR ?? os.tmpdir(), 'friendship-'));
  const socketPath = path.join(dir, 'mcp.sock');
  const sockets = new Set<net.Socket>();
  // Commands and commits take turns, so the tree cannot change underneath a commit.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    const mcp = createMcp(s, inTurn);
    socket.on('close', () => { sockets.delete(socket); void mcp.close(); });
    mcp.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createMcp(s: RunServices, inTurn: <T>(fn: () => Promise<T>) => Promise<T>): McpServer {
  const mcp = new McpServer({ name: 'friendship', version: '0.1.0' });

  mcp.registerTool('permission_prompt', {
    description: 'Internal: permission checks.',
    inputSchema: { tool_name: z.string(), input: z.record(z.string(), z.unknown()), tool_use_id: z.string().optional() },
  }, async ({ tool_name, input, tool_use_id }, extra) => {
    if (tool_use_id) s.judged.add(tool_use_id);
    const signal = AbortSignal.any([s.signal, extra.signal]);
    let verdict: Verdict = { ok: true };
    const actions = claudeToolActions(tool_name, input);
    if (!actions) verdict = { ok: false, message: `Blocked: ${tool_name} is not available.` };
    for (const action of actions ?? []) {
      verdict = await s.gate.authorize(s.runId, action, signal);
      if (!verdict.ok) break;
    }
    return text(JSON.stringify(verdict.ok
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: verdict.message }));
  });

  mcp.registerTool('run_command', {
    description: 'Run a bash command in your worktree, inside a sandbox. There is no network unless you set network: true. ' +
      'Git history is read-only here; use git_commit to commit. If you lack permission the user is asked, so this can take a while.',
    inputSchema: {
      command: z.string().min(1),
      reason: z.string().describe('Why you need to run this. Shown to the user if permission is needed.'),
      network: z.boolean().default(false),
      timeout_seconds: z.number().int().min(1).max(3600).default(300),
    },
  }, async ({ command, reason, network, timeout_seconds }, extra) => {
    const signal = AbortSignal.any([s.signal, extra.signal]);
    const verdict = await s.gate.authorize(s.runId, { kind: 'command', command, network, reason }, signal);
    if (!verdict.ok) return text(verdict.message, true);
    return inTurn(async () => {
      const p = s.gate.permissions(s.runId);
      const history = access(p, 'read_default_branch') === 'allow';
      const r = await runCommand({
        worktree: s.instance.worktreePath, network,
        writable: access(p, 'write_files') === 'allow',
        gitCommonDir: history ? await s.workspaces.commonDir(s.project) : undefined,
      }, command, { timeoutMs: timeout_seconds * 1000, signal });
      return text([r.output.trimEnd(), r.note, `[exit code ${r.exitCode ?? 'none'}]`].filter(Boolean).join('\n'), r.exitCode !== 0);
    });
  });

  mcp.registerTool('git_commit', {
    description: 'Commit every change in your worktree to your own branch. If you lack permission the user is asked.',
    inputSchema: {
      message: z.string().min(1),
      reason: z.string().describe('Why this is ready to commit. Shown to the user if permission is needed.'),
    },
  }, async ({ message, reason }, extra) => {
    const signal = AbortSignal.any([s.signal, extra.signal]);
    const verdict = await s.gate.authorize(s.runId,
      { kind: 'capability', capability: 'git_commit', summary: `git commit: ${message.split('\n')[0]}`, reason }, signal);
    if (!verdict.ok) return text(verdict.message, true);
    try {
      const id = await inTurn(() => s.workspaces.commit(s.instance, s.instance.name, message));
      return text(`Committed ${id} to ${s.instance.branch}.`);
    } catch (e) {
      return text((e as Error).message, true);
    }
  });

  return mcp;
}
