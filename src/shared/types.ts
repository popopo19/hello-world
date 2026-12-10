/** Domain types shared by the core and (from milestone 2) the renderer. */

export const CAPABILITIES = [
  'read_files', 'write_files', 'run_commands', 'network',
  'git_commit', 'read_default_branch', 'merge',
  'list_agents', 'ask_agent', 'assign_task', 'get_task_status',
  'remember', 'recall', 'edit_memory',
  'post_update', 'read_board', 'update_project_doc',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** A capability that is not mentioned is not granted: using it asks the user. */
export interface PermissionSet {
  /** allow = granted. deny = blocked without asking. Absent = ask the user. */
  modes: Partial<Record<Capability, 'allow' | 'deny'>>;
  /** Commands that may run without the blanket run_commands grant. See commands.ts. */
  commands: string[];
}

export interface BudgetLimits { perTaskUsd?: number; perProjectUsd?: number }

export interface TemplateConfig {
  name: string;
  description: string;
  systemPrompt: string;
  runtime: string;
  provider: string;
  model: string;
  permissions: PermissionSet;
  budget: BudgetLimits;
  expectedDurationMs: number;
}
export interface AgentTemplate extends TemplateConfig { id: string; version: number }

export interface Project {
  id: string; name: string; slug: string; repoPath: string; defaultBranch: string;
}

export type InstanceStatus = 'idle' | 'running' | 'waiting-for-approval' | 'paused';
export interface AgentInstance {
  id: string; projectId: string; templateId: string; name: string;
  status: InstanceStatus;
  worktreePath: string; gitDir: string; branch: string;
  overrides: PermissionSet;
}

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface Run {
  id: string; instanceId: string; templateId: string; templateVersion: number;
  input: string; output: string | null; error: string | null; status: RunStatus;
  sessionId: string | null; startedAt: number; endedAt: number | null;
}

export type ApprovalKind = 'permission' | 'interrupt' | 'communication' | 'budget' | 'merge';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'queued' | 'cancelled';
export interface ApprovalRequest {
  id: string; kind: ApprovalKind; projectId: string; instanceId: string; runId: string | null;
  summary: string; reason: string; payload: Record<string, unknown>;
  status: ApprovalStatus; createdAt: number; resolvedAt: number | null;
}
/** once = this action only. always = also save it as a grant on this agent. */
export type ApprovalDecision =
  | { approved: true; scope: 'once' | 'always' }
  | { approved: false; message?: string };

export interface Usage {
  model: string; inputTokens: number; outputTokens: number; cachedTokens: number; costUsd: number;
}
export interface AuditEntry {
  id: number; at: number; instanceId: string; runId: string | null;
  action: string; outcome: 'allowed' | 'approved' | 'denied' | 'blocked'; detail: string;
}
