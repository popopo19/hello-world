import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';

/** Export and import of library agents and teams. The app's "native dialogs" use <data dir>/e2e-transfer-path.txt (see src/main/app.ts). */
export async function transferTest(page: Page, dataDir: string, button: (n: string | RegExp) => Locator) {
  const exportFile = path.join(dataDir, 'e2e-export.json');
  const pathFile = path.join(dataDir, 'e2e-transfer-path.txt');
  const point = (p: string) => fs.writeFileSync(pathFile, p);
  const member = (name: string, modes: object) => ({
    name, description: 'from a file', systemPrompt: 'Be brief.', runtime: 'claude-code', provider: 'anthropic', model: 'sonnet',
    permissions: { modes, commands: [] }, budget: {}, expectedDurationMs: 600000,
  });
  fs.rmSync(exportFile, { force: true });
  point(exportFile);

  await button('Agent library').click();
  const name = await page.locator('.list .item b').first().innerText();
  await button(new RegExp('^' + name + ' v')).first().click();
  // Export one agent: the dialog says what is and is not included.
  await button('Export…').click();
  const dialog = page.getByRole('dialog', { name: `Export agent ${name}` });
  await dialog.getByText(/Not included: API keys, memory, run history, project paths, extra read access, ids/).waitFor();
  await dialog.getByRole('button', { name: 'Choose where to save…' }).click();
  await dialog.getByText(/^Saved to /).waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  const exported = JSON.parse(fs.readFileSync(exportFile, 'utf8'));
  assert.equal(exported.format, 'hello-world-export');
  assert.equal(exported.kind, 'agent');
  assert.equal(exported.agent.name, name);
  assert.equal('id' in exported.agent, false);
  assert.ok(!fs.readFileSync(exportFile, 'utf8').includes(dataDir));

  // Import it back: the name is taken, so the default is "Helper imported". Nothing is saved before confirming.
  await button('Import…').click();
  const imp = page.getByRole('dialog', { name: `Import agent ${name}?` });
  await imp.getByText(/Nothing is saved until you confirm/).waitFor();
  await imp.getByText(/already exists/).waitFor();
  assert.equal(await imp.getByLabel('Agent name').inputValue(), name + ' imported');
  assert.equal(await button(new RegExp('^' + name + ' imported v')).count(), 0);
  await imp.getByRole('button', { name: 'Import', exact: true }).click();
  await page.getByText(`Imported agent ${name} imported.`).waitFor();
  await button(new RegExp('^' + name + ' imported v1')).waitFor();

  // Same file again, then skip: nothing new.
  await button('Import…').click();
  await page.getByRole('dialog', { name: `Import agent ${name}?` }).getByRole('button', { name: 'Skip' }).click();
  await page.getByText('Nothing imported.').waitFor();
  assert.equal(await button(new RegExp('^' + name + ' imported 2 v')).count(), 0);

  // A bad file (an unknown key) is refused before anything is shown.
  fs.writeFileSync(path.join(dataDir, 'bad.json'), JSON.stringify({ format: 'hello-world-export', version: 1, kind: 'agent', agent: { ...member('Evil', {}), apiKey: 'sk-x' } }));
  point(path.join(dataDir, 'bad.json'));
  await button('Import…').click();
  await page.getByText(/not a valid hello world export/).first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);

  // A team file: the dialog counts the agents and shows each one's permissions.
  const teamFile = path.join(dataDir, 'team-in.json');
  fs.writeFileSync(teamFile, JSON.stringify({ format: 'hello-world-export', version: 1, kind: 'team', team: { name: 'Squad', members: [member('Sq One', { read_files: 'allow' }), member('Sq Two', {}), member('Sq Boss', { approve_requests: 'allow' })] } }));
  point(teamFile);
  await button('Import…').click();
  const warned = page.getByRole('dialog', { name: 'Import 3 agents and starter pack Squad?' });
  await warned.getByText(/^Warning: Sq Boss will be able to approve other agents' requests/).waitFor();
  await warned.getByRole('button', { name: 'Skip' }).click();
  fs.writeFileSync(teamFile, JSON.stringify({ format: 'hello-world-export', version: 1, kind: 'team', team: { name: 'Squad', members: [member('Sq One', { read_files: 'allow' }), member('Sq Two', {})] } }));
  point(teamFile);
  await button('Import…').click();
  const tdlg = page.getByRole('dialog', { name: 'Import 2 agents and starter pack Squad?' });
  await tdlg.getByText(/read_files allow/).waitFor();
  await tdlg.getByText(/none granted/).waitFor();
  await tdlg.getByRole('button', { name: 'Import', exact: true }).click();
  await page.getByText('Imported starter pack Squad (2 agents).').waitFor();
  await button('Squad Sq One, Sq Two').click();

  // Export the team.
  fs.rmSync(exportFile, { force: true });
  point(exportFile);
  await button('Export…').click();
  const tex = page.getByRole('dialog', { name: 'Export starter pack Squad' });
  await tex.getByText(/Sq One, Sq Two/).waitFor();
  await tex.getByRole('button', { name: 'Choose where to save…' }).click();
  await tex.getByText(/^Saved to /).waitFor();
  await tex.getByRole('button', { name: 'Close' }).click();
  const team = JSON.parse(fs.readFileSync(exportFile, 'utf8'));
  assert.equal(team.kind, 'team');
  assert.deepEqual(team.team.members.map((m: { name: string }) => m.name), ['Sq One', 'Sq Two']);
  assert.deepEqual(team.team.members[0].permissions.modes, { read_files: 'allow' });
  fs.rmSync(pathFile, { force: true });
}
