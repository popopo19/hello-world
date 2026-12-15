import type { Locator, Page } from 'playwright-core';

/** A new project has no team. Makes its first one with the form, which suggests the project's own folder. */
export async function firstTeam(page: Page, button: (n: string | RegExp) => Locator, name: string) {
  const dialog = page.getByRole('dialog');
  await button('New team').click();
  await dialog.getByText("This is the project's folder.").waitFor();
  await dialog.getByLabel('Team name').fill(name);
  await dialog.getByRole('button', { name: 'Create team' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByLabel(`Team ${name}`, { exact: true }).waitFor();
}
