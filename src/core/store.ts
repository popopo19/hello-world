import { randomUUID } from 'node:crypto';
import type { Db } from './db';
import { parsePermissions, parseTemplate } from './permissions/capabilities';
import type {
  AgentInstance, AgentTemplate, ApprovalRequest, ApprovalStatus, AuditEntry, InstanceStatus,
  PermissionSet, Project, Run, RunStatus, RuntimeEvent, StoredEvent, TemplateConfig, TemplateVersion, Usage,
} from '../shared/types';

type Row = Record<string, any>;

/** All SQL lives here. Plain synchronous reads and writes, no policy. */
export class Store {
  constructor(readonly db: Db) {}

  private one(sql: string, ...args: unknown[]): Row | undefined {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }
  private all(sql: string, ...args: unknown[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }
  private exec(sql: string, ...args: unknown[]): void {
    this.db.prepare(sql).run(...args);
  }

  // Templates
  createTemplate(config: TemplateConfig): AgentTemplate {
    const parsed = parseTemplate(config);
    const id = randomUUID();
    this.db.transaction(() => {
      this.exec('INSERT INTO agent_templates (id, current_version) VALUES (?, 1)', id);
      this.insertVersion(id, 1, parsed);
    })();
    return { ...parsed, id, version: 1 };
  }
  updateTemplate(id: string, patch: Partial<TemplateConfig>): AgentTemplate {
    return this.db.transaction(() => {
      const { id: _id, version, ...config } = this.getTemplate(id);
      const parsed = parseTemplate({ ...config, ...patch });
      this.insertVersion(id, version + 1, parsed);
      this.exec('UPDATE agent_templates SET current_version = ? WHERE id = ?', version + 1, id);
      return { ...parsed, id, version: version + 1 };
    })();
  }
  private insertVersion(id: string, version: number, config: TemplateConfig): void {
    this.exec('INSERT INTO template_versions VALUES (?, ?, ?, ?)', id, version, JSON.stringify(config), Date.now());
  }
  /** Current version unless one is named. */
  getTemplate(id: string, version?: number): AgentTemplate {
    const r = this.one(
      `SELECT v.* FROM template_versions v JOIN agent_templates t ON t.id = v.template_id
       WHERE t.id = ? AND v.version = COALESCE(?, t.current_version)`, id, version ?? null);
    if (!r) throw new Error(`No such template: ${id}`);
    return { ...parseTemplate(JSON.parse(r.config)), id, version: r.version };
  }

  listTemplates(): AgentTemplate[] {
    return this.all('SELECT id FROM agent_templates WHERE archived = 0').map((r) => this.getTemplate(r.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Newest first. */
  templateVersions(id: string): TemplateVersion[] {
    return this.all('SELECT * FROM template_versions WHERE template_id = ? ORDER BY version DESC', id)
      .map((r) => ({ version: r.version, createdAt: r.created_at, config: parseTemplate(JSON.parse(r.config)) }));
  }

  // Projects
  listProjects(): Project[] {
    return this.all('SELECT id FROM projects ORDER BY name').map((r) => this.getProject(r.id));
  }
  createProject(p: Omit<Project, 'id'>): Project {
    const id = randomUUID();
    this.exec('INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES (?,?,?,?,?,?)',
      id, p.name, p.slug, p.repoPath, p.defaultBranch, Date.now());
    return { ...p, id };
  }
  getProject(id: string): Project {
    const r = this.one('SELECT * FROM projects WHERE id = ?', id);
    if (!r) throw new Error(`No such project: ${id}`);
    return { id, name: r.name, slug: r.slug, repoPath: r.repo_path, defaultBranch: r.default_branch };
  }
  projectSlugs(): string[] {
    return this.all('SELECT slug FROM projects').map((r) => r.slug);
  }

  // Instances
  createInstance(i: Omit<AgentInstance, 'id' | 'status' | 'overrides'>): AgentInstance {
    const id = randomUUID();
    const overrides: PermissionSet = { modes: {}, commands: [] };
    this.exec(
      `INSERT INTO agent_instances (id, project_id, template_id, name, worktree_path, git_dir, branch, overrides, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      id, i.projectId, i.templateId, i.name, i.worktreePath, i.gitDir, i.branch, JSON.stringify(overrides), Date.now());
    return { ...i, id, status: 'idle', overrides };
  }
  getInstance(id: string): AgentInstance {
    const r = this.one('SELECT * FROM agent_instances WHERE id = ? AND deleted_at IS NULL', id);
    if (!r) throw new Error(`No such agent: ${id}`);
    return {
      id, projectId: r.project_id, templateId: r.template_id, name: r.name, status: r.status,
      worktreePath: r.worktree_path, gitDir: r.git_dir, branch: r.branch,
      overrides: parsePermissions(JSON.parse(r.overrides)),
    };
  }
  listInstances(): AgentInstance[] {
    return this.all('SELECT id FROM agent_instances WHERE deleted_at IS NULL ORDER BY created_at').map((r) => this.getInstance(r.id));
  }
  hasInstanceNamed(projectId: string, name: string): boolean {
    return !!this.one('SELECT 1 FROM agent_instances WHERE project_id = ? AND name = ? AND deleted_at IS NULL', projectId, name);
  }
  setInstanceStatus(id: string, status: InstanceStatus): void {
    this.exec('UPDATE agent_instances SET status = ? WHERE id = ?', status, id);
  }
  setOverrides(id: string, overrides: PermissionSet): void {
    this.exec('UPDATE agent_instances SET overrides = ? WHERE id = ?', JSON.stringify(parsePermissions(overrides)), id);
  }
  /** Soft delete, so past runs and the audit log stay readable. */
  deleteInstance(id: string): void {
    this.exec('UPDATE agent_instances SET deleted_at = ? WHERE id = ?', Date.now(), id);
  }

  // Runs
  createRun(instanceId: string, template: AgentTemplate, input: string): Run {
    const id = randomUUID();
    this.exec(
      `INSERT INTO runs (id, instance_id, template_id, template_version, input, status, expected_duration_ms, started_at)
       VALUES (?,?,?,?,?,'running',?,?)`,
      id, instanceId, template.id, template.version, input, template.expectedDurationMs, Date.now());
    return this.getRun(id);
  }
  getRun(id: string): Run {
    const r = this.one('SELECT * FROM runs WHERE id = ?', id);
    if (!r) throw new Error(`No such run: ${id}`);
    return {
      id, instanceId: r.instance_id, templateId: r.template_id, templateVersion: r.template_version,
      input: r.input, output: r.output, error: r.error, status: r.status, sessionId: r.session_id,
      startedAt: r.started_at, endedAt: r.ended_at,
    };
  }
  /** The most recent runs, oldest first. */
  listRuns(instanceId: string, limit = 20): Run[] {
    return this.all('SELECT id FROM runs WHERE instance_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?', instanceId, limit)
      .map((r) => this.getRun(r.id)).reverse();
  }
  setRunSession(id: string, sessionId: string): void {
    this.exec('UPDATE runs SET session_id = ? WHERE id = ?', sessionId, id);
  }
  finishRun(id: string, status: RunStatus, output: string | null, error: string | null): void {
    this.exec('UPDATE runs SET status = ?, output = ?, error = ?, ended_at = ? WHERE id = ?', status, output, error, Date.now(), id);
  }
  addRunEvent(runId: string, event: RuntimeEvent): StoredEvent {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO run_events (run_id, at, event) VALUES (?,?,?)').run(runId, Date.now(), JSON.stringify(event));
    return { id: Number(lastInsertRowid), event };
  }
  listRunEvents(runId: string): StoredEvent[] {
    return this.all('SELECT id, event FROM run_events WHERE run_id = ? ORDER BY id', runId).map((r) => ({ id: r.id, event: JSON.parse(r.event) }));
  }
  addUsage(runId: string, u: Usage): void {
    this.exec('INSERT INTO usage_records (id, run_id, model, input_tokens, output_tokens, cached_tokens, cost_usd, created_at) VALUES (?,?,?,?,?,?,?,?)',
      randomUUID(), runId, u.model, u.inputTokens, u.outputTokens, u.cachedTokens, u.costUsd, Date.now());
  }
  runUsage(runId: string): Usage[] {
    return this.all('SELECT * FROM usage_records WHERE run_id = ?', runId).map((r) => ({
      model: r.model, inputTokens: r.input_tokens, outputTokens: r.output_tokens, cachedTokens: r.cached_tokens, costUsd: r.cost_usd,
    }));
  }

  // Approvals
  createApproval(a: Pick<ApprovalRequest, 'kind' | 'projectId' | 'instanceId' | 'runId' | 'summary' | 'reason' | 'payload'>): ApprovalRequest {
    const id = randomUUID();
    const createdAt = Date.now();
    this.exec('INSERT INTO approval_requests (id, kind, project_id, instance_id, run_id, summary, reason, payload, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id, a.kind, a.projectId, a.instanceId, a.runId, a.summary, a.reason, JSON.stringify(a.payload), createdAt);
    return { ...a, id, status: 'pending', createdAt, resolvedAt: null };
  }
  resolveApproval(id: string, status: ApprovalStatus, decision: unknown): void {
    this.exec('UPDATE approval_requests SET status = ?, decision = ?, resolved_at = ? WHERE id = ?', status, JSON.stringify(decision), Date.now(), id);
  }
  listApprovals(status?: ApprovalStatus): ApprovalRequest[] {
    return this.all('SELECT * FROM approval_requests WHERE ? IS NULL OR status = ? ORDER BY created_at', status ?? null, status ?? null).map((r) => ({
      id: r.id, kind: r.kind, projectId: r.project_id, instanceId: r.instance_id, runId: r.run_id, summary: r.summary,
      reason: r.reason, payload: JSON.parse(r.payload), status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at,
    }));
  }

  // Audit
  audit(e: Omit<AuditEntry, 'id' | 'at'>): void {
    this.exec('INSERT INTO audit_log (at, instance_id, run_id, action, outcome, detail) VALUES (?,?,?,?,?,?)',
      Date.now(), e.instanceId, e.runId, e.action, e.outcome, e.detail);
  }
  listAudit(runId: string): AuditEntry[] {
    return this.all('SELECT * FROM audit_log WHERE run_id = ? ORDER BY id', runId).map((r) => ({
      id: r.id, at: r.at, instanceId: r.instance_id, runId: r.run_id, action: r.action, outcome: r.outcome, detail: r.detail,
    }));
  }

  /** After a crash nothing is really running: clear state left by the previous process. */
  recover(): void {
    const now = Date.now();
    this.db.transaction(() => {
      this.exec(`UPDATE runs SET status = 'cancelled', error = 'The app closed during this run.', ended_at = ? WHERE status = 'running'`, now);
      this.exec(`UPDATE approval_requests SET status = 'cancelled', resolved_at = ? WHERE status = 'pending'`, now);
      this.exec(`UPDATE agent_instances SET status = 'idle' WHERE status IN ('running','waiting-for-approval')`);
    })();
  }
}
