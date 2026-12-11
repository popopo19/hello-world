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

let app: ElectronApplication, page: Page;
const problems: string[] = [];
async function launch() {
  app = await electron.launch({
    executablePath: electronPath as unknown as string, args: ['--ozone-platform=headless', path.resolve('out/main/e2e.js')],
    env: { ...process.env as Record<string, string>, FRIENDSHIP_DATA_DIR: path.join(dir, 'data'), E2E_REPO: repo, E2E_SOLO: solo, E2E_READ: readDir, E2E_READ_FILE: readFile },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
}
const shot = async (name: string) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }); };
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const send = async (text: string) => { await page.getByLabel(/^Task for/).fill(text); await button('Send').click(); };
/** The Implementer's own groups: its graph also shows the Helper's, for the questions it asked, and those restore the Helper. */
const ownGroups = () => page.locator('.gbox.group').filter({ hasNotText: 'Implementer asked:' });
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
  await step('the app opens on the dashboard: nothing waiting, nothing running, nothing used, and no Approvals page', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
    assert.equal(await side('Dashboard').getAttribute('aria-current'), 'true');
    assert.equal(await side('Approvals').count(), 0);
    await page.getByText('Nothing waiting for you').waitFor();
    await page.getByText('No project has an agent working right now.').waitFor();
    await page.getByText('No agents are up.').waitFor();
    await page.getByText('Nothing used yet.').waitFor();
    assert.equal(await side('Dashboard').locator('.badge').count(), 0);
    await shot('dashboard-empty');
  });
  await step('example agents ship with nothing allowed', async () => {
    await button('Agent library').click();
    await button(/Implementer/).waitFor();
    await page.locator('.perm select').first().waitFor();
    assert.deepEqual(await page.locator('.perm select').evaluateAll((els) => els.map((e) => (e as any).value)), Array(19).fill('ask'));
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
  await step('the graph tab shows what the agent did, in groups that open to the actions', async () => {
    await page.getByRole('tab', { name: 'Graph' }).click();
    await page.locator('.gbox.group').first().waitFor();
    assert.equal(await page.locator('.gbox.event').count(), 0); // folded up
    await page.locator('.gbox.group').first().getByRole('button', { name: /Show actions/ }).click();
    await page.locator('.gbox.event, .gbox.reads').first().waitFor();
    assert.equal(await page.locator('.graph img, .graph script').count(), 0);
    await shot('graph');
    await page.getByRole('tab', { name: 'Activity' }).click();
  });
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
  await step('after a stopped run the graph tab offers to resume from the last checkpoint', async () => {
    await page.getByRole('tab', { name: 'Graph' }).click();
    const banner = page.locator('.banner.recovery');
    await banner.getByText(/Last checkpoint:/).waitFor();
    await banner.getByRole('button', { name: 'Resume from here' }).click();
    const dialog = page.getByRole('dialog', { name: 'Resume from here' });
    await dialog.getByText('What stays:', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('tab', { name: 'Activity' }).click();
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
  await step('resuming from the last checkpoint after a failure makes the banner go away', async () => {
    await page.getByRole('tab', { name: 'Graph' }).click();
    const banner = page.locator('.banner.recovery');
    await banner.getByText(/The last run failed\. Last checkpoint:/).waitFor();
    await banner.getByRole('button', { name: 'Resume from here' }).click();
    const dialog = page.getByRole('dialog', { name: 'Resume from here' });
    await dialog.getByText('What stays:', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: /^(Restore|Stop agent and restore)$/ }).click();
    await dialog.waitFor({ state: 'detached' });
    await banner.waitFor({ state: 'detached' });
    await page.getByRole('tab', { name: 'Activity' }).click();
    // Leaving the tab and coming back must not bring it back.
    await page.getByRole('tab', { name: 'Graph' }).click();
    await page.locator('.gbox.group').first().waitFor();
    await page.waitForTimeout(500);
    assert.equal(await banner.count(), 0);
    await page.getByRole('tab', { name: 'Activity' }).click();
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
    await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor(); // the app opens on the dashboard, not on a project
    await page.locator('.side .nav', { hasText: 'sample' }).click();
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
    await button('Dashboard 1').click();
    await page.getByText('Implementer wants to interrupt Helper').waitFor();
    await page.getByText('What is the answer?').waitFor();
    await shot('inbox');
    const id = await page.evaluate(async () => (await (globalThis as any).friendship.invoke('getState', [])).value.approvals[0].id);
    const bad = await page.evaluate((id) => (globalThis as any).friendship.invoke('resolveApproval', [id, { approved: true, scope: 'always' }]), id);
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
  await step('the message board takes posts', async () => {
    await button('Message board').click();
    await page.getByLabel('New post').fill('Release on Friday.');
    await button('Post').click();
    await page.locator('.entry', { hasText: 'Release on Friday.' }).waitFor();
    await shot('board');
  });
  await step('the project doc saves, warns about a conflict, and can be committed', async () => {
    await button('Project doc').click();
    const box = page.getByLabel('Project doc', { exact: true });
    await box.fill('# sample\n\nFirst version.\n');
    await button('Save doc').click();
    await page.locator('.doc details', { hasText: 'First version.' }).waitFor();
    await box.fill('# sample\n\nMine.\n');
    await page.evaluate(async () => {
      const bridge = (globalThis as any).friendship;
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
    await button('Commit to main as PROJECT.md').click();
    await page.getByText(/Committed as/).waitFor();
    assert.match(fs.readFileSync(path.join(repo, 'PROJECT.md'), 'utf8'), /Theirs/);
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
    const view = await page.evaluate(() => (globalThis as any).friendship.invoke('getSettings', []));
    assert.deepEqual(view.value.keys, ['openai']);
    assert.ok(!JSON.stringify(view).includes('sk-secret'));
    await button('Add server').click();
    await page.getByLabel('Server id').fill('ollama');
    await page.getByLabel('Server title').fill('Ollama');
    await page.getByLabel('Server address').fill('http://localhost:11434/v1');
    await page.getByLabel('Messages per agent').fill('12');
    await button('Save settings').click();
    await page.getByLabel('Ollama API key').waitFor();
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
  await step('an agent can be deleted from the library, unless a project uses it', async () => {
    await button('Delete agent…').click();
    await page.getByText('Helper in sample').waitFor();
    await button('OK').click();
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
  await step('a team is made from a project, then added to a new one all at once', async () => {
    await button('+ New team').click();
    await page.getByLabel('Copy the agents from a project').selectOption({ label: 'sample' });
    await button('Add an agent').click();
    await page.getByLabel('Agent', { exact: true }).last().selectOption({ label: 'Lead' });
    await page.getByLabel('Team title').fill('Crew');
    await shot('team');
    await button('Create team').click();
    await button('Delete team…').waitFor();
    await button('+ New project').click();
    await button('Choose folder…').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name').fill('second');
    await dialog.getByLabel('Team').selectOption({ label: 'Crew' });
    await button('Create project').click();
    await page.getByRole('heading', { name: 'second' }).waitFor();
    await page.locator('.item').nth(2).waitFor();
    assert.deepEqual(await page.locator('.item b').allInnerTexts(), ['Helper', 'Implementer', 'Lead']);
  });
  await step('a team is added to a project that already has some of its agents', async () => {
    await page.locator('.side .nav', { hasText: 'sample' }).click();
    await button('+ Add team').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Adds Lead. Already in this project: Helper, Implementer.').waitFor();
    await shot('add-team');
    await dialog.getByRole('button', { name: 'Add team' }).click();
    await page.getByRole('heading', { name: 'Lead', level: 2 }).waitFor();
    await button('+ Add team').click();
    await dialog.getByText('already has every agent').waitFor();
    assert.ok(await dialog.getByRole('button', { name: 'Add team' }).isDisabled());
    await button('Cancel').click();
    await page.locator('.side .nav', { hasText: 'second' }).click();
  });
  await step('an agent that gave out a task hears back, and reports', async () => {
    await page.getByRole('tab', { name: 'Permissions' }).waitFor();
    await page.locator('.item', { hasText: 'Implementer' }).click();
    await page.getByRole('tab', { name: 'Permissions' }).click();
    await page.getByLabel('Give other agents tasks').selectOption('allow');
    await button('Save permissions').click();
    await page.locator('button:disabled', { hasText: 'Save permissions' }).waitFor();
    await page.getByRole('tab', { name: 'Activity' }).click();
    await send('assign');
    await page.getByText('Helper finished the work you gave out.').waitFor();
    await page.getByText('Helper says the answer is 42.').waitFor();
    await shot('report');
  });
  await step('allowing a command offers to add it to the approved list', async () => {
    await send('command');
    await page.getByText('asking to run a command').waitFor();
    assert.equal(await button('Always allow').count(), 0);
    await page.getByLabel(/approved commands/).check();
    assert.equal(await page.getByLabel('Command to approve').inputValue(), 'echo one');
    await page.getByLabel('Command to approve').fill('ls');
    await page.getByText(/does not cover the command above/).waitFor();
    await page.getByLabel('Command to approve').fill('echo *');
    await page.getByText(/with any plain arguments\.$/).waitFor();
    await shot('command');
    await button('Allow and add').click();
    await page.getByText(/^Done in/).last().waitFor();
    await page.locator('.item', { hasText: 'Implementer' }).getByText('Idle').waitFor();
    await page.getByRole('tab', { name: 'Permissions' }).click();
    assert.equal(await page.getByLabel('More commands allowed without asking').inputValue(), 'echo *');
    await page.getByRole('tab', { name: 'Activity' }).click();
    await send('command');
    await page.locator('.item', { hasText: 'Implementer' }).getByText('Idle').waitFor();
    await page.locator('.run').last().getByText(/^Done in/).waitFor();
    assert.equal(await page.locator('.approval').count(), 0);
  });
  await step('the project graph shows you and each agent, and can be filtered', async () => {
    await button('sample').click();
    await button('Activity graph').click();
    await page.locator('.gbox.user').waitFor();
    await page.locator('.gbox.agent', { hasText: 'Implementer' }).waitFor();
    await page.locator('.gbox.agent', { hasText: 'Helper' }).waitFor();
    await page.getByLabel('Helper', { exact: true }).uncheck();
    await page.locator('.gbox.agent', { hasText: 'Helper' }).waitFor({ state: 'detached' });
    await page.getByLabel('Helper', { exact: true }).check();
    await shot('project-graph');
  });
  await step('restoring to a checkpoint warns plainly, and goes ahead only when confirmed', async () => {
    await page.locator('.item', { hasText: 'Implementer' }).click();
    await page.getByRole('tab', { name: 'Graph' }).click();
    const restore = ownGroups().getByRole('button', { name: 'Restore to here' });
    await restore.last().click();
    const dialog = page.getByRole('dialog', { name: 'Restore to here' });
    await dialog.getByText('What stays:', { exact: true }).waitFor();
    await shot('restore');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    await restore.last().click();
    await dialog.getByText('What stays:', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: /^(Restore|Stop agent and restore)$/ }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await page.locator('[role=alert]').count(), 0);
  });
  await step('if things change while the restore dialog is open, it shows the new picture and waits for a second confirm', async () => {
    const call = (method: string, ...args: unknown[]) => page.evaluate(([m, a]) => (globalThis as any).friendship.invoke(m, a), [method, args] as const);
    const agentId: string = ((await call('getState')) as any).value.agents.find((a: any) => a.name === 'Implementer').id;
    const restore = ownGroups().getByRole('button', { name: 'Restore to here' });
    await restore.last().click();
    const dialog = page.getByRole('dialog', { name: 'Restore to here' });
    await dialog.getByText('What stays:', { exact: true }).waitFor();
    const before = await dialog.locator('ul.lost').innerText();
    // Meanwhile the agent does more work, which a restore would now also throw away.
    const started: any = await call('startRun', agentId, 'markdown'); // reads show in the graph, so this adds a later step
    assert.equal(started.ok, true);
    for (let i = 0; i < 300; i++) { // finished, and the agent is free again (its new checkpoint is saved by then)
      const s = ((await call('getState')) as any).value.agents.find((a: any) => a.id === agentId).status;
      if (((await call('listRuns', agentId)) as any).value.at(-1).status === 'succeeded' && s === 'idle') break;
      await page.waitForTimeout(100);
    }
    const confirm = dialog.getByRole('button', { name: /^(Restore|Stop agent and restore)$/ });
    await confirm.click();
    await page.waitForFunction((t) => { const l = document.querySelector('dialog ul.lost') as HTMLElement | null; return !!l && l.innerText !== t; }, before, { timeout: 20000 }); // the new numbers, shown first
    assert.notEqual(await dialog.locator('ul.lost').innerText(), before);
    assert.equal(await dialog.count(), 1); // nothing was restored yet
    await confirm.click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await page.locator('[role=alert]').count(), 0);
  });
  await step('the resume banner follows the last run: shown after a failure, gone after a node restore, and not shown after a success', async () => {
    const call = (method: string, ...args: unknown[]) => page.evaluate(([m, a]) => (globalThis as any).friendship.invoke(m, a), [method, args] as const);
    const agentId: string = ((await call('getState')) as any).value.agents.find((a: any) => a.name === 'Implementer').id;
    const lastStatus = async (status: string) => {
      for (let i = 0; i < 300; i++) {
        const idle = ((await call('getState')) as any).value.agents.find((a: any) => a.id === agentId).status === 'idle';
        if (status === 'cancelled' || (idle && ((await call('listRuns', agentId)) as any).value.at(-1).status === status)) return;
        await page.waitForTimeout(100);
      }
      throw new Error(`The last run never became ${status}: ${JSON.stringify(((await call('listRuns', agentId)) as any).value.at(-1))}`);
    };
    const banner = page.locator('.banner.recovery');
    assert.equal(((await call('startRun', agentId, 'fail')) as any).ok, true);
    await lastStatus('failed');
    await page.getByRole('tab', { name: 'Activity' }).click();
    await page.getByRole('tab', { name: 'Graph' }).click();
    await banner.getByText(/The last run failed\./).waitFor();
    // Restoring through a node, not the banner, also clears it.
    await ownGroups().getByRole('button', { name: 'Restore to here' }).last().click();
    const dialog = page.getByRole('dialog', { name: 'Restore to here' });
    await dialog.getByText('What stays:', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: /^(Restore|Stop agent and restore)$/ }).click();
    await dialog.waitFor({ state: 'detached' });
    await banner.waitFor({ state: 'detached' });
    await page.getByRole('tab', { name: 'Activity' }).click();
    await page.getByRole('tab', { name: 'Graph' }).click();
    await page.locator('.gbox.group').first().waitFor();
    await page.waitForTimeout(500);
    assert.equal(await banner.count(), 0);
    // A run that succeeds leaves nothing to resume.
    assert.equal(((await call('startRun', agentId, 'hi')) as any).ok, true);
    await lastStatus('succeeded');
    await page.waitForTimeout(500);
    assert.equal(await banner.count(), 0);
    // And a cancelled run shows it again.
    assert.equal(((await call('startRun', agentId, 'wait')) as any).ok, true);
    await page.locator('.dot[data-state=working]').waitFor();
    await call('cancelRun', agentId);
    await banner.getByText(/The last run was cancelled\./).waitFor();
    await page.getByRole('tab', { name: 'Activity' }).click();
  });
  await step('YOLO mode: confirm dialog, red bar on every screen, per project, off again', async () => {
    const bar = page.getByRole('alert').filter({ hasText: 'YOLO MODE' });
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    const sw = page.getByRole('switch', { name: 'YOLO mode' });
    await side('sample').click();
    assert.equal(await bar.count(), 0);
    // It starts off.
    assert.equal(await sw.isChecked(), false);
    assert.equal(await sw.getAttribute('aria-checked'), 'false');
    // Cancel does nothing.
    await sw.click();
    const dialog = page.getByRole('dialog', { name: 'Turn on YOLO mode?' });
    await dialog.getByText('The network is not allowed', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await bar.count(), 0);
    assert.equal(await sw.isChecked(), false);
    // Confirm turns it on.
    await sw.click();
    await dialog.getByRole('button', { name: 'Turn on YOLO' }).click();
    await dialog.waitFor({ state: 'detached' });
    await bar.getByText('YOLO MODE: sample — everything runs without asking').waitFor();
    assert.equal(await sw.isChecked(), true);
    // The bar is above every screen.
    for (const screen of ['Dashboard', 'Agent library', 'Usage', 'Settings']) {
      await side(screen).click();
      await bar.getByText('YOLO MODE: sample').waitFor();
    }
    await side('sample').click();
    for (const view of ['Calls', 'Activity graph', 'Message board', 'Project doc']) {
      await button(view).click();
      await bar.getByText('YOLO MODE: sample').waitFor();
    }
    // Another project does not show the switch as on.
    await side('second').click();
    await page.getByRole('heading', { name: 'second' }).waitFor();
    assert.equal(await sw.isChecked(), false);
    await bar.getByText('YOLO MODE: sample').waitFor();
    // Two projects: both listed, each with its own Turn off.
    await sw.click();
    await dialog.getByRole('button', { name: 'Turn on YOLO' }).click();
    await dialog.waitFor({ state: 'detached' });
    await bar.getByText('YOLO MODE: second').waitFor();
    assert.equal(await bar.getByRole('button', { name: /^Turn off/ }).count(), 2);
    await shot('yolo');
    // Turning off needs no confirm.
    await bar.getByRole('button', { name: 'Turn off YOLO for sample' }).click();
    await bar.getByText('YOLO MODE: sample').waitFor({ state: 'detached' });
    await bar.getByText('YOLO MODE: second').waitFor();
    // "Turn off" in the bar turns that project's switch off too (the switch on screen is for "second", still on).
    assert.equal(await sw.isChecked(), true);
    await bar.getByRole('button', { name: 'Turn off YOLO for second' }).click();
    await bar.waitFor({ state: 'detached' });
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
    await bar.getByText('YOLO MODE: second').waitFor();
    await sw.click();
    await bar.waitFor({ state: 'detached' });
    await side('sample').click();
    assert.equal(await sw.isChecked(), false);
  });
  await step('the Graph tab marks what YOLO mode allowed as auto-allowed, and only that', async () => {
    const call = (method: string, ...args: unknown[]) => page.evaluate(([m, a]) => (globalThis as any).friendship.invoke(m, a), [method, args] as const);
    const state: any = ((await call('getState')) as any).value;
    const agentId: string = state.agents.find((a: any) => a.name === 'Implementer').id;
    const projectId: string = state.agents.find((a: any) => a.name === 'Implementer').projectId;
    await assert.equal(((await call('setOverrides', agentId, { modes: { git_commit: 'ask' }, commands: [] })) as any).ok, true);
    assert.equal(((await call('yoloSet', projectId, true, true)) as any).ok, true);
    try {
      const expandAll = async () => {
        const buttons = ownGroups().getByRole('button', { name: /Show actions/ });
        while (await buttons.count()) await buttons.first().click();
      };
      const events = page.locator('.gbox.event');
      const badges = page.locator('.gbox.event .auto-badge');
      // Before: earlier work was not allowed by YOLO, so it carries no badge.
      await page.locator('.item', { hasText: 'Implementer' }).click();
      await page.getByRole('tab', { name: 'Graph' }).click();
      await ownGroups().first().waitFor();
      await expandAll();
      await events.first().waitFor();
      assert.equal(await badges.count(), 0);
      const eventsBefore = await events.count();
      assert.equal(((await call('startRun', agentId, 'commit')) as any).ok, true);
      let last = '';
      for (let i = 0; i < 300; i++) {
        const s = ((await call('getState')) as any).value.agents.find((a: any) => a.id === agentId).status;
        last = ((await call('listRuns', agentId)) as any).value.at(-1).status;
        if (s === 'idle' && last === 'succeeded') break;
        await page.waitForTimeout(100);
      }
      assert.equal(last, 'succeeded');
      assert.equal(await page.locator('.approval').count(), 0);
      await expandAll();
      await badges.first().waitFor({ timeout: 20000 });
      assert.ok((await events.count()) > eventsBefore);
      assert.ok((await badges.count()) < (await events.count()), 'only the YOLO action is marked');
    } finally {
      await call('yoloSet', projectId, false);
      await call('setOverrides', agentId, { modes: {}, commands: [] });
    }
  });
  await step('standalone agents: add from the sidebar, tasks and approvals, YOLO bar, delete', async () => {
    const side = (name: string) => page.locator('.side .nav', { hasText: name });
    const bar = page.getByRole('alert').filter({ hasText: 'YOLO MODE' });
    await page.locator('.side-head', { hasText: 'Standalone agents' }).waitFor();
    // Add one with an app-managed folder.
    await button('Add standalone agent').click();
    let dialog = page.getByRole('dialog', { name: 'Add standalone agent' });
    assert.equal(await dialog.getByRole('radio', { name: 'App-managed private folder' }).isChecked(), true);
    await dialog.getByLabel('Name').fill('Solo');
    await dialog.getByRole('button', { name: 'Add standalone agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await side('Solo').waitFor();
    assert.equal(await side('Solo').getAttribute('aria-current'), 'true');
    await page.getByRole('heading', { name: 'Solo' }).waitFor();
    await shot('standalone');
    // Only the tabs that apply; the project-only parts are absent, not disabled.
    assert.deepEqual(await page.getByRole('tab').allInnerTexts(), ['Activity', 'Graph', 'Memory', 'Permissions']);
    assert.equal(await page.getByRole('tab', { name: 'Changes' }).count(), 0);
    for (const gone of ['Message board', 'Project doc', 'Calls', '+ Add agent', '+ Add team']) assert.equal(await button(gone).count(), 0);
    // A task that needs approval.
    await send('command');
    await page.locator('.approval').getByText(/Solo is asking to run a command/).waitFor();
    await side('Dashboard').click();
    await page.getByText(/^Standalone agent, /).first().waitFor();
    await page.getByRole('button', { name: 'Open Solo' }).click();
    await button('Allow once').click();
    await page.locator('.approval').waitFor({ state: 'detached' });
    await page.getByText('All finished.').waitFor();
    // YOLO: its own switch, confirm first, and the red bar names it.
    const sw = page.getByRole('switch', { name: 'YOLO mode' });
    assert.equal(await sw.isChecked(), false);
    await sw.click();
    dialog = page.getByRole('dialog', { name: 'Turn on YOLO mode?' });
    await dialog.getByRole('button', { name: 'Turn on YOLO' }).click();
    await dialog.waitFor({ state: 'detached' });
    await bar.getByText('YOLO MODE: Solo — everything runs without asking').waitFor();
    await side('Dashboard').click();
    await bar.getByText('YOLO MODE: Solo').waitFor();
    await side('Solo').click();
    await bar.getByRole('button', { name: 'Turn off YOLO for Solo' }).click();
    await bar.waitFor({ state: 'detached' });
    // One that uses a folder the user picked: the window sends no path.
    await button('Add standalone agent').click();
    dialog = page.getByRole('dialog', { name: 'Add standalone agent' });
    await dialog.getByRole('radio', { name: 'Use an existing folder' }).check();
    await dialog.getByLabel('Name').fill('Mine');
    await dialog.getByRole('button', { name: 'Choose folder…' }).click();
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
    await button('Add standalone agent').click();
    const dialog = page.getByRole('dialog', { name: 'Add standalone agent' });
    await dialog.getByLabel('Name').fill('Dash');
    await dialog.getByRole('button', { name: 'Add standalone agent' }).click();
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
    await approvals.getByLabel(/approved commands/).waitFor(); // the same card, with the approved-commands option
    assert.deepEqual(await side('Dashboard').locator('.badge').allInnerTexts(), ['2']);
    await up.getByRole('button', { name: /Implementer.*sample.*Needs you/ }).waitFor();
    await up.getByRole('button', { name: /Dash.*Standalone.*Needs you/ }).waitFor();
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
    await button('Add standalone agent').click();
    let dialog = page.getByRole('dialog', { name: 'Add standalone agent' });
    // The library has agents, so "From the library" is the default, and its own labels are unchanged.
    assert.equal(await dialog.getByRole('radio', { name: 'From the library' }).isChecked(), true);
    await dialog.locator('select').waitFor();
    await dialog.getByRole('radio', { name: 'Blank agent' }).check();
    assert.equal(await dialog.locator('select').count(), 0); // no library agent to pick
    assert.equal(await dialog.getByLabel('Name').inputValue(), ''); // it takes no name from a template
    await dialog.getByText('nothing allowed until you allow it', { exact: false }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Add standalone agent' }).isDisabled(), true); // a name is required
    await dialog.getByLabel('Name').fill('Plain');
    await shot('standalone-blank-dialog');
    await dialog.getByRole('button', { name: 'Add standalone agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await side('Plain').waitFor();
    await page.getByRole('heading', { name: 'Plain' }).waitFor();
    await page.getByText('Blank agent', { exact: false }).first().waitFor();
    assert.deepEqual(await page.getByRole('tab').allInnerTexts(), ['Activity', 'Graph', 'Memory', 'Permissions']);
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
    const leaveAndReturn = async () => { await page.getByRole('tab', { name: 'Activity' }).click(); await page.getByRole('tab', { name: 'Permissions' }).click(); };
    await button('Add standalone agent').click();
    let dialog = page.getByRole('dialog', { name: 'Add standalone agent' });
    await dialog.getByRole('radio', { name: 'Blank agent' }).check();
    await dialog.getByLabel('Name').fill('Reader');
    await dialog.getByRole('button', { name: 'Add standalone agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await side('Reader').waitFor();
    await page.getByRole('tab', { name: 'Permissions' }).click();
    await panel.getByText('Folders and files it can read').waitFor();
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
    await page.getByRole('tab', { name: 'Permissions' }).click();
    assert.equal(await setting('Extra read access').inputValue(), '');
    await panel.getByText(readDir, { exact: true }).waitFor();
    await page.getByRole('alert').filter({ hasText: 'YOLO MODE' }).getByRole('button', { name: 'Turn off YOLO for Reader' }).click();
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
  await step('reorder agents (milestone 13): drag, keyboard, kept after a restart, bad orders refused', reorderAgentsTest);
  await step('with an empty library, Blank agent is preselected and the dialog is not a dead end', async () => {
    // Empty the library through the window's own calls: remove every project agent, then every library agent.
    await page.evaluate(async () => {
      const f = (globalThis as any).friendship;
      const state = (await f.invoke('getState', [])).value;
      for (const a of state.agents) await f.invoke('deleteAgent', [a.id, true]);
      for (const t of state.templates) await f.invoke('deleteTemplate', [t.id]);
    });
    await button('Add standalone agent').click();
    const dialog = page.getByRole('dialog', { name: 'Add standalone agent' });
    assert.equal(await dialog.getByRole('radio', { name: 'Blank agent' }).isChecked(), true);
    assert.equal(await dialog.getByRole('radio', { name: 'From the library' }).isDisabled(), true);
    await dialog.getByText('Your library is empty', { exact: false }).waitFor();
    await dialog.getByLabel('Name').fill('Only');
    await shot('standalone-blank-empty-library');
    await dialog.getByRole('button', { name: 'Add standalone agent' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.locator('.side .nav', { hasText: 'Only' }).waitFor();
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

// ---- Reorder agents (milestone 13) ----
async function reorderAgentsTest() {
  const invoke = (method: string, args: unknown[]) => page.evaluate(([m, a]) => (globalThis as any).friendship.invoke(m, a), [method, args] as [string, unknown[]]);
  const names = () => page.locator('[data-testid=agent-row] .item b').allInnerTexts();
  const handle = (name: string) => page.getByRole('button', { name: `Drag to reorder ${name}`, exact: true });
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
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Drag to reorder Bob');
  await page.keyboard.press('Alt+ArrowDown');
  await page.getByText(`Bob moved to position ${total} of ${total}`, { exact: true }).waitFor();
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
