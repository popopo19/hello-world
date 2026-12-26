import type {
  AgentUsage, AgentIdentity, AgentInstance, AgentTemplate, ApprovalDecision, ApprovalRequest, QuestionAnswer, CallTimeline, DocFileStatus, DocRevision, MemoryEntry, PermissionSet, Project, Todo, TodoColumn,
  FolderPick, StartedProject, Run, RuntimeInfo, Settings, SettingsView, StoredEvent, Team, TemplateConfig, TemplateVersion, UsageRow,
  StagedAttachment, ProjectFileInfo, ProjectFileLimits, OrgTeam, OrgTeamDeletePreview, OrgTeamUsage, TeamSpend,
  FolderKind, ReadGrant, StandaloneAgent, YoloAgent, OllamaInstallPlan, OllamaInstallState,
  OllamaImportCandidate, OllamaImportResult, OllamaImportProgress,
  OllamaRemovePlan, OllamaModelInfo, OllamaModelDetails, OllamaPullState, OllamaCuratedModel, OllamaFit,
  MergeProposal, MergeProposalMember, MergeChange, MergePlan, MergeSkip, SkipReason, AgentDecision,
} from './types';
export type { MergeProposal, MergeProposalMember, MergeChange, MergePlan, MergeSkip, SkipReason };

/** Where a new agent works: a team, or floating with its own folder (chosen with pickTeamFolder). */
export type AgentWhere = { teamId: string } | { teamId: null; repoPath: string };

export interface AppState {
  templates: AgentTemplate[];
  teams: Team[];
  projects: Project[];
  /** Project agents, one per group: heads only (cloneCount, groupStatus and clones are set on each). Clones are in `clones`. */
  agents: AgentInstance[];
  /** The clones (index 2 and up) of every head in `agents`, as full agents so they can be opened. */
  clones: AgentInstance[];
  /** The organization teams of every project (to tell same-named agents apart). */
  orgTeams: OrgTeam[];
  approvals: ApprovalRequest[];
  /** What approval agents decided, newest first, at most 20. */
  agentDecisions: AgentDecision[];
  /** Runs taking longer than expected. */
  overdue: { runId: string; instanceId: string }[];
}

/** Everything the window can ask the main process to do. */
export interface Api {
  getState(): AppState;
  createTemplate(config: TemplateConfig): AgentTemplate;
  updateTemplate(id: string, config: TemplateConfig): AgentTemplate;
  /** A new, independent library agent with the same settings and a fresh version history. Named "<name> copy". */
  duplicateTemplate(id: string): AgentTemplate;
  /** Removes it from the library only; agents already made from it are independent copies and are not changed. */
  deleteTemplate(id: string): void;
  templateVersions(id: string): TemplateVersion[];
  /** Opens a folder picker for an existing folder. null = cancelled. A folder that is not a git repository (or has no commits) comes back as 'plain'. */
  pickProjectFolder(): FolderPick | null;
  /** Opens a folder picker for the place to create a new project folder in. null = cancelled. Returns the real path. */
  pickProjectLocation(): string | null;
  // (pickTeamFolder is declared with the organization team calls below.)
  /** rootTeamName (optional, at most 100 characters): also makes a team of that name on the project's folder; absent or empty = no team. */
  createProject(name: string, repoPath: string, defaultBranch: string, rootTeamName?: string): Project;
  /** Makes folderName inside a location from pickProjectLocation, runs git init and makes a first (empty) commit. Never reuses a folder. */
  createProjectInNewFolder(name: string, location: string, folderName: string, rootTeamName?: string): Project;
  /** Runs git init if needed and commits the folder's files (skipping secret-looking ones). confirm must be true: the window asks first. */
  createProjectFromPlainFolder(name: string, folder: string, confirm: true, rootTeamName?: string): StartedProject;
  /** where: a team of the project, or floating with its own folder (repoPath from pickTeamFolder). Absent = the first top-level team; a project with no teams then refuses ("no teams yet"). */
  addAgent(projectId: string, templateId: string, name: string, where?: AgentWhere, clones?: number): AgentInstance;
  /** A new agent with its own settings, named config.name. It exists only in this project, never in the library. */
  addNewAgent(projectId: string, config: TemplateConfig, where?: AgentWhere, clones?: number): AgentInstance;
  /** Makes the group of a project agent n agents big (1 or more). Refused (with the reason) if shrinking would drop a running clone or one with unmerged work. Takes the head's id. */
  setCloneCount(agentId: string, n: number): void;
  /** What the right-click menu may offer for an agent (head or clone). deleteOneBlockers: plain reasons "Delete this clone only" is refused; groupBlockers: clones that would lose work on "Delete group". */
  cloneInfo(agentId: string): { standalone: boolean; groupSize: number; isGroup: boolean; isHead: boolean; canClone: boolean; cloneDisabledReason?: string;
    canDeleteOne: boolean; deleteOneBlockers: string[]; groupBlockers: string[]; groupCloneCount: number };
  /** Clone one more (works from the head or any clone; a single agent becomes a group of 2). Refusals come back as ok: false with the reason. */
  cloneAgent(agentId: string): { ok: true; cloneId: string } | { ok: false; reason: string };
  /** Deletes only this agent of a group (its branch stays; no renumbering). A head is replaced by the lowest-numbered remaining clone. */
  deleteClone(agentId: string): { ok: true } | { ok: false; reasons: string[] };
  /** A fresh look at numbered agents ("Engineer 1..4"): groups to merge at start, proposals (differ only in permissions; the head's replace the others') and skips. Read-only. */
  cloneMergePlan(): MergePlan;
  /** Merges a proposal from cloneMergePlan (the head's permissions replace the other clones'). confirm must be true. Refused if any member is working or the group changed. */
  mergeCloneGroup(req: { headId: string; confirm: true }): void;
  /** Starter pack: id null = a new one; a member with id null is a new member. Each member is a full copy of an agent's config. */
  saveTeam(id: string | null, name: string, members: (TemplateConfig & { id: string | null; clones?: number })[]): Team;
  deleteTeam(id: string): void;
  /** Starter pack: saves a copy named "<name> copy" with independent members and returns it. */
  duplicateTeam(id: string): Team;
  /** Adds a starter pack's agents. Returns the agents it added. */
  addTeam(projectId: string, teamId: string, where?: AgentWhere): AgentInstance[];
  deleteAgent(agentId: string, discardUncommitted: boolean): void;
  // Organization teams (window only: no agent tool, MCP call or standalone agent reaches these; all are audit-logged).
  /** A project's teams, parents before children. */
  listOrgTeams(projectId: string): OrgTeam[];
  /** Opens a folder picker for a team's folder (or a floating agent's own repo). null = cancelled. createOrgTeam and moveAgentToTeam accept only a folder chosen this way. A repository with no commits, or a subfolder of one, comes back as 'repo' (see FolderPick); nothing changes at pick time. */
  pickTeamFolder(): FolderPick | null;
  /** Opens a folder picker for the place to make a team's new folder in. null = cancelled. Refused inside a git repository. Returns the real path. */
  pickTeamLocation(): string | null;
  /**
   * parentTeamId null = a new root team. repoPath: a folder from pickTeamFolder, a git folder no other team uses; names are unique among siblings (max 100).
   * With newFolder, repoPath is instead a location from pickTeamLocation: that folder is made in it (never reused) and gets git init and an empty first commit.
   */
  createOrgTeam(req: { projectId: string; parentTeamId: string | null; name: string; repoPath: string; defaultBranch?: string; newFolder?: string }): Promise<OrgTeam>;
  /**
   * Points a team at another folder (repoPath from pickTeamFolder; with newFolder, a location from pickTeamLocation), or reconnects it
   * to its own repository after that was moved or renamed. Refused while any of its agents runs, and, for a different repository,
   * while any holds unmerged, uncommitted or gitignored work. Nothing changes on a refusal.
   */
  setOrgTeamFolder(req: { id: string; repoPath: string; newFolder?: string }): Promise<OrgTeam>;
  renameOrgTeam(id: string, name: string): OrgTeam;
  /** Keeps the team's folder and agents. Refused if newParentId is the team or one of its sub-teams. */
  moveOrgTeam(id: string, newParentId: string | null): OrgTeam;
  /** Read-only: every team, sub-team and agent a delete would remove. */
  previewDeleteOrgTeam(id: string): OrgTeamDeletePreview;
  /** Deletes the team, its sub-teams and all their agents (never their folders on disk). Needs confirm === true. Refused while any of those agents runs, and for a project's only top-level team. The delete goes on if an agent's cleanup fails; those agents are listed in `skipped` of the result. */
  deleteOrgTeam(req: { id: string; confirm: true }): Promise<OrgTeamDeletePreview>;
  /** teamId null = floating (needs its own repoPath, from pickTeamFolder). Refused while the agent runs. Returns the agent with its new teamId / repoPath. */
  moveAgentToTeam(req: { instanceId: string; teamId: string | null; repoPath?: string; confirmLoss?: true }): Promise<AgentInstance>;
  /** Read-only: what moving this agent would discard (commits not yet merged, uncommitted files). moveAgentToTeam refuses with a message about the loss unless confirmLoss is true. */
  previewMoveAgent(instanceId: string): { ahead: number; dirty: boolean };
  /** A team's spending (it and its sub-teams) against its budget slice. Read-only. */
  orgTeamUsage(id: string): OrgTeamUsage;
  /** usd null = no budget. A slice above the parent's only warns (`warning`); spending is still capped by the parent. */
  setOrgTeamBudget(id: string, usd: number | null): { team: OrgTeam; warning: string | null };
  /** The team's own doc (Markdown, max 100000 characters). Agents in the team are given it after the project doc. */
  setOrgTeamDoc(id: string, doc: string): OrgTeam;
  /** Spending per team of one project (teamId null = floating agents). Read-only. */
  projectUsageByTeam(projectId: string): TeamSpend[];
  /** Display order only. The ids must be exactly the project's agents, each once; anything else is refused. */
  reorderAgents(projectId: string, orderedAgentIds: string[]): Promise<void>;
  // An agent's Identity tab (project or standalone agent). Window only: no agent tool reaches these, and YOLO does not affect them.
  /** The agent's own settings (an independent copy of what it was made from). */
  agentIdentity(req: { agentId: string }): AgentIdentity;
  /** Saves on this agent only (never the library template), after the same checks as a library agent. Applies from its next run. */
  agentIdentitySave(req: { agentId: string; config: TemplateConfig; baseInstructions?: string }): AgentIdentity;
  /** expectedMinutes: when to say it is taking too long. */
  startRun(agentId: string, input: string, resumeRunId?: string, expectedMinutes?: number, attachmentIds?: string[]): Run;
  /** Chat attachments (window-only). Each call copies the files into a waiting area; send them with startRun's attachmentIds. They are read-only for that one message. At most 5 files of 20 MB. */
  attachmentsPick(req: { agentId: string }): { staged: StagedAttachment[]; errors: string[] };
  attachmentsDrop(req: { agentId: string; paths: string[] }): { staged: StagedAttachment[]; errors: string[] };
  /** From the project's Files tab. Refused for a standalone agent. */
  attachmentsFromProject(req: { agentId: string; names: string[] }): { staged: StagedAttachment[]; errors: string[] };
  attachmentsRemove(req: { agentId: string; id: string }): void;
  keepWaiting(runId: string): void;
  cancelRun(agentId: string): void;
  listRuns(agentId: string): Run[];
  runEvents(runId: string): StoredEvent[];
  resolveApproval(id: string, decision: ApprovalDecision): void;
  /** Answers an agent's ask_user question (one answer per question); null declines it. Window only. */
  answerQuestion(id: string, answers: QuestionAnswer[] | null): void;
  callTimeline(projectId: string): CallTimeline;
  listMemory(agentId: string): MemoryEntry[];
  updateMemory(agentId: string, id: string, text: string): void;
  deleteMemory(agentId: string, id: string): void;
  getDoc(projectId: string): { content: string; revisions: DocRevision[] };
  /** Refused if the doc is no longer what the user started from. */
  saveDoc(projectId: string, startedFrom: string, content: string, reason: string): void;
  /** Commits the doc to the default branch as .hello/PROJECT.md. Returns the commit id. */
  publishDoc(projectId: string): string;
  /** Brings the file copy of the doc (.hello/PROJECT.md in the project's checkout, uncommitted) up to date where safe, and reports its state. Window only. */
  docFileStatus(projectId: string): DocFileStatus;
  /** Settles a "file changed outside the app" conflict: 'file' makes the file the doc, 'app' overwrites the file with the doc. Window only. */
  docFileResolve(projectId: string, use: 'file' | 'app', shownHash?: string): DocFileStatus;
  /** Open and In progress tasks of every project, projects in project order, each project's tasks in its priority order (window only). Adding uses todoAdd. */
  dashboardTasks(): { todo: Todo; projectName: string }[];
  /** A project's to-do list (window only; agents can only read it). Open ones by position, then done ones, newest completed first. */
  todoList(projectId: string): Todo[];
  /** Subcategories already used in the project (distinct ignoring case, sorted), for suggestions. Window only. */
  todoSubcategories(projectId: string): string[];
  /** Goes to the bottom of the open list. title 1..200 characters (trimmed), details up to 5000. */
  todoAdd(req: { projectId: string; title: string; details?: string; subcategory?: string }): Todo;
  /** subcategory: optional plain text, trimmed, up to 40 characters; left out keeps the current one, "" clears it. */
  todoEdit(req: { id: string; title: string; details: string; subcategory?: string }): Todo;
  todoDelete(req: { id: string; confirm: true }): void;
  /** ids must be exactly the project's to-dos in that column ('open' unless given), each once. Returns the whole list. */
  todoReorder(req: { projectId: string; ids: string[]; status?: string }): Todo[];
  /** Moves to the bottom of any column (status is a column id). Completing records the time. */
  todoMove(req: { id: string; status: string }): Todo;
  todoComplete(id: string): Todo;
  /** Goes to the bottom of the open list. */
  todoReopen(id: string): Todo;
  /** The board's columns in display order (window only; agents cannot create, rename, reorder or delete columns). Max 10; names 1..40 characters, plain text. */
  todoColumns(projectId: string): TodoColumn[];
  todoColumnAdd(req: { projectId: string; name: string }): TodoColumn[];
  /** Custom columns only. */
  todoColumnRename(req: { projectId: string; id: string; name: string }): TodoColumn[];
  /** ids must be exactly the project's columns, each once. */
  todoColumnReorder(req: { projectId: string; ids: string[] }): TodoColumn[];
  /** Custom columns only. Its to-dos move to the bottom of Open; none is deleted. */
  todoColumnDelete(req: { projectId: string; id: string; confirm: true }): TodoColumn[];
  // Project Files (window only). Copies kept in the app's own folder; agents reach them only through gated tools.
  /** `files` sorted by name. `limits` are enforced by the app. */
  projectFilesList(projectId: string): { files: ProjectFileInfo[]; limits: ProjectFileLimits; totalBytes: number };
  /** Opens the native multi-select picker in the main process (the window sends no path). One result per file; empty if cancelled. A refused file has `ok: false` and a `reason`. */
  projectFilesAdd(projectId: string): { results: { name: string; ok: boolean; reason?: string }[] };
  /** Refused if newName (cleaned up) is taken. */
  projectFilesRename(req: { projectId: string; name: string; newName: string }): void;
  projectFilesRemove(req: { projectId: string; name: string; confirm: true }): void;
  /** For the preview: at most 200 KB of text. `binary` files give no text. */
  projectFilesRead(req: { projectId: string; name: string }): { text: string; truncated: boolean; binary: boolean; size: number };
  /** Opens a safe copy of an .html/.htm file in the default browser. Window only. */
  projectFilesOpenInBrowser(req: { projectId: string; name: string; confirm: true }): void;
  usage(): UsageRow[];
  /** One agent's spend and tokens (latest run and in total) and budget use, for its header. Project and standalone agents. */
  agentUsage(agentId: string): AgentUsage;
  setProjectBudget(projectId: string, usd: number | null): void;
  /** Window-only. builtIn = always protected (main, master, the default branch); branches = local branches to pick from (no agent branches, built-in or protected ones). */
  /** teamId: that team's settings (default: the project's first top-level team). */
  projectBranchSettings(projectId: string, teamId?: string): Promise<{ builtIn: string[]; protectedBranches: string[]; mergeTargets: string[]; branches: string[] }>;
  setProjectBranchSettings(projectId: string, s: { protectedBranches: string[]; mergeTargets: string[] }, teamId?: string): Promise<void>;
  runtimes(): RuntimeInfo[];
  getSettings(): SettingsView;
  saveSettings(settings: Settings): void;
  /** null removes it. */
  setApiKey(provider: string, key: string | null): void;
  commitAgent(agentId: string, message: string): string;
  mergeAgent(agentId: string): string;
  rebaseAgent(agentId: string): void;
  branchChanges(agentId: string): { diff: string; uncommitted: string };
  /** Extra read access: the read-only folders and files the user chose for one agent (project or standalone). Templates never carry paths. */
  readGrantList(agentId: string): ReadGrant[];
  /** Opens the native folder or file picker in the main process (the window never sends a path). null = cancelled. Refusals throw, saying why. */
  readGrantAdd(req: { agentId: string; kind: 'folder' | 'file' }): ReadGrant | null;
  /** Takes effect at once, even in the middle of a run. `path` is one shown by readGrantList. */
  readGrantRemove(req: { agentId: string; path: string }): void;
  /** Names of the agents whose worktrees this agent's "Read other agents' worktrees" permission covers (its reach, itself excluded). Window-only, read-only. */
  worktreeReadScope(agentId: string): string[];
  /** Ids of the projects with YOLO mode on. */
  yoloList(): string[];
  /** Turning on needs confirm === true. Returns the projects with YOLO on. */
  yoloSet(projectId: string, on: boolean, confirm?: boolean): string[];

  // Standalone agents: general agents that belong to no project. They have no repo, branches, Changes tab, project doc,
  // project budget, organization team or agent-to-agent calls; the core refuses those for them (in both directions).
  // These calls accept a standalone agent's id, as well as a project agent's: startRun, keepWaiting (run id), cancelRun, listRuns,
  // runEvents, resolveApproval (its requests are in getState().approvals; their projectId matches no project: use
  // instanceId), listMemory/updateMemory/deleteMemory, usage (own rows, flagged `standalone`).
  // They REFUSE a standalone id: deleteAgent (use standaloneDelete), commitAgent, mergeAgent,
  // rebaseAgent, branchChanges. getState().agents and .projects never list standalone agents. Project-id calls (
  // callTimeline, getDoc, saveDoc, publishDoc, setProjectBudget, addAgent, addTeam, yoloSet) refuse them too.
  standaloneList(): StandaloneAgent[];
  /** templateId null = a blank agent: no instructions, no memory, nothing granted, the app's default runtime and model. */
  /** folderMode 'existing': the main process opens the folder picker itself. null = cancelled. Refusals throw, saying what was refused. */
  standaloneAdd(req: { templateId: string | null; name: string; folderMode: FolderKind }): StandaloneAgent | null;
  /** removeFolder only removes an app-managed private folder. A folder the user picked is never deleted. Refused while it runs. */
  standaloneDelete(req: { id: string; removeFolder: boolean }): void;
  /** Standalone agents with YOLO mode on (memory only; off after restart). */
  standaloneYoloList(): YoloAgent[];
  /** Turning on needs confirm === true. Independent of every project's YOLO. Returns the agents with YOLO on. */
  standaloneYoloSet(id: string, on: boolean, confirm?: boolean): YoloAgent[];
  /** The ids of the projects this standalone agent is connected to (none by default). Window only. */
  standaloneLinks(agentId: string): string[];
  /** Replaces the connected projects and returns them. Window only: no agent can change this. */
  standaloneSetLinks(agentId: string, projectIds: string[]): string[];
  /** The local Ollama server (window only; agents never see it). Takes no arguments. */
  localServerStatus(): LocalServerStatus;
  /** Starts it unless one already answers on 127.0.0.1:11434. Refused if OLLAMA_HOST points off this machine. */
  localServerStart(): LocalServerStatus;
  /** Stops only a server this app started. */
  localServerStop(): LocalServerStatus;
  /** What installing Ollama would download and where. Downloads nothing. Takes no arguments. */
  localServerInstallPlan(): OllamaInstallPlan;
  /** Downloads and installs Ollama under the app's data folder. Needs confirm === true. Progress: localServerInstallStatus. */
  localServerInstall(arg: { confirm: true; version: string; sha256: string }): void;
  localServerInstallStatus(): OllamaInstallState;
  localServerInstallCancel(): void;
  /** What removing the app's own Ollama would delete. Window only. */
  ollamaRemovePlan(): OllamaRemovePlan;
  /** Deletes only the Ollama folder the app made (stops the server if the app started it). Needs confirm === true. Window only. */
  ollamaRemove(opts: { confirm: true }): void;
  /** Models installed in the local Ollama server. */
  ollamaModelList(): OllamaModelInfo[];
  ollamaModelShow(arg: { name: string }): OllamaModelDetails;
  /** Starts downloading a model. Needs confirm === true. Progress: ollamaModelPullStatus. */
  ollamaModelPull(arg: { confirm: true; name: string }): void;
  ollamaModelPullStatus(): OllamaPullState;
  ollamaModelPullCancel(): void;
  /** Removes a model. Needs confirm === true. */
  ollamaModelDelete(arg: { confirm: true; name: string }): { freedBytes: number };
  /** Recommended tool-calling models, with a per-model fit check (disk, memory, GPU) for this computer. */
  ollamaCurated(): { models: OllamaCuratedModel[]; fits: Record<string, OllamaFit> };
  /** Whether an installed model supports tool calling; null if unknown or the server is down. */
  ollamaCapabilities(arg: string): { supportsTools: boolean | null };
  /** Opens the native .gguf picker in the main process; the path stays there under an opaque single-use token. null = cancelled. Refusals throw "REFUSED: ..." or "NOT_GGUF: ...". Window only. */
  ollamaImportPick(): OllamaImportCandidate | null;
  /** Imports the picked file into the local Ollama (loopback only). Resolves when done. Needs confirm === true. Errors start with a code: BAD_NAME, NAME_EXISTS (call again with overwrite: true), TOO_LARGE, SERVER_NOT_RUNNING, REFUSED, NOT_GGUF, IMPORT_FAILED, CANCELLED. After BAD_NAME, NAME_EXISTS, TOO_LARGE, SERVER_NOT_RUNNING the token stays valid; otherwise it is used up. Progress: AppEvent 'ollama:import-progress'. */
  ollamaImportStart(arg: { token: string; name: string; confirm: true; overwrite?: boolean }): OllamaImportResult;
  ollamaImportCancel(): void;
  // Export / import of library agents and starter packs as a JSON file (window only; no agent path). The file is chosen and read in the main process.
  /** Opens the native save dialog and writes one library agent (only its settings: no keys, memory, paths or ids). Needs confirm === true. saved false = cancelled. */
  exportTemplate(req: { id: string; confirm: true }): ExportResult;
  /** Same for one starter pack and its members. */
  exportTeam(req: { id: string; confirm: true }): ExportResult;
  /** Opens the native open dialog, checks the file (1 MB at most) and returns what would be created. Saves nothing. null = cancelled. */
  importPreview(): ImportPreview | null;
  /** Creates the previewed agent or starter pack as NEW (never overwrites; a taken name is refused). Needs confirm === true. */
  importCommit(req: { token: string; choice: { action: 'import' | 'skip'; name?: string }; confirm: true }): ImportResult;
  /** Window-only. Deletes the project's app data, Files copies, worktrees and agent branches; never the user's repository folder. Refused while an agent runs. Needs confirm === true. */
  deleteProject(req: { projectId: string; confirm: true }): Promise<ProjectDeleteResult>;
  // The terminal panel: the user's own shell, not sandboxed. Window only, and never to be offered to agents.
  // A project has up to 20 terminal tabs, each with its own shell; `tab` is a number the window picks.
  /** The project's tabs, oldest first, including those whose shell has exited. */
  terminalList(projectId: string): number[];
  /** Starts the tab's shell in the project's folder unless one is running, and returns what it has printed. Output then arrives as 'terminal:data' events. */
  terminalOpen(projectId: string, tab: number, cols: number, rows: number): TerminalView;
  /** What the user typed or pasted (at most 1,000,000 characters). Ignored if no shell is running. */
  terminalWrite(projectId: string, tab: number, data: string): void;
  terminalResize(projectId: string, tab: number, cols: number, rows: number): void;
  /** Removes the tab, ending its shell and what that shell started. */
  terminalClose(projectId: string, tab: number): void;
  /** While true, the app menu's shortcuts (Ctrl+W, Ctrl+R and so on) do nothing, so they reach the shell. */
  terminalFocus(focused: boolean): void;
}

/** `end` counts the characters the shell had printed by the end of `replay`; a data event with a higher one is new. */
export interface TerminalView { session: number; replay: string; end: number }

export interface ExportResult { saved: boolean; path?: string }
/** What a project delete did. The user's repository folder always remains. */
export interface ProjectDeleteResult {
  name: string; repoPath: string; repoKept: true; branchesDeleted: string[]; worktreesRemoved: number; skipped: string[];
}
export interface ImportItemPreview {
  name: string; description: string; runtime: string; provider: string; model: string;
  systemPromptLength: number; permissions: PermissionSet; budget: TemplateConfig['budget'];
  /** Starter pack members only, and only when more than 1. */
  clones?: number;
}
export interface ImportPreview {
  /** Single use; held in the main process. */
  token: string;
  kind: 'agent' | 'team';
  /** The agent's or the starter pack's name. */
  name: string;
  /** That name is already taken: rename or skip. */
  clash: boolean;
  suggestedName: string;
  /** One agent, or the starter pack's members. */
  items: ImportItemPreview[];
}
export interface ImportResult { agents: number; teams: number; skipped: boolean; name: string }

export interface LocalServerStatus {
  state: 'not-installed' | 'installed' | 'running';
  /** Only a server the app started is stopped by it. */
  startedByApp: boolean;
  binary: string | null;
}

export type ApiResult = { ok: true; value: unknown } | { ok: false; error: string };

export type AppEvent =
  /** Something in AppState, or a run's status, changed. */
  | { type: 'changed' }
  /** The user clicked a notification about this agent. */
  | { type: 'open-agent'; projectId: string; agentId: string }
  | { type: 'run-event'; runId: string; stored: StoredEvent }
  /** The projects with YOLO mode on. */
  | { type: 'yolo:changed'; projectIds: string[]; standalone: YoloAgent[] }
  | { type: 'terminal:data'; projectId: string; tab: number; session: number; data: string; end: number }
  | { type: 'terminal:exit'; projectId: string; tab: number; session: number }
  /** Progress of a .gguf import (hashing, uploading, then Ollama's own steps). */
  | { type: 'ollama:import-progress'; progress: OllamaImportProgress };

export interface Bridge {
  invoke(method: string, args: unknown[]): Promise<ApiResult>;
  /** Returns a function that stops listening. */
  onEvent(listener: (e: AppEvent) => void): () => void;
  /** The real path of a file the user dropped on the window ('' if it is not a file on disk). */
  pathForFile?(file: File): string;
}
