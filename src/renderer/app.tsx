import { useCallback, useEffect, useState } from 'react';
import type { AppState } from '../shared/api';
import { api, onEvent } from './client';
import { Inbox } from './components/approval';
import { Dashboard } from './components/dashboard';
import { Icon } from './components/icons';
import { Library } from './components/library';
import { NewProject } from './components/new-project';
import { Settings } from './components/settings';
import { Usage } from './components/usage';
import { YoloBar } from './components/yolo';
import { ErrorContext } from './hooks';

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [page, setPage] = useState<'library' | 'approvals' | 'usage' | 'settings' | string>('library'); // or a project id
  const [focus, setFocus] = useState<{ agentId: string; n: number }>(); // the agent to show when its project opens
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [yolo, setYolo] = useState<string[]>([]); // ids of projects with YOLO mode on

  const refresh = useCallback(() => api.getState().then(setState, (e: Error) => setError(e.message)), []);
  const show = useCallback((projectId: string, agentId: string) => { setFocus((f) => ({ agentId, n: (f?.n ?? 0) + 1 })); setPage(projectId); }, []);
  useEffect(() => {
    void api.getState().then((s) => { setState(s); if (s.projects[0]) setPage(s.projects[0].id); }, (e: Error) => setError(e.message));
    void api.yoloList().then(setYolo, (e: Error) => setError(e.message));
    return onEvent((e) => {
      if (e.type === 'yolo:changed') setYolo(e.projectIds);
      if (e.type === 'changed') void refresh();
      if (e.type === 'open-agent') show(e.projectId, e.agentId);
    });
  }, [refresh, show]);

  if (!state) return <main className="blank">{error ?? ''}</main>;
  const waiting = state.approvals.length + state.overdue.length;
  const project = state.projects.find((p) => p.id === page);

  return (
    <ErrorContext value={setError}>
      <div className="frame">
      <YoloBar projects={state.projects.filter((p) => yolo.includes(p.id))} />
      <div className="shell">
        <nav className="side">
          <div className="brand">friendship</div>
          <button className="nav" aria-current={page === 'approvals'} onClick={() => setPage('approvals')}>
            <span className="lab"><Icon name="inbox" />Approvals</span>
            {waiting > 0 && <span className="badge">{waiting}</span>}
          </button>
          <button className="nav" aria-current={!project && !['approvals', 'usage', 'settings'].includes(page)} onClick={() => setPage('library')}><span className="lab"><Icon name="library" />Agent library</span></button>
          <button className="nav" aria-current={page === 'usage'} onClick={() => setPage('usage')}><span className="lab"><Icon name="usage" />Usage</span></button>
          <button className="nav" aria-current={page === 'settings'} onClick={() => setPage('settings')}><span className="lab"><Icon name="settings" />Settings</span></button>
          <div className="side-head">Projects</div>
          {state.projects.map((p) => {
            const here = state.approvals.filter((a) => a.projectId === p.id).length +
              state.overdue.filter((o) => state.agents.some((a) => a.id === o.instanceId && a.projectId === p.id)).length;
            const agents = state.agents.filter((a) => a.projectId === p.id);
            const working = agents.filter((a) => a.status === 'running').length;
            const waiting = agents.some((a) => a.status === 'waiting-for-approval');
            return (
              <button key={p.id} className="nav" title={working ? `${working} agent${working === 1 ? '' : 's'} working` : waiting ? 'Waiting for you' : 'Nothing running'} aria-current={p.id === page} onClick={() => { setFocus(undefined); setPage(p.id); }}>
                <span className="dot" data-state={working ? 'working' : waiting ? 'waiting' : 'idle'} aria-hidden />
                <span className="clip project">{p.name}</span>
                {here > 0 && <span className="badge" title="Waiting for you">{here}</span>}
              </button>
            );
          })}
          <button className="nav quiet" onClick={() => setCreating(true)}>+ New project</button>
        </nav>
        {project
          ? <Dashboard key={`${project.id}:${focus?.n}`} project={project} yolo={yolo.includes(project.id)} state={state} focus={focus?.agentId} openLibrary={() => setPage('library')} />
          : page === 'approvals'
          ? <Inbox state={state} open={(a) => show(a.projectId, a.id)} />
          : page === 'usage' ? <Usage state={state} />
          : page === 'settings' ? <Settings />
          : <Library state={state} />}
      </div>
      </div>
      {creating && (
        <NewProject teams={state.teams} onClose={() => setCreating(false)}
          onCreated={async (p) => { await refresh(); setPage(p.id); setCreating(false); }} />
      )}
      {error && <div className="toast" role="alert"><span>{error}</span><button onClick={() => setError(null)}>Dismiss</button></div>}
    </ErrorContext>
  );
}
