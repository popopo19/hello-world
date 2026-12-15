import { app, dialog } from 'electron';
import { startApp } from './app';

startApp().catch((e: Error) => {
  dialog.showErrorBox('hello-world could not start', e.message);
  app.exit(1);
});
