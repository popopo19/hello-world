import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

/**
 * Two projects keep their own views, and a jump from Home wins over the remembered one, opening the closed team around the agent.
 * `agent` is an idle agent of the team `team` in the project `name`; `other` is another project. Ends on `name`, the agent idle.
 */
export async function viewMemoryJumpTest(page: Page, name: string, team: string, agent: string, other: string) {
  const project = (p: string) => page.locator('.side .nav', { hasText: p }).click();
  const view = (v: string) => page.getByRole('button', { name: v, exact: true });
  const row = page.locator('.item', { hasText: agent });
  const activity = page.getByRole('tab', { name: 'Activity', exact: true });

  await row.click();
  await page.getByLabel(/^Task for/).fill('wait'); // keeps the agent up, so Home lists it
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.locator('.status', { hasText: 'Working' }).first().waitFor();
  await page.getByRole('button', { name: `Collapse ${team}`, exact: true }).click();
  await view('Files').click();

  await project(other);
  await view('Tasks').click();
  await project(name);
  assert.equal(await view('Files').getAttribute('aria-current'), 'true');
  await page.getByRole('button', { name: `Expand ${team}`, exact: true }).waitFor(); // still closed, once the teams have loaded
  assert.equal(await row.isVisible(), false);
  await project(other);
  assert.equal(await view('Tasks').getAttribute('aria-current'), 'true');

  await page.locator('.side .nav', { hasText: 'Dashboard' }).click();
  await page.getByRole('list', { name: 'Agents up' }).getByRole('button', { name: new RegExp(agent) }).click();
  await row.waitFor();
  assert.equal(await row.getAttribute('aria-current'), 'true');
  assert.equal(await activity.getAttribute('aria-selected'), 'true');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByText(/^Stopped in/).waitFor();
}

/** A project looks as it was left after visiting another page. Starts and ends on the agent's Activity tab, terminal closed. */
export async function viewMemoryTest(page: Page) {
  const side = (name: string) => page.locator('.side .nav', { hasText: name });
  const toggle = page.getByRole('button', { name: 'Terminal', exact: true });
  const panel = page.getByRole('region', { name: 'Terminal' });
  const rows = panel.locator('.terminal-box:not(.off) .xterm-rows');
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  const leaveAndReturn = async (where: string) => {
    await side(where).click();
    await panel.waitFor({ state: 'detached' });
    await side('sample').click();
  };

  await tab('Memory').click();
  await toggle.click();
  await panel.locator('.terminal-box:not(.off) .xterm-helper-textarea:focus').waitFor({ state: 'attached' });
  await page.keyboard.type('echo kept-$((20+3))');
  await page.keyboard.press('Enter');
  await rows.getByText('kept-23').first().waitFor();
  await panel.getByRole('button', { name: 'New terminal' }).click();
  const tabs = await panel.getByRole('tab').count();
  await panel.getByRole('tab').first().click();
  for (const where of ['Dashboard', 'Usage', 'Settings', 'Agent library']) {
    await leaveAndReturn(where);
    await rows.getByText('kept-23').first().waitFor();
    assert.equal(await panel.getByRole('tab').count(), tabs);
    assert.equal(await panel.getByRole('tab').first().getAttribute('aria-selected'), 'true');
    assert.equal(await tab('Memory').getAttribute('aria-selected'), 'true');
  }
  // A restored panel does not take the keyboard.
  assert.equal(await panel.locator('.xterm-helper-textarea:focus').count(), 0);
  // Close every extra tab, then the panel: it stays closed.
  await panel.getByRole('button', { name: `Close shell ${tabs}` }).click();
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  const tasks = page.getByRole('button', { name: 'Tasks', exact: true });
  await tasks.click();
  await side('Usage').click();
  await side('sample').click();
  assert.equal(await tasks.getAttribute('aria-current'), 'true');
  assert.equal(await panel.count(), 0);
  // Choosing the agent again from another view starts at Activity, as before.
  await page.locator('.item', { hasText: 'Implementer' }).click();
  assert.equal(await tab('Activity').getAttribute('aria-selected'), 'true');
}
