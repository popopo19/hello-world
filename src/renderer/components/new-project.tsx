import { useState } from 'react';
import type { Project, RepoInfo } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';

export function NewProject({ onClose, onCreated }: { onClose: () => void; onCreated: (p: Project) => Promise<void> }) {
  const [repo, setRepo] = useState<RepoInfo | null>(null);
  const [name, setName] = useState('');
  const [branch, setBranch] = useState('');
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
      <form onSubmit={(e) => { e.preventDefault(); void act(async () => onCreated(await api.createProject(name, repo!.path, branch))); }}>
        <div className="field"><span>Git repository</span>
          <div className="row"><code className="clip">{repo?.path ?? 'None chosen'}</code><button type="button" onClick={pick} disabled={busy}>Choose folder…</button></div>
        </div>
        {repo && <>
          <label className="field"><span>Name</span><input required value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field"><span>Default branch</span>
            <select value={branch} onChange={(e) => setBranch(e.target.value)}>{repo.branches.map((b) => <option key={b}>{b}</option>)}</select>
            <small>Agents branch off from here.</small>
          </label>
        </>}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !repo || !name.trim()}>Create project</button>
        </div>
      </form>
    </Dialog>
  );
}
