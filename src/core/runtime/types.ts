import type { PermissionSet, RuntimeEvent, RuntimeInfo } from '../../shared/types';

export type { RuntimeEvent };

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
  provider: string;
  /** For servers the user added. */
  baseUrl?: string;
  /** The server is marked free and runs on this computer. */
  free?: boolean;
  permissions: PermissionSet;
  /** The user's project folder, unless the agent may never read it. Each read is still checked. */
  projectFolder?: string;
  /** Extra read-only folders and files the user chose for this agent (real locations), unless reading them is turned off. Each read is still checked. */
  readPaths?: { path: string; kind: 'folder' | 'file' }[];
  /** Stop before spending more than this. */
  maxCostUsd?: number;
  toolPaths: string[];
}

export interface RuntimeCapabilities extends Omit<RuntimeInfo, 'id'> {
  /** True if it has no file tools of its own and uses ours. */
  needsFileTools: boolean;
  /** An image returned by one of our tools reaches the model. */
  images?: boolean;
}

/** One object per run. */
export interface RuntimeAdapter {
  capabilities(): RuntimeCapabilities;
  run(task: string, context: RuntimeContext): AsyncIterable<RuntimeEvent>;
  resume(sessionId: string, message: string, context: RuntimeContext): AsyncIterable<RuntimeEvent>;
  cancel(): void;
}

export type RuntimeFactory = () => RuntimeAdapter;
