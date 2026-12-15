import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { firstTeam } from './first-team';

/** Deleting a project from its doc tab: the dialog lists what goes and what stays, the name must be typed, the repo folder stays. */
export async function projectDeleteTest(page: Page, newLoc: string, button: (n: string | RegExp) => Locator) {
  const dialog = page.getByRole('dialog');
  // A fresh project in a new folder, with one agent (so there is a worktree and an agent branch).
  await button('New project').click();
  await button('Choose location…').click();
  await dialog.getByLabel('Folder name').fill('doomed');
  await button('Create project').click();
  await page.getByRole('heading', { name: 'doomed' }).waitFor();
  const repo = path.join(newLoc, 'doomed');
  await firstTeam(page, button, 'doomed');
  await button('+ Add agent/team').click();
  await page.locator('dialog select').first().selectOption({ label: 'Newcomer' });
  await page.getByRole('dialog').getByRole('button', { name: 'Add agent', exact: true }).click();
  await page.locator('.item b', { hasText: 'Newcomer' }).waitFor();
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  assert.match(git('for-each-ref', '--format=%(refname:short)', 'refs/heads/agents/'), /agents\/doomed\//);

  await page.getByRole('button', { name: /^Project( doc)?$/ }).click();
  const zone = page.getByTestId('danger-zone');
  await zone.getByRole('heading', { name: 'Danger zone' }).waitFor();
  await zone.getByRole('button', { name: 'Delete project' }).click();
  const d = page.getByRole('dialog', { name: 'Delete doomed?' });
  await d.getByText(/the worktrees and agent branches/).waitFor();
  await d.getByText(/agent memory/).waitFor();
  await d.getByText(/not/, { exact: false }).first().waitFor();
  await d.getByText(repo).waitFor();
  const confirm = d.getByRole('button', { name: 'Delete project permanently' });
  assert.equal(await confirm.isDisabled(), true);
  await d.getByLabel(/Type the project name/).fill('Doomed');
  assert.equal(await confirm.isDisabled(), true);
  await d.getByLabel(/Type the project name/).fill('doomed');
  assert.equal(await confirm.isDisabled(), false);
  await confirm.click();

  // Back on the Dashboard, and the project is gone from the sidebar.
  await d.waitFor({ state: 'detached' });
  await page.locator('.side .nav[aria-current=true]', { hasText: 'Dashboard' }).waitFor();
  await page.waitForFunction(() => ![...document.querySelectorAll('.side .nav')].some((n) => n.textContent?.includes('doomed')));
  // The repository folder and its files are still there; the app's agent branches and worktree are gone.
  assert.ok(fs.existsSync(path.join(repo, '.git')));
  assert.ok(git('rev-parse', '--verify', 'main').trim());
  assert.equal(git('for-each-ref', '--format=%(refname:short)', 'refs/heads/agents/').trim(), '');
}
