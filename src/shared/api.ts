import type {
  AgentInstance, AgentTemplate, ApprovalDecision, ApprovalRequest, CallTimeline, PermissionSet, Project, RepoInfo, Run, StoredEvent,
  TemplateConfig, TemplateVersion,
} from './types';

export interface AppState {
  templates: AgentTemplate[];
  projects: Project[];
  agents: AgentInstance[];
  approvals: ApprovalRequest[];
}

/** Everything the window can ask the main process to do. */
export interface Api {
  getState(): AppState;
  createTemplate(config: TemplateConfig): AgentTemplate;
  updateTemplate(id: string, config: TemplateConfig): AgentTemplate;
  templateVersions(id: string): TemplateVersion[];
  /** Opens a folder picker. null = the user cancelled. */
  pickRepo(): RepoInfo | null;
  createProject(name: string, repoPath: string, defaultBranch: string): Project;
  addAgent(projectId: string, templateId: string, name: string): AgentInstance;
  deleteAgent(agentId: string, discardUncommitted: boolean): void;
  setOverrides(agentId: string, overrides: PermissionSet): void;
  startRun(agentId: string, input: string, resumeRunId?: string): Run;
  cancelRun(agentId: string): void;
  listRuns(agentId: string): Run[];
  runEvents(runId: string): StoredEvent[];
  resolveApproval(id: string, decision: ApprovalDecision): void;
  callTimeline(projectId: string): CallTimeline;
  branchChanges(agentId: string): { diff: string; uncommitted: string };
}

export type ApiResult = { ok: true; value: unknown } | { ok: false; error: string };

export type AppEvent =
  /** Something in AppState, or a run's status, changed. */
  | { type: 'changed' }
  | { type: 'run-event'; runId: string; stored: StoredEvent };

export interface Bridge {
  invoke(method: string, args: unknown[]): Promise<ApiResult>;
  /** Returns a function that stops listening. */
  onEvent(listener: (e: AppEvent) => void): () => void;
}
