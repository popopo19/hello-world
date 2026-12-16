import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyProposal, mergeNumberedAgents, planCloneMerge } from '../src/core/clone-merge';
import { migrate, type Db } from '../src/core/db';

const cfg = (perm: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  description: 'Builds things', instructions: 'Write code.', runtime: 'claude-code', model: 'sonnet', budgetUsd: 5,
  permissions: { modes: { write_files: 'allow', network: 'deny' }, commands: ['npm test'], reach: 'team', ...perm }, ...over,
});

let db: Db;
let n = 0;
function agent(name: string, config: Record<string, unknown>, status = 'idle') {
  const tid = `t${++n}`, id = `a${n}`;
  db.prepare(`INSERT INTO agent_templates (id, current_version, hidden) VALUES (?,1,1)`).run(tid);
  db.prepare(`INSERT INTO template_versions VALUES (?,1,?,1)`).run(tid, JSON.stringify({ id: tid, name, ...config }));
  db.prepare(
    `INSERT INTO agent_instances (id, project_id, template_id, name, status, worktree_path, git_dir, branch, overrides, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, 'p1', tid, name, status, `/w/${id}`, `/g/${id}`, `b-${id}`, JSON.stringify({ modes: {}, commands: [] }), n);
  db.prepare(`INSERT INTO memory_entries VALUES (?,?,?,?,1,1)`).run(`m${id}`, id, 'fact', 'remember me');
  db.prepare(`INSERT INTO runs (id, instance_id, template_id, template_version, input, status, started_at) VALUES (?,?,?,1,'x','succeeded',1)`).run(`r${id}`, id, tid);
  return id;
}
const permsOf = (id: string) => {
  const r = db.prepare(`SELECT v.config FROM agent_instances i JOIN template_versions v ON v.template_id = i.template_id AND v.version = 1 WHERE i.id = ?`).get(id) as { config: string };
  return JSON.parse(r.config).permissions;
};
const snapshot = () => ({
  rows: db.prepare(`SELECT id, branch, worktree_path, git_dir, status FROM agent_instances ORDER BY id`).all(),
  memory: db.prepare(`SELECT * FROM memory_entries ORDER BY id`).all(),
  runs: db.prepare(`SELECT * FROM runs ORDER BY id`).all(),
});
let audits: { instanceId: string; action: string; detail: string }[];
const audit = (e: { instanceId: string; action: string; detail: string }) => { audits.push(e); };

beforeEach(() => {
  n = 0; audits = [];
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.prepare(`INSERT INTO projects (id, name, slug, repo_path, default_branch, created_at) VALUES ('p1','p1','p1','/r','main',1)`).run();
});

function engineers() {
  return [
    agent('Engineer 1', cfg({ commands: ['npm test', 'npm run lint'] })),
    agent('Engineer 2', cfg({ commands: ['npm test'] })),
    agent('Engineer 3', cfg({ commands: ['npm test', 'make', 'npm run lint'] })),
    agent('Engineer 4', cfg({ commands: [] })),
  ];
}
function researchers() {
  return [1, 2, 3, 4, 5, 6].map((i) => agent(`Researcher ${i}`, cfg({ modes: { network: i === 2 ? 'ask' : i === 1 ? 'deny' : 'allow', write_files: 'allow' } })));
}

describe('clone merge proposals', () => {
  it('proposes a group that differs only in commands, with what each clone loses and gains', () => {
    const ids = engineers();
    const plan = planCloneMerge(db);
    expect(plan.merges).toEqual([]);
    expect(plan.skipped).toEqual([]);
    expect(plan.proposals).toHaveLength(1);
    const p = plan.proposals[0]!;
    expect(p).toMatchObject({ base: 'Engineer', headId: ids[0], widens: true, narrows: true });
    expect(p.members.map((m) => m.id)).toEqual(ids);
    expect(p.members[0]!.changes).toEqual([]);
    const text = (i: number) => p.members[i]!.changes.map((c) => `${c.kind}: ${c.text}`);
    expect(text(1)).toEqual(['widens: Engineer 2 gains allowed command: npm run lint']);
    expect(text(2)).toEqual(['narrows: Engineer 3 loses allowed command: make']);
    expect(text(3)).toEqual(['widens: Engineer 4 gains allowed command: npm test', 'widens: Engineer 4 gains allowed command: npm run lint']);
    expect(p.summary).toBe("Engineer 1-4 can be merged into one group. Engineer 1's permissions will replace those of Engineer 2, Engineer 3, Engineer 4. This widens some clones and narrows others.");
    expect(mergeNumberedAgents(db).proposals).toHaveLength(1);
    expect((db.prepare(`SELECT name FROM agent_instances WHERE id = ?`).get(ids[0]) as { name: string }).name).toBe('Engineer 1'); // startup never applies a proposal
  });

  it('describes mode changes with widens/narrows flags', () => {
    researchers();
    const p = planCloneMerge(db).proposals[0]!;
    expect(p.members).toHaveLength(6);
    const t = (i: number) => p.members[i]!.changes.map((c) => c.text);
    expect(t(1)).toEqual(["Researcher 2: 'Use the network' Ask me -> Never (narrows)"]);
    expect(p.members[1]!.changes[0]!.kind).toBe('narrows');
    expect(t(2)).toEqual(["Researcher 3: 'Use the network' Allow -> Never (narrows)"]);
    expect(p.narrows).toBe(true);
    expect(p.widens).toBe(false);
    expect(p.summary).toContain('narrows what some clones may do');
  });

  it('mode changes come out as widens when the head is more permissive, and neutral settings are named in the summary', () => {
    agent('Scout 1', cfg({ modes: { network: 'allow', write_files: 'allow' } }));
    agent('Scout 2', cfg({ modes: { network: 'deny', write_files: 'allow' }, extra: 1 }));
    const p = planCloneMerge(db).proposals[0]!;
    expect(p.widens).toBe(true);
    expect(p.narrows).toBe(false);
    expect(p.members[1]!.changes.map((c) => c.kind)).toEqual(['widens', 'neutral']);
    expect(p.summary).toContain('widens what some clones may do');
    expect(p.summary).toContain("Other permission settings are replaced by the head's.");
  });

  it('only neutral changes: the summary does not claim nothing changes', () => {
    agent('Dull 1', cfg({}));
    agent('Dull 2', cfg({ extra: 1 }));
    const p = planCloneMerge(db).proposals[0]!;
    expect(p.summary).not.toContain('does not change what any clone may do');
    expect(p.summary).toContain("Other permission settings are replaced by the head's.");
  });

  it('startup merge leaves permissions unchanged for a permissions-only differing group', () => {
    const ids = engineers();
    const old = ids.map(permsOf);
    mergeNumberedAgents(db);
    expect(ids.map(permsOf)).toEqual(old);
  });

  it('applies: every clone gets the head permissions, nothing else changes, audit holds the before value', () => {
    const ids = engineers();
    const before = snapshot();
    const old = ids.map(permsOf);
    const r = applyProposal(db, ids[0]!, audit, true);
    expect(r.merged).toBe(1);
    for (const id of ids) expect(permsOf(id)).toEqual(old[0]);
    const cfgOf = (id: string) => db.prepare(`SELECT v.config FROM agent_instances i JOIN template_versions v ON v.template_id = i.template_id WHERE i.id = ?`).get(id) as { config: string };
    expect(JSON.parse(cfgOf(ids[2]!).config)).toMatchObject({ model: 'sonnet', instructions: 'Write code.', budgetUsd: 5 });
    const groupRows = db.prepare(`SELECT id, name, clone_of, clone_index FROM agent_instances ORDER BY id`).all();
    expect(groupRows[0]).toMatchObject({ name: 'Engineer', clone_of: null, clone_index: 1 });
    expect(groupRows[3]).toMatchObject({ name: 'Engineer 4', clone_of: ids[0], clone_index: 4 });
    expect(snapshot()).toEqual(before); // branches, worktrees, memory, history untouched
    expect(audits.map((a) => a.instanceId)).toEqual([ids[1], ids[2], ids[3]]);
    expect(JSON.parse(/before \(JSON\): (\{.*?\}). Replaced/.exec(audits[1]!.detail)![1]!)).toEqual(old[2]);
    expect(planCloneMerge(db)).toEqual({ merges: [], skipped: [], proposals: [] });
  });

  it('merges the six researchers to the head', () => {
    const ids = researchers();
    applyProposal(db, ids[0]!, audit, true);
    for (const id of ids) expect(permsOf(id).modes.network).toBe('deny');
    expect(audits).toHaveLength(5);
  });

  it('refuses without confirm, while a member works, and when the group changed', () => {
    const ids = engineers();
    expect(() => applyProposal(db, ids[0]!, audit, false as unknown as boolean)).toThrow(/confirmation/);
    db.prepare(`UPDATE agent_instances SET status = 'running' WHERE id = ?`).run(ids[2]);
    expect(planCloneMerge(db).proposals).toEqual([]);
    expect(() => applyProposal(db, ids[0]!, audit, true)).toThrow(/working/);
    db.prepare(`UPDATE agent_instances SET status = 'waiting-for-approval' WHERE id = ?`).run(ids[2]);
    expect(() => applyProposal(db, ids[0]!, audit, true)).toThrow(/working/);
    db.prepare(`UPDATE agent_instances SET status = 'idle' WHERE id = ?`).run(ids[2]);
    expect(() => applyProposal(db, ids[1]!, audit, true)).toThrow(/changed/); // not a head of a proposal
    db.prepare(`UPDATE template_versions SET config = replace(config, '"model":"sonnet"', '"model":"opus"') WHERE template_id = (SELECT template_id FROM agent_instances WHERE id = ?)`).run(ids[3]);
    expect(() => applyProposal(db, ids[0]!, audit, true)).toThrow(/changed/);
    expect(audits).toEqual([]);
    expect(permsOf(ids[3]!).commands).toEqual([]);
  });

  it('never proposes when something other than permissions differs, and lists all differing fields', () => {
    [1, 2].forEach((i) => agent(`Writer ${i}`, cfg({}, i === 2 ? { model: 'opus' } : {})));
    [1, 2].forEach((i) => agent(`Mixed ${i}`, cfg(i === 2 ? { commands: [] } : {}, i === 2 ? { model: 'opus' } : {})));
    const plan = planCloneMerge(db);
    expect(plan.proposals).toEqual([]);
    expect(plan.skipped.find((s) => s.base === 'Writer')).toMatchObject({ reason: 'settings-differ', differing: ['model'] });
    expect(plan.skipped.find((s) => s.base === 'Mixed')).toMatchObject({ reason: 'settings-differ', differing: ['model', 'permissions.commands'] });
  });
});
