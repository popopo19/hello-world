import { useState } from 'react';
import type { Project } from '../../shared/types';
import { api } from '../client';
import { useAction, useLive } from '../hooks';
import { Icon } from './icons';

/** The two per-project branch lists. The calls are typed here so this file does not depend on the order in which the API change lands. */
interface BranchSettings { builtIn: string[]; protectedBranches: string[]; mergeTargets: string[]; branches: string[] }
interface BranchApi {
  projectBranchSettings(projectId: string, teamId?: string): Promise<BranchSettings>;
  setProjectBranchSettings(projectId: string, v: { protectedBranches: string[]; mergeTargets: string[] }, teamId?: string): Promise<void>;
}
const branchApi = api as unknown as BranchApi;

/** The branch lists of one team's folder (shown on the team page). */
export function ProjectBranches({ project, teamId }: { project: Project; teamId: string }) {
  const [tick, setTick] = useState(0);
  const data = useLive(`${project.id}:${teamId}:branches:${tick}`, () => branchApi.projectBranchSettings(project.id, teamId));
  const { busy, act } = useAction();
  const [error, setError] = useState('');
  const [prot, setProt] = useState('');
  const [target, setTarget] = useState('');

  const save = (next: { protectedBranches: string[]; mergeTargets: string[] }, done?: () => void) => act(async () => {
    setError('');
    try { await branchApi.setProjectBranchSettings(project.id, next, teamId); done?.(); }
    catch (err) { setError((err as Error).message); }
    finally { setTick((n) => n + 1); }
  });
  const protectedList = data?.protectedBranches ?? [];
  const targets = data?.mergeTargets ?? [];
  const add = (list: string[], name: string) => (list.includes(name) ? list : [...list, name]);

  return (
    <section className="pbranches" aria-labelledby={`branches-h-${teamId}`}>
      <div>
        <h3 id={`branches-h-${teamId}`}>Branches</h3>
        <p className="hint">An agent with the Merge permission can merge its finished work into a branch listed under “Pre-approved merge targets” without asking you. Every other merge into an existing branch asks you each time. Protected branches are never merge targets. The main branch is never touched this way: merging into main works as before.</p>
        {error && <p role="alert" className="wrap error-text" data-testid="branches-error">{error}</p>}

        <h4>Protected branches</h4>
        <p className="hint">Agents can never merge into these. The built-in ones cannot be removed.</p>
        <ul className="chips" aria-label="Protected branches">
          {(data?.builtIn ?? []).map((b) => (
            <li key={`b:${b}`} className="chip" data-testid="builtin-branch"><Icon name="lock" /> <b>{b}</b> <small>built in</small></li>
          ))}
          {protectedList.map((b) => (
            <li key={`p:${b}`} className="chip" data-testid="protected-branch">
              <b>{b}</b>
              <button className="icon-btn" disabled={busy} aria-label={`Remove protected branch ${b}`} title={`Remove protected branch ${b}`}
                onClick={() => save({ protectedBranches: protectedList.filter((x) => x !== b), mergeTargets: targets })}><Icon name="trash" /></button>
            </li>
          ))}
        </ul>
        <form className="actions" onSubmit={(e) => {
          e.preventDefault();
          const n = prot.trim();
          if (n) void save({ protectedBranches: add(protectedList, n), mergeTargets: targets }, () => setProt(''));
        }}>
          <label className="field"><span>Protected branch name</span><input value={prot} maxLength={200} onChange={(e) => setProt(e.target.value)} /></label>
          <button className="primary" disabled={busy || !prot.trim()}>Add protected branch</button>
        </form>

        <h4>Pre-approved merge targets</h4>
        <p className="hint">Existing branches agents may merge into without asking. Only fast-forward merges are made; no branch is created and no history is rewritten.</p>
        <ul className="chips" aria-label="Pre-approved merge targets">
          {targets.length === 0 && <li className="hint" data-testid="no-targets">None yet.</li>}
          {targets.map((b) => (
            <li key={`t:${b}`} className="chip" data-testid="merge-target">
              <b>{b}</b>
              <button className="icon-btn" disabled={busy} aria-label={`Remove merge target ${b}`} title={`Remove merge target ${b}`}
                onClick={() => save({ protectedBranches: protectedList, mergeTargets: targets.filter((x) => x !== b) })}><Icon name="trash" /></button>
            </li>
          ))}
        </ul>
        <form className="actions" onSubmit={(e) => {
          e.preventDefault();
          const n = target.trim();
          if (n) void save({ protectedBranches: protectedList, mergeTargets: add(targets, n) }, () => setTarget(''));
        }}>
          <label className="field"><span>Merge target branch</span>
            <input list={`branches-${project.id}`} value={target} maxLength={200} onChange={(e) => setTarget(e.target.value)} />
            <datalist id={`branches-${project.id}`}>{(data?.branches ?? []).map((b) => <option key={b} value={b} />)}</datalist>
          </label>
          <button className="primary" disabled={busy || !target.trim()}>Add merge target</button>
        </form>
      </div>
    </section>
  );
}
