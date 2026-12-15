import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TEAM_DOCS_TOTAL_CAP, TEAM_DOC_PROMPT_CAP, buildDocContext } from '../src/core/context/team-docs';
import { setOrgTeamDoc } from '../src/core/team-budget';
import { makeRepo, setup } from './helpers';

async function world() {
  const inputs: string[] = [];
  const s = await setup({ loop: async (_c, self) => { inputs.push(self.input); return 'ok'; } });
  const root = s.app.orgTeams.list(s.project.id)[0]!;
  const mk = (n: string, parent: string) => s.app.orgTeams.create({ projectId: s.project.id, parentTeamId: parent, name: n, repoPath: makeRepo(path.join(s.dir, n)) });
  const A = await mk('A', root.id);
  const B = await mk('B', A.id);
  const doc = (id: string, text: string) => setOrgTeamDoc(s.app.store, id, text);
  return { ...s, inputs, root, A, B, doc };
}
const inst = (w: Awaited<ReturnType<typeof world>>, teamId: string | null) => ({ projectId: w.project.id, teamId });

describe('team docs in an agent context', () => {
  it('project doc, then ancestors top-down, then own team, each labelled', async () => {
    const w = await world();
    w.app.store.setDoc(w.project.id, '# Proj\nP-TEXT', 'user', 'x');
    w.doc(w.root.id, 'ROOT-TEXT'); w.doc(w.A.id, 'A-TEXT'); w.doc(w.B.id, 'B-TEXT');
    const c = buildDocContext(w.app.store, inst(w, w.B.id));
    const at = (s: string) => c.indexOf(s);
    expect(at('P-TEXT')).toBeGreaterThan(-1);
    expect(at('P-TEXT')).toBeLessThan(at('ROOT-TEXT'));
    expect(at('ROOT-TEXT')).toBeLessThan(at('A-TEXT'));
    expect(at('A-TEXT')).toBeLessThan(at('B-TEXT'));
    expect(c).toContain('<team_doc team="Demo">');
    expect(c).toContain('<team_doc team="B">\nB-TEXT\n</team_doc>');
    // a parent team does not see its child's doc
    expect(buildDocContext(w.app.store, inst(w, w.A.id))).not.toContain('B-TEXT');
  });
  it('leaves out empty team docs; an empty team doc changes nothing', async () => {
    const w = await world();
    w.app.store.setDoc(w.project.id, 'P-TEXT', 'user', 'x');
    const plain = buildDocContext(w.app.store, inst(w, w.root.id));
    expect(plain).toBe('<project_doc>\nP-TEXT\n</project_doc>');
    w.doc(w.B.id, '   ');
    w.doc(w.A.id, 'A-TEXT');
    const c = buildDocContext(w.app.store, inst(w, w.B.id));
    expect(c).not.toContain('team="B"');
    expect(c).toContain('team="A"');
    expect(buildDocContext(w.app.store, { projectId: w.project.id, teamId: w.root.id })).toBe(plain);
  });
  it('no project doc and no team docs gives nothing', async () => {
    const w = await world();
    w.app.store.setDoc(w.project.id, '', 'user', 'x');
    expect(buildDocContext(w.app.store, inst(w, w.B.id))).toBe('');
  });
  it('floating agents get the project doc only; standalone agents get nothing', async () => {
    const w = await world();
    w.app.store.setDoc(w.project.id, 'P-TEXT', 'user', 'x');
    w.doc(w.root.id, 'ROOT-TEXT');
    expect(buildDocContext(w.app.store, inst(w, null))).toBe('<project_doc>\nP-TEXT\n</project_doc>');
    expect(buildDocContext(w.app.store, { ...inst(w, w.root.id), folderKind: 'private' })).toBe('');
  });
  it('cuts one long doc, and the farthest ancestors first when the total is reached', async () => {
    const w = await world();
    w.doc(w.B.id, 'b'.repeat(10_000));
    const one = buildDocContext(w.app.store, inst(w, w.B.id));
    expect(one).toContain('b'.repeat(TEAM_DOC_PROMPT_CAP));
    expect(one).not.toContain('b'.repeat(TEAM_DOC_PROMPT_CAP + 1));
    expect(one).toContain('[cut');
    w.doc(w.A.id, 'a'.repeat(10_000)); w.doc(w.root.id, 'r'.repeat(10_000));
    const all = buildDocContext(w.app.store, inst(w, w.B.id));
    expect(all).toContain('b'.repeat(TEAM_DOC_PROMPT_CAP));
    expect(all).toContain('a'.repeat(TEAM_DOC_PROMPT_CAP));
    const left = TEAM_DOCS_TOTAL_CAP - 2 * TEAM_DOC_PROMPT_CAP; // the root gets only what is left
    expect(all).toContain('r'.repeat(left));
    expect(all).not.toContain('r'.repeat(left + 1));
  });
  it('a real run puts the docs in front of the task', async () => {
    const w = await world();
    w.doc(w.root.id, 'ROOT-TEXT');
    await w.app.orgTeams.moveAgent(w.agent.id, w.A.id);
    w.doc(w.A.id, 'A-TEXT');
    await w.app.startRun(w.agent.id, 'do it').finished;
    expect(w.inputs[0]).toMatch(/team="Demo">\nROOT-TEXT[\s\S]*team="A">\nA-TEXT[\s\S]*do it/);
  });
  it('permissions are not inherited from a team doc or budget (nothing in the context mentions them)', async () => {
    const w = await world();
    w.doc(w.A.id, 'A-TEXT');
    expect(buildDocContext(w.app.store, inst(w, w.B.id))).not.toMatch(/permission/i);
  });
});
