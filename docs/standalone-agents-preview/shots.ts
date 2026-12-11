/** Screenshots of the standalone agents screens, light and dark. Run from the repo root after `npm run build`: npx tsx docs/standalone-agents-preview/shots.ts <out> */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electronPath from 'electron';
import { _electron as electron, type Page } from 'playwright-core';

const out = path.resolve(process.argv[2]!);
for (const s of ['light', 'dark']) fs.mkdirSync(path.join(out, s), { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-solo-'));
const repo = path.join(dir, 'sample'); const notes = path.join(dir, 'notes');
fs.mkdirSync(repo); fs.mkdirSync(notes); fs.writeFileSync(path.join(notes, 'n.txt'), 'n\n'); fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...a], { cwd: repo });
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'init');
const app = await electron.launch({
  executablePath: electronPath as unknown as string, args: ['--ozone-platform=headless', path.resolve('out/main/e2e.js')],
  env: { ...process.env as Record<string, string>, FRIENDSHIP_DATA_DIR: path.join(dir, 'data'), E2E_REPO: repo, E2E_SOLO: notes },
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
try {
  await page.locator('.side-head', { hasText: 'Standalone agents' }).waitFor();
  await snap('sidebar-empty');
  await button('Add standalone agent').click();
  await page.getByRole('dialog', { name: 'Add standalone agent' }).waitFor();
  await snap('add-dialog');
  let d = page.getByRole('dialog', { name: 'Add standalone agent' });
  await d.getByLabel('Name').fill('Solo');
  await d.getByRole('button', { name: 'Add standalone agent' }).click();
  await side('Solo').waitFor();
  await page.getByLabel(/^Task for/).fill('command'); await button('Send').click();
  await page.locator('.approval').waitFor();
  await snap('agent-waiting');
  await button('Allow once').click();
  await page.getByText('All finished.').waitFor();
  await snap('agent-view');
  await page.getByRole('switch', { name: 'YOLO mode' }).click();
  await snap('yolo-confirm');
  await page.getByRole('dialog', { name: 'Turn on YOLO mode?' }).getByRole('button', { name: 'Turn on YOLO' }).click();
  await page.getByRole('alert').getByText('YOLO MODE: Solo').waitFor();
  await snap('yolo-on');
  await page.getByRole('alert').getByRole('button', { name: 'Turn off YOLO for Solo' }).click();
  await side('Approvals').click();
  await snap('approvals');
  await button('Add standalone agent').click();
  d = page.getByRole('dialog', { name: 'Add standalone agent' });
  await d.getByRole('radio', { name: 'Use an existing folder' }).check();
  await d.getByLabel('Name').fill('Mine');
  await snap('add-dialog-existing');
  await d.getByRole('button', { name: 'Choose folder…' }).click();
  await side('Mine').waitFor();
  await snap('sidebar-two-agents');
  await button('Delete agent…').click();
  await page.getByRole('dialog', { name: 'Forget Mine?' }).waitFor();
  await snap('delete-picked-folder');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await side('Solo').click();
  await button('Delete agent…').click();
  await page.getByRole('dialog', { name: 'Delete Solo?' }).waitFor();
  await snap('delete-private-folder');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await side('Mine').click();
  await page.getByLabel(/^Task for/).fill('command'); await button('Send').click();
  await page.locator('.approval').waitFor();
  await button('Allow once').click();
  await page.getByText('All finished.').waitFor();
  await page.getByRole('tab', { name: 'Graph' }).click();
  await page.getByRole('button', { name: 'Restore to here' }).first().click();
  await page.locator('dialog ul.lost').waitFor();
  await snap('restore-picked-folder');
} finally { await app.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); }
