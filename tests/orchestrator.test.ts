import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate, openDb } from '../src/core/db';
import { MIGRATIONS } from '../src/core/db/migrations';
import { claudeArgs, parseClaudeLine } from '../src/core/runtime/claude-code';
import { Store } from '../src/core/store';
import { seedTemplates } from '../src/main/seed';
import { editAgent, perms, setup, sh, tempDir, withTools } from './helpers';

describe('database', () => {
  it('migrates once and refuses a newer schema', () => {
    const file = path.join(tempDir(), 'x.db');
    openDb(file).close();
    const db = openDb(file);
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    db.pragma('user_version = 999');
    expect(() => migrate(db)).toThrow(/newer/);
    db.close();
  });
  it('rolls back a migration that fails', () => {
    const db = new Database(':memory:');
    expect(() => migrate(db, ['CREATE TABLE a (x); SELECT nonsense;'])).toThrow();
    expect(db.prepare(`SELECT count(*) n FROM sqlite_master`).get()).toEqual({ n: 0 });
  });
  it('clears state left behind by a crash', async () => {
    const { app, agent } = await setup();
    const { run } = app.startRun(agent.id, 'x');
    void app.gate.authorize(run.id, { kind: 'file', op: 'write', path: 'a', tool: 'Write' });
    const other = new Store(app.store.db);
    other.recover();
    expect(other.getRun(run.id).status).toBe('cancelled');
    expect(other.getInstance(agent.id).status).toBe('idle');
    expect(other.listApprovals('pending')).toHaveLength(0);
  });
});

describe('deleting an agent from the library', () => {
  it('is allowed while a project uses it (the agent has its own copy), and keeps history', async () => {
    const { app, agent, project, t } = await setup({ loop: async () => 'ok' });
    const run = await app.startRun(agent.id, 'x').finished;
    expect(app.store.listTemplates()).toHaveLength(1);
    app.deleteTemplate(t.id);
    expect(app.store.getInstance(agent.id).templateConfig.name).toBe('Worker');
    await app.deleteAgent(agent.id, { discardUncommitted: true });
    expect(app.store.listTemplates()).toEqual([]);
    expect(app.store.getRun(run.id).output).toBe('ok');
    await expect(app.addAgent(project.id, t.id, 'Again')).rejects.toThrow(/no longer in the library/);
    expect(() => app.store.updateTemplate(t.id, { name: 'x' })).toThrow(/no longer in the library/);
    expect(() => app.deleteTemplate(t.id)).toThrow(/no longer in the library/);
  });
  it('does not bring the examples back once all are deleted', async () => {
    const { app, agent, t } = await setup();
    await app.deleteAgent(agent.id, { discardUncommitted: true });
    app.deleteTemplate(t.id);
    seedTemplates(app.store);
    expect(app.store.listTemplates()).toEqual([]);
  });
});

describe('runs', () => {
  it('records the outcome and can resume the session', async () => {
    const { app, agent } = await setup({ loop: async (_c, _s, session) => `session:${session ?? 'new'}` });
    const first = await app.startRun(agent.id, 'x').finished;
    expect(first).toMatchObject({ status: 'succeeded', output: 'session:new', sessionId: 'session-1', templateVersion: 1 });
    const second = await app.startRun(agent.id, 'y', first.id).finished;
    expect(second.output).toBe('session:session-1');
  });
  it('allows one run at a time per agent', async () => {
    const { app, agent } = await setup();
    app.startRun(agent.id, 'x');
    expect(() => app.startRun(agent.id, 'y')).toThrow(/busy/);
    await expect(app.deleteAgent(agent.id, { discardUncommitted: true })).rejects.toThrow(/Stop/);
  });
  it('cancels, and reports failures', async () => {
    const a = await setup();
    const { finished } = a.app.startRun(a.agent.id, 'x');
    await a.app.cancelRun(a.agent.id);
    expect((await finished).status).toBe('cancelled');
    const b = await setup({ loop: async () => { throw new Error('boom'); } });
    expect(await b.app.startRun(b.agent.id, 'x').finished).toMatchObject({ status: 'failed', error: 'boom' });
    expect(b.app.store.getInstance(b.agent.id).status).toBe('idle');
  });
  it('picks up a new version of the agent\'s own settings on the next run and keeps overrides', async () => {
    const { app, agent, t } = await setup({ loop: async () => 'ok' });
    app.setOverrides(agent.id, perms({ merge: 'allow' }));
    const old = await app.startRun(agent.id, 'x').finished;
    editAgent(app, agent.id, { systemPrompt: 'New.' });
    app.store.updateTemplate(t.id, { systemPrompt: 'Library change.' }); // never reaches the agent
    const next = await app.startRun(agent.id, 'x').finished;
    expect([old.templateVersion, next.templateVersion]).toEqual([1, 2]);
    expect(app.store.getInstance(agent.id).overrides).toEqual(perms({ merge: 'allow' }));
    expect(app.store.getTemplate(app.store.getInstance(agent.id).templateId, 1).systemPrompt).toBe('Be useful.');
  });
});

describe('agent tools', () => {
  it('asks the user before an ungranted commit, then makes it', async () => {
    const s = await setup({
      loop: async (c) => {
        fs.writeFileSync(path.join(c.worktree, 'n.txt'), 'n');
        return withTools(c.mcpSocket, async (call) => (await call('git_commit', { message: 'Add n', reason: 'finished' })).text);
      },
    });
    s.app.approvals.on('requested', (r) => s.app.approvals.resolve(r.id, { approved: true, scope: 'once' }));
    expect((await s.app.startRun(s.agent.id, 'x').finished).output).toContain('Committed');
    expect(sh(s.repo, 'log', '-1', '--format=%s', s.agent.branch).trim()).toBe('Add n');
  });
  it('does not commit when the user says no', async () => {
    const s = await setup({
      loop: async (c) => {
        fs.writeFileSync(path.join(c.worktree, 'n.txt'), 'n');
        return withTools(c.mcpSocket, async (call) => JSON.stringify(await call('git_commit', { message: 'Add n', reason: 'r' })));
      },
    });
    s.app.approvals.on('requested', (r) => s.app.approvals.resolve(r.id, { approved: false, message: 'Not yet.' }));
    expect(JSON.parse((await s.app.startRun(s.agent.id, 'x').finished).output!)).toMatchObject({ isError: true, text: expect.stringContaining('Not yet.') });
    expect(sh(s.repo, 'log', '-1', '--format=%s', s.agent.branch).trim()).toBe('init');
  });
  it('runs an allowlisted command, and answers permission prompts', async () => {
    const s = await setup({
      permissions: perms({ read_files: 'allow' }, ['cat a.txt']),
      loop: async (c) => withTools(c.mcpSocket, async (call) => [
        (await call('run_command', { command: 'cat a.txt', reason: 'r' })).text,
        (await call('permission_prompt', { tool_name: 'Read', input: { file_path: 'a.txt' } })).text,
        (await call('permission_prompt', { tool_name: 'Write', input: { file_path: '/tmp/x' } })).text,
        (await call('permission_prompt', { tool_name: 'Bash', input: { command: 'ls' } })).text,
      ].join('\n')),
    });
    const out = (await s.app.startRun(s.agent.id, 'x').finished).output!;
    const [file, exit, read, writeOutside, bash] = out.split('\n');
    expect([file, exit]).toEqual(['original', '[exit code 0]']);
    expect(JSON.parse(read!).behavior).toBe('allow');
    expect(JSON.parse(writeOutside!).behavior).toBe('deny');
    expect(JSON.parse(bash!).behavior).toBe('deny');
  });
});

describe('claude code adapter', () => {
  it('passes agent text so it cannot become a flag', () => {
    const args = claudeArgs({
      worktree: '/w', systemPrompt: '--dangerously-skip-permissions', model: 'haiku', mcpSocket: '', stateDir: '',
      provider: 'anthropic', permissions: perms(), toolPaths: [],
    }, 'abc');
    expect(args).toContain('--append-system-prompt=--dangerously-skip-permissions');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).toContain('--resume=abc');
    expect(args[args.indexOf('--tools') + 1]).not.toContain('Bash');
  });
  it('reads stream-json', () => {
    const p = (m: object) => parseClaudeLine(JSON.stringify(m));
    expect(parseClaudeLine('not json')).toEqual([]);
    expect(p({ type: 'rate_limit_event' })).toEqual([]);
    expect(p({ type: 'system', subtype: 'init', session_id: 's' })).toEqual([{ type: 'session', sessionId: 's' }]);
    expect(p({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'hi' }], is_error: true }] } }))
      .toEqual([{ type: 'tool_result', id: 't', output: 'hi', isError: true }]);
    expect(p({ type: 'result', subtype: 'success', is_error: false, result: 'ok', modelUsage: { m: { inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 4, costUSD: 0.5 } } }))
      .toEqual([{ type: 'usage', usage: { model: 'm', inputTokens: 3, cachedTokens: 3, outputTokens: 4, costUsd: 0.5 } }, { type: 'done', ok: true, output: 'ok' }]);
    expect(p({ type: 'result', subtype: 'error_max_turns', is_error: true })).toMatchObject([{ type: 'done', ok: false, error: 'error_max_turns' }]);
  });
});
