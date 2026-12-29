/** Drives the real window, off screen. Run with: npm run test:e2e */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import electronPath from 'electron';
import { _electron as electron, type ElectronApplication, type Locator, type Page } from 'playwright-core';
import { templateDeleteTest } from './template-delete';
import { teamDuplicateTest } from './team-duplicate';
import { transferTest } from './transfer';
import { firstTeam } from './first-team';
import { projectDeleteTest } from './project-delete';
import { orgTeamsTest } from './org-teams';
import { terminalTest } from './terminal';
import { viewMemoryTest } from './view-memory';
import { fileLinksTest } from './file-links';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-world-e2e-'));
const repo = path.join(dir, 'sample');
const shots = process.env.E2E_SHOTS;
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', ...a], { cwd: repo, encoding: 'utf8' });
fs.mkdirSync(repo);
const solo = path.join(dir, 'notes');
fs.mkdirSync(solo);
// What the read-only grants point at.
const readDir = path.join(dir, 'reference');
fs.mkdirSync(path.join(readDir, '.git'), { recursive: true });
fs.writeFileSync(path.join(readDir, 'guide.md'), 'guide\n');
const readFile = path.join(dir, 'spec.txt');
fs.writeFileSync(readFile, 'spec\n');
fs.writeFileSync(path.join(solo, 'n.txt'), 'n\n');
fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'init');

// New project: a place to create folders in, and a plain folder (not git) with an ignored file, a secret and a link.
const newLoc = path.join(dir, 'new-projects');
fs.mkdirSync(newLoc);
const plainDir = path.join(dir, 'plain-stuff');
fs.mkdirSync(path.join(plainDir, 'src'), { recursive: true });
fs.writeFileSync(path.join(plainDir, 'readme.txt'), 'hello\n');
fs.writeFileSync(path.join(plainDir, 'src', 'main.txt'), 'main\n');
fs.writeFileSync(path.join(plainDir, '.env'), 'KEY=secret\n');
fs.writeFileSync(path.join(plainDir, '.gitignore'), 'ignored.log\n');
fs.writeFileSync(path.join(plainDir, 'ignored.log'), 'noise\n');

// Sources for the Files tab: the fake picker returns these. One is a link and one looks like a secret, so both are refused.
const filesDir = path.join(dir, 'files-src');
fs.mkdirSync(filesDir);
const longName = 'L'.repeat(90) + '.txt';
fs.writeFileSync(path.join(filesDir, 'good.txt'), 'plain <b>text</b>\n');
fs.writeFileSync(path.join(filesDir, 'notes.md'), '# Heading\n\nSome **bold** <b>raw</b> ![x](http://example.invalid/x.png)\n\n[other](project-file:bin.dat)\n');
fs.writeFileSync(path.join(filesDir, longName), 'long\n');
fs.writeFileSync(path.join(filesDir, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
fs.writeFileSync(path.join(filesDir, '.env'), 'KEY=secret\n');
fs.symlinkSync(path.join(filesDir, 'good.txt'), path.join(filesDir, 'link.txt'));
fs.writeFileSync(path.join(filesDir, 'page.html'), '<p>page</p>\n');
const filesPicked = ['good.txt', 'notes.md', longName, 'bin.dat', 'page.html', '.env', 'link.txt'].map((n) => path.join(filesDir, n));

let app: ElectronApplication, page: Page;
const problems: string[] = [];
async function launch() {
  app = await electron.launch({
    executablePath: electronPath as unknown as string, args: ['--ozone-platform=headless', path.resolve('out/main/e2e.js')],
    env: { ...process.env as Record<string, string>, HELLO_WORLD_DATA_DIR: path.join(dir, 'data'), HELLO_WORLD_FAKE_OLLAMA: '1', HELLO_WORLD_E2E: '1', HELLO_WORLD_FAKE_PROJECT_FILES: JSON.stringify(filesPicked), E2E_REPO: repo, E2E_NEWLOC: newLoc, E2E_SOLO: solo, E2E_READ: readDir, E2E_READ_FILE: readFile },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
}
const shot = async (name: string) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }); };
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const send = async (text: string) => { await page.getByLabel(/^Task for/).fill(text); await button('Send').click(); };
/** Saves the Identity tab's form and waits for the confirmation. */
const saveIdentity = async () => { await button('Save').click(); await page.getByText(/^Saved on this agent/).first().waitFor(); };
const step = async (name: string, fn: () => Promise<void>) => { await fn(); console.log(`  ok  ${name}`); };

try {
  await launch();
  await step('the window cannot reach Node, only the typed bridge', async () => {
    assert.deepEqual(await page.evaluate(() => [typeof (globalThis as any).require, typeof (globalThis as any).process, Object.keys((globalThis as any).helloWorld).sort()]),
      ['undefined', 'undefined', ['invoke', 'onEvent', 'pathForFile']]);
    const r = await page.evaluate(() => Promise.all([['constructor', []], ['nope', []], ['startRun', [{}, 1]], ['createTemplate', [{ name: 'x' }]]]
      .map(([m, a]) => (globalThis as any).helloWorld.invoke(m, a))));
    assert.ok(r.every((x: any) => x.ok === false));
  });
  await step('the app opens on the dashboard: nothing waiting, nothing running, nothing used, and no Approvals page', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
    assert.equal(await side('Dashboard').getAttribute('aria-current'), 'true');
    assert.equal(await side('Approvals').count(), 0);
    await page.getByText('Nothing waiting for you').waitFor();
    await page.getByText('No project has an agent working right now.').waitFor();
    await page.getByText('No agents are up.').waitFor();
    await page.getByText('Nothing used yet.').waitFor();
    // No projects: the Tasks card says so and adding is off.
    await page.getByText('You have no projects yet. Create a project to add tasks.').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Add task' }).isDisabled(), true);
    assert.equal(await side('Dashboard').locator('.badge').count(), 0);
    await shot('dashboard-empty');
  });
  await step('example agents ship with nothing allowed', async () => {
    await button('Agent library').click();
    await button(/^Implementer/).waitFor();
    await page.locator('.perm select').first().waitFor();
    // The last one, approving others' requests, has no "Ask me": it starts at Never.
    assert.deepEqual(await page.locator('.perm select').evaluateAll((els) => els.map((e) => (e as any).value)), [...Array(22).fill('ask'), 'deny']);
    await page.locator('.perm', { hasText: 'Edit tasks' }).waitFor(); // its own permission, apart from Read tasks
    await page.locator('.perm', { hasText: 'Read tasks' }).waitFor();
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
    await button('New project').click();
    await page.getByRole('dialog').getByRole('tab', { name: 'Existing folder' }).click();
    await button('Choose folder…').click();
    await page.getByLabel('Default branch').waitFor();
    await shot('new-project');
    await button('Create project').click();
    await page.getByRole('heading', { name: 'No agents yet' }).waitFor();
    await page.getByText(/this project has none yet/).waitFor();
    await firstTeam(page, button, 'sample');
    await button('+ Add agent/team').click();
    await page.locator('dialog select').first().selectOption({ label: 'Implementer' });
    await page.getByRole('dialog').getByRole('button', { name: 'Add agent' }).click();
    await page.getByText('agents/sample/implementer').waitFor();
  });
  await step('an ungranted commit asks in the window, then goes through', async () => {
    await send('commit');
    await page.getByText('Implementer is asking to commit').waitFor();
    await page.locator('.status', { hasText: /approval/i }).first().waitFor(); // a header says "Waiting for your approval: …", a list "Approval: …"
    await page.locator('.dot[data-state=waiting]').waitFor();
    assert.deepEqual(await page.locator('.badge').allInnerTexts(), ['1', '1']); // the Dashboard, and the project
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
  await step('the terminal panel runs the user\'s shell in the project folder', () => terminalTest(app, page, repo, shot));
  await step('a project looks as it was left after visiting other pages', () => viewMemoryTest(page));
  await step('a follow-up continues the conversation, and can be stopped', async () => {
    await page.locator('.dot[data-state=idle]').waitFor();
    await send('wait');
    await page.getByText('Picking up where I left off.').waitFor();
    await page.locator('.dot[data-state=working]').waitFor();
    await shot('dot');
    await button('Stop').click();
    await page.getByText(/^Stopped in/).waitFor();
    await page.locator('.dot[data-state=idle]').waitFor();
  });
  await step('agents write in Markdown, safely', async () => {
    await send('markdown');
    const md = page.locator('.run').last().locator('.md');
    await md.locator('h3', { hasText: 'Plan' }).waitFor();
    assert.equal(await md.locator('td').count(), 2);
    assert.equal(await md.locator('pre code.language-ts').innerText(), 'const a = 1;\n');
    assert.equal(await md.locator('input[type=checkbox]:checked').count(), 1);
    assert.equal(await md.locator('img, script, b').count(), 0);
    assert.match((await md.allInnerTexts()).join(), /<b>raw<\/b>/);
    assert.deepEqual(await md.locator('a').evaluateAll((els) => els.map((e) => (e as any).getAttribute('href'))), ['https://example.com/', 'https://example.com/x.png']);
    await page.getByText('4 steps, last: Read').click();
    await page.locator('details.tools .tool').nth(3).waitFor();
    await page.locator('.run').last().getByText(/^Done in/).waitFor();
    if (shots) await md.last().evaluate((e: any) => e.scrollIntoView());
    await shot('markdown');
  });
  await step('starting fresh does not', async () => {
    await page.getByLabel(/Start fresh/).check();
    await send('hi');
    await page.getByText('All finished.').nth(2).waitFor();
    assert.equal(await page.getByText('Picking up where I left off.').count(), 2);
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
  await step('per-agent permissions are saved in the Identity tab (there is no Permissions tab)', async () => {
    assert.equal(await page.getByRole('tab', { name: 'Permissions' }).count(), 0);
    await page.getByRole('tab', { name: 'Identity' }).click();
    await page.getByLabel('Commit').selectOption('deny');
    await saveIdentity();
    await shot('permissions');
  });
  await step('quitting mid-run stops it cleanly, and everything is there next time', async () => {
    await page.getByRole('tab', { name: 'Activity' }).click();
    await send('wait');
    await page.locator('.status', { hasText: 'Working' }).first().waitFor();
    await app.close();
    await launch();
    await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor(); // the app opens on the dashboard, not on a project
    await page.locator('.side .nav', { hasText: 'sample' }).click();
    await page.getByText(/^Stopped in/).nth(1).waitFor();
    await page.locator('.status', { hasText: 'Idle' }).first().waitFor();
  });
  await step('removing an agent warns about uncommitted work, and keeps the branch', async () => {
    const tree = path.join(dir, 'data/worktrees/sample/implementer');
    fs.writeFileSync(path.join(tree, 'unsaved.txt'), 'x');
    await page.getByRole('tab', { name: 'Identity' }).click();
    assert.equal(await page.getByLabel('Commit').inputValue(), 'deny');
    await button('Remove agent…').click();
    await page.getByText('unsaved.txt').waitFor();
    await button('Discard changes and remove').click();
    await page.getByRole('heading', { name: 'No agents yet' }).waitFor();
    assert.ok(!fs.existsSync(tree));
    assert.match(git('branch', '--list', 'agents/*'), /implementer/);
  });
  const addAgent = async (name: string) => {
    await button(/^(\+ )?Add agent\/team$/).first().click();
    await page.locator('dialog select').first().selectOption({ label: name });
    await page.getByRole('dialog').getByRole('button', { name: 'Add agent' }).click();
    await page.getByRole('heading', { name, level: 2 }).waitFor();
  };
  await step('an agent can be deleted from its row menu: right-click, ContextMenu key or Shift+F10; no ⋯ button; Escape closes; the dialog names the agent', async () => {
    await addAgent('Helper');
    const tree = path.join(dir, 'data/worktrees/sample/helper');
    assert.equal(await page.getByLabel('Actions for Helper').count(), 0);
    assert.equal(await page.getByText('Right-click an agent').count(), 0);
    const row = page.locator('.agent-row .item', { hasText: 'Helper' });
    await row.focus();
    await page.keyboard.press('ContextMenu');
    await page.getByRole('menuitem', { name: 'Delete' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('menuitem', { name: 'Delete' }).waitFor({ state: 'detached' });
    assert.ok(await row.evaluate((el) => el === document.activeElement));
    await page.keyboard.press('Shift+F10');
    const pop = page.locator('.menu-pop');
    await pop.waitFor();
    const rb = (await page.locator('.agent-row', { hasText: 'Helper' }).boundingBox())!, pb = (await pop.boundingBox())!;
    assert.ok(pb.x >= rb.x && pb.x + pb.width <= rb.x + rb.width + 1, 'menu stays within the row width');
    await page.keyboard.press('Escape');
    await page.locator('.agent-row .item', { hasText: 'Helper' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { name: 'Remove Helper?' }).waitFor();
    await dialog.getByText(/working copy/).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.ok(fs.existsSync(tree));
    await row.focus();
    await page.keyboard.press('ContextMenu');
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await dialog.getByRole('button', { name: 'Remove agent' }).click();
    await page.getByRole('heading', { name: 'No agents yet' }).waitFor();
    assert.ok(!fs.existsSync(tree));
    assert.match(git('branch', '--list', 'agents/*'), /helper/);
  });
  await step('calling a busy agent asks in the inbox, and can wait until it is free', async () => {
    await addAgent('Helper');
    await send('wait');
    await page.locator('.item', { hasText: 'Helper' }).getByText('Working').waitFor();
    await addAgent('Implementer');
    await send('ask');
    await page.getByText('Implementer is asking to message other agents').waitFor();
    await button('Always allow').click();
    await button('Dashboard 1').click();
    await page.getByText('Implementer wants to interrupt Helper').waitFor();
    await page.getByText('What is the answer?').waitFor();
    await shot('inbox');
    const id = await page.evaluate(async () => (await (globalThis as any).helloWorld.invoke('getState', [])).value.approvals[0].id);
    const bad = await page.evaluate((id) => (globalThis as any).helloWorld.invoke('resolveApproval', [id, { approved: true, scope: 'always' }]), id);
    assert.equal(bad.ok, false);
    await button('Wait until free').click();
    await page.getByText('Nothing waiting for you').waitFor();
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
  await step('agent chat and project calls fill the window width (1600px and 760px)', chatCallsWidthTest);
  await step('Identity tab: view, edit on this agent only, origin notes, reset to template, template deleted, 760px', identityTest);
  await step('memory can be read, edited and deleted', async () => {
    await page.locator('.item', { hasText: 'Implementer' }).click();
    await page.getByRole('tab', { name: 'Memory' }).click();
    await page.locator('.entry').first().waitFor();
    const before = await page.locator('.entry').count();
    await button('Edit').first().click();
    await page.getByLabel('Memory', { exact: true }).fill('Remember the milk.');
    await button('Save').click();
    await page.locator('.entry .md', { hasText: 'Remember the milk.' }).waitFor();
    await shot('memory');
    await button('Delete').first().click();
    await page.getByText('Remember the milk.').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.entry').count(), before - 1);
  });
  await step('work can be committed and merged', async () => {
    fs.writeFileSync(path.join(dir, 'data/worktrees/sample/implementer-2/mine.txt'), 'by hand\n');
    await page.getByRole('tab', { name: 'Changes' }).click();
    await page.getByLabel('Commit message').fill('By hand');
    await button('Commit changes').click();
    await page.getByText(/^Committed as/).waitFor();
    await page.getByText('+by hand').waitFor();
    await shot('git');
    await button('Merge into main').click();
    await page.getByText(/^Merged into main as/).waitFor();
    assert.equal(fs.readFileSync(path.join(repo, 'mine.txt'), 'utf8'), 'by hand\n');
    await button('Update from main').click();
    await page.getByText('Up to date with main.').waitFor();
  });
  await step('the project doc saves, warns about a conflict, and can be committed', async () => {
    await button('Project').click();
    const box = page.getByLabel('Project doc', { exact: true });
    // Reading comes first: rendered Markdown, no text box until Edit is clicked.
    assert.equal(await page.locator('textarea[aria-label="Project doc"]').count(), 0);
    await button('Edit').click();
    await box.fill('# sample\n\n**Bold** <b>raw</b> ![pic](http://example.invalid/x.png)\n\nFirst version.\n');
    await button('Save doc').click();
    await page.locator('.doc details', { hasText: 'First version.' }).waitFor();
    assert.equal(await page.locator('textarea[aria-label="Project doc"]').count(), 0);
    await page.locator('.doc-view strong', { hasText: 'Bold' }).waitFor();
    assert.equal(await page.locator('.doc-view b, .doc-view img').count(), 0);
    await button('Edit').click();
    await box.fill('# sample\n\nMine.\n');
    await button('Cancel').click();
    await page.locator('.doc-view', { hasText: 'First version.' }).waitFor();
    await button('Edit').click();
    await box.fill('# sample\n\nMine.\n');
    await page.evaluate(async () => {
      const bridge = (globalThis as any).helloWorld;
      const id = (await bridge.invoke('getState', [])).value.projects[0].id;
      const { content } = (await bridge.invoke('getDoc', [id])).value;
      await bridge.invoke('saveDoc', [id, content, content + '\nTheirs.\n', 'elsewhere']);
      const stale = await bridge.invoke('saveDoc', [id, content, 'lost', 'too late']);
      if (stale.ok) throw new Error('A stale save was accepted.');
    });
    await page.getByText(/changed the doc while you were editing/).waitFor();
    assert.ok(await button('Save doc').isDisabled());
    await button('Load latest').click();
    assert.match(await box.inputValue(), /Theirs/);
    await shot('doc');
    await button('Cancel').click();
    await page.locator('.doc-view', { hasText: 'Theirs.' }).waitFor();
    await button('Commit to main as .hello/PROJECT.md').click();
    await page.getByRole('dialog', { name: 'Commit the project doc?' }).getByText(/may contain text written by agents/).waitFor();
    await page.getByRole('dialog', { name: 'Commit the project doc?' }).getByRole('button', { name: 'Commit', exact: true }).click();
    await page.getByText(/Committed as/).waitFor();
    assert.match(fs.readFileSync(path.join(repo, '.hello/PROJECT.md'), 'utf8'), /Theirs/);
    assert.equal(git('status', '--porcelain').trim(), '');
  });
  await step('a slow task notifies, and you can keep waiting', async () => {
    await page.locator('.item', { hasText: 'Implementer' }).click();
    await page.getByLabel('Expected minutes').fill('0.01');
    await send('wait');
    await button('Keep waiting').waitFor();
    assert.match(fs.readFileSync(path.join(dir, 'data/notified.txt'), 'utf8'), /Implementer is taking longer/);
    await button(/^Dashboard/).click();
    await button('Keep waiting').waitFor();
    await shot('overdue');
    await button('Open Implementer').click();
    await page.getByRole('heading', { name: 'Implementer', level: 2 }).waitFor();
    await button('Stop task').click();
    await button('Keep waiting').waitFor({ state: 'detached' });
  });
  await step('usage is totalled, and a budget pauses work', async () => {
    await button('Usage').click();
    await page.getByRole('cell', { name: 'sonnet-e2e' }).waitFor();
    await page.getByLabel('Budget for sample').fill('0.1');
    await button('Save').click();
    await page.locator('.budget button:disabled').waitFor();
    await shot('usage');
    // The dashboard warns about the budget.
    await page.locator('.side .nav', { hasText: 'Dashboard' }).click();
    await page.getByRole('status').filter({ hasText: /sample has reached its budget: .* of \$0\.10\./ }).waitFor();
    await button('Usage').click();
    await button(/^sample/).click();
    await page.locator('.item', { hasText: 'Implementer' }).click();
    await send('hi');
    await page.getByText(/The project sample has used/).waitFor();
    await shot('budget');
    await button('Continue without a limit').click();
    await page.getByText(/^Done in/).last().waitFor();
    await page.locator('.item', { hasText: 'Implementer' }).getByText('Idle').waitFor();
    // Take the budget off again, or every later run in this project waits for approval.
    await button('Usage').click();
    await page.getByLabel('Budget for sample').fill('');
    await button('Save').click();
    await page.locator('.budget button:disabled').waitFor();
    await button(/^sample/).click();
    await page.locator('.item', { hasText: 'Implementer' }).click();
  });
  await step('settings save: a key is kept secret, and a server can be added', async () => {
    await button('Settings').click();
    await page.getByLabel('OpenAI API key').fill('sk-secret');
    await page.locator('.key', { hasText: 'OpenAI' }).getByRole('button', { name: 'Save' }).click();
    await page.locator('input[aria-label="OpenAI API key"][placeholder="Saved"]').waitFor();
    const view = await page.evaluate(() => (globalThis as any).helloWorld.invoke('getSettings', []));
    assert.deepEqual(view.value.keys, ['openai']);
    assert.ok(!JSON.stringify(view).includes('sk-secret'));
    await button('Add server').click();
    await page.getByLabel('Server id').last().fill('lmstudio');
    await page.getByLabel('Server title').last().fill('LM Studio');
    await page.getByLabel('Server address').last().fill('http://localhost:1234/v1');
    await page.getByLabel('Messages per agent').fill('12');
    await button('Save settings').click();
    await page.getByLabel('LM Studio API key').waitFor();
    assert.equal(await page.getByLabel('Messages per agent').inputValue(), '12');
    await shot('settings');
  });
  await step('the library warns about what a runtime cannot do', async () => {
    await button('Agent library').click();
    await button(/^Helper/).click();
    await page.getByLabel('Remember').selectOption('allow');
    await page.getByLabel('Runtime').selectOption({ label: 'Limited' });
    await page.getByText(/only runs if you allow: write files/).waitFor();
    await page.getByText(/does nothing: remember/).waitFor();
    assert.deepEqual(await page.getByLabel('Provider').locator('option').allInnerTexts(), ['Anthropic']);
    await shot('warnings');
  });
  await step('an agent can be deleted from the library, even when a project uses it (agents are copies)', async () => {
    await button('Delete agent…').click();
    await page.getByText('independent copies', { exact: false }).waitFor();
    assert.equal(await page.getByText('Helper in sample').count(), 0);
    await button('Cancel').click();
    await button(/^Reviewer/).click();
    await button('Delete agent…').click();
    await shot('delete');
    await button('Cancel').click();
    await button(/^Reviewer/).waitFor();
    await button('Delete agent…').click();
    await button('Delete agent').click();
    await button(/^Reviewer/).waitFor({ state: 'detached' });
    await page.getByRole('heading', { name: 'Helper', level: 2 }).waitFor();
  });
  await step('an agent can be duplicated in the library', async () => {
    await button('Duplicate Helper').click();
    await page.getByRole('heading', { name: 'Helper copy', level: 2 }).waitFor();
    await button(/^Helper copy/).waitFor();
    await button(/^Helper v/).waitFor();
    // Tidy up: the copy is not used by any project.
    await button('Delete agent…').click();
    await button('Delete agent').click();
    await button(/^Helper copy/).waitFor({ state: 'detached' });
    await page.getByRole('heading', { name: 'Helper', level: 2 }).waitFor();
  });
  await step('permissions can be searched; hidden ones keep their values and are saved', async () => {
    const search = page.getByLabel('Search permissions');
    const rows = page.locator('.perms .perm');
    const total = await rows.count();
    const todos = page.getByLabel('Read tasks');
    const todosBefore = await todos.inputValue();
    await search.fill('REMEMBER');
    await page.locator('.perms .perm', { hasText: 'Remember' }).first().waitFor();
    const n = await rows.count();
    assert.ok(n >= 1 && n < total, `search should narrow the list (${n} of ${total})`);
    for (const t of await rows.allInnerTexts()) assert.ok(/remember/i.test(t), `unexpected row: ${t}`);
    await page.getByLabel('Remember').selectOption('deny');
    // Description text matches too.
    await search.fill("this project's task");
    await page.getByLabel('Read tasks').waitFor();
    await search.fill('zzzz-nothing');
    await page.getByText('No matching permissions').waitFor();
    assert.equal(await rows.count(), 0);
    await search.press('Escape');
    assert.equal(await search.inputValue(), '');
    await page.getByText('No matching permissions').waitFor({ state: 'detached' });
    assert.equal(await rows.count(), total);
    await search.fill('remember');
    await button('Clear permission search').click();
    assert.equal(await rows.count(), total);
    // Save while a filter hides most rows: everything is still saved.
    await search.fill('remember');
    await button(/^Save as v/).click();
    await page.getByRole('heading', { name: 'Helper', level: 2 }).waitFor();
    assert.equal(await page.getByLabel('Remember').inputValue(), 'deny');
    assert.equal(await page.getByLabel('Read tasks').inputValue(), todosBefore);
    assert.equal(await page.getByLabel('Search permissions').inputValue(), '');
  });
  await step('duplicate warns before dropping unsaved edits; copying over team members asks first', async () => {
    const desc = page.getByLabel('Description');
    const old = await desc.inputValue();
    await desc.fill(old + ' edited');
    await button('Duplicate Helper').click();
    await page.getByRole('dialog').getByText('Your unsaved changes will be lost.').waitFor();
    await button('Cancel').click();
    if ((await desc.inputValue()) !== old + ' edited') throw new Error('Cancel lost the edit');
    await desc.fill(old);
    await button('+ New starter pack').click();
    await page.getByLabel('Copy the agents from a project').selectOption({ label: 'sample' });
    await button('Add an agent').click();
    await page.getByLabel('Copy the agents from a project').selectOption({ label: 'sample' });
    await page.getByRole('dialog').getByText(/Nothing is saved until you save the starter pack/).waitFor();
    await button('Cancel').click();
    await page.getByLabel('Copy the agents from a project').selectOption({ label: 'sample' });
    await button('Replace agents').click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await button(/^Helper v/).click(); // leave the unsaved team behind
    await page.getByRole('heading', { name: 'Helper', level: 2 }).waitFor();
  });
  await step('a team is made from a project, then added to a new one all at once', async () => {
    await button('+ New starter pack').click();
    await page.getByLabel('Copy the agents from a project').selectOption({ label: 'sample' });
    await page.getByLabel('Template to add').selectOption({ label: 'Lead' });
    await button('Add an agent').click();
    await page.getByLabel('Starter pack title').fill('Crew');
    await shot('team');
    await button('Create starter pack').click();
    await button('Delete starter pack…').waitFor();
    await button('New project').click();
    await page.getByRole('dialog').getByRole('tab', { name: 'Existing folder' }).click();
    await button('Choose folder…').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill('second');
    assert.equal(await dialog.getByLabel('Team name').count(), 0); // only asked for with a starter pack
    await dialog.getByLabel('Starter pack').selectOption({ label: 'Crew' });
    assert.equal(await dialog.getByLabel('Team name').inputValue(), 'Crew');
    await button('Create project').click();
    await page.getByRole('heading', { name: 'second' }).waitFor();
    await page.locator('[data-testid=agent-row] .item').nth(2).waitFor();
    assert.deepEqual(await page.locator('[data-testid=agent-row] .item b').allInnerTexts(), ['Helper', 'Implementer', 'Lead']);
  });
  await step('a team is added to a project that already has some of its agents', async () => {
    await page.locator('.side .nav', { hasText: 'sample' }).click();
    await button('+ Add agent/team').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('tab', { name: 'Starter pack' }).click();
    await dialog.getByText('Adds Lead. Already in this team: Helper, Implementer.').waitFor();
    await shot('add-team');
    await dialog.getByRole('button', { name: 'Add starter pack' }).click();
    await page.getByRole('heading', { name: 'Lead', level: 2 }).waitFor();
    await button('+ Add agent/team').click();
    await dialog.getByRole('tab', { name: 'Starter pack' }).click();
    await dialog.getByText('Every agent in this starter pack is already').waitFor();
    assert.ok(await dialog.getByRole('button', { name: 'Add starter pack' }).isDisabled());
    await button('Cancel').click();
    await page.locator('.side .nav', { hasText: 'second' }).click();
  });
  await step('a team can hold a brand-new agent that is not in the library', async () => {
    await button('Agent library').click();
    await button('+ New starter pack').click();
    await button('Create a new agent').click();
    const save = () => page.getByRole('button', { name: 'Create starter pack', exact: true });
    await page.getByLabel('Starter pack title').fill('Fresh crew');
    assert.ok(await save().isDisabled(), 'an unnamed member blocks saving');
    await page.getByRole('group', { name: 'Member', exact: true }).getByLabel('Name', { exact: true }).fill('Newbie');
    await page.getByRole('group', { name: 'Member Newbie', exact: true }).getByRole('textbox', { name: /^Instructions/ }).fill('hello');
    await save().click();
    await button('Delete starter pack…').waitFor();
    await page.getByRole('group', { name: 'Member Newbie', exact: true }).waitFor();
    assert.equal(await page.getByLabel('Template to add').locator('option', { hasText: 'Newbie' }).count(), 0, 'not added to the library');
    await button('Delete starter pack…').click();
    await button('Delete starter pack').click();
  });
  await step('a team can be duplicated: copy named "<name> copy", unsaved edits asked about first, taken name refused', () => teamDuplicateTest(page));
  await step('team members are independent copies: editing one never changes the library, and deleting the template keeps the team', async () => {
    await button('Agent library').click();
    await button('+ New agent').click();
    await page.getByLabel('Name', { exact: true }).fill('Scratch');
    await page.getByRole('textbox', { name: /^Instructions/ }).fill('scratch prompt');
    await button('Create agent').click();
    await page.getByRole('heading', { name: 'Scratch', level: 2 }).waitFor();
    await button('+ New starter pack').click();
    await page.getByLabel('Template to add').selectOption({ label: 'Scratch' });
    await button('Add an agent').click();
    await button('Add an agent').click(); // the same template twice; the name stays unique
    const member = (n: string) => page.getByRole('group', { name: `Member ${n}`, exact: true });
    await member('Scratch').waitFor();
    await member('Scratch 2').waitFor();
    // The copy starts as the template says, and is edited on its own.
    await member('Scratch 2').getByRole('textbox', { name: /^Instructions/ }).waitFor();
    assert.equal(await member('Scratch 2').getByRole('textbox', { name: /^Instructions/ }).inputValue(), 'scratch prompt');
    await member('Scratch 2').getByRole('textbox', { name: /^Instructions/ }).fill('second prompt');
    await member('Scratch 2').getByLabel('Description').fill('the second one');
    await member('Scratch 2').getByRole('button', { name: 'Done' }).click();
    await member('Scratch').getByRole('button', { name: 'Edit' }).click();
    await member('Scratch').getByRole('textbox', { name: /^Instructions/ }).fill('first prompt');
    await page.getByLabel('Starter pack title').fill('Duo');
    await button('Create starter pack').click();
    await button('Delete starter pack…').waitFor();
    // Reopened from what was stored, each member keeps its own setup.
    await member('Scratch 2').getByRole('button', { name: 'Edit' }).click();
    assert.equal(await member('Scratch 2').getByRole('textbox', { name: /^Instructions/ }).inputValue(), 'second prompt');
    assert.equal(await member('Scratch 2').getByLabel('Description').inputValue(), 'the second one');
    await member('Scratch 2').getByRole('button', { name: 'Done' }).click();
    await member('Scratch').getByRole('button', { name: 'Edit' }).click();
    assert.equal(await member('Scratch').getByRole('textbox', { name: /^Instructions/ }).inputValue(), 'first prompt');
    // The library template did not change.
    await button(/^Scratch/).first().click();
    await page.getByRole('heading', { name: 'Scratch', level: 2 }).waitFor();
    assert.equal(await page.getByRole('textbox', { name: /^Instructions/ }).inputValue(), 'scratch prompt');
    assert.equal(await page.getByLabel('Description').inputValue(), '');
    // Delete the library template: the team keeps both members.
    await button('Delete agent…').click();
    await button('Delete agent').click();
    await page.getByRole('button', { name: /^Scratch\s*v1/ }).waitFor({ state: 'detached' });
    await page.locator('.item', { hasText: 'Duo' }).click();
    await member('Scratch').waitFor();
    await member('Scratch 2').waitFor();
    await member('Scratch 2').getByRole('button', { name: 'Edit' }).click();
    assert.equal(await member('Scratch 2').getByRole('textbox', { name: /^Instructions/ }).inputValue(), 'second prompt');
    // And the team can still be added to a project.
    await button('New project').click();
    await page.getByRole('dialog').getByRole('tab', { name: 'Existing folder' }).click();
    await button('Choose folder…').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill('third');
    await dialog.getByLabel('Starter pack').selectOption({ label: 'Duo' });
    await button('Create project').click();
    await page.getByRole('heading', { name: 'third' }).waitFor();
    await page.locator('[data-testid=agent-row] .item').nth(1).waitFor();
    assert.deepEqual(await page.locator('[data-testid=agent-row] .item b').allInnerTexts(), ['Scratch', 'Scratch 2']);
    await page.locator('.side .nav', { hasText: 'second' }).click();
  });
  await step('an agent that gave out a task hears back, and reports', async () => {
    await page.getByRole('tab', { name: 'Identity' }).waitFor();
    await page.locator('.item', { hasText: 'Implementer' }).click();
    await page.getByRole('tab', { name: 'Identity' }).click();
    await page.getByLabel('Give other agents tasks').selectOption('allow');
    await saveIdentity();
    await page.getByRole('tab', { name: 'Activity' }).click();
    await send('assign');
    await page.getByText('Helper finished the work you gave out.').waitFor();
    await page.getByText('Helper says the answer is 42.').waitFor();
    await shot('report');
  });
  await step('always allowing a command allows every use of that program', async () => {
    await send('command');
    await page.getByText('asking to run a command').waitFor();
    await button('Allow once').waitFor();
    await shot('command');
    await button('Always allow echo').click();
    await page.getByText(/^Done in/).last().waitFor();
    await page.locator('.item', { hasText: 'Implementer' }).getByText('Idle').waitFor();
    await page.getByRole('tab', { name: 'Identity' }).click();
    // The one list: what the agent already had, then the approved program.
    assert.equal(await page.getByLabel('Commands allowed without asking').inputValue(), 'npm test\necho *');
    await page.getByRole('tab', { name: 'Activity' }).click();
    await send('command');
    await page.locator('.item', { hasText: 'Implementer' }).getByText('Idle').waitFor();
    await page.locator('.run').last().getByText(/^Done in/).waitFor();
    assert.equal(await page.locator('.approval').count(), 0);
  });
  await step('YOLO mode: confirm dialog, red underline in the side bar, per project, off from the Dashboard', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    const marked = (name: string) => page.getByRole('button', { name: new RegExp(`${name}.*YOLO mode on`) });
    const list = page.getByRole('list', { name: 'YOLO mode on' });
    const off = (name: string) => list.getByRole('button', { name: `Turn off YOLO for ${name}` });
    const underline = (name: string) => side(name).locator('.project').evaluate((e) => getComputedStyle(e).textDecorationLine);
    const sw = page.getByRole('switch', { name: 'YOLO mode' });
    await side('sample').click();
    assert.equal(await marked('sample').count(), 0);
    // It starts off.
    assert.equal(await sw.isChecked(), false);
    assert.equal(await sw.getAttribute('aria-checked'), 'false');
    // Cancel does nothing.
    await sw.click();
    const dialog = page.getByRole('dialog', { name: 'Turn on YOLO mode?' });
    await dialog.getByText('The network is not allowed', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await marked('sample').count(), 0);
    assert.equal(await sw.isChecked(), false);
    // Confirm turns it on.
    await sw.click();
    await dialog.getByRole('button', { name: 'Turn on YOLO' }).click();
    await dialog.waitFor({ state: 'detached' });
    await marked('sample').waitFor();
    assert.equal(await sw.isChecked(), true);
    assert.equal(await underline('sample'), 'underline');
    assert.equal(await underline('second'), 'none');
    // Another project does not show the switch as on.
    await side('second').click();
    await page.getByRole('heading', { name: 'second' }).waitFor();
    assert.equal(await sw.isChecked(), false);
    // Two projects: both listed on the Dashboard, each with its own Turn off.
    await sw.click();
    await dialog.getByRole('button', { name: 'Turn on YOLO' }).click();
    await dialog.waitFor({ state: 'detached' });
    await marked('second').waitFor();
    // The collapsed rail keeps the mark, on the letter.
    await button('Collapse side panel').click();
    await marked('sample').waitFor();
    assert.notEqual(await side('sample').locator('.letter').evaluate((e) => getComputedStyle(e).boxShadow), 'none');
    await shot('yolo-rail');
    await button('Expand side panel').click();
    await side('Dashboard').click();
    await off('sample').waitFor();
    assert.equal(await list.getByRole('button', { name: /^Turn off/ }).count(), 2);
    await shot('yolo');
    // Turning off needs no confirm.
    await off('sample').click();
    await off('sample').waitFor({ state: 'detached' });
    await off('second').waitFor();
    assert.equal(await marked('sample').count(), 0);
    assert.equal(await underline('sample'), 'none');
    await off('second').click();
    await list.waitFor({ state: 'detached' });
    // "Turn off" on the Dashboard turned the project's switch off too.
    await side('second').click();
    assert.equal(await sw.isChecked(), false);
    // Turning on from the keyboard also asks first; Space on the switch opens the dialog and Cancel leaves it off.
    await sw.focus();
    await page.keyboard.press('Space');
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await sw.isChecked(), false);
    // Turn it on and off with the switch itself.
    await sw.click();
    await dialog.getByRole('button', { name: 'Turn on YOLO' }).click();
    await dialog.waitFor({ state: 'detached' });
    await marked('second').waitFor();
    await sw.click();
    await marked('second').waitFor({ state: 'detached' });
    await side('sample').click();
    assert.equal(await sw.isChecked(), false);
  });
  await step('standalone agents: add from the sidebar, tasks and approvals, YOLO mark, delete', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    const marked = page.getByRole('button', { name: /Solo.*YOLO mode on/ });
    await page.locator('.side-head', { hasText: 'Standalone agents' }).waitFor();
    // Add one with an app-managed folder.
    await button('New standalone agent').click();
    let dialog = page.getByRole('dialog', { name: 'New standalone agent' });
    assert.equal(await dialog.getByRole('radio', { name: 'App-managed private folder' }).isChecked(), true);
    await dialog.getByLabel('Name').fill('Solo');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await side('Solo').waitFor();
    assert.equal(await side('Solo').getAttribute('aria-current'), 'true');
    await page.getByRole('heading', { name: 'Solo' }).waitFor();
    await shot('standalone');
    // Only the tabs that apply; the project-only parts are absent, not disabled.
    assert.deepEqual(await page.getByRole('tab').allInnerTexts(), ['Activity', 'Memory', 'Identity']);
    assert.equal(await page.getByRole('tab', { name: 'Changes' }).count(), 0);
    for (const gone of ['Project', 'Calls', '+ Add agent/team']) assert.equal(await button(gone).count(), 0);
    // A task that needs approval.
    await send('command');
    await page.locator('.approval').getByText(/Solo is asking to run a command/).waitFor();
    await side('Dashboard').click();
    await page.getByText(/^Standalone agent, /).first().waitFor();
    await page.getByRole('button', { name: 'Open Solo' }).click();
    await button('Allow once').click();
    await page.locator('.approval').waitFor({ state: 'detached' });
    await page.getByText('All finished.').waitFor();
    // YOLO: its own switch, confirm first; marked in the side bar and listed on the Dashboard.
    const sw = page.getByRole('switch', { name: 'YOLO mode' });
    assert.equal(await sw.isChecked(), false);
    await sw.click();
    dialog = page.getByRole('dialog', { name: 'Turn on YOLO mode?' });
    await dialog.getByRole('button', { name: 'Turn on YOLO' }).click();
    await dialog.waitFor({ state: 'detached' });
    await marked.waitFor();
    await side('Dashboard').click();
    await page.getByRole('button', { name: 'Turn off YOLO for Solo' }).click();
    await marked.waitFor({ state: 'detached' });
    await side('Solo').click();
    assert.equal(await sw.isChecked(), false);
    // One that uses a folder the user picked: the window sends no path.
    await button('New standalone agent').click();
    dialog = page.getByRole('dialog', { name: 'New standalone agent' });
    await dialog.getByRole('radio', { name: 'Use an existing folder' }).check();
    await dialog.getByLabel('Name').fill('Mine');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await side('Mine').waitFor();
    await page.getByText(path.basename(solo), { exact: false }).first().waitFor();
    // Deleting it only forgets it.
    await button('Delete agent…').click();
    dialog = page.getByRole('dialog', { name: 'Forget Mine?' });
    await dialog.getByText('is never deleted', { exact: false }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Delete folder' }).count(), 0);
    await shot('standalone-forget');
    await dialog.getByRole('button', { name: 'Forget agent' }).click();
    await side('Mine').waitFor({ state: 'detached' });
    assert.ok(fs.existsSync(path.join(solo, 'n.txt')), 'the picked folder is untouched');
    // Deleting the app-managed one offers both choices.
    await side('Solo').click();
    await button('Delete agent…').click();
    dialog = page.getByRole('dialog', { name: 'Delete Solo?' });
    await dialog.getByRole('button', { name: 'Keep folder' }).waitFor();
    await shot('standalone-delete');
    await dialog.getByRole('button', { name: 'Delete folder' }).click();
    await side('Solo').waitFor({ state: 'detached' });
  });
  await step('the dashboard shows approvals from a project agent and a standalone agent, who is up, and the usage, and resolves approvals', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    const dash = page.locator('.side .nav', { hasText: /^Dash$/ }); // not "Dashboard"
    const approvals = page.getByRole('region', { name: 'Approvals' });
    const up = page.getByRole('list', { name: 'Agents up' });
    const running = page.getByRole('list', { name: 'Running projects' });
    // A standalone agent that is working shows under "Agents up", and leaves when stopped.
    await button('New standalone agent').click();
    const dialog = page.getByRole('dialog', { name: 'New standalone agent' });
    await dialog.getByLabel('Name').fill('Dash');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await send('wait');
    await side('Dashboard').click();
    await up.getByRole('button', { name: /Dash.*Standalone.*Working/ }).waitFor();
    await up.getByRole('button', { name: /Dash/ }).click();
    await page.getByRole('heading', { name: 'Dash', level: 2 }).waitFor();
    await button('Stop').click();
    await side('Dashboard').click();
    await page.getByText('No agents are up.').waitFor();
    // Approvals from a project agent and from the standalone agent.
    await dash.click();
    await send('command');
    await page.locator('.approval').getByText(/Dash is asking to run a command/).waitFor();
    await side('sample').click();
    await page.locator('.item', { hasText: 'Implementer' }).click();
    await send('commit');
    await page.getByText('Implementer is asking to commit').waitFor();
    await side('Dashboard').click();
    await approvals.getByText('Implementer is asking to commit').waitFor();
    await approvals.getByText('Dash is asking to run a command').waitFor();
    await approvals.getByText(/^sample, /).waitFor();
    await approvals.getByText(/^Standalone agent, /).waitFor();
    await approvals.getByRole('button', { name: 'Always allow echo' }).waitFor(); // the same card
    assert.deepEqual(await side('Dashboard').locator('.badge').allInnerTexts(), ['2']);
    await up.getByRole('button', { name: /Implementer.*sample.*Approval/ }).waitFor();
    await up.getByRole('button', { name: /Dash.*Standalone.*Approval/ }).waitFor();
    await running.getByRole('button', { name: /sample.*waiting for you/ }).waitFor();
    await shot('dashboard-waiting');
    // Resolve both there: deny one, allow the other once.
    await approvals.locator('.request', { hasText: 'Implementer is asking to commit' }).getByRole('button', { name: 'Deny' }).click();
    await approvals.getByText('Implementer is asking to commit').waitFor({ state: 'detached' });
    await approvals.getByText('Dash is asking to run a command').waitFor();
    assert.deepEqual(await side('Dashboard').locator('.badge').allInnerTexts(), ['1']);
    await approvals.locator('.request', { hasText: 'Dash is asking to run a command' }).getByRole('button', { name: 'Allow once' }).click();
    await page.getByText('Nothing waiting for you').waitFor();
    assert.equal(await side('Dashboard').locator('.badge').count(), 0);
    await page.getByText('No agents are up.').waitFor();
    await page.getByText('No project has an agent working right now.').waitFor();
    // Usage: totals, and View all opens the Usage page.
    const spent = await page.getByLabel('Spent all time').innerText();
    assert.match(spent, /^\$\d+\.\d\d$|^under \$0\.01$/);
    assert.notEqual(spent, '$0.00');
    await page.getByLabel('Spent today').waitFor();
    await page.getByRole('list', { name: 'Spend by project' }).getByText('sample').waitFor();
    await page.getByRole('list', { name: 'Spend by project' }).getByText('Standalone agents').waitFor();
    await shot('dashboard-idle');
    await button('View all').click();
    await page.getByRole('heading', { name: 'Usage', level: 1 }).waitFor();
    // Deleting the extra standalone agent leaves the app as it was.
    await dash.click();
    await button('Delete agent…').click();
    await page.getByRole('dialog', { name: 'Delete Dash?' }).getByRole('button', { name: 'Delete folder' }).click();
    await dash.waitFor({ state: 'detached' });
  });
  await step('blank standalone agent: a clear choice in the dialog, no role, asks before acting', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    await button('New standalone agent').click();
    let dialog = page.getByRole('dialog', { name: 'New standalone agent' });
    // The library has agents, so "From the library" is the default, and its own labels are unchanged.
    assert.equal(await dialog.getByRole('radio', { name: 'From the library' }).isChecked(), true);
    await dialog.locator('select').waitFor();
    await dialog.getByRole('radio', { name: 'Blank agent' }).check();
    assert.equal(await dialog.locator('select').count(), 0); // no library agent to pick
    assert.equal(await dialog.getByLabel('Name', { exact: true }).inputValue(), ''); // it takes no name from a template
    await dialog.getByText('nothing allowed until you allow it', { exact: false }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Create agent' }).isDisabled(), true); // a name is required
    await dialog.getByLabel('Name').fill('Plain');
    await shot('standalone-blank-dialog');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await side('Plain').waitFor();
    await page.getByRole('heading', { name: 'Plain' }).waitFor();
    await page.getByText('Blank agent', { exact: false }).first().waitFor();
    assert.deepEqual(await page.getByRole('tab').allInnerTexts(), ['Activity', 'Memory', 'Identity']);
    // It is not in the library.
    await button('Agent library').click();
    assert.equal(await page.getByText('Blank agent', { exact: true }).count(), 0);
    await side('Plain').click();
    // Memory starts empty.
    await page.getByRole('tab', { name: 'Memory' }).click();
    await page.getByText('Nothing yet. A summary is saved after each task.').waitFor();
    await page.getByRole('tab', { name: 'Activity' }).click();
    // A task that needs approval: nothing is granted, so it asks.
    await send('command');
    await page.locator('.approval').getByText(/Plain is asking to run a command/).waitFor();
    await shot('standalone-blank-approval');
    await button('Deny').click();
    await page.locator('.approval').waitFor({ state: 'detached' });
    // Clean up.
    await button('Delete agent…').click();
    dialog = page.getByRole('dialog', { name: 'Delete Plain?' });
    await dialog.getByRole('button', { name: 'Delete folder' }).click();
    await side('Plain').waitFor({ state: 'detached' });
  });
  await step('extra read access: add a folder and a file, network warnings, YOLO changes nothing, missing, remove', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    const panel = page.getByRole('region', { name: 'Extra read access' });
    const warning = page.getByRole('list', { name: 'Network warning' });
    const setting = (label: string) => page.locator('.perm', { hasText: label }).locator('select');
    const leaveAndReturn = async () => { await page.getByRole('tab', { name: 'Activity' }).click(); await page.getByRole('tab', { name: 'Identity' }).click(); };
    await button('New standalone agent').click();
    let dialog = page.getByRole('dialog', { name: 'New standalone agent' });
    await dialog.getByRole('radio', { name: 'Blank agent' }).check();
    await dialog.getByLabel('Name').fill('Reader');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await side('Reader').waitFor();
    await page.getByRole('tab', { name: 'Identity' }).click();
    await panel.getByText('Folders and files it can use').waitFor();
    await panel.getByText('None. Nothing outside its own folder can be read.').waitFor();
    // Add a folder with the picker: the window sends no path, and the list shows what the main process validated.
    await panel.getByRole('button', { name: 'Add folder…' }).click();
    await panel.getByRole('list', { name: 'Granted paths' }).getByText(readDir, { exact: true }).waitFor();
    await panel.getByText('A git repository', { exact: false }).waitFor();
    assert.equal(await warning.count(), 0); // no network
    // A parent or the same path again is refused, and says why.
    await panel.getByRole('button', { name: 'Add folder…' }).click();
    await page.getByText('is already granted', { exact: false }).first().waitFor();
    await page.getByRole('button', { name: 'Dismiss' }).click().catch(() => {});
    await panel.getByRole('button', { name: 'Add file…' }).click();
    await panel.getByText(readFile, { exact: true }).waitFor();
    // Network on (not yet saved): the warning names the paths.
    await setting('Use the network').selectOption('allow');
    await warning.getByText(`This agent can read ${readDir}, ${readFile} and can use the network, so it could send what it reads elsewhere.`).waitFor();
    await shot('read-access-network-warning');
    // Back to Ask me and save: the warning goes; the network prompt carries it instead.
    await setting('Use the network').selectOption('ask');
    await warning.waitFor({ state: 'detached' });
    await shot('read-access');
    await page.getByRole('tab', { name: 'Activity' }).click();
    await send('netcommand');
    await page.locator('.approval').getByText(/Reader is asking to run a command and use the network/).waitFor();
    await page.locator('.approval').getByText(`This agent can read ${readDir}, ${readFile} and can use the network, so it could send what it reads elsewhere.`).waitFor();
    await shot('read-access-network-approval');
    await button('Deny').click();
    await page.locator('.approval').waitFor({ state: 'detached' });
    // YOLO changes nothing here: the dialog says so, and the list and the setting are as they were.
    await page.getByRole('switch', { name: 'YOLO mode' }).click();
    dialog = page.getByRole('dialog', { name: 'Turn on YOLO mode?' });
    await dialog.getByText('Extra read access', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Turn on YOLO' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('tab', { name: 'Identity' }).click();
    assert.equal(await setting('Extra read access').inputValue(), 'ask'); // YOLO leaves it at Ask me
    await panel.getByText(readDir, { exact: true }).waitFor();
    await side('Dashboard').click();
    await page.getByRole('button', { name: 'Turn off YOLO for Reader' }).click();
    await page.getByRole('button', { name: 'Turn off YOLO for Reader' }).waitFor({ state: 'detached' });
    await side('Reader').click();
    await page.getByRole('tab', { name: 'Identity' }).click();
    // A path that disappears is shown as missing, not an error.
    fs.renameSync(readDir, `${readDir}.away`);
    await leaveAndReturn();
    await panel.getByText('Missing: skipped when the agent starts').waitFor();
    fs.renameSync(`${readDir}.away`, readDir);
    await leaveAndReturn();
    await panel.getByText(readDir, { exact: true }).waitFor();
    assert.equal(await panel.getByText('Missing', { exact: false }).count(), 0);
    // Remove takes effect at once.
    await panel.getByRole('button', { name: `Remove ${readDir}` }).click();
    await panel.getByText(readDir, { exact: true }).waitFor({ state: 'detached' });
    await panel.getByRole('button', { name: `Remove ${readFile}` }).click();
    await panel.getByText('None. Nothing outside its own folder can be read.').waitFor();
    // Clean up.
    await button('Delete agent…').click();
    dialog = page.getByRole('dialog', { name: 'Delete Reader?' });
    await dialog.getByRole('button', { name: 'Delete folder' }).click();
    await side('Reader').waitFor({ state: 'detached' });
  });
  await step('extra read access set to Never: an attempt to read a granted path is blocked with no prompt', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    const panel = page.getByRole('region', { name: 'Extra read access' });
    await button('New standalone agent').click();
    let dialog = page.getByRole('dialog', { name: 'New standalone agent' });
    await dialog.getByRole('radio', { name: 'Blank agent' }).check();
    await dialog.getByLabel('Name').fill('Never');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await side('Never').waitFor();
    await page.getByRole('tab', { name: 'Identity' }).click();
    await panel.getByRole('button', { name: 'Add folder…' }).click();
    await panel.getByText(readDir, { exact: true }).waitFor();
    await page.locator('.perm', { hasText: 'Extra read access' }).locator('select').selectOption('deny');
    await saveIdentity();
    await panel.getByText('set to Never', { exact: false }).waitFor();
    await page.getByRole('tab', { name: 'Activity' }).click();
    await send('access');
    await page.getByText('All finished.').waitFor();
    // With Never the request tool is not even offered, so the attempt fails and nothing is asked.
    await page.locator('details.tool[data-error]', { hasText: 'request access' }).waitFor();
    assert.equal(await page.locator('.approval').count(), 0);
    assert.equal(await page.getByRole('region', { name: 'Approvals' }).count(), 0);
    await button('Delete agent…').click();
    dialog = page.getByRole('dialog', { name: 'Delete Never?' });
    await dialog.getByRole('button', { name: 'Delete folder' }).click();
    await side('Never').waitFor({ state: 'detached' });
  });
  await step('Always allow on a standalone agent makes a lasting grant, and the repeat runs without asking', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    await button('New standalone agent').click();
    let dialog = page.getByRole('dialog', { name: 'New standalone agent' });
    await dialog.getByRole('radio', { name: 'Blank agent' }).check();
    await dialog.getByLabel('Name').fill('Lasting');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await side('Lasting').waitFor();
    await send('command');
    await page.locator('.approval').getByText(/Lasting is asking to run a command/).waitFor();
    await button('Always allow echo').click();
    await page.locator('.approval').waitFor({ state: 'detached' });
    await page.getByText('All finished.').waitFor();
    await page.getByRole('tab', { name: 'Identity' }).click();
    assert.equal(await page.getByLabel('Commands allowed without asking').inputValue(), 'echo *');
    await page.getByRole('tab', { name: 'Activity' }).click();
    await send('command');
    await page.getByText('All finished.').nth(1).waitFor();
    assert.equal(await page.locator('.approval').count(), 0);
    await button('Delete agent…').click();
    dialog = page.getByRole('dialog', { name: 'Delete Lasting?' });
    await dialog.getByRole('button', { name: 'Delete folder' }).click();
    await side('Lasting').waitFor({ state: 'detached' });
  });
  await step('reorder agents (milestone 13): drag, keyboard, kept after a restart, bad orders refused', reorderAgentsTest);
  await step('reorder agents by dragging the whole row with the mouse; a click still opens it; order kept', reorderAgentsMouseTest);
  await step('dragging from a button inside the open agent menu does not drag the row; agent rows have no tooltip', reorderMenuDragTest);
  await step('task list: add, details as Markdown, edit, drag and keyboard reorder, complete, reopen, delete with confirm, empty states, narrow width', todoTest);
  await step('task cards drag from anywhere on the card with the mouse: reorder, between columns, drop line shown', todoDragTest);
  await step('task cards: the ⋯ menu (Edit, Delete) works by keyboard and is never cut off, does not start a drag; long details collapse with a chevron and Show more / Show less', todoMenuTest);
  await step('task columns: add, rename, drag the heading with the mouse and Alt+Arrows to reorder, delete moves cards to Open, 10-column cap, sideways scroll at 760 and 1600px', todoColumnsTest);
  await step('task board: a long column shows 10 cards with Show more / fewer and a count, drag and keyboard moves work across the 10th place, Delete column is off for built-in columns and moves a custom column\'s cards to Open', todoLongColumnTest);
  await step('an agent adds and renames a task: the prompt shows all its text, and the card says who changed it', agentTodoTest);
  await step('Dashboard Tasks card: Open and In progress of every project with the project name, link to the project, add task, live update, 10 per column with Show more / fewer, full project error, no overflow', homeTasksTest);
  await step('ask_user: one and several questions, an own answer, skip, decline, the dashboard, and a stopped run', askUserTest);
  await step('appearance: System, Light and Dark apply at once and are saved', themeTest);
  await step('Settings does not write back an old side panel state when the theme changes', settingsKeepsRailTest);
  await step('sidebar "New project" / "New standalone agent": the plus sits next to its label (<= 10px like other nav items, 760px and wide, light and dark); in the rail only the plus shows', navPlusGapTest);
  await step('side panel collapses to a rail: icons, letter badges, click and keyboard navigation, kept after a restart, expands again (760px too)', navRailTest);
  await step('code blocks have a Copy button: exact text on the clipboard, "Copied" shown, no images or HTML loaded', copyCodeTest);
  await step('Ollama install dialog: version and checksum wording, cancel, then confirm with progress and done', ollamaInstallTest);
  await step('Ollama models: list, details, download, cancel, bad name error, delete with confirm', ollamaModelsTest);
  await step('import your own .gguf: pick, confirm, progress, tool-less warning, name clash, cancel, delete', ollamaImportTest);
  await step('agent editor: a model without tools blocks Save on the Built-in runtime, one with tools saves', ollamaToolsTest);
  await step('Identity tab on a standalone agent: edit and save, and a model without tools blocks Save on Built-in', standaloneIdentityTest);
  await step('Settings: model for summaries is a dropdown, an unlisted name is kept', summaryModelTest);
  await step('agent header: status next to the name; cost, tokens and task-budget use on the right; n/a without a record; wraps at 760px', agentUsageTest);
  await step('Dashboard shows the local model server as running, started by the app, with a model count',() => homeLocalModelsTest(/^Running, started by this app, \d+ models?$/));
  await step('remove local models and Ollama: confirm lists what goes, then Not installed and Install returns', ollamaRemoveTest);
  await step('Dashboard shows the local model server as Not installed, with a link to Settings', () => homeLocalModelsTest(/^Not installed$/));
  await step('deleting a library agent or team: dialogs say what happens; agents in use are independent copies; project agents and starter pack copies are untouched', () => templateDeleteTest(page, button));
  await step('chat attachments: from the Files tab and the picker, refusals shown, chips removable, shown in the sent message, read for that message only, none lent afterwards; drop of a non-file refused', chatAttachTest);
  await step('with an empty library, Blank agent is preselected and the dialog is not a dead end', async () => {
    // Empty the library through the window's own calls: remove every project agent, then every library agent.
    await page.evaluate(async () => {
      const f = (globalThis as any).helloWorld;
      const state = (await f.invoke('getState', [])).value;
      for (const a of state.agents) await f.invoke('deleteAgent', [a.id, true]);
      for (const t of state.templates) await f.invoke('deleteTemplate', [t.id]);
    });
    await button('New standalone agent').click();
    const dialog = page.getByRole('dialog', { name: 'New standalone agent' });
    assert.equal(await dialog.getByRole('radio', { name: 'Blank agent' }).isChecked(), true);
    assert.equal(await dialog.getByRole('radio', { name: 'From the library' }).isDisabled(), true);
    await dialog.getByText('Your library is empty', { exact: false }).waitFor();
    await dialog.getByLabel('Name').fill('Only');
    await shot('standalone-blank-empty-library');
    await dialog.getByRole('button', { name: 'Create agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.locator('.side .nav', { hasText: 'Only' }).waitFor();
  });
  await step('with an empty library, a new agent can be made straight from a project', async () => {
    await page.locator('.side .nav', { hasText: 'sample' }).click();
    await button(/^(\+ )?Add agent\/team$/).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add agent/team' });
    assert.equal(await dialog.getByRole('radio', { name: 'New agent' }).isChecked(), true);
    assert.equal(await dialog.getByRole('radio', { name: 'From the library' }).isDisabled(), true);
    const add = dialog.getByRole('button', { name: 'Add agent', exact: true });
    assert.equal(await add.isDisabled(), true); // a name is required
    await dialog.getByLabel('Name', { exact: true }).fill('Fresh');
    await shot('add-new-agent');
    await add.click();
    await dialog.waitFor({ state: 'detached' });
    await page.locator('.item b', { hasText: 'Fresh' }).waitFor();
    // Leave the project as it was.
    await page.evaluate(async () => {
      const f = (globalThis as any).helloWorld;
      for (const a of (await f.invoke('getState', [])).value.agents) if (a.name === 'Fresh') await f.invoke('deleteAgent', [a.id, true]);
    });
  });
  await step('project Files tab: add (refusals shown), preview as text and Markdown, rename, remove with confirm, narrow width; none for standalone agents', projectFilesTest);
  await step('a link to a project file opens the Files page on that file; a missing one says so and stays', () => fileLinksTest(page));
  await step('project Branches settings: locked built-in protected branches, add and remove a protected branch and a merge target, protected names refused as targets, values persist after reload', projectBranchesTest);
  await step('project doc fills the window width and height and never overflows (1600px and 760px)', docScaleTest);
  await step('new project, three ways: a new folder, an existing folder that is not git (confirmed, secrets skipped), an existing repo', newProjectTest);
  await step('a second repository: a team on it gets the moved agent a fresh worktree there, the old branch is gone and the first repo is untouched', secondRepoTest);
  await step('library: export an agent and a team to a file, import with a preview, rename/skip on a name clash, a bad file is refused', () => transferTest(page, path.join(dir, 'data'), button));
  await step('delete a project: Danger zone dialog lists what goes and what stays, needs the typed name, repo folder stays, back on the Dashboard', () => projectDeleteTest(page, newLoc, button));
  await step('organization teams: create, nest, collapse, rename, move (keeps folder), team doc and budget, move an agent (team, floating, back), reach selector, delete cascade dialog, empty state', () => orgTeamsTest(page, dir, path.join(dir, 'data'), newLoc, button));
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

// ---- New project (milestone: new folder / existing non-git folder / existing repo) ----
async function newProjectTest() {
  const dialog = page.getByRole('dialog');
  const alert = page.locator('.toast');
  const tracked = (folder: string) => execFileSync('git', ['-C', folder, 'ls-tree', '-r', '--name-only', 'HEAD'], { encoding: 'utf8' }).trim().split('\n').sort();
  // The library is empty by now: make an agent to add.
  await page.locator('.side .nav', { hasText: 'Agent library' }).click();
  await button('+ New agent').click();
  await page.getByLabel('Name').fill('Newcomer');
  await button('Create agent').click();
  await button(/^Newcomer v1/).waitFor();
  // 1. A new folder.
  await button('New project').click();
  await dialog.getByRole('tab', { name: 'New folder' }).waitFor();
  assert.equal(await button('Create project').isDisabled(), true);
  await button('Choose location…').click();
  await dialog.getByText(newLoc).waitFor();
  await dialog.getByLabel('Folder name').fill('a/b');
  await button('Create project').click();
  await alert.getByText(/cannot contain slashes/).waitFor();
  await dialog.getByLabel('Folder name').fill('fresh-start');
  assert.equal(await dialog.getByLabel('Name', { exact: true }).inputValue(), 'fresh-start');
  await shot('new-project-new-folder');
  await button('Create project').click();
  await page.getByRole('heading', { name: 'fresh-start' }).waitFor();
  const fresh = path.join(newLoc, 'fresh-start');
  assert.ok(fs.existsSync(path.join(fresh, '.git')));
  assert.equal(execFileSync('git', ['-C', fresh, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '1');
  // It has no team until one is made; then agents can be added to the fresh repository.
  await firstTeam(page, button, 'fresh-start');
  await button('+ Add agent/team').click();
  await page.locator('dialog select').first().selectOption({ label: 'Newcomer' });
  await page.getByRole('dialog').getByRole('button', { name: 'Add agent', exact: true }).click();
  await page.locator('.item b', { hasText: 'Newcomer' }).waitFor();
  // The same folder name again is refused, and nothing in it changes.
  await button('New project').click();
  await button('Choose location…').click();
  await dialog.getByLabel('Folder name').fill('fresh-start');
  await button('Create project').click();
  await alert.getByText(/already exists/).waitFor();
  await button('Cancel').click();
  assert.equal(fs.readdirSync(newLoc).length, 1);

  // 2. An existing folder that is not a git repository: confirm first; secrets and ignored files stay out.
  fs.writeFileSync(path.join(path.join(dir, 'data'), 'next-project-folder.txt'), plainDir);
  await button('New project').click();
  await dialog.getByRole('tab', { name: 'Existing folder' }).click();
  await button('Choose folder…').click();
  await dialog.getByText('This folder is not a git repository.').waitFor();
  await dialog.getByText(/git init/).first().waitFor();
  await dialog.getByText(/initial commit/).first().waitFor();
  assert.equal(await button('Create project').isDisabled(), true);
  await dialog.getByLabel(/Run git init and make an initial commit/).check();
  await shot('new-project-plain-folder');
  await button('Create project').click();
  await dialog.getByRole('list', { name: 'Skipped files' }).getByText(/\.env/).waitFor();
  assert.equal(await dialog.getByRole('list', { name: 'Skipped files' }).getByText(/ignored\.log/).count(), 0);
  await button('Open project').click();
  await page.getByRole('heading', { name: 'plain-stuff' }).waitFor();
  assert.deepEqual(tracked(plainDir), ['.gitignore', 'readme.txt', 'src/main.txt']);
  assert.equal(fs.readFileSync(path.join(plainDir, '.env'), 'utf8'), 'KEY=secret\n'); // untouched
  await firstTeam(page, button, 'plain-stuff');
  await button('+ Add agent/team').click();
  await page.locator('dialog select').first().selectOption({ label: 'Newcomer' });
  await page.getByRole('dialog').getByRole('button', { name: 'Add agent', exact: true }).click();
  await page.locator('.item b', { hasText: 'Newcomer' }).waitFor();
  // The same folder is now a project's, so it cannot be started again.
  await button('New project').click();
  await dialog.getByRole('tab', { name: 'Existing folder' }).click();
  await button('Choose folder…').click();
  await dialog.getByText('Default branch').waitFor(); // it is a repo now, so it is added like any repo
  await button('Cancel').click();
  fs.rmSync(path.join(path.join(dir, 'data'), 'next-project-folder.txt'));

  // 3. An existing repository, as before.
  await button('New project').click();
  await dialog.getByRole('tab', { name: 'Existing folder' }).click();
  await button('Choose folder…').click();
  await dialog.getByLabel('Default branch').waitFor();
  assert.equal(await dialog.getByText('This folder is not a git repository.').count(), 0);
  const projectName = dialog.getByLabel('Name', { exact: true });
  await projectName.fill('repo-again');
  assert.equal(await dialog.getByLabel('Team name').count(), 0);
  await dialog.getByText('The project starts with no teams.').waitFor();
  await button('Create project').click();
  await page.getByRole('heading', { name: 'repo-again' }).waitFor();
  const asked = async (method: string, ...args: unknown[]) =>
    (await page.evaluate(([m, a]) => (globalThis as any).helloWorld.invoke(m, a), [method, args] as [string, unknown[]]) as { ok: boolean; value?: any; error?: string }).value;
  const made = (await asked('getState')).projects.find((p: any) => p.name === 'repo-again');
  assert.deepEqual((await asked('listOrgTeams', made.id)).map((t: any) => t.name), []);
}

// ---- Per-team folders (Phase 2): a second repository, through the window's own calls (no team screen exists yet) ----
async function secondRepoTest() {
  const second = path.join(dir, 'second-repo');
  fs.mkdirSync(second);
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgSign=false', '-C', cwd, ...a], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(second, 's.txt'), 's\n');
  g(second, 'init', '-q', '-b', 'main'); g(second, 'add', '-A'); g(second, 'commit', '-qm', 'init');
  const fresh = path.join(newLoc, 'fresh-start');
  const invoke = (method: string, ...args: unknown[]) =>
    page.evaluate(([m, a]) => (globalThis as any).helloWorld.invoke(m, a), [method, args] as [string, unknown[]]) as Promise<{ ok: boolean; value?: any; error?: string }>;
  const state = (await invoke('getState')).value;
  const project = state.projects.find((p: any) => p.name === 'fresh-start');
  const agent = state.agents.find((a: any) => a.projectId === project.id && a.name === 'Newcomer');
  const before = g(fresh, 'branch', '--list', 'agents/*');
  assert.ok(before.includes(agent.branch), `old branch in the first repo: ${before}`);
  fs.writeFileSync(path.join(dir, 'data', 'next-team-folder.txt'), second);
  const picked = await invoke('pickTeamFolder');
  assert.ok(picked.ok, picked.error);
  fs.rmSync(path.join(dir, 'data', 'next-team-folder.txt'));
  const team = await invoke('createOrgTeam', { projectId: project.id, parentTeamId: null, name: 'Second', repoPath: second });
  assert.ok(team.ok, team.error);
  const preview = await invoke('previewMoveAgent', agent.id);
  assert.ok(preview.ok, preview.error);
  assert.deepEqual(Object.keys(preview.value).sort(), ['ahead', 'dirty']);
  assert.equal((await invoke('moveAgentToTeam', { instanceId: agent.id, teamId: team.value.id, confirmLoss: false })).ok, false, 'confirmLoss must be true or absent');
  assert.equal((await invoke('addAgent', project.id, 'x', 'Nobody', { teamId: null })).ok, false, 'a floating agent needs a picked folder');
  const moved = await invoke('moveAgentToTeam', { instanceId: agent.id, teamId: team.value.id });
  assert.ok(moved.ok, moved.error);
  const after = (await invoke('getState')).value.agents.find((a: any) => a.id === agent.id);
  assert.equal(after.teamId, team.value.id);
  assert.equal(after.branch, 'agents/fresh-start/second.t/newcomer');
  // The new worktree belongs to the second repository; the first one lost the agent's branch and kept its files.
  assert.equal(fs.realpathSync(path.resolve(after.worktreePath, g(after.worktreePath, 'rev-parse', '--git-common-dir'))), fs.realpathSync(path.join(second, '.git')));
  assert.ok(g(second, 'branch', '--list', 'agents/*').includes(after.branch));
  assert.equal(g(fresh, 'branch', '--list', 'agents/*'), '');
  assert.ok(fs.existsSync(path.join(fresh, '.git')));
  assert.ok(!fs.existsSync(agent.worktreePath), 'the old worktree is gone');
}

// ---- Ollama (scripted fake: HELLO_WORLD_FAKE_OLLAMA=1, no network, no processes) ----
async function ollamaInstallTest() {
  await button('Settings').click();
  await button('Install Ollama').click();
  let dialog = page.getByRole('dialog', { name: 'Install Ollama' });
  await dialog.getByText('Version', { exact: true }).waitFor();
  await dialog.getByText('v0.0.0-fake').waitFor();
  await dialog.getByText('checksum', { exact: false }).first().waitFor();
  // Backing out starts nothing.
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.getByLabel('Ollama install progress').count(), 0);
  // Confirming starts it; Cancel install stops it.
  await button('Install Ollama').click();
  dialog = page.getByRole('dialog', { name: 'Install Ollama' });
  await dialog.getByRole('button', { name: 'Download and install' }).click();
  await page.getByLabel('Ollama install progress').waitFor();
  await button('Cancel install').click();
  await page.getByText('Installing Ollama was cancelled.').waitFor();
  // Again, to the end.
  await button('Install Ollama').click();
  dialog = page.getByRole('dialog', { name: 'Install Ollama' });
  await dialog.getByRole('button', { name: 'Download and install' }).click();
  await page.getByLabel('Ollama install progress').waitFor();
  await page.getByLabel('Ollama install progress').waitFor({ state: 'detached', timeout: 15_000 });
  assert.equal(await button('Install Ollama').count(), 0);
  await page.getByText(/Installed, not running/).first().waitFor();
  assert.equal(await page.getByText(/Installing Ollama failed/).count(), 0);
}

async function ollamaModelsTest() {
  await button('Settings').click();
  // The fake server only answers once started.
  await button('Start Ollama').click();
  await page.getByText(/Running/).first().waitFor();
  await page.getByRole('heading', { name: 'Installed models' }).waitFor();
  await page.getByLabel('Details tinyllama:latest').waitFor();
  // Details.
  await page.getByLabel('Details tinyllama:latest').click();
  await page.getByText('Q4_0').first().waitFor();
  await page.keyboard.press('Escape');
  // Download one; it appears when done.
  const input = page.getByLabel('Model name');
  await input.fill('smollm:latest');
  await button('Download model').click();
  await button('Cancel download').waitFor();
  await page.getByLabel('Details smollm:latest').waitFor({ timeout: 15_000 });
  await button('Cancel download').waitFor({ state: 'detached' });
  // Download and cancel: nothing is added.
  await input.fill('phi:latest');
  await button('Download model').click();
  await button('Cancel download').click();
  await button('Cancel download').waitFor({ state: 'detached' });
  await page.waitForTimeout(2500);
  assert.equal(await page.getByLabel('Details phi:latest').count(), 0);
  // A bad name ends in an error, and adds nothing.
  await input.fill('bogus-model');
  await button('Download model').click();
  await page.getByRole('alert').filter({ hasText: /bogus|does not exist|fail|error/i }).first().waitFor({ timeout: 10_000 });
  assert.equal(await page.getByLabel('Details bogus-model:latest').count(), 0);
  // A delete that fails shows the error and keeps the model.
  await input.fill('locked-model');
  await button('Download model').click();
  await page.getByLabel('Details locked-model:latest').waitFor({ timeout: 15_000 });
  await page.getByLabel('Delete locked-model:latest').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete model' }).click();
  await page.getByRole('alert').filter({ hasText: 'the file is in use' }).first().waitFor();
  assert.equal(await page.getByLabel('Details locked-model:latest').count(), 1);
  // Delete asks first, says what it frees, and removes the row.
  await page.getByLabel('Delete smollm:latest').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Frees ', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: 'Delete model' }).click();
  await page.getByLabel('Details smollm:latest').waitFor({ state: 'detached' });
  await page.getByLabel('Delete tinyllama:latest').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete model' }).click();
  await page.getByLabel('Details tinyllama:latest').waitFor({ state: 'detached' });
  assert.equal(await page.getByLabel('Details locked-model:latest').count(), 1); // the locked one is still there
}

// Runs while the fake server is up (after ollamaModelsTest). The fake picker always offers "my-model.gguf".
async function ollamaImportTest() {
  await button('Settings').click();
  const add = button('Add your own model (.gguf)');
  const nameBox = () => page.getByRole('dialog').getByLabel('Imported model name');
  // Layout: no button text may overflow its outline, also in a 420px-wide column (the window itself is at least 900px).
  const overflowing = () => add.evaluate((el) => {
    const box = el.parentElement!.parentElement!;
    const prev = box.style.maxWidth;
    const out: string[] = [];
    for (const w of ['', '420px']) {
      box.style.maxWidth = w;
      for (const b of Array.from(box.querySelectorAll('button'))) if (b.scrollWidth > b.clientWidth) out.push(`${w || 'full'}: ${b.textContent}`);
      if (el.getBoundingClientRect().right > box.getBoundingClientRect().right + 1) out.push(`${w || 'full'}: add button outside panel`);
    }
    box.style.maxWidth = prev;
    return out;
  });
  const bad = await overflowing();
  if (bad.length) throw new Error(`Buttons overflow: ${bad.join('; ')}`);
  // Pick shows file, size, copy wording; a bad name blocks Confirm.
  await add.click();
  const dialog = page.getByRole('dialog', { name: 'Add your own model' });
  await dialog.getByText('my-model.gguf').waitFor();
  await dialog.getByText(/copied into the local model store/).waitFor();
  await dialog.getByText(/original file is left untouched/).waitFor();
  await nameBox().fill('Bad Name!');
  assert.equal(await dialog.getByRole('button', { name: 'Import model' }).isDisabled(), true);
  // Cancelling the dialog adds nothing.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await page.getByLabel('Details my-model:latest').count(), 0);
  // Import with progress; the model appears and has tools.
  await add.click();
  await dialog.getByRole('button', { name: 'Import model' }).click();
  await page.getByLabel('Model import progress').waitFor();
  await page.getByLabel('Details my-model:latest').waitFor({ timeout: 15_000 });
  assert.equal(await page.getByText(/can't use tools/).count(), 0);
  // Same name again: asks to replace or rename; Replace works.
  await add.click();
  await dialog.getByRole('button', { name: 'Import model' }).click();
  await dialog.getByText(/Replace it or choose another name/).waitFor();
  await dialog.getByRole('button', { name: 'Replace it' }).click();
  await page.getByText('Imported my-model:latest.').waitFor({ timeout: 15_000 });
  // A model without tools says so plainly.
  await add.click();
  await nameBox().fill('my-notools');
  await dialog.getByRole('button', { name: 'Import model' }).click();
  await page.getByText(/can't use tools/).waitFor({ timeout: 15_000 });
  await page.getByText(/Built-in runtime can't use it/).waitFor();
  await page.getByLabel('Details my-notools:latest').waitFor();
  // Cancel mid-import: nothing is added.
  await add.click();
  await nameBox().fill('my-cancelled');
  await dialog.getByRole('button', { name: 'Import model' }).click();
  await page.getByLabel('Model import progress').waitFor();
  await button('Cancel import').click();
  await page.getByRole('alert').filter({ hasText: /cancelled/i }).first().waitFor();
  assert.equal(await page.getByLabel('Details my-cancelled:latest').count(), 0);
  // Delete works like any model.
  await page.getByLabel('Delete my-notools:latest').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete model' }).click();
  await page.getByLabel('Details my-notools:latest').waitFor({ state: 'detached' });
  await page.getByLabel('Delete my-model:latest').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete model' }).click();
  await page.getByLabel('Details my-model:latest').waitFor({ state: 'detached' });
}

// Needs the fake Ollama to be running (ollamaModelsTest starts it), which adds the "Ollama (local)" provider.
async function ollamaToolsTest() {
  await button('Agent library').click();
  await button(/^Helper/).click();
  await page.getByLabel('Runtime').selectOption({ label: 'Built-in' });
  await page.getByLabel('Provider').selectOption({ label: 'Ollama (local)' });
  const list = page.getByLabel('Model', { exact: true });
  const model = page.getByLabel('Other model');
  const save = button(/^Save as v/);
  await list.locator('option', { hasText: 'locked-model:latest' }).waitFor({ state: 'attached' });
  await list.selectOption({ label: 'Other…' });
  await model.fill('notools-model:latest');
  await page.getByRole('alert').filter({ hasText: 'does not support tools' }).waitFor();
  assert.equal(await save.isDisabled(), true);
  await list.selectOption('locked-model:latest'); // a normal fake model: has tools
  await page.getByRole('alert').filter({ hasText: 'does not support tools' }).waitFor({ state: 'detached' });
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => /^Save as v/.test(b.textContent ?? '') && !b.disabled)); // the check is debounced and Save waits for it
  assert.equal(await save.isEnabled(), true);
  const before = await save.textContent();
  await save.click();
  // Save is also disabled while saving, so wait for the reloaded form (next version number); going on earlier would let the reload undo the next choice.
  await page.waitForFunction((old) => [...document.querySelectorAll('button')].some((b) => /^Save as v/.test(b.textContent ?? '') && b.textContent !== old), before);
  assert.equal(await list.inputValue(), 'locked-model:latest');
  // An unlisted model is kept and shown in the text box.
  await list.selectOption({ label: 'Other…' });
  await model.fill('unlisted-model');
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => /^Save as v/.test(b.textContent ?? '') && !b.disabled));
  await save.click();
  await button(/^Save as v/).waitFor();
  assert.equal(await model.inputValue(), 'unlisted-model');
}

// Settings → "Model for summaries" is the same dropdown. Puts the default back.
async function summaryModelTest() {
  await button('Settings').click();
  const list = page.getByLabel('Model for summaries', { exact: true });
  const other = page.getByLabel('Other model for summaries');
  const save = button('Save settings');
  await list.selectOption({ label: 'Other…' });
  await other.fill('unlisted-summary-model');
  const before = await other.elementHandle();
  await save.click();
  // Save is also disabled while saving, so wait for the form to be replaced by the reloaded one.
  await page.waitForFunction((old) => !old!.isConnected, before);
  assert.equal(await other.inputValue(), 'unlisted-summary-model');
  await list.selectOption('haiku');
  await save.click();
  await other.waitFor({ state: 'detached' });
}

// Needs the fake Ollama running (see ollamaToolsTest). Uses its own blank standalone agent and deletes it.
async function standaloneIdentityTest() {
  const side = page.locator('.side .nav', { hasText: 'IdSolo' });
  await button('New standalone agent').click();
  let dialog = page.getByRole('dialog', { name: 'New standalone agent' });
  await dialog.getByRole('radio', { name: 'Blank agent' }).check();
  await dialog.getByLabel('Name').fill('IdSolo');
  await dialog.getByRole('button', { name: 'Create agent' }).click();
  await dialog.waitFor({ state: 'detached' });
  await side.click();
  await page.getByRole('tab', { name: 'Identity' }).click();
  const form = page.locator('form.identity');
  await form.waitFor();
  await form.getByLabel('Description').fill('solo description');
  await button('Save').click();
  await form.getByText('Saved on this agent. It takes effect on the next run.').waitFor();
  // A model without tools on the Built-in runtime blocks Save.
  await form.getByLabel('Runtime').selectOption({ label: 'Built-in' });
  await form.getByLabel('Provider').selectOption({ label: 'Ollama (local)' });
  await form.getByLabel('Model', { exact: true }).selectOption({ label: 'Other…' });
  await form.getByLabel('Other model').fill('notools-model:latest');
  await page.getByRole('alert').filter({ hasText: 'does not support tools' }).waitFor();
  assert.equal(await button('Save').isDisabled(), true);
  await shot('identity-standalone');
  await button('Delete agent…').click();
  dialog = page.getByRole('dialog', { name: 'Delete IdSolo?' });
  await dialog.getByRole('button', { name: 'Delete folder' }).click();
  await side.waitFor({ state: 'detached' });
}

/** The agent page header: status next to the name, and the agent's own cost, tokens and task-budget use on the right. */
async function agentUsageTest() {
  const side = page.locator('.side .nav', { hasText: 'UsageSolo' });
  await button('New standalone agent').click();
  let dialog = page.getByRole('dialog', { name: 'New standalone agent' });
  await dialog.getByRole('radio', { name: 'Blank agent' }).check();
  await dialog.getByLabel('Name').fill('UsageSolo');
  await dialog.getByRole('button', { name: 'Create agent' }).click();
  await dialog.waitFor({ state: 'detached' });
  await side.click();
  const bar = page.getByRole('group', { name: 'Agent usage' });
  const head = page.locator('.agent-head');
  await bar.getByText(/Cost\s+\$0\.00/).waitFor(); // never run: nothing spent, no budget shown
  assert.equal(await bar.locator('[data-stat=budget]').count(), 0);
  // The status is right beside the name, on the same line.
  const name = (await head.locator('h2').boundingBox())!, status = (await head.locator('.status').boundingBox())!;
  assert.ok(Math.abs(name.y - status.y) < 20 && status.x >= name.x + name.width - 1 && status.x - (name.x + name.width) < 80, 'status is next to the name');
  // While it works, the run shows n/a until the runtime reports a record.
  await send('wait');
  await head.locator('.status', { hasText: 'Working' }).waitFor();
  await bar.getByText(/Cost\s+This run n\/a, total n\/a/).waitFor();
  await bar.getByText(/Tokens\s+This run n\/a, total n\/a/).waitFor();
  await button('Stop').click();
  await head.locator('.status', { hasText: 'Idle' }).waitFor();
  // A finished run reports 1,200 + 34 tokens and $0.25.
  await send('hi');
  await bar.getByText(/Cost\s+Last run \$0\.25, total \$0\.25/).waitFor();
  await bar.getByText(/Tokens\s+Last run 1,234, total 1,234/).waitFor();
  await send('hi');
  await bar.getByText(/Cost\s+Last run \$0\.25, total \$0\.50/).waitFor();
  await bar.getByText(/Tokens\s+Last run 1,234, total 2,468/).waitFor();
  // A task budget of $0.30 makes it 83% of the budget, in the warning colour; no budget set: nothing shown.
  await page.getByRole('tab', { name: 'Identity' }).click();
  const form = page.locator('form.identity');
  await form.getByLabel('Task budget, in dollars').fill('0.3');
  await saveIdentity();
  await bar.getByText(/Task budget\s+83% of \$0\.30/).waitFor();
  assert.equal(await bar.locator('[data-stat=budget]').getAttribute('data-near'), 'true');
  const color = (sel: string) => bar.locator(sel).evaluate((e) => getComputedStyle(e).color);
  assert.notEqual(await color('[data-stat=budget]'), await color('[data-stat=cost]'), 'the near-budget colour differs');
  await shot('agent-usage');
  // 760px: it wraps below the name without overlapping it or overflowing sideways.
  await page.setViewportSize({ width: 760, height: 700 });
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(over <= 0, `the page overflows at 760px by ${over}`);
  const b = (await bar.boundingBox())!, h = (await head.locator('.row').boundingBox())!, p = (await page.locator('.agent > header').boundingBox())!;
  assert.ok(b.y >= h.y + h.height - 1 || b.x >= h.x + h.width - 1 || b.x + b.width <= h.x + 1, 'usage does not overlap the name and status');
  assert.ok(b.x >= p.x - 1 && b.x + b.width <= p.x + p.width + 1, 'usage stays inside the header');
  await shot('agent-usage-760');
  await page.setViewportSize({ width: 1280, height: 800 });
  await button('Delete agent…').click();
  dialog = page.getByRole('dialog', { name: 'Delete UsageSolo?' });
  await dialog.getByRole('button', { name: 'Delete folder' }).click();
  await side.waitFor({ state: 'detached' });
}

// Runs after the install and model tests: the fake install made a real <data dir>/ollama folder, and the real remover deletes it.
async function ollamaRemoveTest() {
  await button('Settings').click();
  const remove = button('Remove local models and Ollama');
  await remove.waitFor();
  assert.equal(await button('Install Ollama').count(), 0);
  await remove.click();
  const dialog = page.getByRole('dialog', { name: 'Remove local models and Ollama' });
  await dialog.getByText(path.join(dir, 'data', 'ollama'), { exact: false }).first().waitFor();
  await dialog.getByText('Space freed', { exact: false }).waitFor();
  await dialog.getByText('never touched', { exact: false }).waitFor();
  assert.ok(await dialog.locator('li').count() >= 1);
  // Backing out deletes nothing.
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(fs.existsSync(path.join(dir, 'data', 'ollama')), true);
  await remove.click();
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByText(/Not installed/).first().waitFor();
  await button('Install Ollama').waitFor();
  assert.equal(await remove.count(), 0);
  assert.equal(fs.existsSync(path.join(dir, 'data', 'ollama')), false);
}

// The Dashboard card is read-only: a status line and a link to Settings, no start/stop buttons.
async function homeLocalModelsTest(expected: RegExp) {
  await button(/^Dashboard/).click();
  const status = page.getByLabel('Local model server');
  await status.waitFor();
  await page.waitForFunction(({ src, flags }) => new RegExp(src, flags).test(document.querySelector('[aria-label="Local model server"]')?.textContent ?? ''), { src: expected.source, flags: expected.flags });
  const card = page.locator('section.home-card', { has: page.getByRole('heading', { name: 'Local models' }) });
  assert.equal(await card.getByRole('button', { name: /Start|Stop|Install/ }).count(), 0);
  for (const width of [1100, 760]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no horizontal overflow at ${width}px`);
  }
  await page.setViewportSize({ width: 1100, height: 800 });
  await card.getByRole('button', { name: 'Open in Settings' }).click();
  await page.getByRole('heading', { name: 'Settings' }).first().waitFor();
}

// ---- Dashboard "Tasks" card: Open and In progress across projects, and adding without opening the project ----
async function homeTasksTest() {
  const call = (name: string, args: unknown[]) => page.evaluate(async ([n, a]) => {
    const r = await (globalThis as any).helloWorld.invoke(n, a);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }, [name, args] as [string, unknown[]]);
  const mine: string[] = []; // ids to delete at the end
  const cleanup = async () => { for (const id of mine.splice(0)) await call('todoDelete', [{ id, confirm: true }]).catch(() => undefined); };
  try {
    await page.setViewportSize({ width: 1280, height: 1000 });
    const projects: { id: string; name: string }[] = (await call('getState', [])).projects;
    const p = projects[0]!;
    await button(/^Dashboard/).click();
    const card = page.locator('section.home-card', { has: page.getByRole('heading', { name: 'Tasks', level: 2 }) });
    await card.waitFor();
    const openCol = card.getByRole('group', { name: 'Open tasks' });
    const doingCol = card.getByRole('group', { name: 'In progress tasks' });
    // Add: the task starts Open, shows at once with its project name, and is on the project's own list.
    await card.getByRole('button', { name: 'Add task' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add task' });
    assert.equal(await dialog.getByLabel('Project').inputValue(), p.id); // the first project by default
    assert.equal(await dialog.getByLabel('Title').getAttribute('maxlength'), '200');
    assert.equal(await dialog.getByLabel('Details').getAttribute('maxlength'), '5000');
    await dialog.getByLabel('Title').fill('DT first');
    await dialog.getByLabel('Details').fill('some **details**');
    await dialog.getByRole('button', { name: 'Add task' }).click();
    await dialog.waitFor({ state: 'detached' });
    const row = openCol.getByRole('button', { name: /DT first/ });
    await row.waitFor();
    assert.ok((await row.innerText()).includes(p.name));
    const list: any[] = await call('todoList', [p.id]);
    const first = list.find((t) => t.title === 'DT first');
    assert.equal(first.status, 'open');
    mine.push(first.id);
    // Live: moving it elsewhere (as another page would) moves it between columns without reloading.
    await call('todoMove', [{ id: first.id, status: 'in_progress' }]);
    await doingCol.getByRole('button', { name: /DT first/ }).waitFor();
    await openCol.getByRole('button', { name: /DT first/ }).waitFor({ state: 'detached' });
    await call('todoMove', [{ id: first.id, status: 'done' }]);
    await doingCol.getByRole('button', { name: /DT first/ }).waitFor({ state: 'detached' }); // Completed is not shown
    await call('todoMove', [{ id: first.id, status: 'open' }]);
    await openCol.getByRole('button', { name: /DT first/ }).waitFor();
    // The row opens the project's Tasks page.
    await row.click();
    await page.getByRole('heading', { name: 'Tasks', level: 2, exact: true }).waitFor();
    assert.equal(await page.locator('.side .nav', { hasText: p.name }).first().getAttribute('aria-current'), 'true');
    await page.locator('[data-testid=todo-row] .todo-title', { hasText: 'DT first' }).waitFor();
    await button(/^Dashboard/).click();
    await card.waitFor();
    // The last project picked is remembered.
    if (projects.length > 1) {
      const q = projects[1]!;
      await card.getByRole('button', { name: 'Add task' }).click();
      await dialog.getByLabel('Project').selectOption(q.id);
      await dialog.getByLabel('Title').fill('DT second');
      await dialog.getByRole('button', { name: 'Add task' }).click();
      await dialog.waitFor({ state: 'detached' });
      await card.getByRole('button', { name: 'Add task' }).click();
      assert.equal(await dialog.getByLabel('Project').inputValue(), q.id);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      mine.push(...(await call('todoList', [q.id]) as any[]).filter((t) => t.title === 'DT second').map((t) => t.id));
    }
    // More than 10 in a column: 10 shown, a count, Show more / Show fewer.
    for (let i = 0; i < 12; i++) mine.push((await call('todoAdd', [{ projectId: p.id, title: `DT many ${i}` }])).id);
    const total = (await call('dashboardTasks', []) as any[]).filter((r) => r.todo.status === 'open').length;
    assert.ok(total > 10);
    const items = openCol.getByRole('listitem');
    await page.getByTestId('home-tasks-showing').waitFor();
    assert.equal(await items.count(), 10);
    assert.equal(await page.getByTestId('home-tasks-showing').innerText(), `Showing 10 of ${total}`);
    await openCol.getByRole('button', { name: /^Show \d+ more tasks? in Open$/ }).click();
    assert.equal(await items.count(), total);
    await page.getByTestId('home-tasks-showing').waitFor({ state: 'detached' });
    await openCol.getByRole('button', { name: 'Show fewer tasks in Open' }).click();
    assert.equal(await items.count(), 10);
    // No horizontal overflow, narrow and wide.
    for (const width of [760, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no overflow at ${width}px`);
      assert.ok(await card.evaluate((c) => c.scrollWidth <= c.clientWidth + 1), `Tasks card does not overflow at ${width}px`);
    }
    await page.setViewportSize({ width: 1280, height: 1000 });
    await shot('dashboard-tasks');
    // Keyboard: the dialog's fields are reachable and Escape closes it.
    await card.getByRole('button', { name: 'Add task' }).focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    // A full project (500 tasks) gives a clear error, and the dialog stays open with what was typed.
    const have = (await call('todoList', [p.id]) as any[]).length;
    await page.evaluate(async ([id, n]) => {
      for (let i = 0; i < (n as number); i++) await (globalThis as any).helloWorld.invoke('todoAdd', [{ projectId: id, title: `DT fill ${i}` }]);
    }, [p.id, 500 - have] as [string, number]);
    await card.getByRole('button', { name: 'Add task' }).click();
    await dialog.getByLabel('Project').selectOption(p.id);
    await dialog.getByLabel('Title').fill('DT one too many');
    await dialog.getByRole('button', { name: 'Add task' }).click();
    const alert = dialog.getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.innerText(), /at most 500/);
    assert.equal(await dialog.getByLabel('Title').inputValue(), 'DT one too many');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await call('todoList', [p.id]) as any[]).some((t) => t.title === 'DT one too many'), false);
  } finally {
    // Remove what this test added (the fill tasks too), so later steps see the lists they expect.
    const ps: { id: string }[] = (await call('getState', [])).projects;
    for (const q of ps) for (const t of await call('todoList', [q.id]) as any[]) if (t.title.startsWith('DT ')) await call('todoDelete', [{ id: t.id, confirm: true }]);
    mine.length = 0;
    await page.setViewportSize({ width: 1280, height: 900 });
  }
}

// ---- Tasks changed by an agent (asks first; the card shows who) ----
async function agentTodoTest() {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await page.locator('.item', { hasText: 'Implementer' }).click();
  await page.getByRole('tab', { name: 'Activity' }).click();
  await send('todo');
  const prompt = page.locator('.approval pre').first();
  await prompt.waitFor();
  assert.ok((await prompt.innerText()).includes('LAST-WORDS'), `the prompt shows the end of the text: ${(await prompt.innerText()).slice(0, 150)}`);
  assert.equal(await page.locator('.approval').getByText(/characters in total/).count(), 0);
  await button('Allow once').click();
  await page.locator('.approval pre', { hasText: 'renamed' }).waitFor();
  await button('Allow once').click();
  await page.getByText('All finished.').last().waitFor();
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  const card = page.locator('[data-testid=todo-row]', { hasText: 'Agent task, renamed' });
  await card.waitFor();
  await card.getByText('Last changed by Implementer').waitFor();
}

// ---- ask_user: an agent asks questions with clickable options (no permission; YOLO never answers) ----
async function askUserTest() {
  await page.setViewportSize({ width: 1280, height: 900 });
  const goToAgent = async () => {
    await page.locator('.side .nav', { hasText: 'sample' }).click();
    await page.locator('.item', { hasText: 'Implementer' }).click();
    await page.getByRole('tab', { name: 'Activity' }).click();
  };
  const toolText = async () => (await page.locator('details.tool', { hasText: 'ask user' }).last().textContent()) ?? '';
  const card = () => page.getByRole('region', { name: 'Question' });
  const finished = async (n: number) => { await page.getByText('All finished.').nth(n - 1).waitFor(); };
  await goToAgent();
  const before = await page.getByText('All finished.').count();

  // One question: text is plain (markup shown as typed, no image), Send needs an answer, one click picks.
  await send('askuser1');
  await card().waitFor();
  await card().getByText('Which database?', { exact: true }).waitFor();
  await card().getByText('<b>raw</b> ![x](https://example.com/x.png)').waitFor();
  assert.equal(await card().locator('img, b').count(), 1, 'only the heading is bold; no image and no raw HTML from the agent');
  assert.ok(await button('Send answers').isDisabled());
  assert.ok(await card().getByRole('textbox', { name: /Other answer/ }).isVisible());
  await button('Postgres').click();
  assert.equal(await button('Postgres').getAttribute('aria-pressed'), 'true');
  await button('Send answers').click();
  await card().waitFor({ state: 'detached' });
  await finished(before + 1);
  assert.match(await toolText(), /the user chose "Postgres"/);
  assert.match(await toolText(), /data from the user/);

  // The same question also shows in the Dashboard's Approvals, with the badge; answered there with "Other" text.
  await send('askuser1');
  await card().waitFor();
  await page.locator('.side .nav', { hasText: 'Dashboard' }).click();
  const approvals = page.getByRole('region', { name: 'Approvals' });
  await approvals.getByRole('region', { name: 'Question' }).waitFor();
  await approvals.getByText('Implementer has a question for you').waitFor();
  assert.deepEqual(await page.locator('.side .nav', { hasText: 'Dashboard' }).locator('.badge').allInnerTexts(), ['1']);
  await approvals.getByRole('button', { name: 'SQLite' }).click();
  await approvals.getByRole('textbox', { name: /Other answer/ }).fill('Something else');
  assert.equal(await approvals.getByRole('button', { name: 'SQLite' }).getAttribute('aria-pressed'), 'false', 'typing an own answer replaces the pick');
  await approvals.getByRole('button', { name: 'Send answers' }).click();
  await approvals.getByRole('region', { name: 'Question' }).waitFor({ state: 'detached' });
  await goToAgent();
  await finished(before + 2);
  assert.match(await toolText(), /wrote their own answer: "Something else"/);

  // Several questions: one picked, one skipped, one own answer.
  await send('askuser3');
  await card().waitFor();
  assert.equal(await card().locator('fieldset').count(), 3);
  await card().getByText('3 questions', { exact: false }).waitFor();
  await card().getByRole('group', { name: /Add tests/ }).getByRole('button', { name: 'No' }).click();
  await card().getByRole('textbox', { name: /Other answer to: Name it/ }).fill('Gamma');
  await button('Send answers').click();
  await card().waitFor({ state: 'detached' });
  await finished(before + 3);
  const t = await toolText();
  assert.match(t, /1\. "Which \*\*database\*\*\?": the user skipped this question/);
  assert.match(t, /2\. "Add tests\?": the user chose "No"/);
  assert.match(t, /3\. "Name it\?": the user wrote their own answer: "Gamma"/);

  // Decline.
  await send('askuser1');
  await card().waitFor();
  await button('Decline to answer').click();
  await card().waitFor({ state: 'detached' });
  await finished(before + 4);
  assert.match(await toolText(), /declined to answer/);

  // Stopping the run cancels the waiting question.
  await send('askuserwait');
  await card().waitFor();
  await button('Stop').click();
  await card().waitFor({ state: 'detached' });
  assert.equal(await page.locator('.side .nav', { hasText: 'Dashboard' }).locator('.badge').count(), 0);
}

/** Open a task card's ⋯ menu and choose an item. */
async function cardMenu(title: string, item: 'Edit' | 'Delete') {
  await button(`Actions for ${title}`).click();
  await page.getByRole('menuitem', { name: `${item} ${title}`, exact: true }).click();
}

// ---- Task list ----
async function todoTest() {
  const open = () => page.locator('[data-testid=todo-row] .todo-title').allInnerTexts();
  const done = () => page.locator('[data-testid=todo-done-row] .todo-title').allInnerTexts();
  const handle = (name: string) => page.getByRole('group', { name, exact: true }); // the whole card
  const add = async (title: string, details = '') => {
    await page.getByLabel('Task title').fill(title);
    if (details) await page.getByLabel('Task details').fill(details);
    await button('Add task').click();
    await page.locator('[data-testid=todo-row] .todo-title', { hasText: title }).first().waitFor();
  };
  await page.setViewportSize({ width: 1280, height: 1100 }); // tall: the drag below needs both rows on screen
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await page.getByRole('heading', { name: 'Tasks', level: 2, exact: true }).waitFor();
  await page.getByTestId('todo-empty-open').waitFor();
  await page.getByTestId('todo-empty-done').waitFor();
  await add('First');
  await add('Second', 'Some **bold** details <b>raw</b> ![x](http://example.invalid/x.png)');
  await add('Third');
  assert.deepEqual(await open(), ['First', 'Second', 'Third']); // new ones go last
  await page.getByTestId('todo-empty-open').waitFor({ state: 'detached' });
  // Details are Markdown, with no raw HTML and no images.
  const details = page.locator('[data-testid=todo-row]', { hasText: 'Second' }).locator('.todo-details');
  assert.equal(await details.locator('strong').innerText(), 'bold');
  assert.equal(await details.locator('b, img').count(), 0);
  // Edit.
  await cardMenu('Third', 'Edit');
  const dialog = page.getByRole('dialog', { name: 'Edit task' });
  await dialog.getByLabel('Title').fill('Third, edited');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(await open(), ['First', 'Second', 'Third, edited']);
  // Subcategory: optional plain text on the card; nothing extra when empty.
  assert.equal(await page.locator('.todo-subcategory').count(), 0);
  await cardMenu('Third, edited', 'Edit');
  await dialog.getByLabel('Subcategory').fill('<i>UI</i>');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.todo-subcategory').innerText(), '<i>UI</i>');
  assert.equal(await page.locator('.todo-subcategory i').count(), 0);
  // Drag the bottom one to the top.
  await handle('Third, edited').dragTo(page.getByTestId('todo-row').first(), { sourcePosition: { x: 10, y: 4 }, targetPosition: { x: 40, y: 2 } });
  await page.waitForFunction(() => document.querySelector('[data-testid=todo-row] .todo-title')?.textContent === 'Third, edited');
  assert.deepEqual(await open(), ['Third, edited', 'First', 'Second']);
  // Keyboard.
  await handle('Second').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await page.getByText('Second moved to position 2 of 3', { exact: true }).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid=todo-row] .todo-title')].map((e) => e.textContent).join('|') === 'Third, edited|Second|First');
  assert.deepEqual(await open(), ['Third, edited', 'Second', 'First']);
  // It was saved: leave and come back.
  await page.locator('.side .nav', { hasText: 'Dashboard' }).click();
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await page.getByTestId('todo-row').first().waitFor();
  assert.deepEqual(await open(), ['Third, edited', 'Second', 'First']);
  // Complete one, then another; the newest completed is first.
  await button('Done: Second').click();
  await page.locator('[data-testid=todo-done-row] .todo-title', { hasText: 'Second' }).waitFor();
  await button('Done: First').click();
  await page.locator('[data-testid=todo-done-row] .todo-title', { hasText: 'First' }).waitFor();
  assert.deepEqual(await open(), ['Third, edited']);
  assert.deepEqual(await done(), ['First', 'Second']);
  assert.equal(await page.getByTestId('todo-done-row').first().getByText(/^Completed /).count(), 1);
  // Reopen goes to the bottom of the open list.
  await button('Reopen Second').click();
  await page.locator('[data-testid=todo-row] .todo-title', { hasText: 'Second' }).waitFor();
  assert.deepEqual(await open(), ['Third, edited', 'Second']);
  assert.deepEqual(await done(), ['First']);
  assert.equal(await page.getByRole('region', { name: 'In progress tasks' }).count(), 1);
  // In progress column: the Move menu, dragging between columns, and the keyboard.
  const doing = () => page.locator('[data-testid=todo-doing-row] .todo-title').allInnerTexts();
  await page.getByTestId('todo-empty-doing').waitFor();
  await page.getByLabel('Move Second', { exact: true }).selectOption('in_progress');
  await page.locator('[data-testid=todo-doing-row] .todo-title', { hasText: 'Second' }).waitFor();
  assert.deepEqual(await open(), ['Third, edited']);
  assert.deepEqual(await doing(), ['Second']);
  await page.getByTestId('todo-empty-doing').waitFor({ state: 'detached' });
  await handle('Third, edited').dragTo(page.getByRole('region', { name: 'In progress tasks' }), { sourcePosition: { x: 10, y: 4 }, targetPosition: { x: 60, y: 10 } });
  await page.locator('[data-testid=todo-doing-row] .todo-title', { hasText: 'Third, edited' }).waitFor();
  assert.deepEqual(await doing(), ['Second', 'Third, edited']); // dropped at the bottom
  assert.deepEqual(await open(), []);
  await page.getByTestId('todo-empty-open').waitFor();
  await handle('Third, edited').focus(); // priority order applies in this column too
  await page.keyboard.press('Alt+ArrowUp');
  await page.getByText('Third, edited moved to position 1 of 2', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid=todo-doing-row] .todo-title')?.textContent === 'Third, edited'); // the list reloads just after the announcement
  assert.deepEqual(await doing(), ['Third, edited', 'Second']);
  await page.getByLabel('Move First', { exact: true }).selectOption('in_progress'); // completed back to a column: no longer completed
  await page.locator('[data-testid=todo-doing-row] .todo-title', { hasText: 'First' }).waitFor();
  assert.deepEqual(await doing(), ['Third, edited', 'Second', 'First']);
  await page.getByTestId('todo-empty-done').waitFor();
  await page.getByLabel('Move First', { exact: true }).selectOption('done');
  await page.locator('[data-testid=todo-done-row] .todo-title', { hasText: 'First' }).waitFor();
  assert.equal(await page.getByTestId('todo-done-row').first().getByText(/^Completed /).count(), 1);
  await page.getByLabel('Move Third, edited', { exact: true }).selectOption('open');
  await page.locator('[data-testid=todo-row] .todo-title', { hasText: 'Third, edited' }).waitFor();
  await page.getByLabel('Move Second', { exact: true }).selectOption('open');
  await page.locator('[data-testid=todo-row] .todo-title', { hasText: 'Second' }).waitFor();
  assert.deepEqual(await open(), ['Third, edited', 'Second']);
  assert.equal(await page.getByText(/Last changed by/).count(), 0); // only shown when an agent changed it
  // Long text wraps at a narrow width.
  await add('L'.repeat(190) + ' ' + 'M'.repeat(5), 'x'.repeat(400));
  await page.setViewportSize({ width: 760, height: 800 });
  const overflow = await page.evaluate(() => { const s = document.querySelector('.todos')!; const r = s.getBoundingClientRect(); const bad = [...s.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > r.right + 1).slice(0, 4).map((e) => `${e.tagName}.${e.className}`); return { d: s.scrollWidth - s.clientWidth, bad }; });
  if (overflow.d > 0) await shot('todo-narrow');
  assert.ok(overflow.d <= 0, `task list overflows by ${overflow.d}px at 760px:${overflow.bad.join(' | ')}`);
  await shot('todo-narrow');
  // Wider windows use three columns: nothing may overflow and the action buttons stay inside their card.
  for (const w of [1000, 1200]) {
    await page.setViewportSize({ width: w, height: 900 });
    const wide = await page.evaluate(() => {
      const s = document.querySelector('.todos')!; const r = s.getBoundingClientRect();
      const bad = [...s.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > r.right + 1).slice(0, 4).map((e) => `${e.tagName}.${e.className}`);
      const outside = [...s.querySelectorAll('.todo-actions')].filter((a) => { const c = a.closest('.todo')!.getBoundingClientRect(); const b = a.getBoundingClientRect(); return b.right > c.right + 1 || b.left < c.left - 1; }).length;
      return { d: s.scrollWidth - s.clientWidth, page: document.documentElement.scrollWidth - window.innerWidth, bad, outside };
    });
    if (wide.d > 0 || wide.page > 0 || wide.outside) await shot(`todo-${w}`);
    assert.ok(wide.d <= 0 && wide.page <= 0, `task list overflows at ${w}px: ${JSON.stringify(wide)}`);
    assert.equal(wide.outside, 0, `.todo-actions leaves its card at ${w}px`);
  }
  await page.setViewportSize({ width: 1280, height: 1100 });
  await shot('todo');
  // Delete asks first; Cancel keeps it.
  await page.getByLabel('Move Second', { exact: true }).selectOption('in_progress');
  await page.locator('[data-testid=todo-doing-row] .todo-title', { hasText: /^Second$/ }).waitFor();
  await page.getByLabel('Move Second', { exact: true }).selectOption('open');
  await page.locator('[data-testid=todo-doing-row] .todo-title', { hasText: /^Second$/ }).waitFor({ state: 'detached' });
  await page.locator('[data-testid=todo-row] .todo-title', { hasText: /^Second$/ }).waitFor();
  await cardMenu('Second', 'Delete');
  const confirm = page.getByRole('dialog', { name: 'Delete task' });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await confirm.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Actions for Second'); // focus returns to the ⋯ button
  assert.ok((await open()).includes('Second'));
  // Alt+Arrow inside the open menu must not reorder the card.
  const before = await open();
  await button('Actions for Second').click();
  await page.getByRole('menu').waitFor();
  await page.keyboard.press('Alt+ArrowUp');
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'detached' });
  assert.deepEqual(await open(), before);
  await cardMenu('Second', 'Delete');
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await confirm.waitFor({ state: 'detached' });
  await page.locator('[data-testid=todo-row] .todo-title', { hasText: /^Second$/ }).waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('button', { name: 'Edit First' }).count(), 0); // no visible Edit or Delete buttons any more: they are in the ⋯ menu
  await cardMenu('First', 'Delete');
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByTestId('todo-empty-done').waitFor();
  // A bad call is refused: the window's own call needs confirm: true.
  const bad = await page.evaluate(() => (globalThis as any).helloWorld.invoke('todoDelete', [{ id: 'nope' }]));
  assert.equal(bad.ok, false);
  // The add form has no status (new tasks are Open); the edit dialog has one.
  assert.equal(await page.getByLabel('Task status').count(), 0);
  await page.getByLabel('Task title').fill('Born done');
  await button('Add task').click();
  await page.locator('[data-testid=todo-row] .todo-title', { hasText: 'Born done' }).waitFor();
  await page.getByLabel('Move Born done', { exact: true }).selectOption('done');
  await page.locator('[data-testid=todo-done-row] .todo-title', { hasText: 'Born done' }).waitFor();
  await cardMenu('Born done', 'Edit');
  const ed = page.getByRole('dialog', { name: 'Edit task' });
  assert.equal(await ed.getByLabel('Status').inputValue(), 'done'); // starts at the current status
  await ed.getByLabel('Status').selectOption('in_progress');
  await ed.getByLabel('Title').fill('Born done, now doing');
  await ed.getByRole('button', { name: 'Save' }).click();
  await ed.waitFor({ state: 'detached' });
  await page.locator('[data-testid=todo-doing-row] .todo-title', { hasText: 'Born done, now doing' }).waitFor();
  await cardMenu('Born done, now doing', 'Delete');
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await confirm.waitFor({ state: 'detached' });
  await page.locator('[data-testid=todo-doing-row] .todo-title', { hasText: 'Born done' }).waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1280, height: 800 });
}

// Task cards drag from anywhere on the card, with real mouse events (down, move, up), not dragTo.
async function todoDragTest() {
  const titles = async (id: string) => (await page.locator(`[data-testid=${id}] .todo-title`).allInnerTexts()).filter((t) => /^D[xyz]$/.test(t)); // other tasks from earlier steps are ignored
  const card = (name: string) => page.getByRole('group', { name, exact: true });
  const mouseDrag = async (from: Locator, to: Locator, at: { x: number; y: number }, mid?: () => Promise<void>) => {
    await from.scrollIntoViewIfNeeded();
    const a = (await from.boundingBox())!;
    await page.mouse.move(a.x + 12, a.y + 6);
    await page.mouse.down();
    await page.mouse.move(a.x + 20, a.y + 20, { steps: 4 });
    const b = (await to.boundingBox())!;
    const y = at.y >= 0 ? b.y + at.y : b.y + b.height + at.y; // a negative y counts up from the bottom edge
    await page.mouse.move(b.x + at.x, y, { steps: 10 });
    await page.mouse.move(b.x + at.x + 1, y - 1, { steps: 2 });
    if (mid) await mid();
    await page.mouse.up();
  };
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await page.getByRole('heading', { name: 'Tasks', level: 2, exact: true }).waitFor();
  for (const t of ['Dx', 'Dy', 'Dz']) {
    await page.getByLabel('Task title').fill(t);
    await button('Add task').click();
    await page.locator('[data-testid=todo-row] .todo-title', { hasText: t }).waitFor();
  }
  assert.deepEqual(await titles('todo-row'), ['Dx', 'Dy', 'Dz']);
  // Reorder inside a column: the last card goes above the first, with a visible drop line.
  await mouseDrag(card('Dz'), card('Dx'), { x: 60, y: 3 }, async () => {
    assert.equal(await page.locator('.todo-card.drop-before').count(), 1);
  });
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid=todo-row] .todo-title')].map((e) => e.textContent).filter((t) => /^D[xyz]$/.test(t!))[0] === 'Dz');
  assert.deepEqual(await titles('todo-row'), ['Dz', 'Dx', 'Dy']);
  // To another column (onto the column's empty area), then to Completed, then back between two cards.
  const doing = page.getByRole('region', { name: 'In progress tasks' });
  await mouseDrag(card('Dx'), doing, { x: 80, y: 20 }, async () => { assert.equal(await page.locator('.todo-col.drop-target').count(), 1); });
  await page.locator('[data-testid=todo-doing-row] .todo-title', { hasText: 'Dx' }).waitFor();
  assert.deepEqual(await titles('todo-row'), ['Dz', 'Dy']);
  await mouseDrag(card('Dy'), page.getByRole('region', { name: 'Completed tasks' }), { x: 80, y: 20 });
  await page.locator('[data-testid=todo-done-row] .todo-title', { hasText: 'Dy' }).waitFor();
  await mouseDrag(card('Dz'), card('Dx'), { x: 60, y: 3 }); // onto the top half of a card in another column: lands before it
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=todo-doing-row]').length === 2);
  assert.deepEqual(await titles('todo-doing-row'), ['Dz', 'Dx']);
  await mouseDrag(card('Dy'), card('Dx'), { x: 60, y: -4 }); // from Completed, onto the lower half: lands after it
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=todo-doing-row]').length === 3);
  assert.deepEqual(await titles('todo-doing-row'), ['Dz', 'Dx', 'Dy']);
  assert.deepEqual(await titles('todo-row'), []);
  // Saved: it is still so after a reload of the list.
  await page.locator('.side .nav', { hasText: 'Dashboard' }).click();
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await page.getByTestId('todo-doing-row').first().waitFor();
  assert.deepEqual(await titles('todo-doing-row'), ['Dz', 'Dx', 'Dy']);
  // No tooltip over the whole card; a lost window focus mid-drag clears the drag, and the card can be dragged again.
  assert.equal(await card('Dz').getAttribute('title'), null);
  await mouseDrag(card('Dz'), card('Dx'), { x: 60, y: 3 }, async () => {
    assert.equal(await page.locator('.todo-card.dragging').count(), 1);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    assert.equal(await page.locator('.todo-card.dragging').count(), 0);
  });
  assert.equal(await page.locator('.todo-card.dragging').count(), 0);
  assert.equal(await card('Dz').getAttribute('draggable'), 'true');
  // A press on a button or the menu does not start a drag; the buttons still work.
  await card('Dx').getByRole('combobox').focus();
  await button('Done: Dx').click();
  await page.locator('[data-testid=todo-done-row] .todo-title', { hasText: 'Dx' }).waitFor();
  assert.deepEqual(await titles('todo-doing-row'), ['Dz', 'Dy']);
  // Clean up with the user's own delete.
  for (const t of ['Dz', 'Dy']) { await cardMenu(t, 'Delete'); await page.getByRole('dialog', { name: 'Delete task' }).getByRole('button', { name: 'Delete', exact: true }).click(); await page.locator('.todo-title', { hasText: new RegExp(`^${t}$`) }).waitFor({ state: 'detached' }); }
  await cardMenu('Dx', 'Delete');
  await page.getByRole('dialog', { name: 'Delete task' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByTestId('todo-empty-done').waitFor();
  await page.setViewportSize({ width: 1280, height: 800 });
}

// The ⋯ menu on task cards, and long details that collapse.
async function todoMenuTest() {
  const card = (name: string) => page.getByRole('group', { name, exact: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await page.getByRole('heading', { name: 'Tasks', level: 2, exact: true }).waitFor();
  const lines = Array.from({ length: 14 }, (_, i) => `longline${i + 1}`).join('\n\n');
  for (const [t, d] of [['Mx', 'short text'], ['My', lines]] as [string, string][]) {
    await page.getByLabel('Task title').fill(t);
    await page.getByLabel('Task details').fill(d);
    await button('Add task').click();
    await page.locator('[data-testid=todo-row] .todo-title', { hasText: new RegExp(`^${t}$`) }).waitFor();
  }
  const order = () => page.locator('[data-testid=todo-row] .todo-title').allInnerTexts().then((a) => a.filter((x) => /^M[xy]$/.test(x)));
  // No visible Edit or Delete buttons; the ⋯ button sits at the top right of the card, with no border.
  assert.equal(await card('Mx').getByRole('button', { name: /^(Edit|Delete)/ }).count(), 0);
  const cb = (await card('Mx').boundingBox())!, mb = (await button('Actions for Mx').boundingBox())!;
  assert.ok(cb.x + cb.width - (mb.x + mb.width) < 24 && mb.y - cb.y < 24, `⋯ is at the top right of the card: ${JSON.stringify({ cb, mb })}`);
  for (const label of ['Actions for Mx', 'Actions for column Open']) {
    assert.equal(await button(label).evaluate((el) => getComputedStyle(el).borderTopWidth), '0px', `${label} has no border`);
  }
  const titleBox = (await card('Mx').locator('.todo-title').boundingBox())!;
  assert.ok(titleBox.x + titleBox.width <= mb.x + 1, 'the title does not run under the ⋯ button');
  // Keyboard: Enter opens, arrows move, Escape closes and returns focus; Space opens too.
  await button('Actions for Mx').focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: 'Mx actions' });
  await menu.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Edit Mx');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Delete Mx');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Edit Mx');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Actions for Mx');
  await page.keyboard.press('Space');
  await menu.waitFor();
  await page.mouse.click(5, 5); // a click elsewhere closes it
  await menu.waitFor({ state: 'detached' });
  // The ⋯ button does not start a drag.
  const b = (await button('Actions for Mx').boundingBox())!, target = (await card('My').boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + 40, target.y + 10, { steps: 8 });
  assert.equal(await page.locator('.todo-card.dragging').count(), 0);
  await page.mouse.up();
  await menu.waitFor({ state: 'detached' });
  assert.deepEqual(await order(), ['Mx', 'My']);
  // The ⋯ buttons (card and column header) show only on hover, keyboard focus, or while their menu is open.
  // The test window reports no hover support (matchMedia('(hover: none)') is true), so the touch rule applies as it is: the buttons are visible.
  assert.equal(await page.evaluate(() => matchMedia('(hover: none)').matches), true);
  assert.equal(await button('Actions for Mx').evaluate((el) => getComputedStyle(el).opacity), '1', 'visible without hover support');
  // Then take that one rule out of the page's styles to check the hover behaviour of a real mouse.
  const dropTouchRule = await page.evaluate(() => {
    let n = 0;
    for (const sheet of [...document.styleSheets]) for (let i = sheet.cssRules.length - 1; i >= 0; i--) {
      const r = sheet.cssRules[i];
      if (r instanceof CSSMediaRule && r.conditionText.replace(/\s/g, '') === '(hover:none)' && r.cssText.includes('todo-menu-btn')) { sheet.deleteRule(i); n++; }
    }
    return n;
  });
  assert.equal(dropTouchRule, 1);
  const opacityOf = (label: string) => button(label).evaluate((el) => getComputedStyle(el).opacity);
  for (const [label, host, menuName] of [['Actions for Mx', card('Mx'), 'Mx actions'], ['Actions for column Open', page.locator('.todo-col-head', { hasText: /^Open/ }).first(), 'Open column actions']] as const) {
    await page.mouse.move(2, 2);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    assert.equal(await opacityOf(label), '0', `${label} is hidden when not hovered`);
    await host.hover();
    assert.equal(await opacityOf(label), '1', `${label} shows on hover`);
    await page.mouse.move(2, 2);
    assert.equal(await opacityOf(label), '0', `${label} hides again`);
    await button(label).focus();
    assert.equal(await opacityOf(label), '1', `${label} shows on keyboard focus`);
    await page.keyboard.press('Enter');
    const pop = page.getByRole('menu', { name: menuName });
    await pop.waitFor();
    await pop.hover(); // pointer leaves the card/header onto the menu
    assert.equal(await opacityOf(label), '1', `${label} stays while the menu is open`);
    await page.keyboard.press('Escape');
    await pop.waitFor({ state: 'detached' });
  }
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(2, 2);
  // The menu is not cut off, at a narrow width and at a short window.
  for (const [w, h] of [[760, 700], [1280, 420]] as [number, number][]) {
    await page.setViewportSize({ width: w, height: h });
    for (const t of ['Mx', 'My']) {
      await button(`Actions for ${t}`).scrollIntoViewIfNeeded();
      await button(`Actions for ${t}`).click();
      const m = (await page.getByRole('menu', { name: `${t} actions` }).boundingBox())!;
      assert.ok(m.x >= 0 && m.y >= 0 && m.x + m.width <= w && m.y + m.height <= h, `menu cut off at ${w}x${h}: ${JSON.stringify(m)}`);
      await page.keyboard.press('Escape');
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  // Details: short ones show in full with no control; long ones show a short preview with Expand / Collapse.
  assert.equal(await card('Mx').getByRole('button', { name: /details of/ }).count(), 0);
  const det = card('My').locator('.todo-details');
  const expand = button('Show more details of My');
  await expand.waitFor();
  // It looks like a link with a chevron, not like the bordered Done / Move controls.
  const look = await expand.evaluate((el) => { const s = getComputedStyle(el), t = getComputedStyle(el.querySelector('span')!); return { border: s.borderTopWidth, bg: s.backgroundColor, underline: t.textDecorationLine, svg: el.querySelectorAll('svg').length, text: el.textContent }; });
  assert.deepEqual({ ...look, border: parseFloat(look.border) }, { border: 0, bg: 'rgba(0, 0, 0, 0)', underline: 'underline', svg: 1, text: 'Show more' });
  assert.equal(await expand.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.getByRole('button', { name: 'Expand details of My' }).count(), 0);
  const small = (await det.boundingBox())!.height;
  assert.ok(small < 110, `preview is short (${small}px)`);
  // Text can still be selected, and doing so does not drag.
  await det.getByText('longline1', { exact: true }).dblclick({ position: { x: 12, y: 8 } }); // on the word, not the empty space after it
  assert.ok((await page.evaluate(() => window.getSelection()?.toString() ?? '')).includes('longline1'));
  assert.equal(await page.locator('.todo-card.dragging').count(), 0);
  await expand.click();
  const collapse = button('Show less details of My');
  assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
  assert.equal(await collapse.textContent(), 'Show less');
  assert.ok((await det.boundingBox())!.height > small + 100);
  assert.equal(await card('My').getAttribute('draggable'), 'true');
  assert.deepEqual(await order(), ['Mx', 'My']); // expanding is not a drag
  await shot('todo-expanded');
  await page.setViewportSize({ width: 760, height: 800 });
  assert.equal(await page.evaluate(() => document.querySelector('.todos')!.scrollWidth - document.querySelector('.todos')!.clientWidth) <= 0, true);
  await collapse.click();
  await expand.waitFor();
  assert.ok((await det.boundingBox())!.height < 110);
  // Keyboard: Enter and Space on the focused control toggle it; pressing it does not start a drag.
  await expand.focus();
  await page.keyboard.press('Enter');
  await collapse.waitFor();
  await page.keyboard.press('Space');
  await expand.waitFor();
  const eb = (await expand.boundingBox())!, tb = (await card('Mx').boundingBox())!;
  await page.mouse.move(eb.x + eb.width / 2, eb.y + eb.height / 2);
  await page.mouse.down();
  await page.mouse.move(tb.x + 40, tb.y + 10, { steps: 8 });
  assert.equal(await page.locator('.todo-card.dragging').count(), 0);
  await page.mouse.up();
  await expand.waitFor(); // the press toggled nothing by itself being dragged; still collapsed
  assert.deepEqual(await order(), ['Mx', 'My']);
  // Expanded state is not saved: expand, leave, come back.
  await expand.click();
  await page.locator('.side .nav', { hasText: 'Dashboard' }).click();
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await button('Show more details of My').waitFor();
  // Clean up.
  for (const t of ['Mx', 'My']) {
    await cardMenu(t, 'Delete');
    await page.getByRole('dialog', { name: 'Delete task' }).getByRole('button', { name: 'Delete', exact: true }).click();
    await page.locator('.todo-title', { hasText: new RegExp(`^${t}$`) }).waitFor({ state: 'detached' });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

// Custom task columns: add, rename, reorder by mouse and keyboard, delete (cards move to Open), the cap, and many columns at a narrow width.
async function todoColumnsTest() {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await page.getByRole('heading', { name: 'Tasks', level: 2, exact: true }).waitFor();
  const names = () => page.locator('.todo-col > .todo-col-head h3').evaluateAll((els) => els.map((e) => (e.firstChild?.textContent ?? '').trim()));
  const head = (n: string) => page.locator('.todo-col-head', { has: page.locator('h3', { hasText: n }) }).first();
  const addCol = async (n: string) => { await page.getByLabel('New column name').fill(n); await button('Add column').click(); await page.locator('.todo-col-head h3', { hasText: n }).first().waitFor(); };
  assert.deepEqual(await names(), ['Open', 'In progress', 'Completed']);
  await addCol('Review');
  await addCol('<b>QA</b>');
  assert.deepEqual(await names(), ['Open', 'In progress', 'Completed', 'Review', '<b>QA</b>']);
  assert.equal(await page.locator('.todo-col-head b').count(), 0); // column names are plain text
  // A duplicate name is refused with a message, nothing is added.
  await page.getByLabel('New column name').fill('review');
  await button('Add column').click();
  await page.getByRole('alert').filter({ hasText: /already a column/ }).waitFor();
  await page.getByLabel('New column name').fill('');
  // A card moves into a custom column with the Move menu, and back.
  await page.getByLabel('Task title').fill('Colcard');
  await button('Add task').click();
  await page.locator('[data-testid=todo-row] .todo-title', { hasText: 'Colcard' }).waitFor();
  const optionTexts = await page.getByLabel('Move Colcard', { exact: true }).locator('option').allInnerTexts();
  assert.deepEqual(optionTexts, ['Open', 'In progress', 'Completed', 'Review', '<b>QA</b>']);
  await page.getByLabel('Move Colcard', { exact: true }).selectOption({ label: 'Review' });
  await page.locator('[data-testid=todo-col-row] .todo-title', { hasText: 'Colcard' }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Review tasks' }).getByText('Colcard').count(), 1);
  // Real mouse: drag the Review heading in front of Open. (A wide window, so all five columns are on screen at once.)
  await page.setViewportSize({ width: 1900, height: 1000 });
  const drag = async (from: string, to: string, side: 'left' | 'right') => {
    await head(from).scrollIntoViewIfNeeded(); // the board may be below the fold
    await page.evaluate(() => { for (const el of document.querySelectorAll('.todo-cols')) el.scrollLeft = 0; }); // an earlier step may have scrolled the board sideways
    const a = (await head(from).locator('h3').boundingBox())!, t = (await page.getByRole('region', { name: `${to} tasks` }).boundingBox())!;
    await page.mouse.move(a.x + 6, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + 20, a.y + a.height / 2 + 6, { steps: 4 });
    await page.mouse.move(side === 'left' ? t.x + 10 : t.x + t.width - 10, t.y + 40, { steps: 10 });
    await page.locator('.todo-col.col-drop-before, .todo-col.col-drop-after').first().waitFor(); // the drop line shows
    await page.mouse.up();
  };
  await drag('Review', 'Open', 'left');
  await page.waitForFunction(() => document.querySelector('.todo-col-head h3')?.firstChild?.textContent?.trim() === 'Review');
  assert.deepEqual(await names(), ['Review', 'Open', 'In progress', 'Completed', '<b>QA</b>']);
  assert.equal(await page.getByRole('region', { name: 'Review tasks' }).getByText('Colcard').count(), 1); // its card went with it
  await drag('Review', 'Completed', 'right'); // a built-in column may be passed too
  await page.waitForFunction(() => document.querySelectorAll('.todo-col-head h3')[3]?.firstChild?.textContent?.trim() === 'Review');
  assert.deepEqual(await names(), ['Open', 'In progress', 'Completed', 'Review', '<b>QA</b>']);
  await page.setViewportSize({ width: 1280, height: 900 });
  // The order is saved: leave and come back.
  await page.locator('.side .nav', { hasText: 'Dashboard' }).click();
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await page.locator('.todo-col-head h3', { hasText: 'Review' }).waitFor();
  assert.deepEqual(await names(), ['Open', 'In progress', 'Completed', 'Review', '<b>QA</b>']);
  // Keyboard: Alt+Left / Alt+Right on a focused heading; focus stays on it.
  await head('Review').focus();
  await page.keyboard.press('Alt+ArrowLeft');
  await page.waitForFunction(() => document.querySelectorAll('.todo-col-head h3')[2]?.firstChild?.textContent?.trim() === 'Review');
  assert.deepEqual(await names(), ['Open', 'In progress', 'Review', 'Completed', '<b>QA</b>']);
  await page.waitForFunction(() => (document.activeElement as HTMLElement | null)?.classList.contains('todo-col-head') && document.activeElement?.textContent?.startsWith('Review'));
  await page.keyboard.press('Alt+ArrowRight');
  await page.waitForFunction(() => document.querySelectorAll('.todo-col-head h3')[3]?.firstChild?.textContent?.trim() === 'Review');
  await page.keyboard.press('Alt+ArrowRight'); // QA is last: Review goes to the end
  await page.waitForFunction(() => document.querySelectorAll('.todo-col-head h3')[4]?.firstChild?.textContent?.trim() === 'Review');
  await page.keyboard.press('Alt+ArrowRight'); // already last: nothing happens
  assert.deepEqual(await names(), ['Open', 'In progress', 'Completed', '<b>QA</b>', 'Review']);
  // The column menu: move left/right, rename, delete (custom only).
  await button('Actions for column Open').click();
  assert.deepEqual((await page.getByRole('menuitem').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ')), ['Move right', 'Delete column Built-in column']); // built-in: no Rename, Delete column shown but off, and no Move left on the first
  await page.keyboard.press('Escape');
  await button('Actions for column Review').click();
  assert.deepEqual(await page.getByRole('menuitem').allInnerTexts(), ['Move left', 'Rename', 'Delete column']);
  await page.getByRole('menuitem', { name: 'Move column Review left' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.todo-col-head h3')[3]?.firstChild?.textContent?.trim() === 'Review');
  await button('Actions for column Review').click();
  await page.getByRole('menuitem', { name: 'Rename column Review' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename column' });
  await rename.getByLabel('Name').fill('open');
  await rename.getByRole('button', { name: 'Save' }).click();
  await rename.getByRole('alert').waitFor(); // a built-in name is taken
  await rename.getByLabel('Name').fill('Checking');
  await rename.getByRole('button', { name: 'Save' }).click();
  await rename.waitFor({ state: 'detached' });
  await page.locator('.todo-col-head h3', { hasText: 'Checking' }).waitFor();
  assert.deepEqual(await names(), ['Open', 'In progress', 'Completed', 'Checking', '<b>QA</b>']);
  assert.equal(await page.getByRole('region', { name: 'Checking tasks' }).getByText('Colcard').count(), 1);
  // Delete: asks first, and says what happens to the cards; cancel changes nothing.
  await button('Actions for column Checking').click();
  await page.getByRole('menuitem', { name: 'Delete column Checking' }).click();
  const del = page.getByRole('dialog', { name: 'Delete column' });
  assert.match(await del.innerText(), /Its 1 task will move to the bottom of Open/);
  await del.getByRole('button', { name: 'Cancel' }).click();
  await del.waitFor({ state: 'detached' });
  assert.deepEqual(await names(), ['Open', 'In progress', 'Completed', 'Checking', '<b>QA</b>']);
  await button('Actions for column Checking').click();
  await page.getByRole('menuitem', { name: 'Delete column Checking' }).click();
  await del.getByRole('button', { name: 'Delete column' }).click();
  await page.locator('.todo-col-head h3', { hasText: 'Checking' }).waitFor({ state: 'detached' });
  assert.deepEqual(await names(), ['Open', 'In progress', 'Completed', '<b>QA</b>']);
  await page.locator('[data-testid=todo-row] .todo-title', { hasText: 'Colcard' }).waitFor(); // the card is in Open, not deleted
  // The cap: 10 columns, then the form is off.
  for (let i = 1; (await names()).length < 10; i++) await addCol(`Extra ${i}`);
  assert.equal(await page.getByLabel('New column name').isDisabled(), true);
  assert.equal(await button('Add column').isDisabled(), true);
  // Many columns at 760px: the board scrolls inside itself; the page does not.
  for (const w of [760, 1600]) {
    await page.setViewportSize({ width: w, height: 800 });
    const m = await page.evaluate(() => {
      const board = document.querySelector<HTMLElement>('[data-testid=todo-board]')!, todos = document.querySelector<HTMLElement>('.todos')!, de = document.documentElement;
      return { boardScroll: board.scrollWidth > board.clientWidth, boardRight: board.getBoundingClientRect().right, win: window.innerWidth, todosOver: todos.scrollWidth - todos.clientWidth, pageOver: de.scrollWidth - de.clientWidth, overflowX: getComputedStyle(board).overflowX };
    });
    assert.equal(m.overflowX, 'auto');
    assert.ok(m.boardScroll, `ten columns need sideways scrolling at ${w}px`);
    assert.ok(m.boardRight <= m.win + 1 && m.todosOver <= 0 && m.pageOver <= 0, `page overflows at ${w}px: ${JSON.stringify(m)}`);
    await shot(`todo-columns-${w}`);
  }
  await page.setViewportSize({ width: 760, height: 800 });
  await page.evaluate(() => { document.querySelector('[data-testid=todo-board]')!.scrollLeft = 100000; });
  await page.getByRole('region', { name: 'Extra 6 tasks' }).scrollIntoViewIfNeeded();
  assert.ok(await page.getByRole('region', { name: 'Extra 6 tasks' }).isVisible());
  await page.setViewportSize({ width: 1280, height: 900 });
  // Clean up: delete every custom column and the card.
  for (let n = (await names()).length; n > 3; n--) {
    const custom = (await names()).slice(3).find(() => true)!;
    await button(`Actions for column ${custom}`).click();
    await page.getByRole('menuitem', { name: `Delete column ${custom}` }).click();
    await page.getByRole('dialog', { name: 'Delete column' }).getByRole('button', { name: 'Delete column' }).click();
    await page.locator('.todo-col-head h3', { hasText: custom }).first().waitFor({ state: 'detached' });
  }
  assert.deepEqual(await names(), ['Open', 'In progress', 'Completed']);
  await cardMenu('Colcard', 'Delete');
  await page.getByRole('dialog', { name: 'Delete task' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await page.locator('.todo-title', { hasText: /^Colcard$/ }).waitFor({ state: 'detached' });
}

// A column with more than 10 cards, and the column menu's "Delete column".
async function todoLongColumnTest() {
  await page.setViewportSize({ width: 1280, height: 2600 }); // tall, so ten cards and the board's top are all on screen for the mouse drags
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await page.getByRole('heading', { name: 'Tasks', level: 2, exact: true }).waitFor();
  const open =page.getByRole('region', { name: 'Open tasks' });
  const all = Array.from({ length: 13 }, (_, i) => `L${String(i + 1).padStart(2, '0')}`);
  const base = Number(await open.locator('.todo-col-head small').innerText()); // cards left by earlier steps stay where they are
  for (const [i, t] of all.entries()) {
    await page.getByLabel('Task title').fill(t);
    await button('Add task').click();
    await page.waitForFunction((n) => document.querySelector('[aria-label="Open tasks"] .todo-col-head small')?.textContent === String(n), base + i + 1);
  }
  const total = base + all.length;
  assert.equal(await open.locator('.todo-card').count(), total); // adding a card opens the column, so the new card is never hidden
  await open.getByRole('button', { name: 'Show fewer cards in Open' }).click();
  const hiddenCount = total - 10;
  // 10 cards, the count, and a link-style control with a chevron.
  assert.equal((await open.locator('.todo-card').count()), 10);
  assert.equal(await open.getByTestId('todo-showing').innerText(), `Showing 10 of ${total}`);
  const more = open.getByRole('button', { name: `Show ${hiddenCount} more cards in Open` });
  assert.equal(await more.innerText(), `Show ${hiddenCount} more cards`);
  const look = await more.evaluate((el) => ({ border: parseFloat(getComputedStyle(el).borderTopWidth), underline: getComputedStyle(el.querySelector('span')!).textDecorationLine, svg: el.querySelectorAll('svg').length }));
  assert.deepEqual(look, { border: 0, underline: 'underline', svg: 1 });
  assert.equal(await page.getByRole('region', { name: 'In progress tasks' }).getByTestId('todo-showing').count(), 0); // other columns have nothing hidden
  // Keyboard: move the 10th card down across the boundary; the column opens so it stays visible.
  const tenth = (await open.locator('.todo-card .todo-title').allInnerTexts())[9]!;
  await open.getByRole('group', { name: tenth, exact: true }).focus();
  const before = await open.locator('.todo-card .todo-title').allInnerTexts();
  await page.keyboard.press('Alt+ArrowDown');
  await page.waitForFunction(([n, t]) => document.querySelectorAll('[aria-label="Open tasks"] .todo-card .todo-title')[10]?.textContent === t && document.querySelectorAll('[aria-label="Open tasks"] .todo-card').length === n, [total, tenth] as [number, string]);
  const after = await open.locator('.todo-card .todo-title').allInnerTexts();
  const expected = [...before.slice(0, 9)]; // the 10th and the 11th swap
  const full = after; assert.equal(full.length, total);
  assert.deepEqual(full.slice(0, 9), expected);
  assert.equal(full[10], tenth);
  assert.equal(await open.getByRole('button', { name: 'Show fewer cards in Open' }).innerText(), 'Show fewer cards');
  assert.equal(await open.getByTestId('todo-showing').count(), 0);
  // Show fewer, then more again; the order is kept.
  await open.getByRole('button', { name: 'Show fewer cards in Open' }).click();
  assert.equal(await open.locator('.todo-card').count(), 10);
  assert.deepEqual(await open.locator('.todo-card .todo-title').allInnerTexts(), full.slice(0, 10));
  // Mouse drag onto a visible card in the long column: lands at that place in the full list; nothing is lost.
  const last = (await open.locator('.todo-card .todo-title').allInnerTexts()).at(-1)!;
  const dragged = full[0]!;
  const from = (await open.getByRole('group', { name: dragged, exact: true }).boundingBox())!, to = (await open.getByRole('group', { name: last, exact: true }).boundingBox())!;
  await page.mouse.move(from.x + 12, from.y + 6);
  await page.mouse.down();
  await page.mouse.move(from.x + 20, from.y + 20, { steps: 4 });
  await page.mouse.move(to.x + 30, to.y + to.height - 4, { steps: 10 });
  await page.mouse.move(to.x + 31, to.y + to.height - 5, { steps: 2 });
  await page.locator('.todo-card.drop-after').first().waitFor({ timeout: 3000 });
  await page.mouse.up();
  await page.waitForFunction((t) => document.querySelectorAll('[aria-label="Open tasks"] .todo-card .todo-title')[9]?.textContent === t, dragged);
  await more.waitFor();
  await more.click();
  const dropped = await open.locator('.todo-card .todo-title').allInnerTexts();
  assert.deepEqual([...dropped].sort(), [...full].sort());
  assert.deepEqual(dropped, [...full.slice(1, 10), dragged, ...full.slice(10)]);
  await open.getByRole('button', { name: 'Show fewer cards in Open' }).click();
  // Dropping on the column itself (not a card) lands at the top when cards are hidden.
  const target = dropped[9]!;
  const f2 = (await open.getByRole('group', { name: target, exact: true }).boundingBox())!, colBox = (await open.boundingBox())!;
  await page.mouse.move(f2.x + 12, f2.y + 6);
  await page.mouse.down();
  await page.mouse.move(f2.x + 20, f2.y + 20, { steps: 4 });
  await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + 20, { steps: 10 }); // over the column heading
  await page.mouse.up();
  await page.waitForFunction((t) => document.querySelector('[aria-label="Open tasks"] .todo-card .todo-title')?.textContent === t, target);
  await open.getByRole('button', { name: new RegExp(`^Show \\d+ more cards in Open`) }).click();
  assert.deepEqual((await open.locator('.todo-card .todo-title').allInnerTexts()).slice(0, 11), [target, ...dropped.slice(0, 9), ...dropped.slice(10, 11)]);
  // Expanded state is not saved.
  await page.locator('.side .nav', { hasText: 'Dashboard' }).click();
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Tasks').click();
  await open.getByTestId('todo-showing').waitFor();
  // Move menu into a collapsed column with hidden cards: the column opens so the moved card (at the bottom) is visible.
  await page.getByLabel('Task title').fill('MV');
  await button('Add task').click();
  await page.getByLabel('Move MV', { exact: true }).selectOption({ label: 'In progress' });
  await page.getByRole('region', { name: 'In progress tasks' }).getByText('MV', { exact: true }).waitFor();
  await open.getByRole('button', { name: 'Show fewer cards in Open' }).click();
  await open.getByTestId('todo-showing').waitFor();
  await page.getByLabel('Move MV', { exact: true }).selectOption({ label: 'Open' });
  await open.getByText('MV', { exact: true }).waitFor({ timeout: 3000 });
  assert.equal(await open.getByTestId('todo-showing').count(), 0);
  // The column menu: Delete column is off for the three built-in columns, with its reason.
  for (const c of ['Open', 'In progress', 'Completed']) {
    await button(`Actions for column ${c}`).click();
    const item = page.getByRole('menuitem', { name: new RegExp(`^Delete column ${c}`) });
    assert.equal(await item.getAttribute('aria-disabled'), 'true');
    assert.match(await item.innerText(), /Built-in column/);
    await item.click({ force: true }); // does nothing, and the menu stays
    await page.getByRole('menu', { name: `${c} column actions` }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('dialog', { name: 'Delete column' }).count(), 0);
  }
  // A custom column called Validation with cards: confirm says how many move; they land in Open.
  await page.getByLabel('New column name').fill('Validation');
  await button('Add column').click();
  await page.locator('.todo-col-head h3', { hasText: 'Validation' }).waitFor();
  for (const t of ['V1', 'V2']) {
    await page.getByLabel('Task title').fill(t);
    await button('Add task').click();
    await page.getByLabel(`Move ${t}`, { exact: true }).selectOption({ label: 'Validation' });
    await page.getByRole('region', { name: 'Validation tasks' }).getByText(t, { exact: true }).waitFor();
  }
  await button('Actions for column Validation').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Move column Validation left' }).waitFor();
  await page.keyboard.press('ArrowDown'); // Rename
  await page.keyboard.press('ArrowDown'); // Delete column
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Delete column Validation');
  await page.keyboard.press('Enter');
  const del = page.getByRole('dialog', { name: 'Delete column' });
  assert.match(await del.innerText(), /Its 2 tasks will move to the bottom of Open\. No task is deleted\./);
  await page.keyboard.press('Escape');
  await del.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Actions for column Validation'); // focus returns to the menu button
  await button('Actions for column Validation').click();
  await page.getByRole('menuitem', { name: 'Delete column Validation' }).click();
  await del.getByRole('button', { name: 'Delete column' }).click();
  await page.locator('.todo-col-head h3', { hasText: 'Validation' }).waitFor({ state: 'detached' });
  await page.getByRole('region', { name: 'Open tasks' }).getByText('V2', { exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Open tasks' }).getByText('V1', { exact: true }).count(), 1);
  await shot('todo-long-column');
  // Clean up every card this step made.
  for (const t of [...all, 'V1', 'V2']) {
    if (await button(`Actions for ${t}`).count() === 0) {
      const b = page.getByRole('button', { name: /^Show \d+ more cards in |^Show fewer cards in / });
      for (let i = 0; i < 4 && await button(`Actions for ${t}`).count() === 0 && await b.count() > 0; i++) await b.first().click();
    }
    await cardMenu(t, 'Delete');
    await page.getByRole('dialog', { name: 'Delete task' }).getByRole('button', { name: 'Delete', exact: true }).click();
    await page.locator('.todo-title', { hasText: new RegExp(`^${t}$`) }).waitFor({ state: 'detached' });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

// ---- Project files ----
async function docScaleTest() {
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Project').click();
  await button('Edit').click();
  const long = 'x'.repeat(400);
  await page.getByLabel('Project doc', { exact: true }).fill(`# scale\n\n${long}\n\n\`\`\`\n${long}\n\`\`\`\n`);
  await button('Save doc').click();
  const view = page.locator('.doc-view');
  await view.waitFor();
  const measure = () => page.evaluate(() => {
    const d = document.querySelector('.doc')!; const v = document.querySelector('.doc-view')!.getBoundingClientRect();
    return { w: v.width, h: v.height, over: d.scrollWidth - d.clientWidth, page: document.documentElement.scrollWidth - window.innerWidth };
  });
  const sizes: Record<number, { w: number; h: number }> = {};
  for (const [width, height] of [[1600, 1000], [760, 600]] as const) {
    await page.setViewportSize({ width, height });
    const m = await measure();
    assert.ok(m.over <= 0 && m.page <= 0, `doc viewing overflows at ${width}px: ${JSON.stringify(m)}`);
    assert.ok(m.h >= height * 0.35, `doc box is ${m.h}px tall in a ${height}px window`);
    sizes[width] = m;
  }
  assert.ok(sizes[1600]!.w > sizes[760]!.w + 500, `doc box width does not follow the window: ${sizes[1600]!.w} vs ${sizes[760]!.w}`);
  await button('Edit').click();
  const box = page.getByLabel('Project doc', { exact: true });
  const editSizes: Record<number, { w: number; h: number }> = {};
  for (const [width, height] of [[1600, 1000], [760, 600]] as const) {
    await page.setViewportSize({ width, height });
    const m = await page.evaluate(() => {
      const d = document.querySelector('.doc')!; const t = document.querySelector('textarea[aria-label="Project doc"]')!.getBoundingClientRect();
      return { w: t.width, h: t.height, over: d.scrollWidth - d.clientWidth, page: document.documentElement.scrollWidth - window.innerWidth };
    });
    assert.ok(m.over <= 0 && m.page <= 0, `doc editor overflows at ${width}px: ${JSON.stringify(m)}`);
    editSizes[width] = m;
  }
  assert.ok(editSizes[1600]!.w > editSizes[760]!.w + 500 && editSizes[1600]!.h > editSizes[760]!.h,'doc editor does not follow the window');
  await box.waitFor();
  await button('Cancel').click();
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function chatCallsWidthTest() {
  const measure =(sel: string, inner: string) => page.evaluate(([s, i]) => {
    const sc = document.querySelector(s!)!; const c = sc.querySelector(i!)!.getBoundingClientRect();
    const cs = getComputedStyle(sc); const avail = sc.clientWidth - parseFloat(cs.paddingLeft!) - parseFloat(cs.paddingRight!);
    const comp = document.querySelector('.composer')?.getBoundingClientRect();
    return { w: c.width, avail, page: document.documentElement.scrollWidth - window.innerWidth, comp: comp ? comp.width : null };
  }, [sel, inner]);
  for (const view of ['chat', 'calls'] as const) {
    if (view === 'chat') { await page.locator('.item', { hasText: 'Implementer' }).click(); await page.locator('.run').first().waitFor(); }
    else { await button('Calls').click(); await page.locator('.call').first().waitFor(); }
    const widths: number[] = [];
    for (const [width, height] of [[1600, 900], [760, 700]] as const) {
      await page.setViewportSize({ width, height });
      const m = await measure('.pane .scroll', view === 'chat' ? '.run' : '.call');
      const wide = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1).slice(0, 6).map((e) => `${e.tagName}.${e.className}:${Math.round(e.getBoundingClientRect().right)}`));
      assert.ok(m.page <= 0, `${view} page overflows at ${width}px: ${JSON.stringify(m)} ${wide}`);
      assert.ok(m.w >= m.avail - 2, `${view} content is ${m.w}px of ${m.avail}px at ${width}px`);
      if (view === 'chat') {
        assert.ok(m.comp !== null && m.comp > 200, `message input too narrow at ${width}px: ${m.comp}`);
      }
      widths.push(m.w);
    }
    assert.ok(widths[0]! > widths[1]! + 500, `${view} width does not follow the window: ${widths}`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function projectFilesTest() {
  const rows = () => page.getByTestId('file-row');
  const names = () => page.locator('[data-testid=file-row] b').allInnerTexts();
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Files').click();
  await page.getByRole('heading', { name: 'Files', level: 2 }).waitFor();
  await page.getByTestId('files-empty').waitFor();
  assert.equal(await page.getByTestId('files-limits').innerText(), '20 MB per file, 200 MB and 200 files per project. Used: 0 bytes in 0 files.');
  await button('Add files').click();
  const results = page.getByTestId('files-results');
  await results.waitFor();
  const text = await results.innerText();
  for (const n of ['good.txt', 'notes.md', 'bin.dat']) assert.ok(text.includes(`Added ${n}`), text);
  assert.ok(text.includes('Not added: .env'), text);
  assert.ok(text.includes('Not added: link.txt'), text);
  assert.deepEqual((await names()).sort(), ['bin.dat', 'good.txt', longName, 'notes.md', 'page.html'].sort());
  assert.ok((await page.getByTestId('files-limits').innerText()).includes('in 5 files'));
  assert.ok((await rows().first().innerText()).includes('added by You'));
  // Text preview is plain: raw HTML is shown as text.
  await button('Preview good.txt').click();
  const region = page.getByRole('region', { name: 'Preview of good.txt' });
  await region.waitFor();
  assert.ok((await region.locator('pre').innerText()).includes('plain <b>text</b>'));
  assert.ok((await region.innerText()).includes('File content'));
  // Markdown preview: rendered, with no images and no raw HTML.
  await button('Preview notes.md').click();
  const md = page.getByRole('region', { name: 'Preview of notes.md' });
  await md.waitFor();
  assert.equal(await md.locator('h1, h2, h3, h4').filter({ hasText: 'Heading' }).count(), 1);
  assert.equal(await md.locator('strong').innerText(), 'bold');
  assert.equal(await md.locator('.md b, img').count(), 0);
  // Binary files are not shown.
  await button('Preview bin.dat').click();
  await page.getByTestId('files-binary').waitFor();
  // Open in browser: only on .html/.htm; asks first; opens a copy (the stub records its path); a failure is shown.
  assert.equal(await page.getByRole('button', { name: /^Open .* in browser$/ }).count(), 1);
  assert.equal(await button('Open page.html in browser').count(), 1);
  const openedLog = path.join(dir, 'data', 'e2e-opened.log');
  const failFlag = path.join(dir, 'data', 'e2e-open-fail');
  await button('Open page.html in browser').click();
  const openDlg = page.getByRole('dialog', { name: 'Open in browser' });
  assert.ok((await openDlg.innerText()).includes('only open pages you trust'));
  await openDlg.getByRole('button', { name: 'Cancel' }).click();
  await openDlg.waitFor({ state: 'detached' });
  assert.equal(fs.existsSync(openedLog), false);
  await button('Open page.html in browser').click();
  await openDlg.getByRole('button', { name: 'Open', exact: true }).click();
  await openDlg.waitFor({ state: 'detached' });
  await page.waitForFunction(() => true);
  for (let i = 0; i < 50 && !fs.existsSync(openedLog); i++) await new Promise((r) => setTimeout(r, 100));
  const opened = fs.readFileSync(openedLog, 'utf8').trim().split('\n');
  assert.equal(opened.length, 1);
  assert.ok(opened[0]!.startsWith(path.join(dir, 'data', 'tmp-open') + path.sep) && opened[0]!.endsWith('page.html'), opened[0]);
  assert.ok(!opened[0]!.includes(`${path.sep}files${path.sep}`), opened[0]);
  const copyText = fs.readFileSync(opened[0]!, 'utf8');
  assert.ok(copyText.startsWith('<meta http-equiv="Content-Security-Policy" content="default-src \'none\''), copyText);
  assert.ok(copyText.endsWith('<p>page</p>\n'), copyText);
  fs.writeFileSync(failFlag, '');
  await button('Open page.html in browser').click();
  await openDlg.getByRole('button', { name: 'Open', exact: true }).click();
  const err = page.getByTestId('open-error');
  await err.waitFor();
  assert.ok((await err.innerText()).includes('could not be opened'), await err.innerText());
  await page.getByRole('dialog', { name: 'Could not open file' }).getByRole('button', { name: 'Close' }).click();
  fs.rmSync(failFlag);
  // Narrow width: long names wrap.
  await page.setViewportSize({ width: 760, height: 800 });
  const overflow = await page.evaluate(() => { const s = document.querySelector('.pfiles')!; return s.scrollWidth - s.clientWidth; });
  assert.ok(overflow <= 0, `files tab overflows by ${overflow}px at 760px`);
  await page.setViewportSize({ width: 1280, height: 800 });
  await shot('project-files');
  // Rename: a clash shows the backend error; a free name works.
  await button('Rename good.txt').click();
  const rename = page.getByRole('dialog', { name: 'Rename file' });
  await rename.getByLabel('New name').fill('notes.md');
  await rename.getByRole('button', { name: 'Rename', exact: true }).click();
  await rename.getByTestId('rename-error').waitFor();
  await rename.getByLabel('New name').fill('renamed.txt');
  await rename.getByRole('button', { name: 'Rename', exact: true }).click();
  await rename.waitFor({ state: 'detached' });
  await page.locator('[data-testid=file-row] b', { hasText: /^renamed\.txt$/ }).waitFor();
  assert.equal(await page.locator('[data-testid=file-row] b', { hasText: /^good\.txt$/ }).count(), 0);
  // Remove asks first; Cancel keeps it.
  await button('Remove renamed.txt').click();
  const confirm = page.getByRole('dialog', { name: 'Remove file' });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await confirm.waitFor({ state: 'detached' });
  assert.ok((await names()).includes('renamed.txt'));
  await button('Remove renamed.txt').click();
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.locator('[data-testid=file-row] b', { hasText: /^renamed\.txt$/ }).waitFor({ state: 'detached' });
  // The window's own remove call needs confirm: true.
  const bad = await page.evaluate((id) => (globalThis as any).helloWorld.invoke('projectFilesRemove', [{ projectId: id, name: 'notes.md' }]),
    (await page.evaluate(async () => (await (globalThis as any).helloWorld.invoke('getState', [])).value.projects[0].id)));
  assert.equal(bad.ok, false);
  // Standalone agents have no Files tab.
  await page.locator('.side .nav', { hasText: 'Only' }).click();
  await page.getByRole('tab', { name: 'Activity' }).waitFor();
  assert.equal(await page.getByRole('tab', { name: 'Files' }).count(), 0);
  assert.equal(await button('Files').count(), 0);
  // Chat attachments for a standalone agent: no Files-tab source, so the button goes straight to the picker.
  const picks = path.join(dir, 'data', 'e2e-attach-paths.json');
  fs.writeFileSync(picks, JSON.stringify([readFile]));
  await page.getByRole('tab', { name: 'Activity' }).click();
  await button('Attach files').click();
  assert.equal(await page.locator('.attach-menu').count(), 0);
  await page.getByRole('list', { name: 'Attached files' }).getByText('spec.txt').waitFor();
  await button('Remove spec.txt').click();
  await page.getByRole('list', { name: 'Attached files' }).waitFor({ state: 'detached' });
  fs.rmSync(picks);
}

// ---- Chat attachments ----
async function chatAttachTest() {
  const data = path.join(dir, 'data');
  const attachDir = path.join(dir, 'attach-src');
  fs.mkdirSync(attachDir, { recursive: true });
  fs.writeFileSync(path.join(attachDir, 'extra.txt'), 'EXTRA');
  fs.writeFileSync(path.join(attachDir, '.env'), 'KEY=1');
  fs.symlinkSync(path.join(attachDir, 'extra.txt'), path.join(attachDir, 'alias.txt'));
  const picks = path.join(data, 'e2e-attach-paths.json');
  fs.writeFileSync(picks, JSON.stringify(['extra.txt', '.env', 'alias.txt'].map((n) => path.join(attachDir, n))));
  const seenFile = path.join(data, 'e2e-attach-seen.json');
  fs.rmSync(seenFile, { force: true });
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  // Some project files to attach (the fake picker adds the usual set); removed again at the end.
  const projectId: string = await page.evaluate(async () => (await (globalThis as any).helloWorld.invoke('getState', [])).value.projects[0].id);
  const call = (m: string, arg: unknown) => page.evaluate(([m, arg]) => (globalThis as any).helloWorld.invoke(m, [arg]), [m, arg] as const);
  assert.equal((await call('projectFilesAdd', projectId) as any).ok, true);
  await page.locator('.item', { hasText: 'Implementer' }).click();
  await page.getByRole('tab', { name: 'Activity' }).click();
  await page.getByText(/^Up to 5 files, 20 MB each\./).waitFor();
  // From the project's Files tab.
  await button('Attach files').click();
  await page.getByRole('menuitem', { name: "From the project's Files tab…" }).click();
  await page.getByRole('list', { name: 'Project files' }).getByRole('button', { name: /^notes\.md/ }).click();
  const chips = page.getByRole('list', { name: 'Attached files' }).last();
  await chips.getByText('notes.md').waitFor();
  // From the picker: one good file; the secret and the link are refused with a reason.
  await button('Attach files').click();
  await page.getByRole('menuitem', { name: 'From this computer…' }).click();
  await chips.getByText('extra.txt').waitFor();
  const alerts = await page.getByRole('alert').allInnerTexts();
  assert.ok(alerts.some((t) => t.startsWith('.env:')), alerts.join('|'));
  assert.ok(alerts.some((t) => t.startsWith('alias.txt:') && t.includes('link')), alerts.join('|'));
  assert.equal(await chips.locator('li').count(), 2);
  // A drop of something that is not a file on disk is refused.
  await page.locator('.composer').evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'ghost.txt'));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await page.getByRole('alert').filter({ hasText: 'not a file on this computer' }).waitFor();
  assert.equal(await chips.locator('li').count(), 2);
  // Remove one chip, then send.
  await button('Remove notes.md').click();
  await page.getByRole('list', { name: 'Attached files' }).getByText('notes.md').waitFor({ state: 'detached' });
  await shot('chat-attach');
  await send('look at the file');
  const task = page.locator('.run').last().locator('.task');
  await task.getByText('extra.txt').waitFor();
  assert.ok((await task.innerText()).startsWith('look at the file'));
  assert.equal(await page.locator('.composer .attached').count(), 0); // chips cleared after sending
  await page.locator('.run').last().getByText(/^Done in/).waitFor();
  for (let i = 0; i < 50 && !fs.existsSync(seenFile); i++) await new Promise((r) => setTimeout(r, 100));
  const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
  assert.deepEqual(seen, { seen: [['extra.txt', 'EXTRA']], mentioned: true });
  // Afterwards: no copy left, no lasting grant, the original untouched.
  const runs = path.join(data, 'attachments', 'runs');
  assert.deepEqual(fs.existsSync(runs) ? fs.readdirSync(runs).filter((n) => fs.readdirSync(path.join(runs, n)).length) : [], []);
  assert.equal(fs.readFileSync(path.join(attachDir, 'extra.txt'), 'utf8'), 'EXTRA');
  const grants = await page.evaluate(async () => {
    const f = (globalThis as any).helloWorld;
    const state = (await f.invoke('getState', [])).value;
    return Promise.all(state.agents.map(async (a: any) => (await f.invoke('readGrantList', [a.id])).value.map((g: any) => g.path)));
  });
  assert.ok(grants.flat().every((p: string) => !p.includes('extra.txt') && !p.includes('attachments')), JSON.stringify(grants));
  // The window cannot attach a path the app refuses, nor with a stray key.
  const bad = await page.evaluate(() => (globalThis as any).helloWorld.invoke('attachmentsDrop', [{ agentId: 'x', paths: ['/etc/passwd'], extra: 1 }]));
  assert.equal(bad.ok, false);
  fs.rmSync(picks);
  const rm = await page.evaluate(async (id) => {
    const f = (globalThis as any).helloWorld;
    const list = (await f.invoke('projectFilesList', [id])).value.files as { name: string }[];
    for (const x of list) await f.invoke('projectFilesRemove', [{ projectId: id, name: x.name, confirm: true }]);
    return list.length;
  }, projectId);
  assert.ok(rm > 0);
  await page.locator('.side .nav', { hasText: 'sample' }).click();
}

// ---- Project Branches settings (protected branches and pre-approved merge targets) ----
async function projectBranchesTest() {
  const open = async () => {
    await page.locator('.side .nav', { hasText: 'sample' }).click();
    // Branch settings are per team: clicking the team row's name in the agent column opens the team page.
    await page.getByLabel('Team sample', { exact: true }).getByText('sample', { exact: true }).first().click();
    await page.getByRole('heading', { name: 'Branches', level: 3 }).waitFor();
  };
  const texts = (id: string) => page.locator(`[data-testid=${id}] b`).allInnerTexts();
  await open();
  // Built-in protected branches are locked: shown, with no remove button.
  await page.getByTestId('builtin-branch').first().waitFor();
  const builtIn = await texts('builtin-branch');
  assert.ok(builtIn.includes('main'), `built-in: ${builtIn}`);
  assert.equal(await page.locator('[data-testid=builtin-branch] button').count(), 0);
  assert.equal(await button('Remove protected branch main').count(), 0);
  // Add one protected branch and one merge target.
  await page.getByLabel('Protected branch name').fill('release');
  await button('Add protected branch').click();
  await page.locator('[data-testid=protected-branch] b', { hasText: /^release$/ }).waitFor();
  await page.getByLabel('Merge target branch').fill('staging');
  await button('Add merge target').click();
  await page.locator('[data-testid=merge-target] b', { hasText: /^staging$/ }).waitFor();
  // A protected name cannot be a merge target: the error from the app is shown.
  for (const bad of ['release', 'main']) {
    await page.getByLabel('Merge target branch').fill(bad);
    await button('Add merge target').click();
    await page.getByTestId('branches-error').waitFor();
    assert.deepEqual(await texts('merge-target'), ['staging'], `merge targets after adding ${bad}`);
    await page.getByLabel('Merge target branch').fill('');
  }
  // Values persist across a reload.
  await page.reload();
  await open();
  await page.locator('[data-testid=merge-target] b', { hasText: /^staging$/ }).waitFor();
  assert.deepEqual(await texts('protected-branch'), ['release']);
  assert.deepEqual(await texts('merge-target'), ['staging']);
  // Remove both again.
  await button('Remove merge target staging').click();
  await page.getByTestId('no-targets').waitFor();
  await button('Remove protected branch release').click();
  await page.locator('[data-testid=protected-branch]').waitFor({ state: 'detached' });
  assert.ok((await texts('builtin-branch')).includes('main'));
}

// ---- Light/dark preference ----
async function themeTest() {
  await button('Settings').click();
  const theme = page.getByLabel('Theme', { exact: true });
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const saved = async () => (await page.evaluate(() => (globalThis as any).helloWorld.invoke('getSettings', []))).value.settings.theme;
  assert.equal(await saved(), 'system');
  assert.equal(await theme.inputValue(), 'system');
  await theme.selectOption('dark');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.equal(await bg(), 'rgb(17, 17, 17)');
  assert.equal(await saved(), 'dark');
  await theme.selectOption('light');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  assert.equal(await bg(), 'rgb(250, 250, 250)');
  assert.equal(await saved(), 'light');
  await theme.selectOption('system');
  await page.waitForFunction(() => !document.documentElement.dataset.theme);
  assert.equal(await saved(), 'system');
  // Other settings are untouched by choosing a theme.
  assert.equal(await page.getByLabel('Messages per agent').inputValue(), '12');
  // A saved choice is applied when the window loads.
  await theme.selectOption('dark');
  await page.waitForFunction(async () => (await (globalThis as any).helloWorld.invoke('getSettings', [])).value.settings.theme === 'dark');
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await button('Settings').click();
  assert.equal(await page.getByLabel('Theme', { exact: true }).inputValue(), 'dark');
  await shot('settings-dark');
  await page.getByLabel('Theme', { exact: true }).selectOption('system');
  await page.waitForFunction(() => !document.documentElement.dataset.theme);
}

// ---- Settings page vs the side panel rail ----
async function settingsKeepsRailTest() {
  const side = page.locator('nav.side');
  const settings = async () => (await page.evaluate(() => (globalThis as any).helloWorld.invoke('getSettings', []))).value.settings;
  await button('Settings').click();
  const theme = page.getByLabel('Theme', { exact: true });
  await theme.inputValue(); // the page has loaded its copy
  assert.equal((await settings()).navCollapsed, false);
  await side.getByRole('button', { name: 'Collapse side panel' }).click();
  await page.waitForFunction(async () => (await (globalThis as any).helloWorld.invoke('getSettings', [])).value.settings.navCollapsed === true);
  await theme.selectOption('dark');
  await page.waitForFunction(async () => (await (globalThis as any).helloWorld.invoke('getSettings', [])).value.settings.theme === 'dark');
  assert.equal((await settings()).navCollapsed, true);
  assert.equal(await side.getAttribute('data-rail'), 'true');
  // Put things back for the next steps.
  await theme.selectOption('system');
  await page.waitForFunction(async () => (await (globalThis as any).helloWorld.invoke('getSettings', [])).value.settings.theme === 'system');
  await side.getByRole('button', { name: 'Expand side panel' }).click();
  await page.waitForFunction(async () => (await (globalThis as any).helloWorld.invoke('getSettings', [])).value.settings.navCollapsed === false);
}

// ---- Sidebar plus icon sits next to its label ----
async function navPlusGapTest() {
  const side = page.locator('nav.side');
  await side.getByRole('button', { name: 'Dashboard', exact: true }).click();
  assert.equal(await side.getAttribute('data-rail'), 'false');
  const gaps = async () => {
    const out: number[] = [];
    for (const name of ['New project', 'New standalone agent']) {
      const b = side.getByRole('button', { name, exact: true });
      const icon = (await b.locator('svg.ico').boundingBox())!;
      const txt = (await b.locator('.txt').boundingBox())!;
      out.push(txt.x - (icon.x + icon.width));
    }
    return out;
  };
  for (const width of [760, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => { if (t === 'dark') document.documentElement.dataset.theme = 'dark'; else delete document.documentElement.dataset.theme; }, theme);
      for (const g of await gaps()) assert.ok(g >= 0 && g <= 10, `plus-to-label gap is ${g}px at ${width}px (${theme})`);
    }
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  await page.setViewportSize({ width: 760, height: 700 });
  await side.getByRole('button', { name: 'Collapse side panel' }).click();
  await page.waitForFunction(() => document.querySelector('nav.side')?.getAttribute('data-rail') === 'true');
  for (const name of ['New project', 'New standalone agent']) {
    const b = side.getByRole('button', { name, exact: true });
    assert.equal(await b.locator('svg.ico').isVisible(), true, `${name} has no plus in the rail`);
    assert.equal(await b.locator('.txt').isVisible(), false, `${name} label shows in the rail`);
  }
  await side.getByRole('button', { name: 'Expand side panel' }).click();
  await page.waitForFunction(() => document.querySelector('nav.side')?.getAttribute('data-rail') === 'false');
  await page.setViewportSize({ width: 1280, height: 800 });
}

// ---- Side panel rail ----
async function navRailTest() {
  let side = page.locator('nav.side'); // renewed after the restart
  const savedRail = async () => (await page.evaluate(() => (globalThis as any).helloWorld.invoke('getSettings', []))).value.settings.navCollapsed;
  await side.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
  assert.equal(await side.getAttribute('data-rail'), 'false');
  assert.equal(await savedRail(), false);
  await page.setViewportSize({ width: 760, height: 700 });
  const wide = (await side.boundingBox())!.width;
  await side.getByRole('button', { name: 'Collapse side panel' }).click();
  await page.waitForFunction(async () => (await (globalThis as any).helloWorld.invoke('getSettings', [])).value.settings.navCollapsed === true);
  assert.equal(await side.getAttribute('data-rail'), 'true');
  const narrow = (await side.boundingBox())!.width;
  assert.ok(narrow < 80 && narrow < wide / 2, `rail is ${narrow}px, panel was ${wide}px`);
  assert.ok(await side.evaluate((el) => el.scrollWidth <= el.clientWidth), 'rail scrolls sideways');
  // Every entry keeps its name, and shows an icon or a letter.
  for (const name of ['Dashboard', 'Agent library', 'Usage', 'Settings']) {
    const b = side.getByRole('button', { name, exact: true });
    await b.waitFor();
    assert.equal(await b.locator('svg.ico').isVisible(), true, `${name} has no icon in the rail`);
    assert.equal(await b.getAttribute('title'), name);
  }
  const sample = side.getByRole('button', { name: 'sample', exact: true });
  assert.equal(await sample.locator('.letter').getAttribute('data-letter'), 'S');
  assert.match((await sample.getAttribute('title')) ?? '', /^sample: /);
  assert.equal(await side.locator('.nav .letter:visible').count(), await side.locator('.nav .letter').count());
  // By click.
  await side.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();
  assert.equal(await side.getByRole('button', { name: 'Settings', exact: true }).getAttribute('aria-current'), 'true');
  await sample.click();
  assert.equal(await sample.getAttribute('aria-current'), 'true');
  // By keyboard.
  await side.getByRole('button', { name: 'Usage', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Usage', level: 1 }).waitFor();
  await side.getByRole('button', { name: 'Dashboard', exact: true }).focus();
  await page.keyboard.press('Space');
  await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
  await shot('rail');
  // Dark look too.
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  assert.ok(await side.evaluate((el) => el.scrollWidth <= el.clientWidth), 'rail scrolls sideways in dark');
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  // Kept after a restart.
  await app.close();
  await launch();
  await page.setViewportSize({ width: 760, height: 700 });
  side = page.locator('nav.side');
  await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
  await page.waitForFunction(() => document.querySelector('nav.side')?.getAttribute('data-rail') === 'true');
  assert.equal(await savedRail(), true);
  // Expand again.
  await side.getByRole('button', { name: 'Expand side panel' }).click();
  await page.waitForFunction(async () => (await (globalThis as any).helloWorld.invoke('getSettings', [])).value.settings.navCollapsed === false);
  assert.equal(await side.getAttribute('data-rail'), 'false');
  assert.ok((await side.boundingBox())!.width > 150);
  assert.equal(await side.locator('.letter:visible').count(), 0);
  await page.setViewportSize({ width: 1280, height: 800 });
}

// ---- Copy button on code blocks ----
async function copyCodeTest() {
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await button('Project').click();
  await button('Edit').click();
  const code = 'line one\n  indented <b>two</b>\n\nlast';
  await page.getByLabel('Project doc', { exact: true }).fill(`# copy\n\nSome \`inline\` text and ![x](http://example.invalid/x.png)\n\n\`\`\`\n${code}\n\`\`\`\n\n\`\`\`sh\nnpm test\n\`\`\`\n`);
  await button('Save doc').click();
  const view = page.locator('.doc-view');
  await view.waitFor();
  const copies = view.getByRole('button', { name: 'Copy code' });
  assert.equal(await copies.count(), 2);
  assert.equal(await view.locator('img').count(), 0);
  // Nothing is written until the button is clicked.
  await app.evaluate(({ clipboard }) => clipboard.writeText('untouched'));
  await page.waitForTimeout(200);
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), 'untouched');
  await copies.first().click();
  await view.getByText('Copied', { exact: true }).first().waitFor();
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), code);
  await copies.nth(1).click();
  await page.waitForFunction(async () => (await navigator.clipboard.readText().catch(() => 'npm test')) === 'npm test');
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), 'npm test');
  // The note goes away again.
  await page.waitForFunction(() => document.querySelectorAll('.doc-view .copy-note').length === 0, undefined, { timeout: 5000 });
}

// ---- Reorder agents (milestone 13) ----
async function reorderAgentsTest() {
  const invoke = (method: string, args: unknown[]) => page.evaluate(([m, a]) => (globalThis as any).helloWorld.invoke(m, a), [method, args] as [string, unknown[]]);
  const names = () => page.locator('[data-testid=agent-row] .item b').allInnerTexts();
  const handle = (name: string) => page.locator('[data-testid=agent-row] .item', { has: page.locator('b', { hasText: new RegExp(`^${name}$`) }) });
  const opened = async () => { await page.locator('.side .nav', { hasText: 'sample' }).click(); await page.getByTestId('agent-row').first().waitFor(); };
  // The project may already have agents; three more are added through the window's own call.
  const state = (await invoke('getState', [])).value;
  const project = state.projects.find((p: any) => p.name === 'sample');
  const base: string[] = state.agents.filter((a: any) => a.projectId === project.id).map((a: any) => a.name);
  for (const n of ['Ann', 'Bob', 'Cy']) assert.equal((await invoke('addAgent', [project.id, state.templates[0].id, n])).ok, true);
  await opened();
  const total = base.length + 3;
  assert.deepEqual(await names(), [...base, 'Ann', 'Bob', 'Cy']); // new agents go last
  // Drag the bottom one to the top.
  await handle('Cy').dragTo(page.getByTestId('agent-row').first(), { targetPosition: { x: 40, y: 2 } });
  await page.waitForFunction(() => document.querySelector('[data-testid=agent-row] .item b')?.textContent === 'Cy');
  assert.deepEqual(await names(), ['Cy', ...base, 'Ann', 'Bob']);
  assert.equal(await page.locator('.agent-row.dragging').count(), 0);
  await shot('reorder-after-drag');
  // The keyboard way: Alt+Up on the handle moves it up one, announces it, and keeps focus on the handle.
  await handle('Bob').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await page.getByText(`Bob moved to position ${total - 1} of ${total}`, { exact: true }).waitFor();
  assert.deepEqual(await names(), ['Cy', ...base, 'Bob', 'Ann']);
  assert.equal(await page.locator('[role=status][aria-live=polite]', { hasText: `Bob moved to position ${total - 1} of ${total}` }).count(), 1);
  assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-testid=agent-row]')?.querySelector('b')?.textContent), 'Bob');
  assert.equal(await page.getByTestId('drag-handle').count(), 0); // no handle on project agent rows
  await page.keyboard.press('Alt+ArrowDown');
  await page.getByText(`Bob moved to position ${total} of ${total}`, { exact: true }).waitFor();
  // The list can briefly show the app's earlier answer before the newer one arrives, so wait for the final order.
  await page.waitForFunction((last) => [...document.querySelectorAll('[data-testid=agent-row] .item b')].at(-1)?.textContent === last, 'Bob');
  assert.deepEqual(await names(), ['Cy', ...base, 'Ann', 'Bob']);
  // It was saved: a restart on the same data folder shows the same order.
  await app.close();
  await launch();
  await opened();
  assert.deepEqual(await names(), ['Cy', ...base, 'Ann', 'Bob']);
  // Orders that are not exactly this project's agents are refused, and nothing changes.
  const ids = (await invoke('getState', [])).value.agents.filter((a: any) => a.projectId === project.id).map((a: any) => a.id);
  assert.equal(ids.length, total);
  for (const bad of [ids.slice(1), [...ids, 'nope'], [ids[0], ids[0], ...ids.slice(2)], [], [...ids.slice(1), 'nope']]) {
    assert.equal((await invoke('reorderAgents', [project.id, bad])).ok, false);
  }
  assert.equal((await invoke('reorderAgents', ['nope', ids])).ok, false);
  assert.deepEqual(await names(), ['Cy', ...base, 'Ann', 'Bob']);
}

// Real mouse drag on a whole agent row (no handle); a plain click must still open the row.
async function reorderAgentsMouseTest() {
  const names = () => page.locator('[data-testid=agent-row] .item b').allInnerTexts();
  const row = (i: number) => page.getByTestId('agent-row').nth(i);
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await row(0).waitFor();
  const before = await names();
  const n = before.length;
  // A plain click opens the row and reorders nothing.
  await row(1).locator('.item').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=agent-row] .item[aria-current=true]').length === 1);
  assert.deepEqual(await names(), before);
  // Press on the last row, move down-to-up past the first row's top half, release.
  const from = (await row(n - 1).boundingBox())!;
  const to = (await row(0).boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, from.y - 4, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + 3, { steps: 8 });
  await page.mouse.move(to.x + to.width / 2 + 2, to.y + 4, { steps: 3 }); // a few more moves, so the drag-over events fire
  await page.waitForSelector('.agent-row.drop-before', { state: 'attached' }); // the drop line is shown
  await page.mouse.up();
  await page.waitForFunction((last) => document.querySelector('[data-testid=agent-row] .item b')?.textContent === last, before[n - 1]);
  const after = [before[n - 1], ...before.slice(0, n - 1)];
  assert.deepEqual(await names(), after);
  assert.equal(await page.locator('.agent-row.dragging').count(), 0);
  await app.close();
  await launch();
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await row(0).waitFor();
  assert.deepEqual(await names(), after);
}

// A mouse drag that starts on a button inside the open agent menu must not drag the row.
async function reorderMenuDragTest() {
  const names = () => page.locator('[data-testid=agent-row] .item b').allInnerTexts();
  const row = (i: number) => page.getByTestId('agent-row').nth(i);
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await row(0).waitFor();
  const before = await names();
  assert.ok(before.length >= 2);
  assert.equal(await page.locator('[data-testid=agent-row] [title]').count(), 0); // no hint tooltip
  await row(0).locator('.item').click({ button: 'right' });
  const item = row(0).getByRole('menuitem', { name: 'Delete' });
  await item.waitFor();
  // The menu first shows "Checking…" above Delete. Measure only after it has gone, or Delete moves up and the press lands on a row.
  await row(0).getByText('Checking…').waitFor({ state: 'detached' });
  const from = (await item.boundingBox())!;
  const to = (await row(before.length - 1).boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 2, from.y + from.height / 2 + 6, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height - 3, { steps: 8 });
  await page.mouse.move(to.x + to.width / 2 + 2, to.y + to.height - 2, { steps: 3 });
  assert.equal(await page.locator('.agent-row.dragging').count(), 0);
  assert.equal(await page.locator('.agent-row.drop-before, .agent-row.drop-after').count(), 0);
  await page.mouse.up();
  await page.waitForTimeout(300); // give a wrongly started drag time to save
  assert.deepEqual(await names(), before);
  assert.equal(await page.locator('.agent-row.dragging').count(), 0);
  await page.keyboard.press('Escape');
}

// The Identity tab. Makes its own library agent and project agent, and removes both at the end.
async function identityTest() {
  const invoke = (m: string, a: unknown[]) => page.evaluate(async ([m, a]) => {
    const r = await (globalThis as any).helloWorld.invoke(m, a);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }, [m, a] as [string, unknown[]]);
  const state = () => invoke('getState', []) as Promise<{ projects: { id: string; name: string }[]; templates: { id: string; name: string; version: number; description: string }[] }>;
  const longPrompt = '# Rules\n\nBe **careful**.\n\n' + Array.from({ length: 80 }, (_, i) => `Line ${i} of the long instructions.`).join('\n\n');
  const cfg = { name: 'IdTemplate', description: '', systemPrompt: longPrompt, runtime: 'claude-code', provider: 'anthropic', model: 'sonnet', permissions: { modes: {}, commands: [] }, budget: {}, expectedDurationMs: 600_000 };
  const tpl = await invoke('createTemplate', [cfg]) as { id: string };
  const sample = (await state()).projects.find((p) => p.name === 'sample')!;
  const agent = await invoke('addAgent', [sample.id, tpl.id, 'IdAgent']) as { id: string };
  const libraryNow = async () => (await state()).templates.find((t) => t.id === tpl.id);
  const form = () => page.locator('form.identity');
  const openTab = async () => {
    await page.getByRole('tab', { name: 'Activity' }).click();
    await page.getByRole('tab', { name: 'Identity' }).click();
    await form().waitFor();
  };
  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await page.locator('.item', { hasText: 'IdAgent' }).click();
  await openTab();

  // View: origin, rendered instructions in a scroll box, fields, permissions search.
  const box = form().getByLabel('Instructions, rendered');
  await box.locator('strong', { hasText: 'careful' }).waitFor();
  assert.ok(await box.evaluate((e) => e.scrollHeight > e.clientHeight + 50 && getComputedStyle(e).overflowY === 'auto'), 'instructions are in a scroll box');
  assert.equal(await form().getByLabel('Name', { exact: true }).inputValue(), 'IdTemplate');
  await form().getByLabel('Search permissions').fill('network');
  await form().getByText('Network').first().waitFor();
  await form().getByLabel('Search permissions').fill('');
  // Permissions live here and nowhere else: the allowed commands, Extra read access (outside the form) and no separate tab.
  await form().getByLabel('Commands allowed without asking').waitFor();
  await page.getByRole('region', { name: 'Extra read access' }).waitFor();
  assert.equal(await page.getByRole('tab', { name: 'Permissions' }).count(), 0);
  assert.equal(await button('Reset to template…').count(), 0, 'there is no Reset button');
  assert.equal(await form().getByText(/Where this agent came from|library agent/).count(), 0, 'no template origin line');
  assert.equal(await button('Save').isDisabled(), true);
  await shot('identity');

  // Edit: saved on this agent only.
  await form().getByLabel('Description').fill('my own description');
  await form().getByText('Unsaved changes.').waitFor();
  await button('Save').click();
  await form().getByText('Saved on this agent. It takes effect on the next run.').waitFor();
  assert.equal((await libraryNow())!.description, '', 'the library template is not changed');
  assert.equal((await libraryNow())!.version, 1);
  await openTab();
  assert.equal(await form().getByLabel('Description').inputValue(), 'my own description');

  // The library agent is renamed and changed; the agent is a copy and does not follow.
  await invoke('updateTemplate', [tpl.id, { ...cfg, name: 'IdTemplate2', systemPrompt: 'New rules.' }]);
  await openTab();
  assert.equal(await form().getByLabel('Description').inputValue(), 'my own description');
  assert.equal(await form().getByLabel('Name', { exact: true }).inputValue(), 'IdTemplate');
  assert.equal((await libraryNow())!.version, 2);

  // A bad edit fails with a clear message and changes nothing.
  await form().getByLabel('Name', { exact: true }).fill('   ');
  assert.equal(await button('Save').isDisabled(), true);
  await form().getByLabel('Name', { exact: true }).fill('IdTemplate');

  // Library agent deleted: the agent is an independent copy, so the delete is allowed and nothing changes for it.
  await form().getByLabel('Description').fill('kept after delete');
  await button('Save').click();
  await form().getByText('Saved on this agent.').waitFor();
  await invoke('deleteTemplate', [tpl.id]);
  await openTab();
  assert.equal(await button('Reset to template…').count(), 0, 'there is no Reset button');
  assert.equal(await form().getByText(/library agent/).count(), 0, 'the Identity tab names no template');
  assert.equal(await form().getByLabel('Description').inputValue(), 'kept after delete');

  // 760px: no sideways overflow.
  await page.setViewportSize({ width: 760, height: 700 });
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const formWide = await page.locator('.scroll.identity').evaluate((e) => e.scrollWidth - e.clientWidth); // the tab's own scroll box, which also holds Extra read access
  assert.ok(over <= 0 && formWide <= 1, `Identity overflows at 760px: page ${over}, form ${formWide}`);
  await button('Save').waitFor();
  await shot('identity-760');
  for (const width of [1141, 1200, 1300]) {
    await page.setViewportSize({ width, height: 800 });
    const o = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    const f = await page.locator('.scroll.identity').evaluate((e) => e.scrollWidth - e.clientWidth); // the tab's own scroll box, which also holds Extra read access
    assert.ok(o <= 0 && f <= 1, `Identity overflows at ${width}px: page ${o}, form ${f}`);
    if (width === 1200) await shot('identity-1200');
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await invoke('deleteAgent', [agent.id, true]);
}
