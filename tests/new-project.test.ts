import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { checkParentFolder, checkProjectFolder, folderNameProblem, initAndCommit, isSystemFolder, makeFolder } from '../src/core/workspace/new-project';
import { setup, sh, tempDir } from './helpers';

const rules = (dataDir: string) => ({ dataDir, others: [] });
const names = (folder: string) => sh(folder, 'ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n').sort();

describe('folder name', () => {
  it('accepts plain names and refuses paths, "..", dots, secrets and long names', () => {
    expect(folderNameProblem('my project')).toBeNull();
    for (const bad of ['', ' x', 'a/b', 'a\\b', '..', 'a..b', '.hidden', '.env', 'x\0y', 'x'.repeat(101), 'id_rsa']) expect(folderNameProblem(bad), bad).not.toBeNull();
    expect(folderNameProblem(5)).not.toBeNull();
  });
});

describe('where a project may live', () => {
  it('refuses home, the app data folder, other projects, system folders and the root', async () => {
    const dir = tempDir();
    const data = path.join(dir, 'data');
    fs.mkdirSync(data);
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    expect(checkProjectFolder(os.homedir(), rules(data)).ok).toBe(false);
    expect(checkProjectFolder(data, rules(data)).ok).toBe(false);
    expect(checkProjectFolder(other, { dataDir: data, others: [{ path: other, owner: 'the project X' }] }).ok).toBe(false);
    for (const sys of ['/', '/etc', '/usr/bin', '/proc']) expect(checkProjectFolder(sys, rules(data)).ok, sys).toBe(false);
    expect(isSystemFolder('/var/tmp/x')).toBe(false);
    expect(isSystemFolder('/var/lib')).toBe(true);
    expect(checkProjectFolder(other, rules(data)).ok).toBe(true);
    // The parent of a new folder may be home itself, but not a system or data folder, nor a missing one.
    expect(checkParentFolder(os.homedir(), rules(data)).ok).toBe(true);
    expect(checkParentFolder(data, rules(data)).ok).toBe(false);
    expect(checkParentFolder('/etc', rules(data)).ok).toBe(false);
    expect(checkParentFolder(path.join(dir, 'nope'), rules(data)).ok).toBe(false);
  });
});

describe('makeFolder', () => {
  it('creates a new folder, never reuses one, and explains a read-only place', () => {
    const dir = tempDir();
    const data = path.join(tempDir(), 'data'); // elsewhere: a place holding the app's data is refused
    const made = makeFolder(dir, 'fresh', rules(data));
    expect(fs.statSync(made).isDirectory()).toBe(true);
    fs.writeFileSync(path.join(made, 'keep.txt'), 'mine');
    expect(() => makeFolder(dir, 'fresh', rules(data))).toThrow(/already exists/);
    expect(fs.readFileSync(path.join(made, 'keep.txt'), 'utf8')).toBe('mine');
    expect(() => makeFolder(dir, '../escape', rules(data))).toThrow(/slashes/);
    expect(() => makeFolder(dir, '..', rules(data))).toThrow(/\.\./);
    if (process.getuid?.() !== 0) {
      const ro = path.join(dir, 'ro');
      fs.mkdirSync(ro, { mode: 0o555 });
      expect(() => makeFolder(ro, 'x', rules(data))).toThrow(/Permission denied/);
    }
  });
});

describe('initAndCommit', () => {
  it('commits the files, honours .gitignore, skips secrets, links and nested repos, and reports them', async () => {
    const dir = tempDir();
    const f = path.join(dir, 'stuff');
    fs.mkdirSync(path.join(f, 'src'), { recursive: true });
    fs.mkdirSync(path.join(f, 'nested'));
    sh(path.join(f, 'nested'), 'init', '-q');
    fs.writeFileSync(path.join(f, 'nested', 'x.txt'), 'x');
    fs.writeFileSync(path.join(f, 'a.txt'), 'a');
    fs.writeFileSync(path.join(f, 'src', 'b.txt'), 'b');
    fs.writeFileSync(path.join(f, '.env'), 'SECRET=1');
    fs.mkdirSync(path.join(f, 'keys'));
    fs.writeFileSync(path.join(f, 'keys', 'server.pem'), 'pem');
    fs.writeFileSync(path.join(f, 'src', 'credentials.json'), '{}');
    fs.writeFileSync(path.join(f, '.gitignore'), 'noise.log\n');
    fs.writeFileSync(path.join(f, 'noise.log'), 'n');
    fs.symlinkSync('/etc/hostname', path.join(f, 'link'));
    const r = await initAndCommit(f, 'first', { name: 'T', email: 't@t.invalid' });
    expect(r.branch).toBe('main');
    expect(names(f)).toEqual(['.gitignore', 'a.txt', 'src/b.txt']);
    expect(r.committed).toBe(3);
    expect(r.skipped.map((s) => s.split(' ')[0]).sort()).toEqual(['.env', 'keys/server.pem', 'link', 'nested/', 'src/credentials.json']);
    expect(r.skipped.find((s) => s.startsWith('.env'))).toMatch(/secrets/);
    expect(fs.readFileSync(path.join(f, '.env'), 'utf8')).toBe('SECRET=1'); // untouched
    expect(sh(f, 'log', '-1', '--format=%an <%ae>').trim()).toBe('T <t@t.invalid>');
  });

  it('works with no git identity at all, and leaves the user git config alone', async () => {
    const dir = tempDir();
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const f = path.join(dir, 'empty');
    fs.mkdirSync(f);
    const saved = { HOME: process.env.HOME, G: process.env.GIT_CONFIG_GLOBAL, N: process.env.GIT_CONFIG_NOSYSTEM, X: process.env.XDG_CONFIG_HOME };
    Object.assign(process.env, { HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: path.join(home, '.config') });
    try {
      const r = await initAndCommit(f, 'first');
      expect(r.committed).toBe(0); // an empty starter commit
      expect(sh(f, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
      expect(sh(f, 'log', '-1', '--format=%an').trim()).toBe('hello world');
      expect(fs.readdirSync(home)).toEqual([]);
      expect(fs.readFileSync(path.join(f, '.git', 'config'), 'utf8')).not.toMatch(/\[user\]/);
    } finally {
      for (const [k, v] of [['HOME', saved.HOME], ['GIT_CONFIG_GLOBAL', saved.G], ['GIT_CONFIG_NOSYSTEM', saved.N], ['XDG_CONFIG_HOME', saved.X]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('finishes a repository that was started but has no commits, and refuses one with commits', async () => {
    const dir = tempDir();
    const f = path.join(dir, 'half');
    fs.mkdirSync(f);
    sh(f, 'init', '-q', '-b', 'trunk');
    fs.writeFileSync(path.join(f, 'a.txt'), 'a');
    const r = await initAndCommit(f, 'first', { name: 'T', email: 't@t.invalid' });
    expect(r.branch).toBe('trunk');
    expect(names(f)).toEqual(['a.txt']);
    await expect(initAndCommit(f, 'again', { name: 'T', email: 't@t.invalid' })).rejects.toThrow(/already a git repository/);
  });

  it('treats file names literally: a file called "x*" does not stage x.env, and newlines in names do not hide secrets', async () => {
    const dir = tempDir();
    const f = path.join(dir, 'globs');
    fs.mkdirSync(f);
    fs.writeFileSync(path.join(f, '.e*'), 'star');
    fs.writeFileSync(path.join(f, '.env'), 'SECRET');
    fs.writeFileSync(path.join(f, '.env\nnote'), 'SECRET2');
    fs.writeFileSync(path.join(f, ':(glob)*.txt'), 'magic');
    fs.writeFileSync(path.join(f, 'a.txt'), 'a');
    await initAndCommit(f, 'first', { name: 'T', email: 't@t.invalid' });
    expect(names(f)).toEqual(['.e*', ':(glob)*.txt', 'a.txt']); // ".e*" is not a secret name, but ".env" must not ride along on its glob
  });

  it('takes secret-looking staged files out of a repository with no commits', async () => {
    const dir = tempDir();
    const f = path.join(dir, 'staged');
    fs.mkdirSync(f);
    sh(f, 'init', '-q');
    fs.writeFileSync(path.join(f, '.env'), 'SECRET');
    fs.writeFileSync(path.join(f, 'a.txt'), 'a');
    sh(f, 'add', '.');
    const r = await initAndCommit(f, 'first', { name: 'T', email: 't@t.invalid' });
    expect(names(f)).toEqual(['a.txt']);
    expect(r.skipped.some((s) => s.startsWith('.env'))).toBe(true);
  });

  it('does not run hooks from the folder', async () => {
    const dir = tempDir();
    const f = path.join(dir, 'hooky');
    fs.mkdirSync(path.join(f, '.git', 'hooks'), { recursive: true });
    sh(f, 'init', '-q');
    fs.writeFileSync(path.join(f, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch ${path.join(dir, 'ran')}\nexit 1\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(f, 'a.txt'), 'a');
    await initAndCommit(f, 'first', { name: 'T', email: 't@t.invalid' });
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);
  });
});

describe('the app: three ways to start a project', () => {
  it('a new folder gives a repo agents can branch from, and merging works', async () => {
    const s = await setup();
    const loc = path.join(s.dir, 'loc');
    fs.mkdirSync(loc);
    const project = await s.app.createProjectInNewFolder('Fresh', loc, 'fresh', 'Crew');
    expect(project.repoPath).toBe(path.join(loc, 'fresh'));
    const agent = await s.app.addAgent(project.id, s.t.id, 'W');
    fs.writeFileSync(path.join(agent.worktreePath, 'new.txt'), 'hi');
    await s.app.workspaces.commit(agent, { name: 'W', email: 'w@x.invalid' }, 'add');
    expect(sh(project.repoPath, 'log', '--oneline', agent.branch).trim().split('\n')).toHaveLength(2);
  });

  it('an existing plain folder: its files appear in the agent worktree, secrets do not', async () => {
    const s = await setup();
    const f = path.join(s.dir, 'plain');
    fs.mkdirSync(f);
    fs.writeFileSync(path.join(f, 'code.txt'), 'c');
    fs.writeFileSync(path.join(f, '.env'), 's');
    const pick = await s.app.inspectProjectFolder(f);
    expect(pick).toEqual({ kind: 'plain', path: f, hasGit: false });
    const { project, skipped } = await s.app.createProjectFromPlainFolder('Plain', f, 'Crew');
    expect(skipped).toHaveLength(1);
    const agent = await s.app.addAgent(project.id, s.t.id, 'W');
    expect(fs.existsSync(path.join(agent.worktreePath, 'code.txt'))).toBe(true);
    expect(fs.existsSync(path.join(agent.worktreePath, '.env'))).toBe(false);
    // Now it is a repo, and is offered as one.
    expect((await s.app.inspectProjectFolder(f)).kind).toBe('repo');
    // But it cannot be started a second time as a plain folder: it is already a project's.
    await expect(s.app.createProjectFromPlainFolder('Again', f)).rejects.toThrow(/already the folder/);
  });

  it('an existing repo is offered as one, and refused places are refused', async () => {
    const s = await setup();
    expect((await s.app.inspectProjectFolder(s.repo)).kind).toBe('repo');
    await expect(s.app.inspectProjectFolder(os.homedir())).rejects.toThrow(/home folder/);
    await expect(s.app.inspectProjectFolder('/etc')).rejects.toThrow(/system folder|Refused/);
    const taken = path.join(s.dir, 'loc3');
    fs.mkdirSync(path.join(taken, 'there'), { recursive: true });
    await expect(s.app.createProjectInNewFolder('X', taken, 'there')).rejects.toThrow(/already exists/);
    await expect(s.app.createProjectInNewFolder('X', s.dir, 'x')).rejects.toThrow(/data folder/);
    await expect(s.app.createProjectInNewFolder('X', path.join(s.dir, 'data'), 'x')).rejects.toThrow(/Refused/);
    await expect(s.app.createProjectInNewFolder('X', s.repo, 'x')).rejects.toThrow(/inside another/); // inside another project
    // Two projects can share one parent folder.
    // A parent inside a git repository is refused before any folder is made.
    const other = await setup(); // a repo that is not a project
    fs.mkdirSync(path.join(other.repo, 'sub'));
    await expect(s.app.createProjectInNewFolder('X', path.join(other.repo, 'sub'), 'y')).rejects.toThrow(/inside the git repository/);
    expect(fs.existsSync(path.join(other.repo, 'sub', 'y'))).toBe(false);
    await s.app.createProjectInNewFolder('One', taken, 'one');
    await s.app.createProjectInNewFolder('Two', taken, 'two');
  });

  it('the window can only use folders the picker returned, and must confirm a git init', async () => {
    const s = await setup();
    const loc = path.join(s.dir, 'loc2');
    const plain = path.join(s.dir, 'plain2');
    fs.mkdirSync(loc);
    fs.mkdirSync(plain);
    let next = loc;
    const h: any = createHandlers(s.app, { keys: {} as never, pickFolder: async () => next, changed: () => {} });
    await expect(h.createProjectInNewFolder('A', loc, 'a')).rejects.toThrow(/folder picker/);
    expect(await h.pickProjectLocation()).toBe(loc);
    await expect(h.createProjectInNewFolder('A', loc, '../a')).rejects.toThrow(/slashes/);
    await expect(h.createProjectInNewFolder('A', loc, 5)).rejects.toThrow();
    expect((await h.createProjectInNewFolder('A', loc, 'a')).name).toBe('A');
    next = plain;
    expect((await h.pickProjectFolder()).kind).toBe('plain');
    await expect(h.createProjectFromPlainFolder('P', plain, false)).rejects.toThrow();
    await expect(h.createProjectFromPlainFolder('P', plain)).rejects.toThrow();
    await expect(h.createProjectFromPlainFolder('P', path.join(s.dir, 'other'), true)).rejects.toThrow(/folder picker/);
    expect(fs.existsSync(path.join(plain, '.git'))).toBe(false); // nothing happened without confirmation
    expect((await h.createProjectFromPlainFolder('P', plain, true)).project.name).toBe('P');
    const spare = await setup();
    await expect(h.createProject('Q', spare.repo, 'main')).rejects.toThrow(/folder picker/);
    expect((await h.createProject('Q', s.repo, 'main')).name).toBe('Q'); // re-adding an existing project's repo stays allowed
    next = '' as never;
    expect(await h.pickProjectFolder()).toBeNull();
  });
});
