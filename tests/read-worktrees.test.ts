import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Action } from '../src/core/permissions/gate';
import { claudeArgs } from '../src/core/runtime/claude-code';
import type { RuntimeContext } from '../src/core/runtime/types';
import { makeRepo, perms, setup, withTools } from './helpers';

const read = (p: string): Action => ({ kind: 'file', op: 'read', path: p, tool: 'read_file' });
const write = (p: string): Action => ({ kind: 'file', op: 'write', path: p, tool: 'Write' });

/** Worker (the reader) with a same-team Peer, and Far in another team. Each has a worktree with files. */
async function world(modes: Parameters<typeof perms>[0] = {}, reach?: 'team' | 'org') {
  const s = await setup({ permissions: { ...perms({ read_files: 'allow', ...modes }), ...(reach ? { reach } : {}) } });
  const peer = await s.app.addAgent(s.project.id, s.t.id, 'Peer');
  let far = await s.app.addAgent(s.project.id, s.t.id, 'Far');
  const other = await s.app.orgTeams.create({ projectId: s.project.id, parentTeamId: null, name: 'Other', repoPath: makeRepo(path.join(s.dir, 'other')) });
  await s.app.orgTeams.moveAgent(far.id, other.id);
  far = s.app.store.getInstance(far.id);
  const put = (agent: { worktreePath: string }, rel: string, text = 'x') => {
    const f = path.join(agent.worktreePath, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  const png = put(peer, 'render/a.png', 'PNGDATA');
  const env = put(peer, '.env', 'SECRET=1');
  const key = put(peer, 'sub/server.key', 'KEY');
  const farFile = put(far, 'f.txt');
  const secretDir = path.join(s.dir, 'outside');
  fs.mkdirSync(secretDir);
  fs.writeFileSync(path.join(secretDir, 'pw.txt'), 'PW');
  fs.symlinkSync(secretDir, path.join(peer.worktreePath, 'escape'));
  fs.symlinkSync(path.join(secretDir, 'pw.txt'), path.join(peer.worktreePath, 'pw-link.txt'));
  const { run } = s.app.startRun(s.agent.id, 'go');
  const ask = (a: Action) => s.app.gate.authorize(run.id, a);
  return { ...s, peer, far, png, env, key, farFile, run, ask, secretDir, put, audit: () => s.app.store.listAudit(run.id), pending: () => s.app.approvals.list() };
}

describe('read other agents\' worktrees', () => {
  it('with Allow: reads any file in a reachable agent\'s worktree, and the audit log names the agent', async () => {
    const w = await world({ read_worktrees: 'allow' });
    expect(await w.ask(read(w.png))).toEqual({ ok: true });
    expect(w.audit().at(-1)).toMatchObject({ outcome: 'allowed' });
    expect(w.audit().at(-1)!.action).toContain("Peer's worktree");
    expect(w.pending()).toHaveLength(0);
    expect(w.app.worktreeReadScope(w.agent.id)).toEqual(['Peer']);
  });

  it('the readable list adds the team to names used twice in the project, and only to those', async () => {
    const w = await world({ read_worktrees: 'allow' }, 'org');
    const repo = w.app.store.repoFor(w.agent.id).repoPath;
    const team = async (parentTeamId: string | null, name: string) => {
      const t = await w.app.orgTeams.create({ projectId: w.project.id, parentTeamId, name, repoPath: makeRepo(path.join(w.dir, `repo-${parentTeamId ?? 'top'}-${name}`)) });
      w.app.store.db.prepare('UPDATE org_teams SET repo_path = ? WHERE id = ?').run(repo, t.id); // one repository, so all are readable
      return t;
    };
    const join = async (name: string, teamId: string) => {
      const a = await w.app.addAgent(w.project.id, w.t.id, `tmp-${teamId}-${name}`);
      w.app.store.db.prepare('UPDATE agent_instances SET team_id = ?, name = ? WHERE id = ?').run(teamId, name, a.id);
    };
    w.app.store.db.prepare('UPDATE agent_instances SET team_id = NULL WHERE id = ?').run(w.peer.id);
    const red = await team(null, 'Red');
    const blue = await team(null, 'Blue');
    await join('peer', red.id);
    await join('Solo', (await team(red.id, 'Web')).id);
    await join('solo', (await team(blue.id, 'web')).id);
    await join('Only', blue.id);
    expect(w.app.worktreeReadScope(w.agent.id).sort()).toEqual(['Blue/web/solo', 'Only', 'Peer (no team)', 'Red/Web/Solo', 'Red/peer']);
  });

  it('unset (the default) asks the user, naming the target agent', async () => {
    const w = await world();
    const v = w.ask(read(w.png));
    await vi.waitFor(() => expect(w.pending()).toHaveLength(1));
    expect(w.pending()[0]!.payload.missing).toEqual(['read_worktrees']);
    expect(w.pending()[0]!.summary).toContain("Peer's worktree");
    w.app.approvals.resolve(w.pending()[0]!.id, { approved: true, scope: 'once' });
    expect(await v).toEqual({ ok: true });
    expect(w.app.store.getInstance(w.agent.id).overrides.modes.read_worktrees).toBeUndefined();
  });

  it('YOLO never covers it', async () => {
    const w = await world();
    w.app.gate.yolo.set(w.project.id, true);
    const v = w.ask(read(w.png));
    await vi.waitFor(() => expect(w.pending()).toHaveLength(1));
    w.app.approvals.resolve(w.pending()[0]!.id, { approved: false });
    expect((await v).ok).toBe(false);
  });

  it('Never: blocked without asking, and nobody is listed as readable', async () => {
    const w = await world({ read_worktrees: 'deny' });
    expect((await w.ask(read(w.png))).ok).toBe(false);
    expect(w.pending()).toHaveLength(0);
  });

  it('refuses an agent out of reach, and another repository even within reach', async () => {
    for (const reach of ['team', 'org'] as const) {
      const w = await world({ read_worktrees: 'allow' }, reach);
      expect((await w.ask(read(w.farFile))).ok, reach).toBe(false);
      expect(w.app.worktreeReadScope(w.agent.id)).toEqual(['Peer']);
    }
  });

  it('the same worktree is readable once reach grows, when the repository is the same', async () => {
    for (const [reach, ok] of [['team', false], ['org', true]] as const) {
      const w = await world({ read_worktrees: 'allow' }, reach);
      // Put Far's team on the reader's repository: two teams, one repository.
      w.app.store.db.prepare('UPDATE org_teams SET repo_path = ? WHERE id = ?').run(w.app.store.repoFor(w.agent.id).repoPath, w.far.teamId);
      expect((await w.ask(read(w.farFile))).ok, reach).toBe(ok);
    }
  });

  it('refuses Claude Code\'s own Read, Grep and Glob there (and Grep, Glob above), but not searches of its own', async () => {
    const w = await world({ read_worktrees: 'allow' });
    const native = (tool: string, p: string): Action => ({ kind: 'file', op: 'read', path: p, tool });
    const v = await w.ask(native('Read', w.png));
    expect(v).toMatchObject({ ok: false, message: expect.stringContaining('read_file') });
    for (const tool of ['Grep', 'Glob']) {
      for (const p of [w.peer.worktreePath, path.join(w.peer.worktreePath, 'render'), path.dirname(w.peer.worktreePath), path.join(w.dir, 'data')]) {
        expect((await w.ask(native(tool, p))).ok, `${tool} ${p}`).toBe(false);
      }
      expect(await w.ask(native(tool, '.'))).toEqual({ ok: true });
    }
    expect(await w.ask(read(w.png))).toEqual({ ok: true });
  });

  it('list_files skips a folder swapped for a link while it walks', async () => {
    const s = await setup({
      permissions: perms({ read_files: 'allow', read_worktrees: 'allow' }),
      loop: (c) => withTools(c.mcpSocket, async (call) => (await call('list_files', { path: path.join(path.dirname(c.worktree), 'peer') })).text),
    });
    const peer = await s.app.addAgent(s.project.id, s.t.id, 'Peer');
    const sub = path.join(fs.realpathSync(peer.worktreePath), 'sub');
    fs.mkdirSync(sub);
    fs.mkdirSync(path.join(s.dir, 'outside'));
    fs.writeFileSync(path.join(s.dir, 'outside', 'leaked-name.txt'), 'x');
    const open = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((p, ...rest) => {
      if (String(p).endsWith('/sub') && fs.lstatSync(sub).isDirectory()) { fs.rmdirSync(sub); fs.symlinkSync(path.join(s.dir, 'outside'), sub); }
      return open(p, ...(rest as [number]));
    });
    try {
      const out = (await s.app.startRun(s.agent.id, 'x').finished).output!;
      expect(fs.lstatSync(sub).isSymbolicLink()).toBe(true);
      expect(out).not.toContain('leaked-name');
    } finally { spy.mockRestore(); }
  });

  it('audits granting and removing the permission in the Identity tab', async () => {
    const s = await setup({ permissions: perms({ read_files: 'allow' }) });
    const set = (mode: 'allow' | 'deny') => {
      const c = s.app.identities.get(s.agent.id).config;
      s.app.identities.save(s.agent.id, { ...c, permissions: { ...c.permissions, modes: { ...c.permissions.modes, read_worktrees: mode } } });
    };
    set('allow');
    set('deny');
    const actions = s.app.store.db.prepare('SELECT action FROM audit_log').all().map((r) => (r as { action: string }).action);
    expect(actions).toEqual(expect.arrayContaining(["read other agents' worktrees: ask → allow", "read other agents' worktrees: allow → deny"]));
  });

  it('refuses the agent\'s own-project data: the repo folder, the worktrees root, the data folder and other raw paths', async () => {
    const w = await world({ read_worktrees: 'allow' });
    for (const p of [path.join(w.dir, 'data'), path.join(w.dir, 'data', 'worktrees'), path.dirname(w.peer.worktreePath), path.join(w.dir, 'outside/pw.txt'), '/etc/passwd']) {
      expect((await w.ask(read(p))).ok, p).toBe(false);
    }
  });

  it('refuses links that leave the worktree (folder and file)', async () => {
    const w = await world({ read_worktrees: 'allow' });
    expect((await w.ask(read(path.join(w.peer.worktreePath, 'escape/pw.txt')))).ok).toBe(false);
    expect((await w.ask(read(path.join(w.peer.worktreePath, 'pw-link.txt')))).ok).toBe(false);
  });

  it('refuses .git and secret-looking names', async () => {
    const w = await world({ read_worktrees: 'allow' });
    w.put(w.peer, 'sub/.git/config', 'x');
    for (const p of [path.join(w.peer.worktreePath, '.git'), path.join(w.peer.worktreePath, 'sub/.git/config'), path.join(w.peer.worktreePath, 'sub/.git'), w.env, w.key]) {
      expect((await w.ask(read(p))).ok, p).toBe(false);
    }
  });

  it('is read-only: no write, even with Write files allowed and the permission on', async () => {
    const w = await world({ read_worktrees: 'allow', write_files: 'allow' });
    expect((await w.ask(write(w.png))).ok).toBe(false);
    expect((await w.ask(write(path.join(w.peer.worktreePath, 'new.txt')))).ok).toBe(false);
    expect(fs.readFileSync(w.png, 'utf8')).toBe('PNGDATA');
    expect(fs.existsSync(path.join(w.peer.worktreePath, 'new.txt'))).toBe(false);
  });

  it('read_file in the app\'s own tool reads text there, refuses writes and a link swapped in later', async () => {
    const s = await setup({
      permissions: perms({ read_files: 'allow', write_files: 'allow', read_worktrees: 'allow', list_agents: 'allow' }),
      loop: (c) => withTools(c.mcpSocket, async (call) => {
        const peerDir = path.join(path.dirname(c.worktree), 'peer');
        const seen = [
          (await call('read_file', { path: path.join(peerDir, 'notes.txt') })).text,
          String((await call('write_file', { path: path.join(peerDir, 'notes.txt'), content: 'no' })).isError),
          String((await call('edit_file', { path: path.join(peerDir, 'notes.txt'), old_text: 'hello', new_text: 'no' })).isError),
          String((await call('read_file', { path: path.join(peerDir, 'pw-link.txt') })).isError),
          String((await call('read_file', { path: path.join(peerDir, '.env') })).isError),
          (await call('list_files', { path: peerDir })).text,
        ];
        return seen.join('\n---\n');
      }),
    });
    const peer = await s.app.addAgent(s.project.id, s.t.id, 'Peer');
    fs.writeFileSync(path.join(peer.worktreePath, 'notes.txt'), 'hello');
    fs.writeFileSync(path.join(peer.worktreePath, '.env'), 'S=1');
    fs.writeFileSync(path.join(s.dir, 'pw.txt'), 'PW');
    fs.symlinkSync(path.join(s.dir, 'pw.txt'), path.join(peer.worktreePath, 'pw-link.txt'));
    const out = (await s.app.startRun(s.agent.id, 'x').finished).output!.split('\n---\n');
    expect(out.slice(0, 5)).toEqual(['hello', 'true', 'true', 'true', 'true']);
    expect(out[5]).toContain('notes.txt');
    expect(out[5]).not.toContain('.env');
    expect(fs.readFileSync(path.join(peer.worktreePath, 'notes.txt'), 'utf8')).toBe('hello');
  });

  it('never mounts another worktree for the runtime, even at Allow, and tells the agent to use read_file', async () => {
    let seen: RuntimeContext | undefined;
    const s = await setup({ permissions: perms({ read_files: 'allow', read_worktrees: 'allow' }), loop: async (c) => { seen = c; return 'ok'; } });
    const peer = await s.app.addAgent(s.project.id, s.t.id, 'Peer');
    await s.app.startRun(s.agent.id, 'x').finished;
    expect(seen!.readPaths).toEqual([]);
    expect(claudeArgs(seen!).filter((a) => a.startsWith('--add-dir')).join()).not.toContain(peer.worktreePath);
    expect(seen!.systemPrompt).toContain(fs.realpathSync(peer.worktreePath));
    expect(seen!.systemPrompt).toContain('read_file');
  });
});
