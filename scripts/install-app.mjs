/** Adds hello world to the application menu and the desktop. Run with: npm run install-app */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electron from 'electron';

const root = path.resolve(import.meta.dirname, '..');
const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share');
// Quoted as desktop files require; "%" would otherwise start a field code.
const quote = (s) => `"${s.replace(/[\\"`$]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%')}"`;
const entry = `[Desktop Entry]
Type=Application
Name=hello world
Comment=Run AI coding agents on your projects
Exec=${quote(electron)} ${quote(root)}
Icon=hello-world
Terminal=false
Categories=Development;
StartupWMClass=hello-world
`;
function put(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  console.log(`Wrote ${file}`);
}
put(path.join(data, 'icons/hicolor/scalable/apps/hello-world.svg'), fs.readFileSync(path.join(root, 'scripts/icon.svg')), 0o644);
put(path.join(data, 'applications/hello-world.desktop'), entry, 0o644);

let desktop = '';
try { desktop = execFileSync('xdg-user-dir', ['DESKTOP'], { encoding: 'utf8' }).trim(); } catch { /* no desktop folder */ }
// Executable, or the desktop asks whether to trust it.
if (desktop && desktop !== os.homedir() && fs.existsSync(desktop)) put(path.join(desktop, 'hello-world.desktop'), entry, 0o755);

// Makes the menu notice at once; it would in time anyway.
try { execFileSync('update-desktop-database', [path.join(data, 'applications')], { stdio: 'ignore' }); } catch { /* not installed */ }
