/** Drives the real window, off screen. Run with: npm run test:e2e */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electronPath from 'electron';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friendship-e2e-'));
const repo = path.join(dir, 'sample');
const shots = process.env.E2E_SHOTS;
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...a], { cwd: repo, encoding: 'utf8' });
fs.mkdirSync(repo);
fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'init');

let app: ElectronApplication, page: Page;
const problems: string[] = [];
async function launch() {
  app = await electron.launch({
    executablePath: electronPath as unknown as string, args: ['--ozone-platform=headless', path.resolve('out/main/e2e.js')],
    env: { ...process.env as Record<string, string>, FRIENDSHIP_DATA_DIR: path.join(dir, 'data'), E2E_REPO: repo },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
}
const shot = async (name: string) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }); };
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const send = async (text: string) => { await page.getByLabel(/^Task for/).fill(text); await button('Send').click(); };
const step = async (name: string, fn: () => Promise<void>) => { await fn(); console.log(`  ok  ${name}`); };

try {
  await launch();
  await step('the window cannot reach Node, only the typed bridge', async () => {
    assert.deepEqual(await page.evaluate(() => [typeof (globalThis as any).require, typeof (globalThis as any).process, Object.keys((globalThis as any).friendship).sort()]),
      ['undefined', 'undefined', ['invoke', 'onEvent']]);
    const r = await page.evaluate(() => Promise.all([['constructor', []], ['nope', []], ['startRun', [{}, 1]], ['createTemplate', [{ name: 'x' }]]]
      .map(([m, a]) => (globalThis as any).friendship.invoke(m, a))));
    assert.ok(r.every((x: any) => x.ok === false));
  });
  await step('example agents ship with nothing allowed', async () => {
    await button(/Implementer/).waitFor();
    assert.deepEqual(await page.locator('.perm select').evaluateAll((els) => els.map((e) => (e as any).value)), Array(10).fill('ask'));
  });
  await step('editing an agent saves a new version', async () => {
    await page.getByLabel('Read files').selectOption('allow');
    await page.getByLabel('Commands allowed').fill('npm test');
    await button('Save as v2').click();
    await button('Save as v3').waitFor();
    assert.equal(await page.getByLabel('Read files').inputValue(), 'allow');
    await page.getByLabel('Load an earlier version').selectOption('1');
    assert.equal(await page.getByLabel('Read files').inputValue(), 'ask');
    assert.equal(await page.getByLabel('Commands allowed').inputValue(), '');
    await page.getByLabel('Load an earlier version').selectOption('2');
    await shot('library');
  });
  await step('creating an agent', async () => {
    await button('+ New agent').click();
    await page.getByLabel('Name').fill('Helper');
    await button('Create agent').click();
    await button(/^Helper v1/).waitFor();
  });
  await step('creating a project from a folder, and adding an agent', async () => {
    await button('+ New project').click();
    await button('Choose folder…').click();
    await page.getByLabel('Default branch').waitFor();
    await shot('new-project');
    await button('Create project').click();
    await page.getByRole('heading', { name: 'No agents yet' }).waitFor();
    await button('Add agent').click();
    await page.locator('dialog select').selectOption({ label: 'Implementer' });
    await page.getByRole('dialog').getByRole('button', { name: 'Add agent' }).click();
    await page.getByText('agents/sample/implementer').waitFor();
  });
  await step('an ungranted commit asks in the window, then goes through', async () => {
    await send('commit');
    await page.getByText('Implementer is asking to commit').waitFor();
    await page.locator('.status', { hasText: 'Needs you' }).first().waitFor();
    assert.deepEqual(await page.locator('.badge').allInnerTexts(), ['1', '1']); // the inbox, and the project
    await shot('approval');
    await button('Allow once').click();
    await page.getByText('All finished.').waitFor();
    await page.getByText(/^Done in/).waitFor();
    assert.equal(git('log', '-1', '--format=%s', 'agents/sample/implementer').trim(), 'Add hello');
    await shot('activity');
  });
  await step('the changes tab shows the branch', async () => {
    await page.getByRole('tab', { name: 'Changes' }).click();
    await page.getByText('+hello').waitFor();
    await shot('changes');
    await page.getByRole('tab', { name: 'Activity' }).click();
  });
  await step('a follow-up continues the conversation, and can be stopped', async () => {
    await send('wait');
    await page.getByText('Picking up where I left off.').waitFor();
    await button('Stop').click();
    await page.getByText(/^Stopped in/).waitFor();
  });
  await step('starting fresh does not', async () => {
    await page.getByLabel(/Start fresh/).check();
    await send('hi');
    await page.getByText('All finished.').nth(1).waitFor();
    assert.equal(await page.getByText('Picking up where I left off.').count(), 1);
  });
  await step('a failure is shown', async () => {
    await send('fail');
    await page.getByText('The model is unavailable.').waitFor();
  });
  await step('denying with a note reaches the agent', async () => {
    await send('commit');
    await page.getByLabel('Note if you deny').fill('Tests first.');
    await button('Deny').click();
    await page.locator('.tool[data-error]').waitFor();
    await page.locator('.tool[data-error] summary').click();
    await page.getByText(/Denied by the user.*Tests first/).waitFor();
  });
  await step('per-agent permissions save', async () => {
    await page.getByRole('tab', { name: 'Permissions' }).click();
    await page.getByLabel('Commit').selectOption('deny');
    await button('Save permissions').click();
    await page.locator('button:disabled', { hasText: 'Save permissions' }).waitFor();
    await shot('permissions');
  });
  await step('quitting mid-run stops it cleanly, and everything is there next time', async () => {
    await page.getByRole('tab', { name: 'Activity' }).click();
    await send('wait');
    await page.locator('.status', { hasText: 'Working' }).first().waitFor();
    await app.close();
    await launch();
    await page.getByText(/^Stopped in/).nth(1).waitFor();
    await page.locator('.status', { hasText: 'Idle' }).first().waitFor();
  });
  await step('removing an agent warns about uncommitted work, and keeps the branch', async () => {
    const tree = path.join(dir, 'data/worktrees/sample/implementer');
    fs.writeFileSync(path.join(tree, 'unsaved.txt'), 'x');
    await page.getByRole('tab', { name: 'Permissions' }).click();
    assert.equal(await page.getByLabel('Commit').inputValue(), 'deny');
    await button('Remove agent…').click();
    await page.getByText('unsaved.txt').waitFor();
    await button('Discard changes and remove').click();
    await page.getByRole('heading', { name: 'No agents yet' }).waitFor();
    assert.ok(!fs.existsSync(tree));
    assert.match(git('branch', '--list', 'agents/*'), /implementer/);
  });
  const addAgent = async (name: string) => {
    await button(/^(\+ )?Add agent$/).first().click();
    await page.locator('dialog select').selectOption({ label: name });
    await page.getByRole('dialog').getByRole('button', { name: 'Add agent' }).click();
    await page.getByRole('heading', { name, level: 2 }).waitFor();
  };
  await step('calling a busy agent asks in the inbox, and can wait until it is free', async () => {
    await addAgent('Helper');
    await send('wait');
    await page.locator('.item', { hasText: 'Helper' }).getByText('Working').waitFor();
    await addAgent('Implementer');
    await send('ask');
    await page.getByText('Implementer is asking to message other agents').waitFor();
    await button('Always allow').click();
    await button('Approvals 1').click();
    await page.getByText('Implementer wants to interrupt Helper').waitFor();
    await page.getByText('What is the answer?').waitFor();
    await shot('inbox');
    const id = await page.evaluate(async () => (await (globalThis as any).friendship.invoke('getState', [])).value.approvals[0].id);
    const bad = await page.evaluate((id) => (globalThis as any).friendship.invoke('resolveApproval', [id, { approved: true, scope: 'always' }]), id);
    assert.equal(bad.ok, false);
    await button('Wait until free').click();
    await page.getByText('Nothing needs you.').waitFor();
  });
  await step('the timeline shows the call, its reply and the counts', async () => {
    await button('sample').click();
    await button('Calls').click();
    await page.getByText('Implementer asked Helper').waitFor();
    await page.getByText('Queued until free').waitFor();
    await page.locator('.item', { hasText: 'Helper' }).click();
    await button('Stop').click();
    await button('Calls').click();
    await page.getByText(/^Answered in/).waitFor();
    await page.locator('.call summary').click();
    await page.locator('.call .output', { hasText: 'The answer is 42.' }).waitFor();
    assert.deepEqual(await page.locator('tbody tr').evaluateAll((rows) => rows.map((r) => (r as any).cells[1].textContent)), ['1 of 30', '1 of 30', '1']);
    await shot('calls');
  });
  assert.deepEqual(problems, []);
  console.log('All window tests passed.');
} catch (e) {
  await shot('failure');
  console.error(e, problems);
  process.exitCode = 1;
} finally {
  await app!.close().catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}
