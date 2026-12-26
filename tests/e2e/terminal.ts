import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { ElectronApplication, Page } from 'playwright-core';

/** The project's terminal panel: a real shell that the window types into, with copy, paste, Ctrl+C and no menu shortcuts. */
export async function terminalTest(app: ElectronApplication, page: Page, repo: string, shot: (name: string) => Promise<void>) {
  const toggle = page.getByRole('button', { name: 'Terminal', exact: true });
  const panel = page.getByRole('region', { name: 'Terminal' });
  const rows = panel.locator('.terminal-box:not(.off) .xterm-rows'); // the shown tab's
  const tab = (n: number) => panel.getByRole('tab', { name: `Shell ${n}`, exact: true });
  const typing = () => panel.locator('.terminal-box:not(.off) .xterm-helper-textarea:focus').waitFor({ state: 'attached' });
  const see = (text: string | RegExp) => rows.getByText(text).first().waitFor();
  const run = async (line: string) => { await page.keyboard.type(line); await page.keyboard.press('Enter'); };
  await toggle.click();
  await typing();
  await run('echo sum-$((40+2)); pwd');
  await see('sum-42');
  await see(repo);
  // No app variables, and none of the app's open files (its database, its sockets).
  await run('clear; echo "vars:$(env | grep -cE "^(HELLO_WORLD_|ELECTRON_)")"; echo "files:$(ls -l /proc/$$/fd | grep -cE "sqlite|\\.db|socket:")"');
  await see('vars:0');
  await see('files:0');
  // Every terminal master the app holds is close-on-exec, so no process it starts later gets one.
  const proc = `/proc/${app.process().pid}`;
  const masters = fs.readdirSync(`${proc}/fd`).filter((fd) => { try { return fs.readlinkSync(`${proc}/fd/${fd}`).endsWith('ptmx'); } catch { return false; } });
  assert.ok(masters.length);
  for (const fd of masters) assert.ok(parseInt(/^flags:\s*([0-7]+)/m.exec(fs.readFileSync(`${proc}/fdinfo/${fd}`, 'utf8'))![1]!, 8) & 0o2000000, `terminal fd ${fd} is inherited`);
  await run('clear; echo going-$((0+1)); sleep 60');
  await see('going-1');
  await page.waitForTimeout(500);
  await page.keyboard.press('Control+c');
  await run('echo back-$((1+1))');
  await see('back-2');
  // Ctrl+W deletes a word and Ctrl+R searches history: the window stays open and is not reloaded.
  await page.keyboard.type('echo keep dropped');
  await page.keyboard.press('Control+w');
  await run('$((2+2))');
  await see('keep 4');
  await page.keyboard.press('Control+r');
  await see(/reverse-i-search/);
  await page.keyboard.press('Control+c');
  await app.evaluate(({ clipboard }) => clipboard.writeText('echo pasted-$((3+3))'));
  await run('clear');
  await page.keyboard.press('Control+Shift+V');
  await page.keyboard.press('Enter');
  await see('pasted-6');
  await app.evaluate(({ clipboard }) => clipboard.writeText('nothing'));
  await rows.getByText('pasted-6').first().click({ clickCount: 3, force: true });
  await page.keyboard.press('Control+Shift+C');
  assert.match(await app.evaluate(({ clipboard }) => clipboard.readText()), /pasted-6/);
  // Printed escape sequences make no link and do not touch the clipboard.
  await app.evaluate(({ clipboard }) => clipboard.writeText('mine'));
  await run("clear; printf '\\e]52;c;ZXZpbA==\\a\\e]8;;http://example.invalid/\\alinked\\e]8;;\\a\\n'");
  await see('linked');
  await rows.getByText('linked').first().click({ force: true });
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), 'mine');
  await shot('terminal');
  // Closing keeps the session.
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await panel.waitFor({ state: 'detached' });
  await toggle.click();
  await see('linked');
  await typing();
  await run('exit');
  await panel.getByRole('button', { name: 'New shell' }).click();
  await typing();
  await run('echo fresh-$((4+4))');
  await see('fresh-8');
  // A second tab is another shell, and switching keeps both.
  await run('tab=first');
  await panel.getByRole('button', { name: 'New terminal' }).click();
  await typing();
  await run('echo "second:${tab:-unset}:$((5+5))"; pwd');
  await see('second:unset:10');
  await see(repo);
  await shot('terminal-tabs');
  await tab(1).click();
  await typing();
  await see('fresh-8');
  await run('echo "still:$tab"');
  await see('still:first');
  await tab(2).click();
  await see('second:unset:10');
  // Hiding the panel keeps both tabs, and the one that was shown.
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await panel.waitFor({ state: 'detached' });
  await toggle.click();
  await typing();
  await see('second:unset:10');
  assert.equal(await panel.getByRole('tab').count(), 2);
  // Closing a tab ends its shell only.
  await run('clear; echo "pid2=$$."');
  const pid2 = Number(/pid2=(\d+)\./.exec(await rows.getByText(/pid2=\d+\./).first().innerText())![1]);
  await panel.getByRole('button', { name: 'Close shell 2' }).click();
  await tab(2).waitFor({ state: 'detached' });
  await typing();
  for (let i = 0; i < 100 && fs.existsSync(`/proc/${pid2}`); i++) await page.waitForTimeout(50);
  assert.ok(!fs.existsSync(`/proc/${pid2}`), 'the closed tab left its shell running');
  await run('echo "after:$tab"');
  await see('after:first');
  await toggle.click();
}
