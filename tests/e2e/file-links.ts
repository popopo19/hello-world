import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

/** Needs notes.md (which links to bin.dat) and bin.dat among the files of the project `sample`, and an empty library. Adds its own agent and removes it. */
export async function fileLinksTest(page: Page) {
  const view = (v: string) => page.getByRole('button', { name: v, exact: true });
  const agentRow = page.locator('.item', { hasText: 'Linker' });
  const marked = page.locator('[data-testid=file-row][data-marked]');
  const markedName = () => marked.locator('.pfile-head b').innerText();

  await page.locator('.side .nav', { hasText: 'sample' }).click();
  await page.getByRole('button', { name: /^(\+ )?Add agent\/team$/ }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add agent/team' });
  await dialog.getByLabel('Name', { exact: true }).fill('Linker');
  await dialog.getByRole('button', { name: 'Add agent', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await agentRow.click();
  await page.getByLabel(/^Task for/).fill('filelinks');
  await view('Send').click();
  const run = page.locator('.run').last();
  await run.getByText(/^Done in/).waitFor();
  const md = run.locator('.md').filter({ hasText: 'Files:' });
  // The real names are shown, not the agent's words; a link that cannot be decoded and an image are not buttons.
  assert.deepEqual(await md.locator('.file-link').allInnerTexts(), ['notes.md', 'no such file.md', 'bin.dat']);
  assert.equal(await md.locator('.file-link').first().getAttribute('title'), 'notes.md');
  assert.equal(await md.getByText('the report').count(), 0);
  assert.equal(await md.locator('img').count(), 0);
  assert.deepEqual(await md.locator('a').evaluateAll((els) => els.map((e) => (e as any).getAttribute('href'))), ['https://example.com/']);
  const link = (name: string) => md.getByRole('button', { name, exact: true });

  // A missing file: a message, and no navigation.
  await link('no such file.md').click();
  const toast = page.locator('.toast');
  await toast.getByText('There is no file named “no such file.md” in this project.').waitFor();
  assert.equal(await page.getByRole('tab', { name: 'Activity', exact: true }).getAttribute('aria-selected'), 'true');
  assert.equal(await view('Files').getAttribute('aria-current'), 'false');
  await toast.getByRole('button', { name: 'Dismiss' }).click();

  // A file that is there: its row is marked and in view, with the preview under it.
  await page.setViewportSize({ width: 1280, height: 500 });
  await link('bin.dat').click();
  await marked.getByRole('region', { name: 'Preview of bin.dat' }).waitFor();
  assert.equal(await view('Files').getAttribute('aria-current'), 'true');
  assert.equal(await markedName(), 'bin.dat');
  await page.waitForFunction(() => {
    const r = document.querySelector('.pfile[data-marked]')!.getBoundingClientRect();
    return r.top >= 0 && r.top < window.innerHeight / 2;
  });

  // Coming back by the side button does not jump again.
  await agentRow.click();
  await view('Files').click();
  await page.getByTestId('file-row').first().waitFor();
  assert.equal(await marked.count(), 0);
  assert.equal(await page.getByRole('region', { name: /^Preview of/ }).count(), 0);

  // The same link works again, and so does a link followed while already on the Files page, twice.
  await agentRow.click();
  await link('notes.md').click();
  await marked.getByRole('region', { name: 'Preview of notes.md' }).waitFor();
  const inPreview = () => page.getByRole('region', { name: 'Preview of notes.md' }).locator('.file-link');
  await inPreview().filter({ hasText: 'bin.dat' }).click();
  await marked.getByRole('region', { name: 'Preview of bin.dat' }).waitFor();
  assert.equal(await markedName(), 'bin.dat');
  await view('Preview notes.md').click(); // previewed by hand: at the bottom, nothing marked
  await inPreview().first().waitFor();
  assert.equal(await marked.count(), 0);
  await inPreview().filter({ hasText: 'bin.dat' }).click();
  await marked.getByRole('region', { name: 'Preview of bin.dat' }).waitFor();
  await marked.getByRole('button', { name: 'Close preview' }).click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(async () => {
    const f = (globalThis as any).helloWorld;
    for (const a of (await f.invoke('getState', [])).value.agents) if (a.name === 'Linker') await f.invoke('deleteAgent', [a.id, true]);
  });
}
