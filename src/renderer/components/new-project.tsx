import { useState } from 'react';
import type { FolderPick, Project, StartedProject, Team } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';

type Way = 'new' | 'existing';

export function NewProject({ teams, onClose, onCreated }: { teams: Team[]; onClose: () => void; onCreated: (p: Project) => Promise<void> }) {
  const [way, setWay] = useState<Way>('new');
  const [pick, setPick] = useState<FolderPick | null>(null);
  const [location, setLocation] = useState<string | null>(null);
  const [folderName, setFolderName] = useState('');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [teamName, setTeamName] = useState('');
  const [teamTouched, setTeamTouched] = useState(false);
  const [branch, setBranch] = useState('');
  const [teamId, setTeamId] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [started, setStarted] = useState<StartedProject | null>(null);
  const { busy, act } = useAction();

  const choose = (w: Way) => { setWay(w); setConfirmed(false); };
  const chooseExisting = () => act(async () => {
    const r = await api.pickProjectFolder();
    if (!r) return;
    setPick(r);
    setConfirmed(false);
    if (r.kind === 'repo') setBranch(r.repo.branches.find((b) => b === 'main' || b === 'master') ?? r.repo.current);
    const dir = (r.kind === 'repo' ? r.repo.path : r.path).split('/').at(-1)!;
    setName((n) => n || dir);
  });
  const chooseLocation = () => act(async () => {
    const r = await api.pickProjectLocation();
    if (r) setLocation(r);
  });
  const typeFolderName = (v: string) => { setFolderName(v); if (!nameTouched) setName(v); };

  const plain = way === 'existing' && pick?.kind === 'plain' ? pick : null;
  const ready = !busy && !!name.trim() && (!teamId || !!teamName.trim()) && (way === 'new' ? !!location && !!folderName.trim() : !!pick && (!plain || confirmed));

  const choosePack = (id: string) => { setTeamId(id); if (!teamTouched) setTeamName(teams.find((t) => t.id === id)?.name ?? ''); };

  const create = () => act(async () => {
    // A project starts with no team. A starter pack's agents need one, so choosing a pack makes it.
    const team = teamId ? teamName.trim() : undefined;
    let project: Project;
    if (way === 'new') project = await api.createProjectInNewFolder(name, location!, folderName, team);
    else if (plain) {
      const result = await api.createProjectFromPlainFolder(name, plain.path, true, team);
      project = result.project;
      if (result.skipped.length) {
        // Show what was left out before leaving the dialog. The team (if any) is added when the user continues.
        setStarted(result);
        return;
      }
    } else project = await api.createProject(name, (pick as Extract<FolderPick, { kind: 'repo' }>).repo.path, branch, team);
    await finish(project);
  });
  // The project exists by now, so show it even if a team member could not be added.
  const finish = async (project: Project) => {
    try { if (teamId) await api.addTeam(project.id, teamId); } finally { await onCreated(project); }
  };

  if (started) {
    return (
      <Dialog title="Project created" onClose={() => void finish(started.project)}>
        <p>Git was set up in the folder and its files were committed. These were left out of the first commit (your files are untouched):</p>
        <ul aria-label="Skipped files" className="skipped">{started.skipped.map((s) => <li key={s}><code>{s}</code></li>)}</ul>
        <div className="actions"><button className="primary" disabled={busy} onClick={() => void act(() => finish(started.project))}>Open project</button></div>
      </Dialog>
    );
  }

  return (
    <Dialog title="New project" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <div className="tabs" role="tablist">
          <button type="button" role="tab" aria-selected={way === 'new'} onClick={() => choose('new')}>New folder</button>
          <button type="button" role="tab" aria-selected={way === 'existing'} onClick={() => choose('existing')}>Existing folder</button>
        </div>
        {way === 'new' && <>
          <div className="field"><span>Location</span>
            <div className="row"><code className="clip" title={location ?? undefined}>{location ?? 'None chosen'}</code><button type="button" onClick={chooseLocation} disabled={busy}>Choose location…</button></div>
            <small>hello world makes a new folder here and sets up git in it.</small>
          </div>
          <label className="field"><span>Folder name</span>
            <input value={folderName} onChange={(e) => typeFolderName(e.target.value)} maxLength={100} />
            <small>A new folder with this name is created. An existing folder is never reused.</small>
          </label>
        </>}
        {way === 'existing' && <div className="field"><span>Folder</span>
          <div className="row"><code className="clip" title={pick ? (pick.kind === 'repo' ? pick.repo.path : pick.path) : undefined}>{pick ?(pick.kind === 'repo' ? pick.repo.path : pick.path) : 'None chosen'}</code><button type="button" onClick={chooseExisting} disabled={busy}>Choose folder…</button></div>
        </div>}
        {plain && <div className="notice" role="note">
          <p><b>{plain.hasGit ? 'This folder is a git repository with no commits yet.' : 'This folder is not a git repository.'}</b></p>
          <p>{plain.hasGit ? '' : 'hello world will run "git init" in it. '}It will then make an initial commit of the folder's files, so agents can start from them.
            Files named in .gitignore are not committed, and files that look like secrets (.env, keys, tokens) are left out; you will see which. Your files are not changed or deleted.</p>
          <label className="check"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />{plain.hasGit ? 'Make an initial commit of the files in this folder' : 'Run git init and make an initial commit of the files in this folder'}</label>
        </div>}
        {(way === 'new' || pick) && <>
          <label className="field"><span>Name</span><input required value={name} onChange={(e) => { setName(e.target.value); setNameTouched(true); }} /></label>
          {way === 'existing' && pick?.kind === 'repo' && <label className="field"><span>Default branch</span>
            <select value={branch} onChange={(e) => setBranch(e.target.value)}>{pick.repo.branches.map((b) => <option key={b}>{b}</option>)}</select>
            <small>Agents branch off from here.</small>
          </label>}
          {teams.length > 0 && <label className="field"><span>Starter pack</span>
            <select value={teamId} onChange={(e) => choosePack(e.target.value)}>
              <option value="">None</option>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <small>Optional. Its agents are added to the project, in a team of their own.</small>
          </label>}
          {teamId && <label className="field"><span>Team name</span>
            <input required maxLength={100} value={teamName} onChange={(e) => { setTeamName(e.target.value); setTeamTouched(true); }} />
            <small>A team made for the starter pack. It works in the project folder.</small>
          </label>}
          {!teamId && <p className="hint">The project starts with no teams. You can add them on its page.</p>}
        </>}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!ready}>Create project</button>
        </div>
      </form>
    </Dialog>
  );
}
