/**
 * Screenshots of every main screen, in the light and the dark theme, using the scripted agents from the window tests.
 * Needs a build first (`npm run build`). Run: npx tsx scripts/screenshots.ts <output folder>
 * Writes <output folder>/light/NN-name.png and <output folder>/dark/NN-name.png. Uses a temporary data folder.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electronPath from 'electron';
import { _electron as electron, type Page } from 'playwright-core';

const out = path.resolve(process.argv[2] ?? 'screenshots/ui-restyle/run');
const schemes = ['light', 'dark'] as const;
for (const s of schemes) fs.mkdirSync(path.join(out, s), { recursive: true });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-shots-'));
const repo = path.join(dir, 'sample');
fs.mkdirSync(repo);
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...a], { cwd: repo, encoding: 'utf8' });
fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'init');

const app = await electron.launch({
  executablePath: electronPath as unknown as string, args: ['--ozone-platform=headless', path.resolve('out/main/e2e.js')],
  env: { ...process.env as Record<string, string>, FRIENDSHIP_DATA_DIR: path.join(dir, 'data'), E2E_REPO: repo },
});
const page: Page = await app.firstWindow();
page.setDefaultTimeout(10_000);
await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]!; w.setContentSize(1280, 800); });
await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});

let n = 0;
const snap = async (name: string) => {
  n++;
  await page.waitForTimeout(250); // let transitions settle
  for (const s of schemes) {
    await page.emulateMedia({ colorScheme: s });
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(out, s, `${String(n).padStart(2, '0')}-${name}.png`) });
  }
};
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const send = async (text: string) => { await page.getByLabel(/^Task for/).fill(text); await button('Send').click(); };
const side = (name: string) => page.locator('.side .nav', { hasText: name });
const tab = async (name: string) => { await page.getByRole('tab', { name }).click(); };

try {
  await button('Agent library').click();
  await page.locator('.perm select').first().waitFor();
  await snap('library');

  await button('+ New project').click();
  await button('Choose folder…').click();
  await page.getByLabel('Default branch').waitFor();
  await snap('new-project');
  await button('Create project').click();
  await page.getByRole('heading', { name: 'No agents yet' }).waitFor();
  await snap('project-empty');

  const addAgent = async (name: string) => {
    await button(/^(\+ )?Add agent$/).first().click();
    await page.locator('dialog select').selectOption({ label: name });
    await page.getByRole('dialog').getByRole('button', { name: 'Add agent' }).click();
    await page.getByRole('heading', { name, level: 2 }).waitFor();
  };
  await addAgent('Implementer');
  await addAgent('Reviewer');
  await page.locator('.item', { hasText: 'Implementer' }).click();

  await send('commit');
  await page.getByText('Implementer is asking to commit').waitFor();
  await page.locator('.dot[data-state=waiting]').waitFor();
  await snap('agent-approval');
  await side('Dashboard').click();
  await snap('dashboard');
  await side('sample').click();
  await page.locator('.item', { hasText: 'Implementer' }).click();
  await button('Allow once').click();
  await page.getByText(/^Done in/).waitFor();
  await snap('agent-activity');

  await send('markdown');
  await page.locator('.run').last().locator('.md h3', { hasText: 'Plan' }).waitFor();
  await page.locator('.run').last().getByText(/^Done in/).waitFor();
  await snap('agent-markdown');

  await tab('Changes'); await page.getByText('+hello').waitFor(); await snap('agent-changes');
  await tab('Graph');
  await page.locator('.gbox.group').first().waitFor();
  await page.locator('.gbox.group').first().getByRole('button', { name: /Show actions/ }).click();
  await page.locator('.gbox.event, .gbox.reads').first().waitFor();
  await snap('agent-graph');
  await page.locator('.gbox.group').first().getByRole('button', { name: 'Restore to here' }).click();
  await page.getByRole('dialog', { name: 'Restore to here' }).getByText('What stays:', { exact: true }).waitFor();
  await snap('restore-dialog');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await tab('Permissions'); await snap('agent-permissions');
  await tab('Memory'); await page.locator('.entry').first().waitFor(); await snap('agent-memory');
  await tab('Activity');

  await side('sample').click();
  await button('Activity graph').click();
  await page.locator('.gbox.user').waitFor();
  await snap('project-graph');
  await button('Calls').click(); await snap('calls');
  await button('Message board').click();
  await page.getByLabel('New post').fill('Release on Friday.');
  await button('Post').click();
  await page.locator('.entry', { hasText: 'Release on Friday.' }).waitFor();
  await snap('board');
  await button('Project doc').click();
  await page.getByLabel('Project doc', { exact: true }).fill('# sample\n\nA small project.\n');
  await button('Save doc').click();
  await page.locator('.doc details').waitFor();
  await snap('project-doc');

  await side('Usage').click(); await page.getByRole('cell', { name: 'sonnet-e2e' }).waitFor(); await snap('usage');
  await side('Settings').click(); await page.getByLabel('OpenAI API key').waitFor(); await snap('settings');
  await side('Agent library').click(); await snap('library-agent');
  await button('+ New team').click(); await snap('team');

  await side('sample').click();
  const sw = page.getByRole('switch', { name: 'YOLO mode' });
  await snap('yolo-switch-off');
  await sw.focus(); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab'); // keyboard focus, so the ring shows
  await snap('yolo-switch-focus');
  await sw.click();
  await snap('yolo-confirm');
  await page.getByRole('dialog').getByRole('button', { name: 'Turn on YOLO' }).click();
  await page.getByRole('alert').filter({ hasText: 'YOLO MODE' }).waitFor();
  await snap('yolo-dashboard');
  await page.locator('.item', { hasText: 'Implementer' }).click();
  await snap('yolo-agent');
  await side('Settings').click(); await snap('yolo-settings');
  await side('sample').click();
  await button(/^(\+ )?Add agent$/).first().click();
  await page.getByRole('dialog').waitFor();
  await snap('yolo-dialog-open');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();

  // A second project in YOLO mode, in a narrow window so the bar wraps: the bar must stay solid above an open dialog.
  await button('+ New project').click();
  await button('Choose folder…').click();
  await page.getByLabel('Default branch').waitFor();
  await button('Create project').click();
  await page.getByRole('heading', { name: 'No agents yet' }).waitFor();
  await page.getByRole('switch', { name: 'YOLO mode' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Turn on YOLO' }).click();
  await page.locator('.yolo-row').nth(1).waitFor();
  await snap('yolo-two-projects');
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]!; w.setMinimumSize(100, 100); w.setContentSize(420, 800); });
  await page.setViewportSize({ width: 420, height: 800 }).catch(() => {});
  await page.waitForTimeout(300);
  await button(/^(\+ )?Add agent$/).first().click();
  await page.getByRole('dialog').waitFor();
  await snap('yolo-two-projects-narrow-dialog');
  console.log(`${n} screens x 2 themes -> ${out}`);
} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
