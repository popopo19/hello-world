/** Screenshots of Extra read access, light and dark. Run from the repo root after `npm run build`: npx tsx docs/read-folders-preview/shots.ts <out> */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electronPath from 'electron';
import { _electron as electron, type Page } from 'playwright-core';

const out = path.resolve(process.argv[2]!);
for (const s of ['light', 'dark']) fs.mkdirSync(path.join(out, s), { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-readshots-'));
const repo = path.join(dir, 'sample');
fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...a], { cwd });
git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init');
const reference = path.join(dir, 'design-notes');
fs.mkdirSync(reference); fs.writeFileSync(path.join(reference, 'guide.md'), 'guide\n');
git(reference, 'init', '-q', '-b', 'main');
const spec = path.join(dir, 'api-spec.txt');
fs.writeFileSync(spec, 'spec\n');
const app = await electron.launch({
  executablePath: electronPath as unknown as string, args: ['--ozone-platform=headless', path.resolve('out/main/e2e.js')],
  env: { ...process.env as Record<string, string>, FRIENDSHIP_DATA_DIR: path.join(dir, 'data'), E2E_REPO: repo, E2E_READ: reference, E2E_READ_FILE: spec },
});
const page: Page = await app.firstWindow();
page.setDefaultTimeout(10_000);
await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 800); });
await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
let n = 0;
const snap = async (name: string) => {
  n++; await page.waitForTimeout(250);
  for (const s of ['light', 'dark'] as const) { await page.emulateMedia({ colorScheme: s }); await page.waitForTimeout(80); await page.screenshot({ path: path.join(out, s, `${String(n).padStart(2, '0')}-${name}.png`) }); }
};
const button = (name: string) => page.getByRole('button', { name, exact: true });
const side = (name: string) => page.locator('.side .nav', { hasText: name });
const panel = page.getByRole('region', { name: 'Extra read access' });
const setting = (label: string) => page.locator('.perm', { hasText: label }).locator('select');
try {
  await button('Add standalone agent').click();
  const dialog = page.getByRole('dialog', { name: 'Add standalone agent' });
  await dialog.getByRole('radio', { name: 'Blank agent' }).check();
  await dialog.getByLabel('Name').fill('Reader');
  await dialog.getByRole('button', { name: 'Add standalone agent' }).click();
  await side('Reader').waitFor();
  await page.getByRole('tab', { name: 'Permissions' }).click();
  await panel.waitFor();
  await snap('permissions-no-paths');
  await panel.getByRole('button', { name: 'Add folder…' }).click();
  await panel.getByRole('button', { name: 'Add file…' }).click();
  await panel.getByText(spec, { exact: true }).waitFor();
  await snap('permissions-with-paths');
  await setting('Use the network').selectOption('allow');
  await page.getByRole('list', { name: 'Network warning' }).waitFor();
  await snap('network-warning-in-panel');
  await setting('Use the network').selectOption('ask');
  await page.getByRole('tab', { name: 'Activity' }).click();
  await page.getByLabel(/^Task for/).fill('netcommand'); await button('Send').click();
  await page.locator('.approval').getByText('could send what it reads elsewhere', { exact: false }).waitFor();
  await snap('network-warning-in-approval');
  await button('Deny').click();
  await page.locator('.approval').waitFor({ state: 'detached' });
  await page.getByRole('switch', { name: 'YOLO mode' }).click();
  await page.getByRole('dialog', { name: 'Turn on YOLO mode?' }).waitFor();
  await snap('yolo-dialog-extra-read-always-asks');
  await page.getByRole('dialog', { name: 'Turn on YOLO mode?' }).getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('tab', { name: 'Permissions' }).click();
  fs.renameSync(reference, `${reference}.away`);
  await page.getByRole('tab', { name: 'Activity' }).click();
  await page.getByRole('tab', { name: 'Permissions' }).click();
  await panel.getByText('Missing', { exact: false }).waitFor();
  await snap('missing-path');
  fs.renameSync(`${reference}.away`, reference);
  // A project agent has the same panel.
  await page.evaluate(async ([repoPath]) => {
    const f = (globalThis as any).friendship;
    const project = (await f.invoke('createProject', ['sample', repoPath, 'main'])).value;
    const t = (await f.invoke('getState', [])).value.templates[0];
    await f.invoke('addAgent', [project.id, t.id, 'Implementer']);
  }, [repo]);
  await side('sample').click();
  await page.locator('.item', { hasText: 'Implementer' }).click();
  await page.getByRole('tab', { name: 'Permissions' }).click();
  await panel.getByRole('button', { name: 'Add folder…' }).click();
  await panel.getByText(reference, { exact: true }).waitFor();
  await snap('project-agent-permissions');
} finally {
  await app.close().catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}
