import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitDataIn, runCommand } from '../src/core/sandbox/bwrap';
import { agentIdentity, uniqueSlug } from '../src/core/workspace/git';
import { makeRepo, setup, sh } from './helpers';

describe('worktrees', () => {
  it('gives each agent its own branch, and commits only there', async () => {
    const { app, project, agent, repo } = await setup();
    expect(agent.branch).toBe('agents/demo/worker');
    fs.writeFileSync(path.join(agent.worktreePath, 'a.txt'), 'changed\n');
    await app.workspaces.commit(agent, agentIdentity('Worker <x>', '0123456789'), 'Change a');
    expect(sh(repo, 'show', 'main:a.txt')).toBe('original\n');
    expect(sh(repo, 'show', `${agent.branch}:a.txt`)).toBe('changed\n');
    expect(sh(repo, 'log', '-1', '--format=%an', agent.branch).trim()).toBe('Worker x');
    expect(await app.workspaces.diff(project, agent)).toContain('+changed');
  });
  it('does not run repository hooks', async () => {
    const { app, agent, repo, dir } = await setup();
    fs.writeFileSync(path.join(repo, '.git/hooks/post-commit'), `#!/bin/sh\ntouch ${dir}/pwned\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(agent.worktreePath, 'b.txt'), 'b');
    await app.workspaces.commit(agent, agentIdentity('W', '0123456789'), 'b');
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });
  it('refuses to commit a nested repository', async () => {
    const { app, agent } = await setup();
    const nested = path.join(agent.worktreePath, 'nested');
    fs.mkdirSync(nested);
    sh(nested, 'init', '-q');
    await expect(app.workspaces.commit(agent, agentIdentity('W', '0123456789'), 'x')).rejects.toThrow(/nested git/);
  });
  it('says so when there is nothing to commit', async () => {
    const { app, agent } = await setup();
    await expect(app.workspaces.commit(agent, agentIdentity('W', '0123456789'), 'x')).rejects.toThrow('Nothing to commit');
  });
  it('keeps uncommitted work unless told to discard it, and keeps the branch', async () => {
    const { app, project, t, agent, repo } = await setup();
    fs.writeFileSync(path.join(agent.worktreePath, 'new.txt'), 'x');
    await expect(app.deleteAgent(agent.id, { discardUncommitted: false })).rejects.toThrow(/uncommitted/);
    await app.deleteAgent(agent.id, { discardUncommitted: true });
    expect(fs.existsSync(agent.worktreePath)).toBe(false);
    expect(sh(repo, 'branch', '--list', agent.branch)).toContain(agent.branch);
    expect((await app.addAgent(project.id, t.id, 'Worker')).branch).toBe('agents/demo/worker-2');
  });
  it('rejects a folder that is not a repo, or has no such branch', async () => {
    const { app, dir, repo } = await setup();
    await expect(app.createProject('x', dir, 'main')).rejects.toThrow(/not a git repository/);
    await expect(app.createProject('x', repo, 'nope')).rejects.toThrow(/nope/);
  });
  it('makes slugs safe for branches and paths', () => {
    expect(uniqueSlug('../My Agent!', () => false)).toBe('my-agent');
    expect(uniqueSlug('日本', () => false)).toBe('unnamed');
    expect(uniqueSlug('a', (s) => s === 'a')).toBe('a-2');
  });
});

describe('publishing the project doc', () => {
  it('commits only that file, and refuses when there is nothing new', async () => {
    const { app, project, repo } = await setup();
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x');
    await app.publishDoc(project.id);
    expect(sh(repo, 'show', '--name-only', '--format=', 'main').trim()).toBe('.hello/PROJECT.md');
    expect(fs.readFileSync(path.join(repo, '.hello/PROJECT.md'), 'utf8')).toBe(app.store.getDoc(project.id));
    await expect(app.publishDoc(project.id)).rejects.toThrow(/up to date/);
  });
  it('never overwrites a file that is not committed', async () => {
    const { app, project, repo } = await setup();
    fs.mkdirSync(path.join(repo, '.hello'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hello/PROJECT.md'), 'my notes');
    const before = sh(repo, 'rev-parse', 'main');
    await expect(app.publishDoc(project.id)).rejects.toThrow();
    expect(fs.readFileSync(path.join(repo, '.hello/PROJECT.md'), 'utf8')).toBe('my notes');
    expect(sh(repo, 'rev-parse', 'main')).toBe(before);
  });
});

describe('command sandbox', () => {
  const run = (worktree: string, command: string, o: object = {}, timeoutMs = 10_000) =>
    runCommand({ worktree, writable: true, network: false, ...o }, command, { timeoutMs });

  it('writes inside the worktree and nowhere else', async () => {
    const { agent, dir, repo } = await setup();
    const r = await run(agent.worktreePath,
      `echo in > in.txt; echo x > ${dir}/out.txt; echo x > ${repo}/out.txt; echo x > /usr/x; echo x > .git; mv .git g; true`);
    expect(r.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(agent.worktreePath, 'in.txt'), 'utf8')).toBe('in\n');
    expect(fs.existsSync(path.join(dir, 'out.txt'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'out.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(agent.worktreePath, '.git'), 'utf8')).toContain('gitdir:');
  });
  it('is read-only without write permission', async () => {
    const { agent } = await setup();
    expect((await run(agent.worktreePath, 'echo x > x.txt', { writable: false })).exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(agent.worktreePath, 'x.txt'))).toBe(false);
  });
  it('hides the home folder, environment and other processes', async () => {
    const { agent } = await setup();
    process.env.HELLO_WORLD_TEST_SECRET = 'hunter2';
    const r = await run(agent.worktreePath, `ls -A ~; cat ~/.claude/.credentials.json; env; ls /proc | grep -c '^[0-9]'`);
    delete process.env.HELLO_WORLD_TEST_SECRET;
    expect(r.output).not.toContain('hunter2');
    expect(r.output).not.toContain('.ssh');
    expect(r.output).toContain('No such file');
    expect(Number(r.output.trim().split('\n').at(-1))).toBeLessThan(10);
  });
  it('has no network unless granted', async () => {
    const { agent } = await setup();
    const server = net.createServer((s) => s.end('hi')).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const cmd = `cat < /dev/tcp/127.0.0.1/${(server.address() as net.AddressInfo).port}`;
    expect((await run(agent.worktreePath, cmd)).exitCode).not.toBe(0);
    expect((await run(agent.worktreePath, cmd, { network: true })).output).toBe('hi');
    server.close();
  });
  it('shows the project folder only when granted, read-only and without git data', async () => {
    const { agent, repo } = await setup();
    fs.writeFileSync(path.join(repo, 'new.txt'), 'fresh');
    expect((await run(agent.worktreePath, `cat ${repo}/new.txt`)).exitCode).not.toBe(0);
    const o = { projectFolder: repo };
    expect((await run(agent.worktreePath, `cat ${repo}/new.txt`, o)).output).toBe('fresh');
    expect((await run(agent.worktreePath, `ls -A ${repo}/.git`, o)).output).toBe('');
    expect((await run(agent.worktreePath, `echo x > ${repo}/new.txt`, o)).exitCode).not.toBe(0);
    expect((await run(agent.worktreePath, 'echo ok > mine.txt', o)).exitCode).toBe(0);
    expect(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8')).toBe('fresh');
  });
  it('also hides the git data of repositories inside the project folder', async () => {
    const { agent, repo } = await setup();
    const inner = makeRepo(path.join(repo, 'apps', 'inner'));
    fs.writeFileSync(path.join(inner, '.git', 'config'), '[remote "origin"]\n\turl = https://user:hunter2@example.invalid/x.git\n');
    const o = { projectFolder: repo };
    expect((await run(agent.worktreePath, `cat ${inner}/a.txt`, o)).exitCode).toBe(0);
    expect((await run(agent.worktreePath, `ls -A ${inner}/.git; cat ${inner}/.git/config; grep -r hunter2 ${repo}`, o)).output).not.toContain('hunter2');
    // The nearest are found first, so a huge folder beside them does not expose them.
    expect(gitDataIn(repo, 1).map((g) => g.path)).toContain(path.join(repo, '.git'));
    expect(gitDataIn(repo).map((g) => g.path)).toEqual([path.join(repo, '.git'), path.join(inner, '.git')]);
  });
  it('shows git history only when granted, and read-only', async () => {
    const { agent, app, project, repo } = await setup();
    expect((await run(agent.worktreePath, 'git show main:a.txt')).exitCode).not.toBe(0);
    const gitCommonDir = await app.workspaces.commonDir(project);
    expect((await run(agent.worktreePath, 'git show main:a.txt', { gitCommonDir })).output).toBe('original\n');
    const before = sh(repo, 'for-each-ref');
    await run(agent.worktreePath, 'git branch evil; git update-ref refs/heads/main HEAD~0; git commit --allow-empty -m x', { gitCommonDir });
    expect(sh(repo, 'for-each-ref')).toBe(before);
  });
  it('stops on timeout, taking background processes with it', async () => {
    const { agent } = await setup();
    const r = await run(agent.worktreePath, '(sleep 1.5; echo late > late.txt) & sleep 30', {}, 300);
    expect(r.note).toContain('Timed out');
    await new Promise((d) => setTimeout(d, 1800));
    expect(fs.existsSync(path.join(agent.worktreePath, 'late.txt'))).toBe(false);
  });
  it('caps output', async () => {
    const { agent } = await setup();
    const r = await run(agent.worktreePath, 'echo first; head -c 500000 /dev/zero | tr "\\0" x; echo last');
    expect(r.output.length).toBeLessThan(61_000);
    expect(r.output).toMatch(/^first[^]*omitted[^]*last\n$/);
  });
});
