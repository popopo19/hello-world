import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';

/**
 * Organization teams in the window: create, nest, move, move an agent (to a team, to floating, back), the reach selector,
 * team doc and budget, the delete-cascade dialog, and the empty state. Folders come from the test picker (FRIENDSHIP_E2E): the next one is named in
 * <data dir>/next-team-folder.txt. Needs the library agent "Newcomer".
 */
export async function orgTeamsTest(page: Page, dir: string, dataDir: string, newLoc: string, button: (n: string | RegExp) => Locator) {
  const dialog = page.getByRole('dialog');
  const pickNext = (folder: string) => fs.writeFileSync(path.join(dataDir, 'next-team-folder.txt'), folder);
  const repoAt = (name: string) => {
    const p = path.join(dir, name);
    fs.mkdirSync(p);
    fs.writeFileSync(path.join(p, 'f.txt'), name + '\n');
    for (const a of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-qm', 'init']]) execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...a], { cwd: p });
    return fs.realpathSync(p);
  };
  const [pA, pB, pC, pD] = ['team-a', 'team-b', 'team-c', 'team-d'].map(repoAt) as [string, string, string, string];
  // Teams are reached from the "Teams" button in the project's agent column (not the sidebar); the Teams view lists the tree.
  const row = (name: string) => page.getByRole('list', { name: 'Teams' }).locator('li', { has: page.locator('b', { hasText: new RegExp(`^${name}$`) }) });
  const showTeams = async () => { await button('Teams').click(); await page.getByRole('heading', { name: 'Teams', level: 2 }).waitFor(); };
  const openTeam = async (name: string) => { await showTeams(); await row(name).getByRole('button').click(); };
  const levelOf = async (name: string) => {
    await showTeams();
    await row(name).waitFor();
    return 1 + Math.round(parseInt(await row(name).evaluate((li) => (li as HTMLElement).style.paddingLeft || '0'), 10) / 18);
  };
  const waitLevel = async (name: string, n: number) => {
    for (let i = 0; i < 50; i++) { if (await levelOf(name) === n) return; await page.waitForTimeout(100); }
    assert.equal(await levelOf(name), n);
  };
  const createTeam = async (trigger: Locator, name: string, folder: string, parent?: string) => {
    await trigger.click();
    await dialog.getByLabel('Team name').fill(name);
    if (parent) await dialog.getByLabel('Parent team').selectOption({ label: parent });
    pickNext(folder);
    await dialog.getByRole('button', { name: 'Choose folder…' }).click();
    await dialog.getByText(folder).waitFor().catch(async (e) => { throw new Error(`${e.message}\nToast: ${await page.locator('.toast').allInnerTexts()}\nDialog: ${await dialog.innerText()}`); });
    return dialog;
  };

  // A fresh project in a new folder, with one agent. It starts with one team named after the project.
  await button('New project').click();
  await button('Choose location…').click();
  await dialog.getByLabel('Folder name').fill('orgs');
  await button('Create project').click();
  await page.getByRole('heading', { name: 'orgs', level: 1 }).waitFor();
  await button('Add agent/s').click();
  await page.locator('dialog select').first().selectOption({ label: 'Newcomer' });
  await dialog.getByRole('button', { name: 'Add agent', exact: true }).click();
  await page.locator('.item b', { hasText: 'Newcomer' }).waitFor();
  // The sidebar has no team tree; the agent column is one flat list and each row names its team.
  assert.equal(await page.locator('.side [role=tree], .side .team-tree').count(), 0);
  await page.locator('.list .item', { hasText: 'Newcomer' }).getByText('orgs').waitFor();

  // Create a top-level team: the folder comes from the picker; a plain (non-git) folder is refused in the dialog.
  assert.equal(await levelOf('orgs'), 1);
  let d = await createTeam(page.locator('.pane').getByRole('button', { name: 'Create team' }), 'Alpha', pA);
  await dialog.getByLabel('Default branch').waitFor();
  await d.getByRole('button', { name: 'Create team' }).click();
  await page.getByRole('heading', { name: 'Alpha', level: 2 }).waitFor();
  await page.locator('.team-page code', { hasText: pA }).waitFor();
  assert.equal(await levelOf('Alpha'), 1);
  await openTeam('Alpha');

  // Nest: Add sub-team starts with Alpha as the parent. The same folder twice is refused with the reason shown.
  await button('Add sub-team').click();
  await dialog.getByLabel('Team name').fill('Beta');
  assert.equal(await dialog.getByLabel('Parent team').evaluate((s: any) => s.selectedOptions[0].textContent.trim()), 'Alpha');
  pickNext(pA);
  await dialog.getByRole('button', { name: 'Choose folder…' }).click();
  await page.locator('.toast').getByText(/already the folder of the team Alpha/).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Create team' }).isDisabled(), true);
  d = dialog;
  pickNext(pB);
  await dialog.getByRole('button', { name: 'Choose folder…' }).click();
  await dialog.getByText(pB).waitFor();
  await d.getByRole('button', { name: 'Create team' }).click();
  await dialog.waitFor({ state: 'detached' });
  await waitLevel('Beta', 2);
  await openTeam('Alpha');

  // Move: Gamma starts top level, then moves under Alpha. It keeps its folder. A team cannot be moved under itself or its sub-teams.
  d = await createTeam(page.locator('.pane').getByRole('button', { name: 'Add sub-team' }), 'Gamma', pC);
  await d.getByLabel('Parent team').selectOption({ label: 'None (top level)' });
  await d.getByRole('button', { name: 'Create team' }).click();
  await page.getByRole('heading', { name: 'Alpha', level: 2 }).waitFor(); // creating a sub-team keeps the page
  await waitLevel('Gamma', 1);
  await openTeam('Gamma');
  await page.getByRole('heading', { name: 'Gamma', level: 2 }).waitFor();
  await button('Move team…').click();
  assert.equal(await dialog.getByLabel('New parent team').locator('option', { hasText: 'Gamma' }).count(), 0);
  await dialog.getByLabel('New parent team').selectOption({ label: 'Alpha' });
  await dialog.getByRole('button', { name: 'Move team' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.locator('.team-page code', { hasText: pC }).waitFor();
  await waitLevel('Gamma', 2);
  await openTeam('Gamma');
  await openTeam('Alpha');
  await button('Move team…').click();
  const options = await dialog.getByLabel('New parent team').locator('option').allInnerTexts();
  assert.ok(!options.some((o) => /Beta|Gamma/.test(o)), `sub-teams cannot be parents: ${options}`);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  // Rename: a name a sibling already has is refused (Gamma and Beta are both under Alpha).
  await openTeam('Gamma');
  await button('Rename team…').click();
  await dialog.getByLabel('Team name').fill('Beta');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await dialog.getByRole('alert').getByText(/A sibling team already has that name/).waitFor();
  await dialog.getByLabel('Team name').fill('Delta');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await dialog.waitFor({ state: 'detached' });
  await waitLevel('Delta', 2);
  await openTeam('Delta');
  await page.getByRole('heading', { name: 'Delta', level: 2 }).waitFor();

  // Team doc: Markdown by default, raw only after Edit, no images or raw HTML.
  await openTeam('Alpha');
  await page.getByText('The team doc is empty.').waitFor();
  assert.equal(await page.getByLabel('Team doc').count(), 0);
  await button('Edit').click();
  await page.getByLabel('Team doc').fill('# Alpha rules\n\nUse **tabs**. <b>raw</b> ![x](https://example.com/x.png)');
  await button('Save doc').click();
  const view = page.locator('.doc-view');
  await view.locator('h3', { hasText: 'Alpha rules' }).waitFor();
  assert.equal(await view.locator('img, b').count(), 0);
  assert.match(await view.innerText(), /<b>raw<\/b>/);
  assert.equal(await page.locator('textarea[aria-label="Team doc"]').count(), 0);

  // Budget: a slice larger than the parent's only warns; usage is shown.
  await page.getByLabel(/Budget for this team/).fill('5');
  await button('Save budget').click();
  await page.getByTestId('team-usage').getByText(/of \$5\.00/).waitFor();
  await openTeam('Delta');
  await page.getByLabel(/Budget for this team/).fill('10');
  await button('Save budget').click();
  await page.getByRole('status').getByText(/more than the \$5/).waitFor();
  await page.getByTestId('team-usage').getByText(/of \$10\.00/).waitFor();

  // Move an agent: into Alpha, to floating (its own folder, from the picker), and back. Reach is chosen in the Identity tab.
  await page.locator('.list .item', { hasText: 'Newcomer' }).click();
  await button('Move agent…').click();
  await dialog.getByLabel('Move to').selectOption({ label: 'Alpha' });
  await dialog.getByRole('button', { name: 'Move agent' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByText(/, team Alpha/).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Floating agents' }).count() + await page.locator('.side-head', { hasText: 'Floating agents' }).count(), 0);
  await button('Move agent…').click();
  await dialog.getByLabel('Move to').selectOption({ label: 'Floating (no team, its own folder)' });
  assert.equal(await dialog.getByRole('button', { name: 'Move agent' }).isDisabled(), true); // needs its own folder first
  pickNext(pD);
  await dialog.getByRole('button', { name: 'Choose folder…' }).click();
  await dialog.getByText(pD).waitFor();
  await dialog.getByRole('button', { name: 'Move agent' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByText(/, floating/).waitFor();
  await page.locator('.list .item', { hasText: 'Newcomer' }).getByText('No team').waitFor();
  // Reach: Team by default; saved on this agent only.
  await page.getByRole('tab', { name: 'Identity' }).click();
  const reach = page.getByLabel('Reach', { exact: true });
  assert.equal(await reach.inputValue(), 'team');
  await page.getByText(/own sub-teams|ask and hand tasks to agents in its own team/).first().waitFor();
  await reach.selectOption({ label: 'Organization' });
  await page.getByText('Can ask and hand tasks to any agent in the project, in any team or floating.').waitFor();
  await button('Save').click();
  await page.getByText(/^Saved on this agent/).first().waitFor();
  assert.equal(await page.getByLabel('Reach', { exact: true }).inputValue(), 'org');
  await page.getByRole('tab', { name: 'Activity' }).click();
  await page.getByRole('tab', { name: 'Identity' }).click();
  assert.equal(await page.getByLabel('Reach', { exact: true }).inputValue(), 'org');
  await page.getByRole('tab', { name: 'Activity' }).click();
  await button('Move agent…').click();
  await dialog.getByLabel('Move to').selectOption({ label: 'Alpha' });
  await dialog.getByRole('button', { name: 'Move agent' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByText(/, team Alpha/).waitFor();

  // The team page fits at 760px.
  await openTeam('Alpha');
  await page.setViewportSize({ width: 760, height: 700 });
  assert.deepEqual(await page.locator('.team-page').evaluate((e) => [...e.querySelectorAll('*')].filter((x) => x.getBoundingClientRect().right > e.getBoundingClientRect().right + 1).map((x) => `${x.tagName}.${x.className}:${x.textContent?.slice(0, 20)}`)), []);
  await page.setViewportSize({ width: 1280, height: 800 });

  // Delete: the dialog lists the team, every sub-team and every agent with run counts, needs the typed name, and offers "Move agents first".
  await button('Delete team…').click();
  const del = page.getByRole('dialog', { name: 'Delete Alpha?' });
  const teamsList = del.getByRole('list', { name: 'Teams to delete' });
  await teamsList.getByText('Alpha', { exact: true }).waitFor();
  await teamsList.getByText('Beta', { exact: true }).waitFor();
  await teamsList.getByText('Delta', { exact: true }).waitFor();
  await del.getByRole('list', { name: 'Agents to delete' }).getByText(/Newcomer.*in Alpha, 0 runs/).waitFor();
  const go = del.getByRole('button', { name: 'Delete team and agents' });
  assert.equal(await go.isDisabled(), true);
  await del.getByLabel(/Type the team name/).fill('alpha');
  assert.equal(await go.isDisabled(), true);
  await del.getByRole('button', { name: 'Move agents first' }).click();
  await del.waitFor({ state: 'detached' });
  await page.getByText('Use Move… next to each agent').waitFor();
  await button('Delete team…').click();
  await del.getByLabel(/Type the team name/).fill('Alpha');
  await go.click();
  await del.waitFor({ state: 'detached' });
  await page.getByRole('heading', { name: 'Teams', level: 2 }).waitFor();
  await row('Alpha').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.list .item', { hasText: 'Newcomer' }).count(), 0);
  assert.ok(fs.existsSync(path.join(pA, 'f.txt')) && fs.existsSync(path.join(pB, 'f.txt'))); // folders on disk are never deleted

  // Empty state: a project with no teams. (Needs the rule that the last team may be deleted; before that, the refusal is shown instead.)
  await openTeam('orgs');
  await button('Delete team…').click();
  await dialog.getByLabel(/Type the team name/).fill('orgs');
  await dialog.getByRole('button', { name: 'Delete team and agents' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByRole('heading', { name: 'No teams yet' }).waitFor();
  await page.locator('.pane').getByRole('button', { name: 'Create team' }).waitFor();
  // With no teams the Add dialog only offers a floating agent with its own folder (none chosen yet, so Add is off).
  await button('+ Add agent/s').click();
  await dialog.getByText(/has no teams yet/).waitFor();
  await dialog.getByRole('button', { name: 'Choose folder…' }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Add agent', exact: true }).isDisabled(), true);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  // A new, empty folder that is not a git repository (newLoc itself holds other projects' folders, which the folder rules refuse).
  const plainFolder = path.join(dir, 'plain-not-git');
  fs.mkdirSync(plainFolder, { recursive: true });
  pickNext(plainFolder);
  await page.locator('.pane').getByRole('button', { name: 'Create team' }).click();
  await dialog.getByLabel('Team name').fill('Again');
  await dialog.getByRole('button', { name: 'Choose folder…' }).click();
  await dialog.getByRole('alert').getByText(/not a git repository/).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Create team' }).isDisabled(), true);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
}
