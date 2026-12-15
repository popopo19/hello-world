import { useState } from 'react';
import type { Project } from '../../shared/types';
import { api } from '../client';
import { Dialog } from '../hooks';

/** Sent after a project is deleted, so the app can go to the Dashboard and reload its state. */
export const PROJECT_DELETED_EVENT = 'hello-world:project-deleted';

export function ProjectDelete({ project, onDeleted }: { project: Project; onDeleted?: () => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => { if (!busy) { setOpen(false); setTyped(''); setError(''); } };
  const go = async () => {
    setBusy(true);
    setError('');
    try {
      await api.deleteProject({ projectId: project.id, confirm: true });
      onDeleted?.();
      window.dispatchEvent(new CustomEvent(PROJECT_DELETED_EVENT, { detail: { id: project.id } }));
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <section className="danger-zone" aria-label="Danger zone" data-testid="danger-zone">
      <h3>Danger zone</h3>
      <p className="hint">Deleting a project removes it from hello-world. Your repository folder and files are never deleted.</p>
      <div className="row"><button className="danger" onClick={() => setOpen(true)}>Delete project</button></div>
      {open && (
        <Dialog title={`Delete ${project.name}?`} onClose={close}>
          <p>This cannot be undone. These are removed from hello-world:</p>
          <ul>
            <li>the project's agents and their runs</li>
            <li>agent memory</li>
            <li>tasks and task columns</li>
            <li>the project doc and its history</li>
            <li>the copies in the Files tab</li>
            <li>the worktrees and agent branches (<code>agents/{project.slug}/…</code>) the app made</li>
            <li>approvals and calls between agents</li>
          </ul>
          <p><b>Agent commits that were never merged are lost permanently</b> when their branches are deleted.</p>
          <p>These are <b>not</b> touched:</p>
          <ul>
            <li>your repository folder and its files: <code>{project.repoPath}</code></li>
            <li><code>{project.defaultBranch}</code> and any branch the app did not make</li>
            <li>agent templates in the library, and starter packs</li>
          </ul>
          <label className="field"><span>Type the project name <b>{project.name}</b> to confirm</span>
            <input value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} /></label>
          {error && <p role="alert" className="wrap error-text" data-testid="project-delete-error">{error}</p>}
          <div className="actions">
            <button onClick={close} disabled={busy}>Cancel</button>
            <button className="danger" disabled={busy || typed !== project.name} onClick={() => void go()}>Delete project permanently</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
