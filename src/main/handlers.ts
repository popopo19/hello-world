import fs from 'node:fs';
import { z } from 'zod';
import { Transfer, readLimited } from '../core/transfer';
import type { Orchestrator } from '../core/orchestrator';
import { parseTemplate } from '../core/permissions/capabilities';
import type { LocalServer } from '../core/localserver';
import type { createOllamaInstaller } from '../core/ollama-install';
import type { OllamaModelManager } from '../core/ollama-models';
import type { OllamaRemover } from '../core/ollama-remove';
import type { OllamaImporter } from '../core/ollama-import';
import { createOllamaCurated } from '../core/ollama-curated';
import { dashboardTasks, todoSchemas } from '../core/todos';
import { answersSchema } from '../core/questions';
import { identitySchemas } from '../core/identity';
import { PREVIEW_BYTES, projectFileSchemas } from '../core/project-files';
import { ATTACH_MAX_FILES, PROVIDERS } from '../shared/types';
import type { AgentInstance } from '../shared/types';
import { waitingFor } from '../core/waiting';
import { groupInstances } from '../shared/groups';
import { setCloneCount } from '../core/clones';
import { checkTeamLocation } from '../core/workspace/new-project';
import type { ApiKeys } from './keys';
import type { Terminals } from './terminal';
import type { Api, ApiResult, ExportResult } from '../shared/api';

type OllamaInstaller = ReturnType<typeof createOllamaInstaller>;
type Handlers = { [K in keyof Api]: (...args: Parameters<Api[K]>) => ReturnType<Api[K]> | Promise<ReturnType<Api[K]>> };

const str = z.string().min(1);
/** Optional name for a new project's root team: trimmed, at most 100 characters; empty or absent means the project name. */
const rootTeam = z.string().trim().max(100).optional();
const orgName = z.string().trim().min(1).max(100);
const orgPath = z.string().min(1).max(4096);
const decisionSchema = z.discriminatedUnion('approved', [
  z.strictObject({ approved: z.literal(true), scope: z.enum(['once', 'always', 'queue']), addCommand: z.string().trim().min(1).regex(/^[^\r\n]*$/, 'An approved command must be one line.').optional() }),
  z.strictObject({ approved: z.literal(false), message: z.string().optional() }),
]);

/** Arguments come from the window, so each one is checked before use. */
export function createHandlers(app: Orchestrator, opts: {
  keys: ApiKeys; pickFolder: (title?: string) => Promise<string | null>; pickFile?: (title?: string, extensions?: string[]) => Promise<string | null>; changed: () => void;
  ollamaImporter?: OllamaImporter;
  /** Native open dialog for an import file. null = cancelled. */
  pickOpenJson?: (title: string) => Promise<string | null>;
  /** Native save dialog. null = cancelled. */
  pickSaveJson?: (title: string, defaultName: string) => Promise<string | null>;
  /** Native multi-select file picker. [] = cancelled. */
  pickFiles?: (title?: string) => Promise<string[]>;
  /** Native multi-select picker for chat attachments. [] = cancelled. */
  pickAttachments?: (title?: string) => Promise<string[]>;
  /** Opens a path with the system's default app (Electron shell.openPath). Returns '' on success, else an error text. */
  openPath?: (path: string) => Promise<string>;
  localServer?: LocalServer;
  ollamaInstaller?: OllamaInstaller;
  ollamaModels?: OllamaModelManager;
  ollamaRemover?: OllamaRemover;
  terminals?: Terminals;
  terminalFocus?: (focused: boolean) => void;
}): Handlers {
  const modelName = z.string().min(1).max(200);
  const modelArg = z.strictObject({ name: modelName });
  const confirmedModelArg = z.strictObject({ confirm: z.literal(true), name: modelName });
  const models = () => {
    if (!opts.ollamaModels) throw new Error('Managing Ollama models is not available here.');
    return opts.ollamaModels;
  };
  const curated = createOllamaCurated({ models });
  const { store } = app;
  const none = z.tuple([]);
  const local = () => {
    if (!opts.localServer) throw new Error('The local server is not available here.');
    return opts.localServer;
  };
  const installer = () => {
    if (!opts.ollamaInstaller) throw new Error('Installing Ollama is not available here.');
    return opts.ollamaInstaller;
  };
  const remover = () => {
    if (!opts.ollamaRemover) throw new Error('Removing Ollama is not available here.');
    return opts.ollamaRemover;
  };
  const pickFile = async (title?: string, extensions?: string[]) => {
    if (!opts.pickFile) throw new Error('Choosing a file is not available here.');
    return opts.pickFile(title, extensions);
  };
  const pickFiles = async (): Promise<string[]> => {
    if (!opts.pickFiles) throw new Error('Choosing files is not available here.');
    return opts.pickFiles('Choose files to add to the project');
  };
  const importer = () => {
    if (!opts.ollamaImporter) throw new Error('Importing a model file is not available here.');
    return opts.ollamaImporter;
  };
  /** A project id (never a standalone agent's hidden one). */
  const real = (id: string) => store.getRealProject(str.parse(id)).id;
  /** Folders the native picker returned (and the app accepted). A project is only made in one of those, never in a path the window typed. */
  const pickedFolders = new Set<string>();
  /** The same, for places picked to make a team's new folder in (kept apart: a location is not itself a team's folder). */
  const pickedTeamLocations = new Set<string>();
  const pickedOnly = (p: string) => {
    if (!pickedFolders.has(str.parse(p))) throw new Error('Choose that folder with the folder picker first.');
    return p;
  };
  /** Where a new agent works: a team, or floating with its own picked folder. Absent = the project's first top-level team. */
  const place = (w: unknown) => {
    const r = z.union([
      z.strictObject({ teamId: str.max(200) }),
      z.strictObject({ teamId: z.null(), repoPath: orgPath }),
    ]).optional().parse(w);
    return r && r.teamId === null ? { teamId: null, repoPath: pickedOnly(r.repoPath) } : r;
  };
  const transfer = new Transfer(store, app.teams);
  const exportArg = z.tuple([z.strictObject({ id: str, confirm: z.literal(true) })]);
  const importArg = z.tuple([z.strictObject({
    token: str, confirm: z.literal(true),
    choice: z.strictObject({ action: z.enum(['import', 'skip']), name: z.string().max(200).optional() }),
  })]);
  /** Asks where to save (native dialog, main process only), then writes. The core never sees the path. */
  const exportFile = async (file: { json: string; name: string }): Promise<ExportResult> => {
    if (!opts.pickSaveJson) throw new Error('Saving a file is not available here.');
    const target = await opts.pickSaveJson('Save export', `${file.name.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'export'}.hello-world.json`);
    if (!target) return { saved: false };
    fs.writeFileSync(target, file.json, { encoding: 'utf8', mode: 0o600 });
    return { saved: true, path: target };
  };
  const terminals = () => {
    if (!opts.terminals) throw new Error('The terminal is not available here.');
    return opts.terminals;
  };
  const projectArg = z.string().min(1).max(200);
  const tabArg = z.number().int().min(1).max(1_000_000);
  const colsArg =z.number().int().min(2).max(1000);
  const rowsArg = z.number().int().min(1).max(1000);
  const cloneCount = z.number().int().min(1).max(1000);
  const thenChanged =<T>(value: T): T => { opts.changed(); return value; };
  const providerIds = () => [...Object.keys(PROVIDERS), ...app.settings.get().servers.map((s) => s.id)];
  return {
    getState: () => {
      const { heads, clones } = groupInstances(store.listInstances());
      const withWaiting = (a: AgentInstance): AgentInstance => { const waiting = waitingFor(app, a.id); return waiting ? { ...a, waiting } : a; };
      const projects = store.listProjects();
      return {
        templates: store.listTemplates(), teams: app.teams.list(), projects, orgTeams: projects.flatMap((p) => app.listOrgTeams(p.id)),
        agents: heads.map(withWaiting), clones: clones.map(withWaiting), approvals: app.approvals.list(), overdue: app.overdueRuns(),
        agentDecisions: store.listAgentDecisions(),
      };
    },
    createTemplate: (config) => thenChanged(store.createTemplate(parseTemplate(config))),
    updateTemplate: (id, config) => thenChanged(store.updateTemplate(str.parse(id), parseTemplate(config))),
    duplicateTemplate: (id) => thenChanged(store.duplicateTemplate(str.parse(id))),
    deleteTemplate: (id) => thenChanged(app.deleteTemplate(str.parse(id))),
    templateVersions: (id) => store.templateVersions(str.parse(id)),
    exportTemplate: async (...a) => exportFile(transfer.exportAgent(exportArg.parse(a)[0].id)),
    exportTeam: async (...a) => exportFile(transfer.exportTeam(exportArg.parse(a)[0].id)),
    importPreview: async (...a) => {
      none.parse(a);
      if (!opts.pickOpenJson) throw new Error('Choosing a file is not available here.');
      const file = await opts.pickOpenJson('Choose an agent or team file to import');
      return file ? transfer.preview(readLimited(file)) : null;
    },
    importCommit: (...a) => thenChanged(transfer.commit(...(([r]) => [r.token, r.choice] as const)(importArg.parse(a)))),
    pickProjectFolder: async () => {
      const folder = await opts.pickFolder('Choose the project folder');
      if (!folder) return null;
      const pick = await app.inspectProjectFolder(folder);
      pickedFolders.add(pick.kind === 'repo' ? pick.repo.path : pick.path);
      return pick;
    },
    pickTeamFolder: async () => {
      const folder = await opts.pickFolder('Choose the team folder');
      if (!folder) return null;
      const pick = await app.inspectTeamFolder(folder);
      pickedFolders.add(pick.kind === 'repo' ? pick.repo.path : pick.path);
      return pick;
    },
    pickTeamLocation: async () => {
      const folder = await opts.pickFolder('Choose a location for the new team folder');
      if (!folder) return null;
      const real = await checkTeamLocation(folder);
      pickedTeamLocations.add(real);
      return real;
    },
    pickProjectLocation: async () => {
      const folder = await opts.pickFolder('Choose where to create the new project folder');
      if (!folder) return null;
      const real = app.projectLocation(folder);
      pickedFolders.add(real);
      return real;
    },
    createProjectInNewFolder: async (name, location, folderName, rootTeamName) => {
      const where = pickedOnly(location);
      return thenChanged(await app.createProjectInNewFolder(str.parse(name.trim()), where, z.string().max(200).parse(folderName), rootTeam.parse(rootTeamName)));
    },
    createProjectFromPlainFolder: async (name, folder, confirm, rootTeamName) => {
      z.literal(true).parse(confirm);
      return thenChanged(await app.createProjectFromPlainFolder(str.parse(name.trim()), pickedOnly(folder), rootTeam.parse(rootTeamName)));
    },
    createProject: async (name, repoPath, branch, rootTeamName) => {
      const p = str.parse(repoPath);
      // Re-adding a repository that already is a project is allowed; anything else must come from the picker.
      if (!store.listProjects().some((x) => x.repoPath === p)) pickedOnly(p);
      return thenChanged(await app.createProject(str.parse(name.trim()), p, str.parse(branch), rootTeam.parse(rootTeamName)));
    },
    deleteProject: async (req) => {
      const r = z.strictObject({ projectId: str, confirm: z.literal(true) }).parse(req);
      const id = real(r.projectId);
      const result = await app.deleteProject(id, r.confirm);
      await opts.terminals?.kill(id);
      return thenChanged(result);
    },
    terminalList: (...a) => { const [id] = z.tuple([projectArg]).parse(a); return terminals().list(real(id)); },
    terminalOpen: (...a) => { const [id, tab, cols, rows] = z.tuple([projectArg, tabArg, colsArg, rowsArg]).parse(a); return terminals().open(real(id), tab, cols, rows); },
    terminalWrite: (...a) => { const [id, tab, data] = z.tuple([projectArg, tabArg, z.string().max(1_000_000)]).parse(a); terminals().write(real(id), tab, data); },
    terminalResize: (...a) => { const [id, tab, cols, rows] = z.tuple([projectArg, tabArg, colsArg, rowsArg]).parse(a); terminals().resize(real(id), tab, cols, rows); },
    terminalClose: async (...a) => { const [id, tab] = z.tuple([projectArg, tabArg]).parse(a); await terminals().close(real(id), tab); },
    terminalFocus: (...a) => { const [focused] = z.tuple([z.boolean()]).parse(a); opts.terminalFocus?.(focused); },
    addAgent: async (projectId, templateId, name, where, clones) => {
      const n = cloneCount.optional().parse(clones);
      try {
        return thenChanged(await app.addAgent(str.parse(projectId), str.parse(templateId), str.parse(name.trim()), place(where), n));
      } catch (e) {
        opts.changed(); // the head (and some clones) may already exist when growing the group fails partway
        throw e;
      }
    },
    addNewAgent: async (projectId, config, where, clones) => {
      const n = cloneCount.optional().parse(clones);
      try {
        return thenChanged(await app.addNewAgent(str.parse(projectId), parseTemplate(config), place(where), n));
      } catch (e) {
        opts.changed(); // as for addAgent
        throw e;
      }
    },
    setCloneCount: async (...a) => {
      const [id, n] = z.tuple([str.max(200), cloneCount]).parse(a);
      await setCloneCount(id, n);
      thenChanged(undefined);
    },
    cloneInfo: (...a) => app.cloneInfo(z.tuple([str.max(200)]).parse(a)[0]),
    cloneAgent: (...a) => app.cloneAgent(z.tuple([str.max(200)]).parse(a)[0]),
    deleteClone: (...a) => app.deleteClone(z.tuple([str.max(200)]).parse(a)[0]),
    cloneMergePlan: () => app.cloneMergePlan(),
    mergeCloneGroup: async (...a) => {
      const r = z.tuple([z.strictObject({ headId: str.max(200), confirm: z.literal(true) })]).parse(a)[0];
      await app.mergeCloneGroup(r);
      thenChanged(undefined);
    },
    saveTeam: (id, name, members) => thenChanged(app.teams.save({ id, name, members })),
    deleteTeam: (id) => thenChanged(app.teams.delete(str.parse(id))),
    duplicateTeam: (id) => thenChanged(app.teams.duplicate(str.parse(id))),
    addTeam: async (projectId, teamId, where) => thenChanged(await app.addTeam(str.parse(projectId), str.parse(teamId), place(where))),
    deleteAgent: async (id, discard) =>
      thenChanged(await app.deleteAgent(str.parse(id), { discardUncommitted: z.boolean().parse(discard) })),
    listOrgTeams: (...a) => app.listOrgTeams(z.tuple([str.max(200)]).parse(a)[0]),
    createOrgTeam: async (...a) => { const r = z.tuple([z.strictObject({
      projectId: str.max(200), parentTeamId: str.max(200).nullable(), name: orgName, repoPath: orgPath, defaultBranch: z.string().min(1).max(200).optional(),
      newFolder: z.string().max(200).optional(),
    })]).parse(a)[0];
      // A new folder is only made in a location the user picked for that.
      if (r.newFolder !== undefined) {
        if (!pickedTeamLocations.has(r.repoPath)) throw new Error('Choose that location with the folder picker first.');
        return thenChanged(await app.createOrgTeam(r));
      }
      // The project's own folder was picked when the project was made; anything else must come from the picker.
      const own = r.repoPath === store.getProject(real(r.projectId)).repoPath;
      return thenChanged(await app.createOrgTeam({ ...r, repoPath: own ? r.repoPath : pickedOnly(r.repoPath) })); },
    setOrgTeamFolder: async (...a) => {
      const r = z.tuple([z.strictObject({ id: str.max(200), repoPath: orgPath, newFolder: z.string().max(200).optional() })]).parse(a)[0];
      if (r.newFolder !== undefined && !pickedTeamLocations.has(r.repoPath)) throw new Error('Choose that location with the folder picker first.');
      return thenChanged(await app.setOrgTeamFolder(r.newFolder !== undefined ? r : { ...r, repoPath: pickedOnly(r.repoPath) }));
    },
    renameOrgTeam: (...a) => { const [id, name] = z.tuple([str.max(200), orgName]).parse(a); return thenChanged(app.renameOrgTeam(id, name)); },
    moveOrgTeam: (...a) => { const [id, to] = z.tuple([str.max(200), str.max(200).nullable()]).parse(a); return thenChanged(app.moveOrgTeam(id, to)); },
    previewDeleteOrgTeam: (...a) => app.previewDeleteOrgTeam(z.tuple([str.max(200)]).parse(a)[0]),
    deleteOrgTeam: async (...a) => thenChanged(await app.deleteOrgTeam(z.tuple([z.strictObject({ id: str.max(200), confirm: z.literal(true) })]).parse(a)[0])),
    moveAgentToTeam: async (...a) => {
      const r = z.tuple([z.strictObject({ instanceId: str.max(200), teamId: str.max(200).nullable(), repoPath: orgPath.optional(), confirmLoss: z.literal(true).optional() })]).parse(a)[0];
      return thenChanged(await app.moveAgentToTeam(r.repoPath === undefined ? r : { ...r, repoPath: pickedOnly(r.repoPath) }));
    },
    previewMoveAgent: (...a) => app.previewMoveAgent(z.tuple([str.max(200)]).parse(a)[0]),
    orgTeamUsage: (...a) => app.orgTeamUsage(z.tuple([str.max(200)]).parse(a)[0]),
    setOrgTeamBudget: (...a) => { const [id, usd] = z.tuple([str.max(200), z.number().positive().max(1e9).nullable()]).parse(a); return thenChanged(app.setOrgTeamBudget(id, usd)); },
    setOrgTeamDoc: (...a) => { const [id, doc] = z.tuple([str.max(200), z.string().max(100_000)]).parse(a); return thenChanged(app.setOrgTeamDoc(id, doc)); },
    projectUsageByTeam: (...a) => app.projectUsageByTeam(real(z.tuple([str.max(200)]).parse(a)[0])),
    reorderAgents: async (projectId, ids) => {
      const list = z.array(str).max(500).parse(ids);
      if (new Set(list).size !== list.length) throw new Error('An agent is listed twice.');
      store.reorderInstances(real(projectId), list);
      opts.changed();
    },
    agentIdentity: (...a) => app.identities.get(identitySchemas.id.parse(a)[0].agentId),
    agentIdentitySave: async (...a) => {
      const [r] = identitySchemas.save.parse(a);
      const saved = await app.identities.saveChecked(r.agentId, r.config, (m) => curated.capabilities(m).then((c) => c.supportsTools), r.baseInstructions);
      app.gate.recheckPending(); // permissions may have changed: a waiting request that is now allowed no longer needs the user
      return thenChanged(saved);
    },
    startRun: async (id, input, resume, minutes, attachmentIds) => {
      const expected = z.number().positive().optional().parse(minutes);
      const attached = z.array(str.max(100)).max(ATTACH_MAX_FILES).optional().parse(attachmentIds);
      // A group head (with clones) hands the message to its first idle clone; a clone or a single agent runs it itself.
      const agentId = str.parse(id);
      if (!resume && store.headIdOf(agentId) === agentId && app.clones.listGroup(agentId).length > 1) {
        return (await app.sendToGroup(agentId, str.parse(input.trim()), undefined, attached, expected && expected * 60_000)).run;
      }
      return app.startRun(str.parse(id), str.parse(input.trim()), str.optional().parse(resume), expected && expected * 60_000, attached).run;
    },
    attachmentsPick: async (...a) => {
      const [{ agentId }] = z.tuple([z.strictObject({ agentId: str.max(200) })]).parse(a);
      app.store.getInstance(agentId);
      if (!opts.pickAttachments) throw new Error('Choosing files is not available here.');
      const picked = z.array(z.string().max(4096)).max(50).parse(await opts.pickAttachments('Choose files to attach (read-only, for this message only)'));
      return app.attachments.addPaths(agentId, picked);
    },
    attachmentsDrop: (...a) => { const [r] = z.tuple([z.strictObject({ agentId: str.max(200), paths: z.array(z.string().max(4096)).max(50) })]).parse(a); return app.attachments.addPaths(r.agentId, r.paths); },
    attachmentsFromProject: (...a) => { const [r] = z.tuple([z.strictObject({ agentId: str.max(200), names: z.array(str.max(300)).max(50) })]).parse(a); return app.attachments.addProjectFiles(r.agentId, r.names); },
    attachmentsRemove: (...a) => { const [r] = z.tuple([z.strictObject({ agentId: str.max(200), id: str.max(100) })]).parse(a); app.attachments.remove(r.agentId, r.id); },
    keepWaiting: (runId) => app.keepWaiting(str.parse(runId)),
    cancelRun: (id) => app.cancelRun(str.parse(id)),
    listRuns: (id) => store.listRuns(str.parse(id)),
    runEvents: (id) => store.listRunEvents(str.parse(id)),
    resolveApproval: (id, decision) => app.approvals.resolve(str.parse(id), decisionSchema.parse(decision)),
    answerQuestion: (id, answers) => {
      const request = app.approvals.list().find((r) => r.id === str.parse(id));
      if (request && request.kind !== 'question') throw new Error('That request is not a question.');
      app.approvals.resolve(id, answers === null ? { approved: false, message: 'The user declined to answer.' } : { approved: true, scope: 'once', answers: answersSchema.parse(answers) });
    },
    callTimeline: (projectId) => app.calls.timeline(real(projectId)),
    listMemory: (id) => store.listMemory(str.parse(id)),
    updateMemory: (agent, id, text) => {
      if (!store.updateMemory(str.parse(agent), str.parse(id), str.parse(text.trim()))) throw new Error('That memory no longer exists.');
      opts.changed();
    },
    deleteMemory: (agent, id) => { store.deleteMemory(str.parse(agent), str.parse(id)); opts.changed(); },
    dashboardTasks: (...a) => { todoSchemas.dashboard.parse(a); return dashboardTasks(store); },
    todoList: (...a) => store.listTodos(real(todoSchemas.list.parse(a)[0])),
    todoSubcategories: (...a) => store.listTodoSubcategories(real(todoSchemas.list.parse(a)[0])),
    todoAdd: (...a) => {
      const [r] = todoSchemas.add.parse(a);
      return thenChanged(store.addTodo(real(r.projectId), r.title, r.details ?? '', null, r.subcategory ?? ''));
    },
    todoEdit: (...a) => { const [r] = todoSchemas.edit.parse(a); return thenChanged(store.editTodo(r.id, r.title, r.details, null, r.subcategory)); },
    todoDelete: (...a) => { const [r] = todoSchemas.delete.parse(a); store.deleteTodo(r.id); opts.changed(); },
    todoReorder: (...a) => { const [r] = todoSchemas.reorder.parse(a); return thenChanged(store.reorderTodos(real(r.projectId), r.ids, r.status ?? 'open')); },
    todoMove: (...a) => { const [r] = todoSchemas.move.parse(a); return thenChanged(store.setTodoStatus(r.id, r.status)); },
    todoComplete: (...a) => thenChanged(store.completeTodo(todoSchemas.one.parse(a)[0])),
    todoReopen: (...a) => thenChanged(store.reopenTodo(todoSchemas.one.parse(a)[0])),
    todoColumns: (...a) => store.listTodoColumns(real(todoSchemas.list.parse(a)[0])),
    todoColumnAdd: (...a) => { const [r] = todoSchemas.columnAdd.parse(a); return thenChanged(store.addTodoColumn(real(r.projectId), r.name)); },
    todoColumnRename: (...a) => { const [r] = todoSchemas.columnRename.parse(a); return thenChanged(store.renameTodoColumn(real(r.projectId), r.id, r.name)); },
    todoColumnReorder: (...a) => { const [r] = todoSchemas.columnReorder.parse(a); return thenChanged(store.reorderTodoColumns(real(r.projectId), r.ids)); },
    todoColumnDelete: (...a) => { const [r] = todoSchemas.columnDelete.parse(a); return thenChanged(store.deleteTodoColumn(real(r.projectId), r.id)); },
    projectFilesList: (...a) => app.projectFiles.overview(real(projectFileSchemas.list.parse(a)[0])),
    projectFilesAdd: async (...a) => {
      const [projectId] = projectFileSchemas.add.parse(a);
      const id = real(projectId);
      // The picker runs here, in the main process. The window never sends a path.
      const picked = await pickFiles();
      return thenChanged({ results: picked.length ? app.projectFiles.add(id, picked) : [] });
    },
    projectFilesRename: (...a) => { const [r] = projectFileSchemas.rename.parse(a); app.projectFiles.rename(real(r.projectId), r.name, r.newName); opts.changed(); },
    projectFilesRemove: (...a) => { const [r] = projectFileSchemas.remove.parse(a); app.projectFiles.remove(real(r.projectId), r.name); opts.changed(); },
    projectFilesOpenInBrowser: async (...a) => {
      const [r] = projectFileSchemas.openInBrowser.parse(a);
      if (!opts.openPath) throw new Error('Opening a file in the browser is not available here.');
      const copy = app.projectFiles.prepareBrowserCopy(real(r.projectId), r.name);
      const problem = await opts.openPath(copy);
      if (problem) throw new Error(`The browser could not be opened: ${problem}`);
    },
    projectFilesRead: (...a) => { const [r] = projectFileSchemas.read.parse(a); return app.projectFiles.read(real(r.projectId), r.name, PREVIEW_BYTES); },
    getDoc: (id) => ({ content: store.getDoc(real(id)), revisions: store.docRevisions(id) }),
    saveDoc: async (id, startedFrom, content, reason) => {
      if (store.getDoc(real(id)) !== startedFrom) throw new Error('Someone changed the doc while you were editing. Load the latest version first.');
      store.setDoc(id, z.string().parse(content), 'User', z.string().parse(reason).trim() || 'Edited in the app.');
      await app.syncDoc(id);
      opts.changed();
    },
    docFileStatus: async (id) => (await app.syncDoc(real(id))) ?? { state: 'blocked', uncommitted: false },
    docFileResolve: async (id, use, shownHash) => {
      const status = await app.docFile.resolve(real(id), z.enum(['file', 'app']).parse(use), z.string().max(100).optional().parse(shownHash));
      opts.changed();
      return status;
    },
    publishDoc: (id) => app.publishDoc(str.parse(id)),
    usage: () => store.usageRows(),
    agentUsage: (id) => app.agentUsage(str.parse(id)),
    setProjectBudget: (id, usd) => thenChanged(store.setProjectBudget(real(id), z.number().positive().nullable().parse(usd))),
    projectBranchSettings: async (id, teamId) => app.projectBranchSettings(real(id), z.string().max(200).optional().parse(teamId)),
    setProjectBranchSettings: async (id, s, teamId) => thenChanged(app.setProjectBranchSettings(real(id), s, z.string().max(200).optional().parse(teamId))),
    runtimes: () => app.runtimeInfo(),
    getSettings: () => ({ settings: app.settings.get(), keys: opts.keys.providers(), keyProblem: opts.keys.problem() }),
    saveSettings: (settings) => {
      app.settings.set(settings);
      // A removed server's key goes with it.
      const known = providerIds();
      for (const p of opts.keys.providers()) if (!known.includes(p)) opts.keys.set(p, null);
      opts.changed();
    },
    setApiKey: (provider, key) => {
      if (!providerIds().includes(provider)) throw new Error('Unknown provider.');
      opts.keys.set(provider, str.nullable().parse(key && key.trim()));
    },
    commitAgent: async (id, message) => thenChanged(await app.commitAsUser(str.parse(id), str.parse(message.trim()))),
    mergeAgent: async (id) => thenChanged(await app.mergeAsUser(str.parse(id))),
    rebaseAgent: async (id) => thenChanged(await app.rebaseAsUser(str.parse(id))),
    worktreeReadScope: (id) => app.worktreeReadScope(store.getInstance(str.parse(id)).id),
    readGrantList: (id) => app.listReadGrants(store.getInstance(str.parse(id)).id),
    readGrantAdd: async (req) => {
      const r = z.strictObject({ agentId: str, kind: z.enum(['folder', 'file']) }).parse(req);
      // The picker runs here, in the main process. Nothing typed in the window is ever used as the path.
      const pick = () => (r.kind === 'folder' ? opts.pickFolder('Choose a folder the agent may read (read-only)') : pickFile('Choose a file the agent may read (read-only)'));
      return thenChanged(await app.addReadGrant(r.agentId, pick));
    },
    readGrantRemove: (req) => {
      const r = z.strictObject({ agentId: str, path: str }).parse(req);
      return thenChanged(app.removeReadGrant(r.agentId, r.path));
    },
    yoloList: () => app.yoloList(),
    yoloSet: (projectId, on, confirm) => {
      const id = str.parse(projectId);
      const turnOn = z.boolean().parse(on);
      if (turnOn && z.boolean().optional().parse(confirm) !== true) throw new Error('Turning on YOLO mode needs the user to confirm.');
      store.getRealProject(id); // must exist, and be a project
      return app.setYolo(id, turnOn);
    },
    standaloneList: () => app.listStandalone().map((a) => { const waiting = waitingFor(app, a.id); return waiting ? { ...a, waiting } : a; }),
    standaloneAdd: async (req) => {
      const r = z.strictObject({ templateId: str.nullable(), name: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]*$/, 'A name has no control characters.'), folderMode: z.enum(['private', 'existing']) }).parse(req);
      return thenChanged(await app.addStandalone(r.templateId, r.name, r.folderMode, () => opts.pickFolder('Choose a folder for the agent to work in')));
    },
    standaloneDelete: (req) => {
      const r = z.strictObject({ id: str, removeFolder: z.boolean() }).parse(req);
      return thenChanged(app.deleteStandalone(r.id, r.removeFolder));
    },
    standaloneYoloList: () => app.standaloneYoloList(),
    standaloneLinks: (...a: unknown[]) => app.standaloneLinks(z.tuple([str.max(200)]).parse(a)[0]),
    standaloneSetLinks: (...a: unknown[]) => {
      const [id, projectIds] = z.tuple([str.max(200), z.array(str.max(200)).max(1000)]).parse(a);
      return thenChanged(app.standaloneSetLinks(id, projectIds));
    },
    standaloneYoloSet: (id, on, confirm) => {
      const agent = str.parse(id);
      const turnOn = z.boolean().parse(on);
      if (turnOn && z.boolean().optional().parse(confirm) !== true) throw new Error('Turning on YOLO mode needs the user to confirm.');
      return app.setStandaloneYolo(agent, turnOn);
    },
    localServerStatus: (...a: unknown[]) => { none.parse(a); return local().status(); },
    localServerStart: (...a: unknown[]) => { none.parse(a); return thenChanged(local().start()); },
    localServerStop: (...a: unknown[]) => { none.parse(a); return thenChanged(local().stop()); },
    localServerInstallPlan: (...a: unknown[]) => { none.parse(a); return installer().plan(); },
    localServerInstall: async (...a: unknown[]) => {
      const [arg] = z.tuple([z.strictObject({
        confirm: z.literal(true), version: z.string().min(1).max(64), sha256: z.string().regex(/^[0-9a-f]{64}$/),
      })]).parse(a);
      await installer().start({ version: arg.version, sha256: arg.sha256 });
      opts.changed();
    },
    ollamaRemovePlan: (...a: unknown[]) => { none.parse(a); return remover().plan(); },
    ollamaRemove: async (...a: unknown[]) => {
      const [arg] = z.tuple([z.strictObject({ confirm: z.literal(true) })]).parse(a);
      await remover().remove(arg);
      opts.changed();
    },
    localServerInstallStatus:(...a: unknown[]) => { none.parse(a); return installer().status(); },
    localServerInstallCancel: (...a: unknown[]) => { none.parse(a); installer().cancel(); },
    ollamaModelList: (...a: unknown[]) => { none.parse(a); return models().list(); },
    ollamaModelShow: (...a: unknown[]) => {
      const [arg] = z.tuple([modelArg]).parse(a);
      return models().show(arg.name);
    },
    ollamaModelPull: async (...a: unknown[]) => {
      const [arg] = z.tuple([confirmedModelArg]).parse(a);
      await models().pull(arg.name);
      opts.changed();
    },
    ollamaModelPullStatus: (...a: unknown[]) => { none.parse(a); return models().pullStatus(); },
    ollamaModelPullCancel: (...a: unknown[]) => { none.parse(a); models().pullCancel(); },
    ollamaCurated: (...a: unknown[]) => { none.parse(a); return curated.curated(); },
    ollamaCapabilities: (...a: unknown[]) => {
      const [name] = z.tuple([modelName]).parse(a);
      return curated.capabilities(name);
    },
    ollamaModelDelete: async (...a: unknown[]) => {
      const [arg] = z.tuple([confirmedModelArg]).parse(a);
      const r = await models().remove(arg.name);
      opts.changed();
      return r;
    },
    ollamaImportPick: (...a: unknown[]) => {
      none.parse(a);
      // The picker runs here, in the main process; the window never sends or sees the path.
      return importer().pick(() => pickFile('Choose a .gguf model file', ['gguf']));
    },
    ollamaImportStart: async (...a: unknown[]) => {
      const [arg] = z.tuple([z.strictObject({
        token: z.string().min(1).max(100), name: z.string().max(200), confirm: z.literal(true), overwrite: z.boolean().optional(),
      })]).parse(a);
      const r = await importer().start(arg);
      opts.changed();
      return r;
    },
    ollamaImportCancel: (...a: unknown[]) => { none.parse(a); importer().cancel(); },
    branchChanges: async (id) => {
      const agent = store.getInstance(str.parse(id));
      if (agent.folderKind) throw new Error(`${agent.name} is a standalone agent: it has no branch or changes.`);
      return {
        diff: await app.workspaces.diff(store.repoFor(agent), agent),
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
