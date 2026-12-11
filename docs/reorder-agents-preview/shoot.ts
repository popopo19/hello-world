/**
 * Throwaway script that made the screenshots in this folder. Not part of the app.
 * Needs a build first. Run from the repo root: npx tsx docs/reorder-agents-preview/shoot.ts docs/reorder-agents-preview
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';

const out = path.resolve(process.argv[2] ?? 'docs/reorder-agents-preview');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-reorder-'));
const repo = path.join(dir, 'sample');
fs.mkdirSync(repo);
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...a], { cwd: repo, encoding: 'utf8' });
fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'init');

const app = await electron.launch({
  executablePath: electronPath as unknown as string, args: ['--ozone-platform=headless', path.resolve('out/main/e2e.js')],
  env: { ...process.env as Record<string, string>, FRIENDSHIP_DATA_DIR: path.join(dir, 'data'), E2E_REPO: repo },
});
const page = await app.firstWindow();
page.setDefaultTimeout(10_000);
await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(1000, 640); });
await page.setViewportSize({ width: 1000, height: 640 }).catch(() => {});
const invoke = (method: string, args: unknown[]) => page.evaluate(([m, a]) => (globalThis as any).friendship.invoke(m, a), [method, args] as [string, unknown[]]);
const button = (name: string) => page.getByRole('button', { name, exact: true });

const snap = async (name: string) => {
  await page.waitForTimeout(300);
  for (const s of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: s });
    await page.waitForTimeout(80);
    await page.locator('.list').screenshot({ path: path.join(out, `${name}-${s}.png`) });
  }
};

try {
  await button('+ New project').click();
  await button('Choose folder…').click();
  await page.getByLabel('Default branch').waitFor();
  await button('Create project').click();
  await page.getByRole('heading', { name: 'No agents yet' }).waitFor();
  const state = (await invoke('getState', [])).value;
  const project = state.projects[0];
  const names = ['Planner', 'Builder', 'Reviewer', 'Tester'];
  for (const [i, n] of names.entries()) await invoke('addAgent', [project.id, state.templates[i % state.templates.length].id, n]);
  await page.getByTestId('agent-row').nth(3).waitFor();
  await page.locator('.item', { hasText: 'Planner' }).click();
  await snap('1-list-with-handles');

  // Mid-drag: the native drag is held half way by dispatching the events by hand.
  const dt = await page.evaluateHandle(() => new DataTransfer());
  await page.getByRole('button', { name: 'Drag to reorder Tester', exact: true }).dispatchEvent('dragstart', { dataTransfer: dt });
  const target = page.getByTestId('agent-row').nth(1);
  const box = (await target.boundingBox())!;
  await target.dispatchEvent('dragover', { dataTransfer: dt, clientX: box.x + 40, clientY: box.y + 3 });
  await page.locator('.agent-row.drop-before').waitFor();
  await snap('2-mid-drag');
  await target.dispatchEvent('drop', { dataTransfer: dt });
  await page.getByRole('button', { name: 'Drag to reorder Tester', exact: true }).dispatchEvent('dragend', { dataTransfer: dt });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=agent-row] .item b')[1]?.textContent === 'Tester');
  await snap('3-after-drop');
} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
