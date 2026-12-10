import { z } from 'zod';
import type { Orchestrator } from '../core/orchestrator';
import { parsePermissions, parseTemplate } from '../core/permissions/capabilities';
import type { Api, ApiResult } from '../shared/api';

type Handlers = { [K in keyof Api]: (...args: Parameters<Api[K]>) => ReturnType<Api[K]> | Promise<ReturnType<Api[K]>> };

const str = z.string().min(1);
const decisionSchema = z.discriminatedUnion('approved', [
  z.strictObject({ approved: z.literal(true), scope: z.enum(['once', 'always', 'queue']) }),
  z.strictObject({ approved: z.literal(false), message: z.string().optional() }),
]);

/** Arguments come from the window, so each one is checked before use. */
export function createHandlers(app: Orchestrator, opts: { pickFolder: () => Promise<string | null>; changed: () => void }): Handlers {
  const { store } = app;
  const thenChanged = <T>(value: T): T => { opts.changed(); return value; };
  return {
    getState: () => ({
      templates: store.listTemplates(), projects: store.listProjects(),
      agents: store.listInstances(), approvals: app.approvals.list(),
    }),
    createTemplate: (config) => thenChanged(store.createTemplate(parseTemplate(config))),
    updateTemplate: (id, config) => thenChanged(store.updateTemplate(str.parse(id), parseTemplate(config))),
    templateVersions: (id) => store.templateVersions(str.parse(id)),
    pickRepo: async () => {
      const folder = await opts.pickFolder();
      return folder ? app.workspaces.inspect(folder) : null;
    },
    createProject: async (name, repoPath, branch) =>
      thenChanged(await app.createProject(str.parse(name.trim()), str.parse(repoPath), str.parse(branch))),
    addAgent: async (projectId, templateId, name) =>
      thenChanged(await app.addAgent(str.parse(projectId), str.parse(templateId), str.parse(name.trim()))),
    deleteAgent: async (id, discard) =>
      thenChanged(await app.deleteAgent(str.parse(id), { discardUncommitted: z.boolean().parse(discard) })),
    setOverrides: (id, overrides) => thenChanged(app.setOverrides(str.parse(id), parsePermissions(overrides))),
    startRun: (id, input, resume) =>
      app.startRun(str.parse(id), str.parse(input.trim()), str.optional().parse(resume)).run,
    cancelRun: (id) => app.cancelRun(str.parse(id)),
    listRuns: (id) => store.listRuns(str.parse(id)),
    runEvents: (id) => store.listRunEvents(str.parse(id)),
    resolveApproval: (id, decision) => app.approvals.resolve(str.parse(id), decisionSchema.parse(decision)),
    callTimeline: (projectId) => app.calls.timeline(str.parse(projectId)),
    branchChanges: async (id) => {
      const agent = store.getInstance(str.parse(id));
      return {
        diff: await app.workspaces.diff(store.getProject(agent.projectId), agent),
        uncommitted: await app.workspaces.status(agent),
      };
    },
  };
}

export async function dispatch(handlers: Handlers, method: unknown, args: unknown): Promise<ApiResult> {
  try {
    if (typeof method !== 'string' || !Object.hasOwn(handlers, method) || !Array.isArray(args)) throw new Error('Unknown request.');
    const fn = handlers[method as keyof Api] as (...a: unknown[]) => unknown;
    return { ok: true, value: await fn(...args) };
  } catch (e) {
    return { ok: false, error: e instanceof z.ZodError ? z.prettifyError(e) : (e as Error).message };
  }
}
