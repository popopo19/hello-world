import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

/** Duplicate a team from its form. Starts in the Agent library. */
export async function teamDuplicateTest(page: Page) {
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
  await button('Agent library').click();
  await button('+ New starter pack').click();
  await page.getByLabel('Starter pack title').fill('Twins');
  await button('Create a new agent').click();
  await page.getByRole('group', { name: 'Member', exact: true }).getByLabel('Name', { exact: true }).fill('Solo');
  await button('Create starter pack').click();
  await button('Delete starter pack…').waitFor();

  // Unsaved edits: ask first; Cancel keeps them.
  await page.getByLabel('Starter pack title').fill('Twins edited');
  await button('Duplicate starter pack Twins').click();
  await page.getByRole('dialog').getByText('Your unsaved changes will be lost.').waitFor();
  await button('Cancel').click();
  assert.equal(await page.getByLabel('Starter pack title').inputValue(), 'Twins edited');
  await page.getByLabel('Starter pack title').fill('Twins');

  // Clean form: duplicates at once and opens the copy.
  await button('Duplicate starter pack Twins').click();
  await page.getByRole('heading', { name: 'Twins copy', level: 2 }).waitFor();
  assert.equal(await page.getByLabel('Starter pack title').inputValue(), 'Twins copy');
  await page.getByRole('group', { name: 'Member Solo', exact: true }).waitFor();
  await button('Duplicate starter pack Twins copy').click();
  await page.getByRole('heading', { name: 'Twins copy copy', level: 2 }).waitFor();

  // Duplicate name on save gives a clear error.
  await page.getByLabel('Starter pack title').fill('twins');
  await button('Save starter pack').click();
  await page.getByText(/already a starter pack named/).waitFor();
  await page.locator('.toast').getByRole('button', { name: 'Dismiss' }).click();

  // Clean up both copies and the original.
  for (let i = 0; i < 3; i++) {
    await page.locator('button.item', { hasText: /^Twins/ }).first().click();
    await button('Delete starter pack…').click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete starter pack', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
  }
  assert.equal(await page.locator('button.item', { hasText: /^Twins/ }).count(), 0);
}
