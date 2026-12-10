import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, session } from 'electron';
import { Orchestrator } from '../core/orchestrator';
import type { RuntimeFactory } from '../core/runtime/types';
import type { AppEvent } from '../shared/api';
import { createHandlers, dispatch } from './handlers';
import { seedTemplates } from './seed';

const here = import.meta.dirname;

export async function startApp(opts: { runtimes?: Record<string, RuntimeFactory>; pickFolder?: () => Promise<string | null> } = {}): Promise<void> {
  const dataDir = process.env.FRIENDSHIP_DATA_DIR ??
    path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'friendship');
  app.setName('friendship');
  app.setPath('userData', path.join(dataDir, 'electron'));
  // Two copies on one database would cancel each other's runs.
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  await app.whenReady();

  const core = new Orchestrator({ dataDir, runtimes: opts.runtimes });
  seedTemplates(core.store);

  session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  const win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 900, minHeight: 560, title: 'friendship', autoHideMenuBar: true, show: false,
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  app.on('second-instance', () => { if (win.isMinimized()) win.restore(); win.focus(); });

  const send = (e: AppEvent) => { if (!win.isDestroyed()) win.webContents.send('event', e); };
  const changed = () => send({ type: 'changed' });
  core.on('event', (runId, stored) => send({ type: 'run-event', runId, stored }));
  core.on('status', changed);
  core.approvals.on('requested', changed);
  core.approvals.on('resolved', changed);

  const handlers = createHandlers(core, {
    changed,
    pickFolder: opts.pickFolder ?? (async () => {
      const r = await dialog.showOpenDialog(win, { title: 'Choose a git repository', properties: ['openDirectory'] });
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
    void core.shutdown().finally(() => { stopped = true; app.quit(); });
  });
  app.on('window-all-closed', () => app.quit());
  await win.loadFile(path.join(here, '../renderer/index.html'));
}
