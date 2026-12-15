import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { AGENT_TOOLS } from '../src/core/mcp/tools';
import type { OrgTeam, OrgTeamDeletePreview } from '../src/shared/types';
import { setup } from './helpers';

// The window-facing layer for organization teams: strict arguments, confirmation, audit log, running-agent refusal.
// The tree rules (cycles, folders, names) are tested with the core in org-teams.test.ts; here the core is replaced by spies.

const team = (o: Partial<OrgTeam> = {}): OrgTeam => ({
  id: 't1', projectId: 'p', parentTeamId: null, name: 'Core', repoPath: '/tmp/core', defaultBranch: 'main', doc: '', budget: { usd: null }, createdAt: 1, ...o,
});

async function world() {
  const s = await setup({ loop: async () => 'done' });
  const changed = vi.fn();
  const h = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed }) as unknown as Record<string, (...a: unknown[]) => any>;
  const audit = (like: string) => (s.app.store.db.prepare('SELECT action, outcome, detail FROM audit_log WHERE action LIKE ?').all(like) as { action: string; outcome: string; detail: string }[]);
  return { ...s, h, changed, audit };
}

describe('org team calls: arguments', () => {
  it('reject bad shapes before reaching the core', async () => {
    const w = await world();
    const core = vi.spyOn(w.app.orgTeams, 'create');
    const ok = { projectId: w.project.id, parentTeamId: null, name: 'Core', repoPath: '/tmp/x' };
    for (const bad of [
      { ...ok, extra: 1 }, { ...ok, name: '' }, { ...ok, name: '   ' }, { ...ok, name: 'x'.repeat(101) }, { ...ok, repoPath: 'x'.repeat(4097) },
      { ...ok, repoPath: '' }, { ...ok, projectId: 7 }, { ...ok, parentTeamId: undefined }, { ...ok, parentTeamId: '' }, { ...ok, projectId: 'p'.repeat(201) },
    ]) await expect(Promise.resolve().then(() => w.h.createOrgTeam!(bad)), JSON.stringify(bad).slice(0, 80)).rejects.toThrow();
    await expect(Promise.resolve().then(() => w.h.createOrgTeam!())).rejects.toThrow();
    await expect(Promise.resolve().then(() => w.h.createOrgTeam!(ok, 'extra'))).rejects.toThrow();
    expect(core).not.toHaveBeenCalled();

    for (const [name, args] of [
      ['listOrgTeams', [42]], ['listOrgTeams', [{ id: 'a' }]], ['renameOrgTeam', ['t1', '']], ['renameOrgTeam', ['t1', 'x'.repeat(101)]], ['renameOrgTeam', [1, 'a']],
      ['moveOrgTeam', ['t1']], ['moveOrgTeam', ['t1', '']], ['moveOrgTeam', ['', null]], ['previewDeleteOrgTeam', [{}]], ['previewDeleteOrgTeam', ['']],
      ['moveAgentToTeam', [{ instanceId: 'a' }]], ['moveAgentToTeam', [{ instanceId: 'a', teamId: null, extra: 1 }]],
      ['moveAgentToTeam', [{ instanceId: 'a', teamId: null, repoPath: 'x'.repeat(4097) }]], ['moveAgentToTeam', ['a', null]],
    ] as [string, unknown[]][]) await expect(Promise.resolve().then(() => w.h[name]!(...args)), name).rejects.toThrow();
  });

  it('destructive calls need confirm: true exactly', async () => {
    const w = await world();
    const del = vi.spyOn(w.app.orgTeams, 'delete');
    for (const bad of [{ id: 't1' }, { id: 't1', confirm: false }, { id: 't1', confirm: 'true' }, { id: 't1', confirm: 1 }, { id: 't1', confirm: true, extra: 1 }, { confirm: true }, 't1'])
      await expect(Promise.resolve().then(() => w.h.deleteOrgTeam!(bad)), JSON.stringify(bad)).rejects.toThrow();
    expect(del).not.toHaveBeenCalled();
    expect(w.audit('delete team%')).toEqual([]);
  });
});

describe('org team calls: reach the core and are audit-logged', () => {
  it('create, rename, move', async () => {
    const w = await world();
    const t = team({ projectId: w.project.id });
    const create = vi.spyOn(w.app.orgTeams, 'create').mockResolvedValue(t);
    vi.spyOn(w.app.orgTeams, 'get').mockImplementation((id) => team({ id, projectId: w.project.id, name: id === 't2' ? 'Renamed' : id === 'par' ? 'Parent' : 'Core' }));
    const rename = vi.spyOn(w.app.orgTeams, 'rename').mockReturnValue(team({ id: 't1', projectId: w.project.id, name: 'Renamed' }));
    const move = vi.spyOn(w.app.orgTeams, 'move').mockReturnValue(team({ id: 't1', projectId: w.project.id, parentTeamId: 'par' }));
    vi.spyOn(w.app.orgTeams, 'list').mockReturnValue([t]);

    const req = { projectId: w.project.id, parentTeamId: null, name: 'Core', repoPath: '/tmp/core' };
    expect(await w.h.createOrgTeam!(req)).toEqual(t);
    expect(create).toHaveBeenCalledWith(req);
    expect(w.h.listOrgTeams!(w.project.id)).toEqual([t]);
    expect(w.h.renameOrgTeam!('t1', 'Renamed')).toMatchObject({ name: 'Renamed' });
    expect(rename).toHaveBeenCalledWith('t1', 'Renamed');
    expect(w.h.moveOrgTeam!('t1', 'par')).toMatchObject({ parentTeamId: 'par' });
    expect(move).toHaveBeenCalledWith('t1', 'par');

    expect(w.audit('create team%')).toHaveLength(1);
    expect(w.audit('rename team%')).toHaveLength(1);
    expect(w.audit('move team%')).toHaveLength(1);
    expect(w.audit('move team%')[0]!.detail).toMatch(/By the user.*Parent/);
    expect(w.changed).toHaveBeenCalledTimes(3);
  });

  it('listOrgTeams refuses a standalone agent hidden project id', async () => {
    const w = await world();
    expect(() => w.h.listOrgTeams!('no-such-project')).toThrow();
  });

  it('delete: confirmed, counted in the audit log, never touches disk, refused while an agent runs', async () => {
    const w = await world();
    const preview: OrgTeamDeletePreview = {
      teams: [{ id: 't1', name: 'Core', depth: 0 }, { id: 't2', name: 'Sub', depth: 1 }],
      agents: [{ instanceId: w.agent.id, name: w.agent.name, teamId: 't1', teamName: 'Core', runCount: 2 }],
    };
    vi.spyOn(w.app.orgTeams, 'get').mockReturnValue(team({ projectId: w.project.id }));
    vi.spyOn(w.app.orgTeams, 'deletePreview').mockReturnValue(preview);
    const del = vi.spyOn(w.app.orgTeams, 'delete').mockResolvedValue(preview);
    expect(w.h.previewDeleteOrgTeam!('t1')).toEqual(preview);

    // running agent: refused, core never asked to delete
    vi.spyOn(w.app as any, 'isBusy').mockReturnValue(true);
    await expect(w.h.deleteOrgTeam!({ id: 't1', confirm: true })).rejects.toThrow(/Stop .* running/);
    expect(del).not.toHaveBeenCalled();
    expect(w.audit('delete team%')).toEqual([]);
    vi.spyOn(w.app as any, 'isBusy').mockReturnValue(false);

    expect(await w.h.deleteOrgTeam!({ id: 't1', confirm: true })).toEqual(preview);
    expect(del).toHaveBeenCalledWith('t1', { confirm: true });
    const rows = w.audit('delete team%');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toContain('2 team(s) and 1 agent(s)');
    expect(rows[0]!.detail).toContain('Folders on disk were kept');
    expect(fs.existsSync(w.repo)).toBe(true);
  });

  it('moving an agent: refused while it runs, audit-logged otherwise', async () => {
    const w = await world();
    vi.spyOn(w.app.orgTeams, 'get').mockReturnValue(team({ projectId: w.project.id, name: 'Core' }));
    const move = vi.spyOn(w.app.orgTeams, 'moveAgent').mockResolvedValue({ instanceId: w.agent.id, projectId: w.project.id, teamId: 't1', repoPath: null });
    const busy = vi.spyOn(w.app as any, 'isBusy').mockReturnValue(true);
    await expect(w.h.moveAgentToTeam!({ instanceId: w.agent.id, teamId: 't1' })).rejects.toThrow(/running/);
    expect(move).not.toHaveBeenCalled();
    busy.mockReturnValue(false);

    expect(await w.h.moveAgentToTeam!({ instanceId: w.agent.id, teamId: 't1' })).toMatchObject({ id: w.agent.id, name: w.agent.name });
    expect(await w.h.moveAgentToTeam!({ instanceId: w.agent.id, teamId: null, repoPath: '/tmp/own' })).toMatchObject({ id: w.agent.id });
    expect(move).toHaveBeenNthCalledWith(1, w.agent.id, 't1', undefined);
    expect(move).toHaveBeenNthCalledWith(2, w.agent.id, null, '/tmp/own');
    const rows = w.audit('move agent to team%');
    expect(rows).toHaveLength(2);
    expect(rows[1]!.detail).toContain('floating');
  });

});

describe('org team calls: window only', () => {
  it('no agent tool or MCP code mentions them', () => {
    expect(AGENT_TOOLS.filter((t) => /org|team|reach/i.test(t))).toEqual([]);
    const dir = path.resolve('src/core/mcp');
    for (const f of fs.readdirSync(dir).filter((n) => /\.(ts|mjs)$/.test(n)))
      expect(fs.readFileSync(path.join(dir, f), 'utf8'), f).not.toMatch(/orgTeams|OrgTeam|moveAgentToTeam/);
  });
});
