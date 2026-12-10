import type { Usage } from '../../shared/types';

export type RuntimeEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; tool: string; input: unknown }
  | { type: 'tool_result'; id: string; output: string; isError: boolean }
  /** The runtime refused a tool call, possibly before our permission gate saw it. */
  | { type: 'refused'; id: string; tool: string; input: unknown }
  | { type: 'usage'; usage: Usage }
  /** Always the last event. */
  | { type: 'done'; ok: boolean; output: string; error?: string };

export interface RuntimeContext {
  worktree: string;
  systemPrompt: string;
  model: string;
  /** Unix socket of this run's MCP server. */
  mcpSocket: string;
  /** Private folder for this agent's runtime state (sessions). */
  stateDir: string;
  /** Uses the runtime's own login when absent. */
  apiKey?: string;
}

export interface RuntimeCapabilities { mcp: boolean; resume: boolean; reportsUsage: boolean; reportsCost: boolean }

/** One object per run. */
export interface RuntimeAdapter {
  capabilities(): RuntimeCapabilities;
  run(task: string, context: RuntimeContext): AsyncIterable<RuntimeEvent>;
  resume(sessionId: string, message: string, context: RuntimeContext): AsyncIterable<RuntimeEvent>;
  cancel(): void;
}

export type RuntimeFactory = () => RuntimeAdapter;
