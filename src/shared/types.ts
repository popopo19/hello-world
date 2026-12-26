/** Domain types shared by the core and (from milestone 2) the renderer. */

export const CAPABILITIES = [
  'read_files', 'read_project', 'read_extra', 'write_files', 'run_commands', 'network',
  'git_commit', 'read_default_branch', 'merge',
  'list_agents', 'ask_agent', 'assign_task', 'get_task_status',
  'remember', 'recall', 'edit_memory',
  'update_project_doc', 'read_todos', 'read_project_files', 'write_project_files',
  'edit_todos', 'read_worktrees',
  // Held only when access is 'allow': decides other agents' permission requests (see core/approver.ts).
  'approve_requests',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export type AccessMode = 'allow' | 'ask' | 'deny';

/** A capability that is not mentioned is not granted: using it asks the user. */
export interface PermissionSet {
  /** allow = granted. deny = blocked without asking. Absent = ask the user, or for an override, as the template says. */
  modes: Partial<Record<Capability, AccessMode>>;
  /** Commands that may run without the blanket run_commands grant. See commands.ts. */
  commands: string[];
  /** Which agents it may call or read (see calls.ts). Absent = 'team'. */
  reach?: Reach;
}
/** team = its own team only; siblings = also its sub-teams and sibling teams; org = any agent in the project. */
export type Reach = 'team' | 'siblings' | 'org';
export const REACHES: readonly Reach[] = ['team', 'siblings', 'org'];
export const reachOf = (p: PermissionSet): Reach => p.reach ?? 'team';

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
/** Runtime and model a new agent starts with (the library editor's starting values), and the ones a blank agent uses. */
export const DEFAULT_AGENT = { runtime: 'claude-code', provider: 'anthropic', model: 'sonnet' } as const;
export interface AgentTemplate extends TemplateConfig { id: string; version: number }

export interface TemplateVersion { version: number; createdAt: number; config: TemplateConfig }

/** An agent's Identity tab (window only): its own settings (an independent copy; nothing links it to the library). */
export interface AgentIdentity {
  agentId: string;
  agentName: string;
  config: TemplateConfig;
  /** How many times this agent's own copy has been saved (1 = as made). */
  configVersion: number;
  running: boolean;
}
/** One line of "what will change": values are short (long text is shown as a length). */
export interface IdentityChange { field: string; before: string; after: string }

/** A team member is its own full copy of an agent's config (`name` is the member name). Not linked to the library. */
export interface TeamMember extends TemplateConfig { id: string; /** How many clones (1..1000) the agent gets when the pack is added. Absent = 1. */ clones?: number }
/** Agents to add to a project together. */
export interface Team { id: string; name: string; members: TeamMember[] }

/** A unit of a project's organization. Teams nest; each owns one git folder. (Not the old saved-list `Team`, now "Starter pack".) */
export interface OrgTeam {
  id: string; projectId: string; parentTeamId: string | null; name: string;
  repoPath: string; defaultBranch: string; doc: string;
  budget: { usd: number | null };
  createdAt: number;
}

/** A team's spending (the team and its sub-teams) against its budget slice. null = no budget set / no parent budget. */
export interface OrgTeamUsage {
  spentUsd: number; budgetUsd: number | null; remainingUsd: number | null; parentBudgetUsd: number | null; percent: number | null;
}
/** Spending per team of one project; teamId null = floating agents. */
export interface TeamSpend { teamId: string | null; spentUsd: number }

/** What deleting a team would remove: the team, its sub-teams (depth 0 = the team itself) and every agent in them. */
export interface OrgTeamDeletePreview {
  teams: { id: string; name: string; depth: number }[];
  agents: { instanceId: string; name: string; teamId: string; teamName: string; runCount: number;
    /** Only in the window's preview: commits not in the team's default branch, uncommitted files, or true if that could not be checked. */
    ahead?: number; dirty?: boolean; unknownLoss?: boolean }[];
  /** Agents whose worktree or branch cleanup failed; their records were still removed. Only set after a delete. */
  skipped?: string[];
}

export interface Project {
  budgetUsd: number | null;
  id: string; name: string; slug: string; repoPath: string; defaultBranch: string;
  /** Extra branches the user protects, besides main, master and the default branch. Window-only. */
  protectedBranches: string[];
  /** Branches the user pre-approved as merge targets. Window-only. */
  mergeTargets: string[];
}

export interface RepoInfo { path: string; branches: string[]; current: string }
/**
 * What the user picked as a folder: a git repository, or a folder that needs git set up first. For teams and floating agents only:
 * `picked` is the chosen subfolder when repo.path is its repository's top; `emptyCommit` marks a repository with no commits yet.
 */
export type FolderPick =
  | { kind: 'repo'; repo: RepoInfo; picked?: string; emptyCommit?: boolean }
  | { kind: 'plain'; path: string; hasGit: boolean };
/** A project made from a folder, and the files left out of its first commit (with why). */
export interface StartedProject { project: Project; skipped: string[] }

export type InstanceStatus = 'idle' | 'running' | 'waiting-for-approval' | 'paused';
export interface AgentInstance {
  id: string; projectId: string; templateId: string; name: string;
  status: InstanceStatus;
  worktreePath: string; gitDir: string; branch: string;
  overrides: PermissionSet;
  /** The agent's own template config (a team member's hidden copy, or the library template), for the window. Not editable here. */
  templateConfig: TemplateConfig;
  /** Same as templateConfig.permissions. */
  templatePermissions: PermissionSet;
  /** Set only for a standalone agent (no project, no git): its folder is worktreePath. Project agents leave it out. */
  folderKind?: FolderKind;
  /** The organization team the agent belongs to; null = floating (then repoPath is its own repository folder). Absent for standalone agents. */
  teamId?: string | null;
  repoPath?: string;
  /** Clones: set on a clone (the head's id) and on a head leave it out/null. A clone is a real agent with its own worktree, branch and memory. */
  cloneOf?: string | null;
  /** 1 for the head, 2.. for clones. */
  cloneIndex?: number;
  /** Heads only: how many agents are in the group (1 = a normal agent). */
  cloneCount?: number;
  /** Heads only: the group's status counts. */
  groupStatus?: GroupStatus;
  /** Heads only: every member including the head, in index order. */
  clones?: CloneInfo[];
  /** Why the agent is waiting. Absent = not waiting. */
  waiting?: WaitReason;
}
export type WaitCause = 'approval' | 'question' | 'call_reply' | 'access' | 'paused' | 'interrupt' | 'queued' | 'budget' | 'communication' | 'merge';
/** Why an agent is waiting. Built only from app data; any agent-written text is shortened, plain text. Absent = not waiting. */
export interface WaitReason { cause: WaitCause; /** list text, max 40 chars */ short: string; /** hover/header text, max 140 chars */ text: string }
export interface GroupStatus { total: number; working: number; waiting: number; idle: number }
export interface CloneInfo { id: string; name: string; status: InstanceStatus; index: number }

/** private = a folder the app made for the agent. existing = one the user picked. */
export type FolderKind = 'private' | 'existing';
/** A general agent that belongs to no project. It works in one folder, with no branches. */
export interface StandaloneAgent {
  id: string; name: string; templateId: string; status: InstanceStatus;
  /** True for a blank agent: no persona or instructions, and no library template behind it. */
  blank: boolean;
  folderKind: FolderKind;
  /** Display only. For a private folder: "App-managed private folder". */
  folderLabel: string;
  createdAt: number;
  /** What the user changed for this agent, and what its template (or the blank agent) allows: the window edits the first. */
  overrides: PermissionSet;
  templatePermissions: PermissionSet;
  /** Why the agent is waiting. Absent = not waiting. */
  waiting?: WaitReason;
}
/**
 * What one agent has spent, for the agent page header. From the usage records the runtimes reported; null = the runtime reported
 * nothing for it (shown as "n/a"). Spend, tokens and budget only; never CPU or memory.
 */
export interface AgentUsage {
  /** The agent's latest run (the one working now, if any). null = it has never run. */
  run: { running: boolean; costUsd: number | null; tokens: number | null } | null;
  total: { costUsd: number | null; tokens: number | null };
  /** The agent's task budget (its own, else the app default), in dollars. null = none. */
  budgetUsd: number | null;
  /** The latest run's cost as a percent of that budget. null = no budget, or no cost reported. */
  budgetPercent: number | null;
}
/** One folder or file an agent may use outside its sandbox: picked by the user (read-only), or asked for by the agent and approved. Per agent. */
export interface ReadGrant {
  path: string; kind: 'folder' | 'file'; addedAt: number;
  /** The agent asked and the user approved: it is not asked about again. */
  approved?: boolean;
  /** The agent may also write there. Only ever by approval. */
  write?: boolean;
  /** It is gone from the disk: skipped when the agent starts, not an error. */
  missing: boolean;
  /** Now refused (for example a link was swapped in): not readable until the user removes it. null = fine. */
  refused: string | null;
  /** A folder with too many entries to check for secrets: it is not mounted, not readable and not named to the agent. */
  tooLarge: boolean;
  /** The agent's Extra read access is set to Never: nothing here can be read. Set for the window by the orchestrator. */
  neverRead?: boolean;
  /** A folder that is a git repository: its history is not readable through this grant (and .git is hidden). */
  gitRepo: boolean;
}
export const MAX_READ_PATHS = 20;
/** An agent with YOLO mode on, for the side bar mark and the Dashboard list. */
export interface YoloAgent { id: string; name: string }

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface Run {
  id: string; instanceId: string; templateId: string; templateVersion: number;
  input: string; output: string | null; error: string | null; status: RunStatus;
  sessionId: string | null; startedAt: number; endedAt: number | null;
}

export type ApprovalKind = 'permission' | 'interrupt' | 'communication' | 'budget' | 'merge' | 'question' | 'instructions';
export const INSTRUCTION_LIMITS = { chars: 100_000, reasonChars: 1000, perRun: 5 } as const;
/** payload of an 'instructions' request. before/after are exact: after is what gets saved. name/clones: the clone group it applies to. approver: it holds approve_requests. */
export interface InstructionsProposal { before: string; after: string; name: string; clones: number; approver: boolean }
/** ask_user limits. Everything an agent sends there is untrusted text. */
export const QUESTION_LIMITS = { questions: 5, questionChars: 300, minOptions: 2, maxOptions: 6, optionChars: 80, otherChars: 2000, pendingPerAgent: 2, perRun: 20 } as const;
/** ask_user: what an agent asks. payload.questions of a 'question' request. All text is untrusted. */
export interface AgentQuestion { question: string; options: string[] }
/** The user's answer to one question: a suggested option (by position), their own words, or none. */
export type QuestionAnswer = { option: number } | { other: string } | { skip: true };
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'queued' | 'cancelled';
export interface ApprovalRequest {
  id: string; kind: ApprovalKind; projectId: string; instanceId: string; runId: string | null;
  summary: string; reason: string; payload: Record<string, unknown>;
  status: ApprovalStatus; createdAt: number; resolvedAt: number | null;
}
/** An agent that decides, or is deciding, another agent's permission request. */
export interface ApproverRef { agentId: string; name: string }
/** On a pending request as payload.review: who is deciding it, or passed it on to the user. */
export interface ApprovalReview extends ApproverRef { state: 'deciding' | 'passed'; note?: string }
/** A request an agent approved or denied. */
export interface AgentDecision {
  id: string; at: number; projectId: string; instanceId: string; summary: string; approved: boolean; by: ApproverRef & { reason: string };
}
/** once = this action only. always = also save it as a grant on this agent. by: set only by the app when an agent decided. */
export type ApprovalDecision =
  /** queue is only for interrupts: deliver when the other agent is free. */
  /** addCommand: for a command, also add this to the agent's approved commands. */
  /** auto: set only by the app itself when YOLO mode released the request. The window cannot set it. */
  /** answers: only for a 'question' request, one per question. Never set by YOLO. */
  | { approved: true; scope: 'once' | 'always' | 'queue'; addCommand?: string; auto?: true; answers?: QuestionAnswer[]; by?: ApproverRef & { reason: string } }
  | { approved: false; message?: string; by?: ApproverRef & { reason: string } };

/** What an agent reports while it works. */
export type RuntimeEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; tool: string; input: unknown }
  | { type: 'tool_result'; id: string; output: string; isError: boolean }
  /** The runtime refused a tool call, possibly before our permission gate saw it. */
  | { type: 'refused'; id: string; tool: string; input: unknown }
  | { type: 'usage'; usage: Usage }
  /** Always the last event. */
  | { type: 'done'; ok: boolean; output: string; error?: string; outOfBudget?: boolean };
export interface StoredEvent { id: number; event: RuntimeEvent }

export interface Usage {
  model: string; inputTokens: number; outputTokens: number; cachedTokens: number;
  /** null = the runtime does not know; priced from the table in Settings. */
  costUsd: number | null;
}
/** One change a clone merge proposal would make to one clone's permissions, in plain words. */
export interface MergeChange { kind: 'widens' | 'narrows' | 'neutral'; text: string }
export interface MergeProposalMember { id: string; name: string; newName: string; cloneIndex: number; changes: MergeChange[] }
/** A numbered group that differs only in permissions: the head's permissions would replace the others'. The user confirms it in the window. */
export interface MergeProposal {
  projectId: string; teamId: string | null; base: string; headId: string;
  /** Head first. */
  members: MergeProposalMember[];
  widens: boolean; narrows: boolean;
  summary: string;
}
export interface MergeMember { id: string; name: string; cloneIndex: number }
export interface MergeGroup {
  projectId: string; teamId: string | null;
  /** The group name: the head's new name. */
  base: string;
  headId: string;
  /** Head first (cloneIndex 1), then the clones in order. */
  members: MergeMember[];
}
export type SkipReason = 'settings-differ' | 'running' | 'name-taken';
export interface MergeSkip {
  projectId: string; teamId: string | null; base: string;
  agents: { id: string; name: string }[];
  reason: SkipReason;
  /** settings-differ: the settings that differ, e.g. "model", "permissions.modes", "instructions", "overrides", "extraReadAccess". */
  differing: string[];
  /** One human sentence for a report. */
  detail: string;
}
export interface MergePlan { merges: MergeGroup[]; skipped: MergeSkip[]; proposals: MergeProposal[] }

export interface AuditEntry {
  id: number; at: number; instanceId: string; runId: string | null;
  action: string; outcome: 'allowed' | 'approved' | 'denied' | 'blocked'; detail: string;
  /** Allowed by YOLO mode instead of by a grant or the user. */
  autoAllowed?: boolean;
}

export type CallStatus = 'waiting' | 'queued' | 'running' | 'done' | 'failed';
export interface Call {
  id: string; projectId: string; callerId: string; calleeId: string; kind: 'ask' | 'task';
  message: string; reason: string; reply: string | null; error: string | null;
  depth: number; tokens: number; status: CallStatus;
  parentCallId: string | null; callerRunId: string | null; runId: string | null;
  createdAt: number; endedAt: number | null;
}
/** due = tell the caller now. later = the user stopped it, so mention it next time they talk. given = told. */
export type CallReport = 'due' | 'later' | 'given';
/** Files attached to one chat message: read-only for that message only. */
export const ATTACH_MAX_FILES = 5;
export const ATTACH_MAX_BYTES = 20 * 1024 * 1024;
/** The last line of a task that had files attached: this, then a JSON array of the file names. */
export const ATTACHED_PREFIX = 'Attached files (read-only, this message only): ';
export interface StagedAttachment { id: string; name: string; size: number }
/** What a task's text says was attached, for the window to show as chips. null = nothing. */
export function parseAttached(input: string): { text: string; names: string[] } | null {
  const i = input.lastIndexOf(`\n\n${ATTACHED_PREFIX}`);
  if (i < 0) return null;
  try {
    const names: unknown = JSON.parse(input.slice(i + 2 + ATTACHED_PREFIX.length));
    return Array.isArray(names) && names.every((n) => typeof n === 'string') ? { text: input.slice(0, i), names: names as string[] } : null;
  } catch { return null; }
}
/** Starts a message the app sends an agent, so the window can tell it from the user's. */
export const REPORT_PREFIX = 'Automatic report, not from the user: ';

/** A call with the agents' names, which outlive the agents. */
export interface NamedCall extends Call { caller: string; callee: string }
export interface CallTimeline {
  /** Newest first. */
  calls: NamedCall[];
  /** Counting restarts when the user lets an agent keep talking. */
  agents: { id: string; name: string; messages: number; tokens: number; maxMessages: number; maxTokens: number }[];
  /** Both directions together, over the window. */
  pairs: { names: [string, string]; messages: number; tokens: number }[];
  windowMin: number;
}
export interface MemoryEntry {
  id: string; instanceId: string; type: 'summary' | 'fact' | 'compacted'; text: string; createdAt: number; updatedAt: number;
}
export const TODO_STATUSES = ['open', 'in_progress', 'done'] as const;
/** The id of a to-do's column: one of TODO_STATUSES (the three built-in columns) or the id of a custom column the user made. */
export type TodoStatus = string;
export const MAX_TODO_COLUMNS = 10;
export const MAX_TODO_COLUMN_NAME = 40;
/** A column of a project's to-do board. Built-in ones (open, in_progress, done) cannot be renamed or deleted. Listed in display order. */
export interface TodoColumn { id: string; name: string; builtin: boolean }
/** A project's to-do list item. The user edits it in the window; agents with "Edit to-dos" may change it (never delete). */
export interface Todo {
  id: string; projectId: string; title: string; details: string; position: number;
  /** True when status is 'done'. */
  done: boolean; status: TodoStatus; createdAt: number; completedAt: number | null;
  /** The agent that last changed it (its current name), or null when the user did. */
  lastChangedByAgent: string | null;
  /** That agent's id; null for the user, and for changes recorded before ids were. */
  lastChangedByAgentId: string | null;
  /** Optional free-text label (max 40 characters), set in the window only. Empty when none. Shown as plain text. */
  subcategory: string;
}
/** `name` is the agent's current name; `agentId` is missing for the user and for old records. */
export interface FileChangeAuthor { kind: 'user' | 'agent'; name: string; agentId?: string }
/** Files the user keeps for one project, in an app-owned folder (not in the repo). Agents reach them only through gated tools. */
export interface ProjectFileInfo {
  name: string; size: number;
  addedBy: FileChangeAuthor;
  lastChangedBy: FileChangeAuthor;
  createdAt: number; updatedAt: number;
}
export interface ProjectFileLimits { maxFileBytes: number; maxTotalBytes: number; maxFiles: number }
/** State of the file copy of the project doc (.hello/PROJECT.md). conflict: changed outside the app, nothing written. blocked: not a plain file. */
export interface DocFileStatus {
  state: 'synced' | 'conflict' | 'blocked';
  /** Not committed yet (or differs from the commit). */
  uncommitted: boolean;
  /** Only for a conflict: what the file holds now. */
  fileContent?: string;
  /** Only for a conflict: hash of `fileContent`; send it back with "Use file" so the app takes exactly what was shown. */
  fileHash?: string;
}
export interface DocRevision { id: string; author: string; reason: string; content: string; createdAt: number }
export interface UsageRow {
  /** For a standalone agent this matches no project: use `standalone`. */
  projectId: string; agentId: string; agent: string; day: string; model: string;
  /** A standalone agent's own line. */
  standalone?: true;
  inputTokens: number; outputTokens: number; cachedTokens: number; costUsd: number;
}

export interface Price { input: number; output: number; cached: number }
export interface Settings {
  maxCallDepth: number; callTimeoutMin: number;
  commWindowMin: number; commMaxMessages: number; commMaxTokens: number;
  expectedDurationMin: number; taskBudgetUsd: number | null;
  memoryLimitChars: number; summaryModel: string;
  /** Dollars per million tokens, by model id. */
  prices: Record<string, Price>;
  servers: { id: string; name: string; baseUrl: string; free: boolean }[];
  /** Folders made readable inside agents' sandboxes. */
  toolPaths: string[];
  /** Light or dark look. "system" follows the computer. */
  theme: 'system' | 'light' | 'dark';
  /** The side panel is shown as a narrow rail. */
  navCollapsed: boolean;
}
export interface SettingsView {
  settings: Settings;
  /** Providers with a saved API key. The keys themselves never leave the main process. */
  keys: string[];
  /** Why keys cannot be saved on this computer, if they cannot. */
  keyProblem: string | null;
}
/** Providers with a fixed address. Others are servers the user adds. */
export const PROVIDERS = { anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter' } as const;
export interface RuntimeInfo {
  id: string; label: string; mcp: boolean; resume: boolean;
  /** Grants it cannot work without, because it does not ask before each action. */
  requires: Capability[];
  providers: string[] | 'any';
  notes: string[];
}

export interface OllamaRemovePlan {
  removable: boolean;
  folder: string;
  bytes: number;
  items: string[];
  /** Why it cannot be removed. */
  reason?: string;
  willStopServer: boolean;
}

export interface OllamaInstallPlan {
  alreadyInstalled: boolean;
  binaryPath?: string;
  version?: string;
  url?: string;
  hosts?: string[];
  file?: string;
  sizeBytes?: number;
  diskNeededBytes?: number;
  sha256?: string;
  checksumSource?: string;
}

export interface OllamaInstallState {
  phase: 'idle' | 'downloading' | 'verifying' | 'unpacking' | 'done' | 'error' | 'cancelled';
  receivedBytes: number;
  totalBytes: number;
  error?: string;
}

export interface OllamaCuratedModel { name: string; label: string; downloadBytes: number; approxMemoryGb: number; note: string }
export interface OllamaFit { freeDiskBytes: number | null; totalRamBytes: number; gpu: 'gpu' | 'cpu' | 'unknown'; diskOk: boolean | null; ramOk: boolean }
export interface OllamaModelInfo { name: string; sizeBytes: number; modifiedAt: string; digest: string }
export interface OllamaModelDetails { name: string; sizeBytes: number; family?: string; parameterSize?: string; quantization?: string; format?: string; contextLength?: number; capabilities: string[]; license?: string }
/** A .gguf file the user picked, held by the main process under `token`. The path never reaches the window. */
export interface OllamaImportCandidate { token: string; fileName: string; sizeBytes: number; freeBytes: number; suggestedName: string; ownServer: boolean }
export interface OllamaImportResult { name: string; capabilities: string[]; toolsSupported: boolean; /** Set when the model may lack a chat template or tool support. */ note?: string }
/** Errors from ollamaImportPick/Start have messages that begin with one of these codes, then ": ". */
export type OllamaImportErrorCode = 'REFUSED' | 'NOT_GGUF' | 'TOO_LARGE' | 'NAME_EXISTS' | 'BAD_NAME' | 'SERVER_NOT_RUNNING' | 'IMPORT_FAILED' | 'CANCELLED';
export interface OllamaImportProgress { kind: 'import'; name: string; completed: number; total: number; status: string }
export interface OllamaPullState { phase: 'idle'|'pulling'|'done'|'error'|'cancelled'; model: string|null; status: string; completedBytes: number; totalBytes: number; error?: string }
