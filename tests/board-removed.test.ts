import { describe, expect, it } from 'vitest';
import { access, effectivePermissions, parsePermissions, parseTemplate } from '../src/core/permissions/capabilities';
import { AGENT_TOOLS } from '../src/core/mcp/tools';
import { CAPABILITIES } from '../src/shared/types';
import { perms, setup, template } from './helpers';

// The message board was removed (2026-12-12). Its tables stay in old databases, and old stored permissions may still name it.
describe('message board removal: old data still loads', () => {
  it('no longer offers the board capabilities or tools', () => {
    for (const name of ['post_update', 'read_board']) {
      expect(CAPABILITIES as readonly string[]).not.toContain(name);
      expect(AGENT_TOOLS).not.toContain(name);
    }
  });

  it('drops removed permission values on parsing, and still rejects typos', () => {
    const old = { modes: { read_board: 'allow', post_update: 'allow', write_files: 'deny' }, commands: ['npm test'] };
    expect(parsePermissions(old)).toEqual({ modes: { write_files: 'deny' }, commands: ['npm test'] });
    expect(parseTemplate({ ...template(), permissions: old }).permissions.modes).toEqual({ write_files: 'deny' });
    expect(() => parsePermissions({ modes: { read_bored: 'allow' }, commands: [] })).toThrow();
    const p = parsePermissions({ modes: { read_board: 'allow' }, commands: [] });
    for (const c of CAPABILITIES) expect(access(effectivePermissions(p, p), c)).toBe('ask');
  });

  it('loads a database with board posts and stored read_board/post_update values, granting nothing extra', async () => {
    const s = await setup({ permissions: perms({ remember: 'allow' }) });
    const db = (s.app.store as unknown as { db: import('better-sqlite3').Database }).db;
    const oldPerms = JSON.stringify({ modes: { read_board: 'allow', post_update: 'allow', remember: 'allow' }, commands: [] });
    // an old board post, an old template version, and an old agent override, written the way an old app stored them
    db.prepare('INSERT INTO board_posts VALUES (?,?,?,?,?,?)').run('p1', s.project.id, s.agent.id, 'Half done', '[]', Date.now());
    db.prepare('UPDATE agent_instances SET board_checked_at = 5, overrides = ? WHERE id = ?').run(oldPerms, s.agent.id);
    const row = db.prepare('SELECT * FROM template_versions WHERE template_id = ?').get(s.t.id) as { config: string };
    db.prepare('UPDATE template_versions SET config = ? WHERE template_id = ?').run(
      JSON.stringify({ ...JSON.parse(row.config), permissions: JSON.parse(oldPerms) }), s.t.id);

    const t = s.app.store.getTemplate(s.t.id);
    expect(t.permissions.modes).toEqual({ remember: 'allow' });
    expect(s.app.store.getInstance(s.agent.id).overrides.modes).toEqual({ remember: 'allow' });
    expect(s.app.store.listTemplates().map((x) => x.id)).toContain(s.t.id);
    expect(s.app.store.templateVersions(s.t.id)[0]!.config.permissions.modes).toEqual({ remember: 'allow' });
    // new agents can still be added (the board_checked_at column keeps its default)
    const another = await s.app.addAgent(s.project.id, s.t.id, 'Another');
    expect(s.app.store.getInstance(another.id).overrides.modes).toEqual({});
    // saving the old override back goes through, minus the removed values
    s.app.setOverrides(s.agent.id, parsePermissions(JSON.parse(oldPerms)));
    expect(s.app.store.getInstance(s.agent.id).overrides.modes).toEqual({ remember: 'allow' });
  });
});
