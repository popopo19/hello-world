import fs from 'node:fs';
import os from 'node:os';
import { z } from 'zod';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Notification, safeStorage, session, shell } from 'electron';
import { Orchestrator } from '../core/orchestrator';
import type { Completer } from '../core/context/memory';
import type { RuntimeFactory } from '../core/runtime/types';
import type { AppEvent } from '../shared/api';
import type { AgentInstance } from '../shared/types';
import { agentLabel } from '../shared/agent-label';
import { LocalServer } from '../core/localserver';
import { createOllamaInstaller } from '../core/ollama-install';
import { createOllamaRemover } from '../core/ollama-remove';
import { createOllamaModelManager } from '../core/ollama-models';
import { createOllamaImporter } from '../core/ollama-import';
import { ollamaModelsDir } from '../core/ollama-curated';
import { findBinary } from '../core/runtime/install';
import { createHandlers, dispatch } from './handlers';
import { ApiKeys, type Cipher } from './keys';
import { seedTemplates } from './seed';
import { Terminals } from './terminal';

const here = import.meta.dirname;

const systemCipher: Cipher = {
  // Without a password manager, Electron would only scramble keys with a fixed password.
  problem: () => safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend() !== 'basic_text' ? null
    : 'API keys cannot be saved, because no system password manager (such as KWallet or GNOME Keyring) is available to protect them.',
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (data) => safeStorage.decryptString(data),
};

interface AppOptions {
  runtimes?: Record<string, RuntimeFactory>;
  pickFolder?: (title?: string) => Promise<string | null>;
  pickFile?: (title?: string, extensions?: string[]) => Promise<string | null>;
  pickFiles?: (title?: string) => Promise<string[]>;
  cipher?: Cipher;
  /** Writes memory summaries. */
  complete?: Completer;
  notify?: (title: string, body: string, onClick: () => void) => void;
}

function fakeTransferPath(dataDir: string): string | null {
  const f = path.join(dataDir, 'e2e-transfer-path.txt');
  if (fs.existsSync(f) && fs.readFileSync(f, 'utf8').trim() === 'cancel') return null;
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : path.join(dataDir, 'e2e-export.json');
}

function notifyDesktop(title: string, body: string, onClick: () => void): void {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body });
  n.on('click', onClick);
  n.show();
}

export async function startApp(opts: AppOptions = {}): Promise<void> {
  const dataDir = process.env.HELLO_WORLD_DATA_DIR ??
    path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'hello-world');
  app.setName('hello-world');
  app.setPath('userData', path.join(dataDir, 'electron'));
  // Two copies on one database would cancel each other's runs.
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  await app.whenReady();

  const core: Orchestrator = new Orchestrator({ dataDir, runtimes: opts.runtimes, complete: opts.complete, apiKey: async (provider) => keys.get(provider) });
  const keys = new ApiKeys(core.store, opts.cipher ?? systemCipher);
  seedTemplates(core.store);
  core.projectFiles.cleanOpenCopies(0); // copies made last time for the browser

  session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  const win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 900, minHeight: 560, title: 'hello world', icon: path.join(here, 'icon.png'), autoHideMenuBar: true, show: false,
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.once('ready-to-show', () => win.show());
  // Nothing opens inside the app. Web links the user clicks go to their browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  app.on('second-instance', () => { if (win.isMinimized()) win.restore(); win.focus(); });

  const send = (e: AppEvent) => { if (!win.isDestroyed()) win.webContents.send('event', e); };
  const changed = () => send({ type: 'changed' });
  core.on('event', (runId, stored) => send({ type: 'run-event', runId, stored }));
  core.on('changed', changed);
  core.on('yolo', (projectIds, standalone) => send({ type: 'yolo:changed', projectIds, standalone }));
  const notify = (agent: AgentInstance, title: string, body: string) => (opts.notify ?? notifyDesktop)(title, body.slice(0, 200), () => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    send({ type: 'open-agent', projectId: agent.projectId, agentId: agent.id });
  });
  const label = (agent: AgentInstance) => (agent.folderKind ? agent.name
    : agentLabel(agent, core.store.listInstances(), core.listOrgTeams(agent.projectId)));
  core.on('overdue', (run, agent) => notify(agent, `${label(agent)} is taking longer than expected`, run.input));
  core.on('finished', (run, agent) => {
    if (win.isDestroyed() || win.isFocused()) return;
    notify(agent, run.status === 'succeeded' ? `${label(agent)} is done` : `${label(agent)} could not finish`, run.output || run.error || '');
  });

  // Window tests set both variables to use in-memory fakes: no download, no real server. One alone does nothing.
  const fake = process.env.HELLO_WORLD_FAKE_OLLAMA === '1' && process.env.HELLO_WORLD_E2E === '1' ? (await import('./fake-ollama')).createFakeOllama((progress) => send({ type: 'ollama:import-progress', progress })) : null;
  const localServer = new LocalServer({
    dataDir, settings: core.settings,
    ...(fake ? { fetch: fake.server.fetch, spawn: fake.server.spawn, findBinary: fake.server.findBinary } : {}),
  });
  const ollamaInstaller = fake?.installer ?? createOllamaInstaller({ dataDir, findBinary });
  const ollamaModels = fake?.models ?? createOllamaModelManager();
  const ollamaRemover = createOllamaRemover({ dataDir, installer: ollamaInstaller, models: ollamaModels, localServer });
  const ollamaImporter = fake?.importer ?? createOllamaImporter({
    dataDir, models: ollamaModels,
    // The user's own Ollama keeps its models in its own folder; one the app started or installed uses <data dir>/ollama/models.
    ownServer: async () => {
      const s = await localServer.status();
      if (s.startedByApp) return false;
      const home = path.join(dataDir, 'ollama') + path.sep;
      return !(s.binary && s.binary.startsWith(home));
    },
    modelsDir: (own) => (own ? ollamaModelsDir() : path.join(dataDir, 'ollama', 'models')),
    onProgress: (progress) => send({ type: 'ollama:import-progress', progress }),
  });
  const terminals = new Terminals({ folder: (id) => core.store.getRealProject(id).repoPath, emit: send });
  const handlers = createHandlers(core, {
    terminals, terminalFocus: (focused) => { if (!win.isDestroyed()) win.webContents.setIgnoreMenuShortcuts(focused); },
    // Window tests (HELLO_WORLD_E2E=1 only): record the path in <data dir>/e2e-opened.log instead of opening a browser; fail if <data dir>/e2e-open-fail exists.
    openPath: process.env.HELLO_WORLD_E2E === '1'
      ? async (p) => {
        if (fs.existsSync(path.join(dataDir, 'e2e-open-fail'))) return 'No application is set to open this file.';
        fs.appendFileSync(path.join(dataDir, 'e2e-opened.log'), p + '\n');
        return '';
      }
      : (p) => shell.openPath(p),
    keys, changed, localServer, ollamaInstaller, ollamaModels, ollamaRemover, ollamaImporter,
    // Window tests: HELLO_WORLD_FAKE_PROJECT_FILES is a JSON array of absolute paths the "picker" returns (only with HELLO_WORLD_E2E=1).
    pickFiles: opts.pickFiles ?? (process.env.HELLO_WORLD_E2E === '1' && process.env.HELLO_WORLD_FAKE_PROJECT_FILES
      ? async () => z.array(z.string()).parse(JSON.parse(process.env.HELLO_WORLD_FAKE_PROJECT_FILES!))
      : async (title) => {
        const r = await dialog.showOpenDialog(win, { title: title ?? 'Choose files', properties: ['openFile', 'multiSelections'] });
        return r.canceled ? [] : r.filePaths;
      }),
    // Window tests (HELLO_WORLD_E2E=1 only): the attach "picker" returns the JSON array of absolute paths in <data dir>/e2e-attach-paths.json.
    pickAttachments: process.env.HELLO_WORLD_E2E === '1'
      ? async () => { const f = path.join(dataDir, 'e2e-attach-paths.json'); return fs.existsSync(f) ? z.array(z.string()).parse(JSON.parse(fs.readFileSync(f, 'utf8'))) : []; }
      : async (title) => {
        const r = await dialog.showOpenDialog(win, { title: title ?? 'Choose files', properties: ['openFile', 'multiSelections'] });
        return r.canceled ? [] : r.filePaths;
      },
    // Window tests (HELLO_WORLD_E2E=1 only): the "dialogs" use the path in <data dir>/e2e-transfer-path.txt, else <data dir>/e2e-export.json.
    pickOpenJson: process.env.HELLO_WORLD_E2E === '1' ? async () => fakeTransferPath(dataDir) : async (title) => {
      const r = await dialog.showOpenDialog(win, { title, properties: ['openFile'], filters: [{ name: 'hello world export (JSON)', extensions: ['json'] }] });
      return r.canceled ? null : r.filePaths[0] ?? null;
    },
    pickSaveJson: process.env.HELLO_WORLD_E2E === '1' ? async () => fakeTransferPath(dataDir) : async (title, defaultName) => {
      const r = await dialog.showSaveDialog(win, { title, defaultPath: defaultName, filters: [{ name: 'hello world export (JSON)', extensions: ['json'] }] });
      return r.canceled ? null : r.filePath ?? null;
    },
    pickFolder: opts.pickFolder ?? (async (title) => {
      const r = await dialog.showOpenDialog(win, { title: title ?? 'Choose a git repository', properties: ['openDirectory'] });
      return r.canceled ? null : r.filePaths[0] ?? null;
    }),
    pickFile: opts.pickFile ?? (async (title, extensions) => {
      const r = await dialog.showOpenDialog(win, {
        title: title ?? 'Choose a file', properties: ['openFile'],
        ...(extensions ? { filters: [{ name: extensions.join(', '), extensions }] } : {}),
      });
      return r.canceled ? null : r.filePaths[0] ?? null;
    }),
  });
  ipcMain.handle('api', (e, method, args) => {
    if (e.senderFrame !== win.webContents.mainFrame) return { ok: false, error: 'Unknown sender.' };
    return dispatch(handlers, method, args);
  });

  let stopped = false;
  app.on('before-quit', (e) => {
    if (stopped) return;
    e.preventDefault();
    // Stop agents first; their sessions can be resumed next time.
    ollamaInstaller.cancel();
    ollamaModels.pullCancel();
    ollamaImporter.cancel();
    void Promise.all([core.shutdown(), terminals.killAll()]).then(() => localServer.stop().catch(() => {})).finally(() => { stopped = true; app.quit(); });
  });
  app.on('window-all-closed', () => app.quit());
  await win.loadFile(path.join(here, '../renderer/index.html'));
}
