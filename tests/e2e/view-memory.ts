import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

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
