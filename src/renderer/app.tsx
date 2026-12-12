import { useCallback, useEffect, useState } from 'react';
import type { AppState } from '../shared/api';
import type { StandaloneAgent } from '../shared/types';
import { api, onEvent } from './client';
import { Dashboard } from './components/dashboard';
import { Home } from './components/home';
import { Icon } from './components/icons';
import { Library } from './components/library';
import { NewProject } from './components/new-project';
import { Settings } from './components/settings';
import { AddStandalone, StandaloneView } from './components/standalone';
import { Usage } from './components/usage';
import { YoloBar, type YoloEntry } from './components/yolo';
import { ErrorContext } from './hooks';
import { applyTheme } from './theme';

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [page, setPage] = useState<'home' | 'library' | 'usage' | 'settings' | string>('home'); // or a project id
  const [focus, setFocus] = useState<{ agentId: string; n: number }>(); // the agent to show when its project opens
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [yoloProjects, setYoloProjects] = useState<string[]>([]); // ids of projects with YOLO mode on
  const [yoloSolo, setYoloSolo] = useState<{ id: string; name: string }[]>([]); // standalone agents with YOLO mode on
  const [standalone, setStandalone] = useState<StandaloneAgent[]>([]);
  const [addingStandalone, setAddingStandalone] = useState(false);

  const refresh = useCallback(() => Promise.all([api.getState(), api.standaloneList()]).then(([s, sa]) => { setState(s); setStandalone(sa); }, (e: Error) => setError(e.message)), []);
  const refreshYolo = useCallback(() => Promise.all([api.yoloList(), api.standaloneYoloList()]).then(([p, s]) => { setYoloProjects(p); setYoloSolo(s); }, (e: Error) => setError(e.message)), []);
  const show = useCallback((projectId: string, agentId: string) => { setFocus((f) => ({ agentId, n: (f?.n ?? 0) + 1 })); setPage(projectId); }, []);
  useEffect(() => {
    void Promise.all([api.getState(), api.standaloneList()]).then(([s, sa]) => { setState(s); setStandalone(sa); }, (e: Error) => setError(e.message));
    void refreshYolo();
    void api.getSettings().then((v) => applyTheme(v.settings.theme), () => undefined);
    return onEvent((e) => {
      if (e.type === 'yolo:changed') void refreshYolo();
      if (e.type === 'changed') void refresh();
      if (e.type === 'open-agent') show(e.projectId, e.agentId);
    });
  }, [refresh, refreshYolo, show]);

  if (!state) return <main className="blank">{error ?? ''}</main>;
  const waiting = state.approvals.length + state.overdue.length;
  const project = state.projects.find((p) => p.id === page);
  const solo = standalone.find((a) => `solo:${a.id}` === page);
  const yolo: YoloEntry[] = [
    ...yoloProjects.map((id) => ({ kind: 'project' as const, id, name: state.projects.find((p) => p.id === id)?.name ?? 'a project' })),
    ...yoloSolo.map((a) => ({ kind: 'standalone' as const, id: a.id, name: a.name })),
  ];
  const yoloOn = (kind: YoloEntry['kind'], id: string) => yolo.some((y) => y.kind === kind && y.id === id);

  return (
    <ErrorContext value={setError}>
      <div className="frame">
      <YoloBar entries={yolo} />
      <div className="shell">
        <nav className="side">
          <div className="brand">friendship</div>
          <button className="nav" aria-current={page === 'home'} onClick={() => setPage('home')}>
            <span className="lab"><Icon name="home" />Dashboard</span>
            {waiting > 0 && <span className="badge">{waiting}</span>}
          </button>
          <button className="nav" aria-current={!project && !solo && !['home', 'usage', 'settings'].includes(page)} onClick={() => setPage('library')}><span className="lab"><Icon name="library" />Agent library</span></button>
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
          <div className="side-head with-add">
            <span>Standalone agents</span>
            <button aria-label="Add standalone agent" title="Add standalone agent" onClick={() => setAddingStandalone(true)}>+</button>
          </div>
          {standalone.map((a) => {
            const here = state.approvals.filter((r) => r.instanceId === a.id).length + state.overdue.filter((o) => o.instanceId === a.id).length;
            return (
              <button key={a.id} className="nav" title={a.status === 'running' ? 'Working' : a.status === 'waiting-for-approval' ? 'Waiting for you' : 'Nothing running'} aria-current={page === `solo:${a.id}`} onClick={() => setPage(`solo:${a.id}`)}>
                <span className="dot" data-state={a.status === 'running' ? 'working' : a.status === 'waiting-for-approval' ? 'waiting' : 'idle'} aria-hidden />
                <span className="clip project">{a.name}</span>
                {here > 0 && <span className="badge" title="Waiting for you">{here}</span>}
              </button>
            );
          })}
        </nav>
        {project
          ? <Dashboard key={`${project.id}:${focus?.n}`} project={project} yolo={yoloOn('project', project.id)} state={state} focus={focus?.agentId} openLibrary={() => setPage('library')} />
          : solo ? <StandaloneView key={solo.id} agent={solo} state={state} yolo={yoloOn('standalone', solo.id)} onDeleted={() => setPage('library')} />
          : page === 'home'
          ? <Home state={state} standalone={standalone} yoloCount={yolo.length} openProject={(id) => { setFocus(undefined); setPage(id); }} openAgent={show} openStandalone={(id) => setPage(`solo:${id}`)} openUsage={() => setPage('usage')} openSettings={() => setPage('settings')} />
          : page === 'usage' ? <Usage state={state} standalone={standalone} />
          : page === 'settings' ? <Settings />
          : <Library state={state} />}
      </div>
      </div>
      {creating && (
        <NewProject teams={state.teams} onClose={() => setCreating(false)}
          onCreated={async (p) => { await refresh(); setPage(p.id); setCreating(false); }} />
      )}
      {addingStandalone && (
        <AddStandalone state={state} openLibrary={() => { setAddingStandalone(false); setPage('library'); }} onClose={() => setAddingStandalone(false)}
          onAdded={async (a) => { await refresh(); setPage(`solo:${a.id}`); setAddingStandalone(false); }} />
      )}
      {error && <div className="toast" role="alert"><span>{error}</span><button onClick={() => setError(null)}>Dismiss</button></div>}
    </ErrorContext>
  );
}
