import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';

/** Deleting a library agent and a team: the dialogs say what happens, and nothing in projects is changed. */
export async function templateDeleteTest(page: Page, button: (name: string | RegExp) => Locator) {
  const call = (name: string, args: unknown[]) => page.evaluate(async ([n, a]) => {
    const r = await (globalThis as any).helloWorld.invoke(n, a);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }, [name, args] as [string, unknown[]]);
  const state = () => call('getState', []);
  let agentId: string | undefined;
  try {
    const first = (await state()).templates[0];
    const { id: _i, version: _v, ...cfg } = first;
    const project = (await state()).projects[0];
    const tpl = await call('createTemplate', [{ ...cfg, name: 'TD Tpl', description: 'delete test' }]);
    agentId = (await call('addAgent', [project.id, tpl.id, 'TD Agent'])).id;

    await button('Agent library').click();
    await button(/^TD Tpl/).click();

    // The agent is an independent copy, so nothing blocks the delete. The dialog says so.
    await button('Delete agent…').click();
    const dialog = page.getByRole('dialog', { name: 'Delete TD Tpl?' });
    await dialog.getByText('independent copies', { exact: false }).waitFor();
    await dialog.getByText('not deleted or changed', { exact: false }).waitFor();
    await dialog.getByText('Past tasks and their costs are kept', { exact: false }).waitFor();
    assert.equal(await dialog.getByText(/made from it|Reset to template|in use/).count(), 0, 'no counts or links to the library');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.ok((await state()).templates.some((t: any) => t.id === tpl.id));

    await button('Delete agent…').click();
    await dialog.getByRole('button', { name: 'Delete agent' }).click();
    await button(/^TD Tpl/).waitFor({ state: 'detached' });

    // The project agent is still there, unchanged.
    const after = await state();
    const agent = after.agents.find((a: any) => a.id === agentId);
    assert.ok(agent);
    assert.equal(agent.name, 'TD Agent');
    const id = await call('agentIdentity', [{ agentId }]);
    assert.equal(id.config.description, 'delete test');

    // A starter pack: the dialog says project copies are untouched.
    await call('saveTeam', [null, 'TD Team', [{ ...cfg, id: null, name: 'TD Member' }]]);
    await button('Agent library').click();
    await button(/^TD Team/).click();
    await button('Delete starter pack…').click();
    const teamDialog = page.getByRole('dialog', { name: 'Delete TD Team?' });
    await teamDialog.getByText('independent copies', { exact: false }).waitFor();
    await teamDialog.getByText('not deleted or changed', { exact: false }).waitFor();
    await teamDialog.getByRole('button', { name: 'Cancel' }).click();
    await teamDialog.waitFor({ state: 'detached' });
    assert.ok((await state()).teams.some((t: any) => t.name === 'TD Team'));
    await button('Delete starter pack…').click();
    await teamDialog.getByRole('button', { name: 'Delete starter pack' }).click();
    await button(/^TD Team/).waitFor({ state: 'detached' });
    assert.ok((await state()).agents.some((a: any) => a.id === agentId));
  } finally {
    if (agentId) await call('deleteAgent', [agentId, true]).catch(() => undefined);
  }
}
