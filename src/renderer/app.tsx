import { Fragment, useCallback, useEffect, useState } from 'react';
import type { AppState } from '../shared/api';
import type { StandaloneAgent } from '../shared/types';
import { statusCounts } from '../shared/groups';
import { labeller } from '../shared/agent-label';
import { api, onEvent } from './client';
import { Dashboard } from './components/dashboard';
import { Home } from './components/home';
import { Icon } from './components/icons';
import { Library } from './components/library';
import { NewProject } from './components/new-project';
import { Settings } from './components/settings';
import { PROJECT_DELETED_EVENT } from './components/project-delete';
import { AddStandalone, StandaloneView } from './components/standalone';
import { Usage } from './components/usage';
import type { YoloEntry } from './components/yolo';
import { ErrorContext } from './hooks';
import { projectRailStatus, replyWait, shownStatus, soloRailStatus } from './labels';
import { applyTheme } from './theme';

/** The first letter shown in the rail for a project or standalone agent. */
const initial = (name: string) => (Array.from(name.trim())[0] ?? '?').toUpperCase();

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
  const [collapsed, setCollapsed] = useState(false); // the side panel is a narrow rail; saved in the settings

  const refresh = useCallback(() => Promise.all([api.getState(), api.standaloneList()]).then(([s, sa]) => { setState(s); setStandalone(sa); }, (e: Error) => setError(e.message)), []);
  const refreshYolo = useCallback(() => Promise.all([api.yoloList(), api.standaloneYoloList()]).then(([p, s]) => { setYoloProjects(p); setYoloSolo(s); }, (e: Error) => setError(e.message)), []);
  const show = useCallback((projectId: string, agentId: string) => { setFocus((f) => ({ agentId, n: (f?.n ?? 0) + 1 })); setPage(projectId); }, []);
  useEffect(() => {
    void Promise.all([api.getState(), api.standaloneList()]).then(([s, sa]) => { setState(s); setStandalone(sa); }, (e: Error) => setError(e.message));
    void refreshYolo();
    void api.getSettings().then((v) => { applyTheme(v.settings.theme); setCollapsed(v.settings.navCollapsed); }, () => undefined);
    return onEvent((e) => {
      if (e.type === 'yolo:changed') void refreshYolo();
      if (e.type === 'changed') void refresh();
      if (e.type === 'open-agent') show(e.projectId, e.agentId);
    });
  }, [refresh, refreshYolo, show]);

  // A deleted project: back to the Dashboard, and reload so the sidebar, Tasks card and approvals no longer show it.
  useEffect(() => {
    const gone = () => { setFocus(undefined); setPage('home'); void refresh(); void refreshYolo(); };
    window.addEventListener(PROJECT_DELETED_EVENT, gone);
    return () => window.removeEventListener(PROJECT_DELETED_EVENT, gone);
  }, [refresh, refreshYolo]);

  const toggleRail = () => {
    const next = !collapsed;
    setCollapsed(next);
    // Read the settings again first, so nothing saved meanwhile is overwritten.
    void api.getSettings().then((v) => api.saveSettings({ ...v.settings, navCollapsed: next })).catch((e: Error) => setError(e.message));
  };
  // In the rail the text is hidden, so the name and state go on the button itself.
  const rail = (label: string, status?: string) => (collapsed
    ? { 'aria-label': label, title: status ? `${label}: ${status}` : label }
    : status ? { title: status } : {});

  if (!state) return <main className="blank">{error ?? ''}</main>;
  const waiting = state.approvals.length + state.overdue.length;
  const project = state.projects.find((p) => p.id === page);
  const solo = standalone.find((a) => `solo:${a.id}` === page);
  const yolo: YoloEntry[] = [
    ...yoloProjects.map((id) => ({ kind: 'project' as const, id, name: state.projects.find((p) => p.id === id)?.name ?? 'a project' })),
    ...yoloSolo.map((a) => ({ kind: 'standalone' as const, id: a.id, name: standalone.find((s) => s.id === a.id)?.name ?? a.name })),
  ];
  const yoloOn = (kind: YoloEntry['kind'], id: string) => yolo.some((y) => y.kind === kind && y.id === id);

  return (
    <ErrorContext value={setError}>
      <div className="frame">
      <div className="shell">
        <nav className="side" data-rail={collapsed} aria-label="Main">
          <button className="nav" {...rail('Dashboard')} aria-current={page === 'home'} onClick={() => setPage('home')}>
            <span className="lab"><Icon name="home" /><span className="txt">Dashboard</span></span>
            {waiting > 0 && <span className="badge" title="Waiting for you">{waiting}</span>}
          </button>
          <button className="nav" {...rail('Agent library')} aria-current={!project && !solo && !['home', 'usage', 'settings'].includes(page)} onClick={() => setPage('library')}><span className="lab"><Icon name="library" /><span className="txt">Agent library</span></span></button>
          <button className="nav" {...rail('Usage')} aria-current={page === 'usage'} onClick={() => setPage('usage')}><span className="lab"><Icon name="usage" /><span className="txt">Usage</span></span></button>
          <button className="nav" {...rail('Settings')} aria-current={page === 'settings'} onClick={() => setPage('settings')}><span className="lab"><Icon name="settings" /><span className="txt">Settings</span></span></button>
          <div className="side-head">Projects</div>
          {state.projects.map((p) => {
            const here = state.approvals.filter((a) => a.projectId === p.id).length +
              state.overdue.filter((o) => [...state.agents, ...state.clones].some((a) => a.id === o.instanceId && a.projectId === p.id)).length;
            const agents = state.agents.filter((a) => a.projectId === p.id);
            // Every member of every group counts (a group of 4 with 2 working is 2 working agents).
            const working = agents.reduce((n, a) => n + statusCounts(a.clones ?? [a]).working, 0);
            const waiting = agents.some((a) => statusCounts(a.clones ?? [a]).waiting > 0);
            const members = [...agents, ...state.clones.filter((c) => c.projectId === p.id)];
            // The dot only: a reply wait is yellow, and green needs someone really working.
            const dot = members.some((a) => a.status === 'running' && !replyWait(a)) ? 'working' : waiting || members.some(replyWait) ? 'waiting' : 'idle';
            // One waiting agent: say what for ("Engineer: Waiting for your approval: run commands"); several: "N agents waiting".
            const label = labeller(state);
            const railWords = projectRailStatus(members.map((a) => ({ ...a, name: label(a.id, a.name) })), working, waiting);
            const isYolo = yoloOn('project', p.id);
            return (
              <Fragment key={p.id}>
                <button className="nav" {...rail(isYolo ? `${p.name}, YOLO mode on` : p.name, railWords)} data-yolo={isYolo} aria-current={p.id === page} onClick={() => { setFocus(undefined); setPage(p.id); }}>
                  <span className="letter" data-letter={initial(p.name)} aria-hidden />
                  <span className="dot" data-state={dot} aria-hidden />
                  <span className="clip project">{p.name}</span>
                  {isYolo && <span className="sr-only">, YOLO mode on</span>}
                  {here > 0 && <span className="badge" title="Waiting for you">{here}</span>}
                </button>
              </Fragment>
            );
          })}
          <button className="nav quiet" {...rail('New project')} onClick={() => setCreating(true)}><span className="lab"><Icon name="plus" /><span className="txt">New project</span></span></button>
          <div className="side-head">Standalone agents</div>
          {standalone.map((a) => {
            const here = state.approvals.filter((r) => r.instanceId === a.id).length + state.overdue.filter((o) => o.instanceId === a.id).length;
            const isYolo = yoloOn('standalone', a.id);
            return (
              <button key={a.id} className="nav" {...rail(isYolo ? `${a.name}, YOLO mode on` : a.name, soloRailStatus(a))} data-yolo={isYolo} aria-current={page === `solo:${a.id}`} onClick={() => setPage(`solo:${a.id}`)}>
                <span className="letter" data-letter={initial(a.name)} aria-hidden />
                <span className="dot" data-state={shownStatus(a) === 'running' ? 'working' : shownStatus(a) === 'waiting-for-approval' ? 'waiting' : 'idle'} aria-hidden />
                <span className="clip project">{a.name}</span>
                {isYolo && <span className="sr-only">, YOLO mode on</span>}
                {here > 0 && <span className="badge" title="Waiting for you">{here}</span>}
              </button>
            );
          })}
          <button className="nav quiet" {...rail('New standalone agent')} onClick={() => setAddingStandalone(true)}><span className="lab"><Icon name="plus" /><span className="txt">New standalone agent</span></span></button>
          <button className="nav quiet rail-toggle" aria-label={collapsed ? 'Expand side panel' : 'Collapse side panel'} aria-expanded={!collapsed} title={collapsed ? 'Expand side panel' : 'Collapse side panel'} onClick={toggleRail}>
            <span className="lab"><Icon name="panel" /><span className="txt">Collapse</span></span>
          </button>
        </nav>
        {project
          ? <Dashboard key={`${project.id}:${focus?.n}`} project={project} yolo={yoloOn('project', project.id)} state={state} focus={focus?.agentId} openLibrary={() => setPage('library')} />
          : solo ? <StandaloneView key={solo.id} agent={solo} state={state} yolo={yoloOn('standalone', solo.id)} onDeleted={() => setPage('library')} />
          : page === 'home'
          ? <Home state={state} standalone={standalone} yolo={yolo} openProject={(id) => { setFocus(undefined); setPage(id); }} openAgent={show} openStandalone={(id) => setPage(`solo:${id}`)} openUsage={() => setPage('usage')} openSettings={() => setPage('settings')} />
          : page === 'usage' ? <Usage state={state} standalone={standalone} />
          : page === 'settings' ? <Settings />
          : <Library state={state} />}
      </div>
      </div>
      {creating && (
        <NewProject teams={state.teams} onClose={() => setCreating(false)}
          onCreated={async (p) => { await refresh(); setFocus(undefined); setPage(p.id); setCreating(false); }} />
      )}
      {addingStandalone && (
        <AddStandalone state={state} openLibrary={() => { setAddingStandalone(false); setPage('library'); }} onClose={() => setAddingStandalone(false)}
          onAdded={async (a) => { await refresh(); setPage(`solo:${a.id}`); setAddingStandalone(false); }} />
      )}
      {error && <div className="toast" role="alert"><span>{error}</span><button onClick={() => setError(null)}>Dismiss</button></div>}
    </ErrorContext>
  );
}
