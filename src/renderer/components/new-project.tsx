import { useState } from 'react';
import type { Project, RepoInfo, Team } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';

export function NewProject({ teams, onClose, onCreated }: { teams: Team[]; onClose: () => void; onCreated: (p: Project) => Promise<void> }) {
  const [repo, setRepo] = useState<RepoInfo | null>(null);
  const [name, setName] = useState('');
  const [branch, setBranch] = useState('');
  const [teamId, setTeamId] = useState('');
  const { busy, act } = useAction();
  const pick = () => act(async () => {
    const r = await api.pickRepo();
    if (!r) return;
    setRepo(r);
    setBranch(r.branches.find((b) => b === 'main' || b === 'master') ?? r.current);
    setName((n) => n || r.path.split('/').at(-1)!);
  });
  return (
    <Dialog title="New project" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void act(async () => {
        const project = await api.createProject(name, repo!.path, branch);
        // The project exists by now, so show it even if a team member could not be added.
        try { if (teamId) await api.addTeam(project.id, teamId); } finally { await onCreated(project); }
      }); }}>
        <div className="field"><span>Git repository</span>
          <div className="row"><code className="clip">{repo?.path ?? 'None chosen'}</code><button type="button" onClick={pick} disabled={busy}>Choose folder…</button></div>
        </div>
        {repo && <>
          <label className="field"><span>Name</span><input required value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field"><span>Default branch</span>
            <select value={branch} onChange={(e) => setBranch(e.target.value)}>{repo.branches.map((b) => <option key={b}>{b}</option>)}</select>
            <small>Agents branch off from here.</small>
          </label>
          {teams.length > 0 && <label className="field"><span>Team</span>
            <select value={teamId} onChange={(e) => setTeamId(e.target.value)}>
              <option value="">None</option>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <small>Its agents are added to the project.</small>
          </label>}
        </>}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !repo || !name.trim()}>Create project</button>
        </div>
      </form>
    </Dialog>
  );
}
