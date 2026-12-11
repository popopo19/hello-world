/**
 * Captures the screenshots in this folder, light and dark, with the scripted agents of the window tests (no AI model).
 * Run from the repo root after `npm run build`:
 *   npx tsx docs/home-dashboard-preview/capture.ts <app root> <out folder> before|after
 * <app root> holds out/main/e2e.js: this checkout for "after", a build of main for "before".
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electronPath from 'electron';
import { _electron as electron, type Page } from 'playwright-core';

const [root, outArg, mode] = [path.resolve(process.argv[2]!), path.resolve(process.argv[3]!), process.argv[4] as 'before' | 'after'];
for (const s of ['light', 'dark']) fs.mkdirSync(path.join(outArg, s), { recursive: true });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-home-'));
const repo = path.join(dir, 'sample');
fs.mkdirSync(repo);
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...a], { cwd: repo, encoding: 'utf8' });
fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'init');

const app = await electron.launch({
  executablePath: electronPath as unknown as string, args: ['--ozone-platform=headless', path.join(root, 'out/main/e2e.js')],
  env: { ...process.env as Record<string, string>, FRIENDSHIP_DATA_DIR: path.join(dir, 'data'), E2E_REPO: repo, E2E_SOLO: dir },
});
const page: Page = await app.firstWindow();
page.setDefaultTimeout(10_000);
await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(1100, 760); });
let n = 0;
const snap = async (name: string) => {
  n++;
  await page.waitForTimeout(300);
  for (const s of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: s });
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(outArg, s, `${mode}-${String(n).padStart(2, '0')}-${name}.png`) });
  }
};
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const send = async (text: string) => { await page.getByLabel(/^Task for/).fill(text); await button('Send').click(); };
const side = (name: RegExp) => page.locator('.side .nav', { hasText: name });
const home = () => side(mode === 'after' ? /^Dashboard/ : /^Approvals/);

try {
  await page.locator('.side').waitFor();
  await page.waitForTimeout(500);
  await snap('landing-nothing-running');

  await button('+ New project').click();
  await button('Choose folder…').click();
  await page.getByLabel('Default branch').waitFor();
  await button('Create project').click();
  await page.getByRole('heading', { name: 'No agents yet' }).waitFor();
  await button('Add agent').click();
  await page.locator('dialog select').selectOption({ label: 'Implementer' });
  await page.getByRole('dialog').getByRole('button', { name: 'Add agent' }).click();
  await page.getByRole('heading', { name: 'Implementer', level: 2 }).waitFor();

  const solo = async (name: string) => {
    await button('Add standalone agent').click();
    const d = page.getByRole('dialog', { name: 'Add standalone agent' });
    await d.getByLabel('Name').fill(name);
    await d.getByRole('button', { name: 'Add standalone agent' }).click();
    await d.waitFor({ state: 'detached' });
    await page.getByRole('heading', { name, level: 2 }).waitFor();
  };
  await solo('Scout'); await send('wait');
  await solo('Notes'); await send('command');
  await page.locator('.approval').getByText(/Notes is asking/).waitFor();
  await side(/^sample/).click();
  await page.locator('.item', { hasText: 'Implementer' }).click();
  await send('commit');
  await page.getByText('Implementer is asking to commit').waitFor();

  await home().click();
  await page.getByText(/Implementer is asking to commit/).waitFor();
  await snap('approvals-waiting-agents-running');

  // Resolve both, stop the working agent, and show the quiet page with some usage.
  for (const who of ['Implementer is asking to commit', 'Notes is asking to run a command']) {
    await page.locator('.request', { hasText: who }).getByRole('button', { name: 'Allow once' }).click();
    await page.locator('.request', { hasText: who }).waitFor({ state: 'detached' });
  }
  await side(/^Scout/).click();
  await button('Stop').click();
  await page.locator('.status', { hasText: 'Idle' }).first().waitFor();
  await home().click();
  await page.waitForTimeout(1500);
  await snap('all-quiet');
  if (mode === 'after') {
    await side(/^Usage/).click();
    await page.getByRole('heading', { name: 'Usage', level: 1 }).waitFor();
  }
  console.log('captured');
} catch (e) {
  console.error(e);
  await page.screenshot({ path: path.join(outArg, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await app.close().catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}
