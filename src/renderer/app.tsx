import { useCallback, useEffect, useState } from 'react';
import type { AppState } from '../shared/api';
import { api, onEvent } from './client';
import { Dashboard } from './components/dashboard';
import { Library } from './components/library';
import { NewProject } from './components/new-project';
import { ErrorContext } from './hooks';

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [page, setPage] = useState<'library' | string>('library'); // or a project id
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => api.getState().then(setState, (e: Error) => setError(e.message)), []);
  useEffect(() => {
    void api.getState().then((s) => { setState(s); if (s.projects[0]) setPage(s.projects[0].id); }, (e: Error) => setError(e.message));
    return onEvent((e) => { if (e.type === 'changed') void refresh(); });
  }, [refresh]);

  if (!state) return <main className="blank">{error ?? ''}</main>;
  const project = state.projects.find((p) => p.id === page);

  return (
    <ErrorContext value={setError}>
      <div className="shell">
        <nav className="side">
          <div className="brand">friendship</div>
          <button className="nav" aria-current={!project} onClick={() => setPage('library')}>Agent library</button>
          <div className="side-head">Projects</div>
          {state.projects.map((p) => {
            const waiting = state.approvals.filter((a) => a.projectId === p.id).length;
            return (
              <button key={p.id} className="nav" aria-current={p.id === page} onClick={() => setPage(p.id)}>
                <span className="clip">{p.name}</span>
                {waiting > 0 && <span className="badge" title="Waiting for you">{waiting}</span>}
              </button>
            );
          })}
          <button className="nav quiet" onClick={() => setCreating(true)}>+ New project</button>
        </nav>
        {project
          ? <Dashboard key={project.id} project={project} state={state} openLibrary={() => setPage('library')} />
          : <Library templates={state.templates} />}
      </div>
      {creating && (
        <NewProject onClose={() => setCreating(false)}
          onCreated={async (p) => { await refresh(); setPage(p.id); setCreating(false); }} />
      )}
      {error && <div className="toast" role="alert"><span>{error}</span><button onClick={() => setError(null)}>Dismiss</button></div>}
    </ErrorContext>
  );
}
