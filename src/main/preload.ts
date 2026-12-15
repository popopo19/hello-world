import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AppEvent, Bridge } from '../shared/api';

const bridge: Bridge = {
  invoke: (method, args) => ipcRenderer.invoke('api', method, args),
  onEvent: (listener) => {
    const handler = (_: unknown, e: AppEvent) => listener(e);
    ipcRenderer.on('event', handler);
    return () => ipcRenderer.off('event', handler);
  },
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
};
contextBridge.exposeInMainWorld('helloWorld', bridge);
