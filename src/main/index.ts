import { app, dialog } from 'electron';
import { startApp } from './app';

startApp().catch((e: Error) => {
  dialog.showErrorBox('friendship could not start', e.message);
  app.exit(1);
});
