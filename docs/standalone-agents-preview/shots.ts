/** Screenshots of the blank standalone agent choice, light and dark. Run from the repo root after `npm run build`: npx tsx docs/standalone-agents-preview/shots.ts <out> */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electronPath from 'electron';
import { _electron as electron, type Page } from 'playwright-core';

const out = path.resolve(process.argv[2]!);
for (const s of ['light', 'dark']) fs.mkdirSync(path.join(out, s), { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-blank-'));
const repo = path.join(dir, 'sample');
fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...a], { cwd: repo });
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'init');
const app = await electron.launch({
  executablePath: electronPath as unknown as string, args: ['--ozone-platform=headless', path.resolve('out/main/e2e.js')],
  env: { ...process.env as Record<string, string>, FRIENDSHIP_DATA_DIR: path.join(dir, 'data'), E2E_REPO: repo },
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
const dialog = () => page.getByRole('dialog', { name: 'Add standalone agent' });
try {
  await button('Add standalone agent').click();
  await dialog().waitFor();
  await snap('add-dialog-library-default');
  await dialog().getByRole('radio', { name: 'Blank agent' }).check();
  await dialog().getByLabel('Name').fill('Plain');
  await snap('add-dialog-blank');
  await dialog().getByRole('button', { name: 'Add standalone agent' }).click();
  await side('Plain').waitFor();
  await page.getByLabel(/^Task for/).fill('command'); await button('Send').click();
  await page.locator('.approval').waitFor();
  await snap('blank-agent-asks');
  await button('Deny').click();
  await page.locator('.approval').waitFor({ state: 'detached' });
  await page.evaluate(async () => {
    const f = (globalThis as any).friendship;
    const state = (await f.invoke('getState', [])).value;
    for (const a of state.agents) await f.invoke('deleteAgent', [a.id, true]);
    for (const t of state.templates) await f.invoke('deleteTemplate', [t.id]);
  });
  await button('Add standalone agent').click();
  await dialog().waitFor();
  await snap('add-dialog-empty-library');
} finally {
  await app.close().catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}
