import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';

/** Deleting a library agent and a team: the dialogs say what happens, and nothing in projects is changed. */
export async function templateDeleteTest(page: Page, button: (name: string | RegExp) => Locator) {
  const call = (name: string, args: unknown[]) => page.evaluate(async ([n, a]) => {
    const r = await (globalThis as any).friendship.invoke(n, a);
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

    // In use directly: refused, with the agents listed.
    await button('Delete agent…').click();
    let dialog = page.getByRole('dialog', { name: 'TD Tpl is in use' });
    await dialog.getByText(`TD Agent in ${project.name}`).waitFor();
    await dialog.getByRole('button', { name: 'OK' }).click();
    await dialog.waitFor({ state: 'detached' });

    // The agent gets its own copy (as after an edit on its Identity tab); now the delete is allowed, with counts.
    await call('agentIdentitySave', [{ agentId, config: { ...cfg, name: 'TD Agent', model: 'mine' } }]);
    await button('Delete agent…').click();
    dialog = page.getByRole('dialog', { name: 'Delete TD Tpl?' });
    await dialog.getByText('1 project or standalone agent was made from it.').waitFor();
    await dialog.getByText('independent copies', { exact: false }).waitFor();
    await dialog.getByText('not deleted or changed', { exact: false }).waitFor();
    await dialog.getByText('Reset to template', { exact: false }).waitFor();
    await dialog.getByText('Past tasks and their costs are kept', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.ok((await state()).templates.some((t: any) => t.id === tpl.id));

    await button('Delete agent…').click();
    await dialog.getByRole('button', { name: 'Delete agent' }).click();
    await button(/^TD Tpl/).waitFor({ state: 'detached' });

    // The project agent is still there, unchanged, and says where it came from.
    const after = await state();
    const agent = after.agents.find((a: any) => a.id === agentId);
    assert.ok(agent);
    assert.equal(agent.name, 'TD Agent');
    const id = await call('agentIdentity', [{ agentId }]);
    assert.equal(id.config.model, 'mine');
    assert.equal(id.canReset, false);
    assert.match(id.resetBlockedReason, /deleted/);
    assert.match(id.notes.join(' '), /TD Tpl.*no longer in the library/);

    // A team: the dialog says project copies are untouched.
    await call('saveTeam', [null, 'TD Team', [{ ...cfg, id: null, name: 'TD Member' }]]);
    await button('Agent library').click();
    await button(/^TD Team/).click();
    await button('Delete starter pack…').click();
    dialog = page.getByRole('dialog', { name: 'Delete TD Team?' });
    await dialog.getByText('independent copies', { exact: false }).waitFor();
    await dialog.getByText('not deleted or changed', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.ok((await state()).teams.some((t: any) => t.name === 'TD Team'));
    await button('Delete starter pack…').click();
    await dialog.getByRole('button', { name: 'Delete starter pack' }).click();
    await button(/^TD Team/).waitFor({ state: 'detached' });
    assert.ok((await state()).agents.some((a: any) => a.id === agentId));
  } finally {
    if (agentId) await call('deleteAgent', [agentId, true]).catch(() => undefined);
  }
}
