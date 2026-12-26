import { useEffect, useState } from 'react';
import type { AppState } from '../../shared/api';
import type { StandaloneAgent } from '../../shared/types';
import { api } from '../client';
import { useLive } from '../hooks';
import { money } from '../labels';
import { localDay, overview, type AgentUp } from '../overview';
import { AgentDecisions } from './agent-decisions';
import { ApprovalList } from './approval';
import { HomeTasks } from './home-tasks';
import { YoloList, type YoloEntry } from './yolo';

interface HomeProps {
  state: AppState;
  standalone: StandaloneAgent[];
  yolo: YoloEntry[];
  openProject: (projectId: string) => void;
  openAgent: (projectId: string, agentId: string) => void;
  openStandalone: (agentId: string) => void;
  openUsage: () => void;
  openSettings: () => void;
}

/** Read-only status of the local model server. Starting, stopping and models are managed in Settings. */
function LocalModelsCard({ openSettings }: { openSettings: () => void }) {
  const status = useLive('local-server', () => api.localServerStatus());
  const running = status?.state === 'running';
  const count = useLive(`local-models:${running}`, async () => {
    if (!running) return null;
    try { return (await api.ollamaModelList()).length; } catch { return null; }
  });
  const text = !status ? 'Checking…'
    : status.state === 'not-installed' ? 'Not installed'
    : status.state === 'installed' ? 'Installed, not running'
    : `Running${status.startedByApp ? ', started by this app' : ', started outside this app'}${count === null ? '' : `, ${count === 1 ? '1 model' : `${count} models`}`}`;
  return (
    <section className="home-card" aria-labelledby="home-local">
      <div className="row"><h2 id="home-local">Local models</h2><button className="link" onClick={openSettings}>Open in Settings</button></div>
      <p className="hint" role="status" aria-label="Local model server">{text}</p>
    </section>
  );
}

/** Spending per team, for projects that have more than one team and have spent something. */
function TeamSpendLines({ projectIds, names }: { projectIds: string[]; names: Map<string, string> }) {
  const lines = useLive(`team-spend:${projectIds.join(',')}`, async () => {
    const out: { key: string; label: string; cost: number }[] = [];
    for (const id of projectIds) {
      const teams = await api.listOrgTeams(id);
      if (teams.length < 2) continue;
      const spend = await api.projectUsageByTeam(id);
      for (const s of spend) {
        const team = teams.find((t) => t.id === s.teamId);
        if (s.spentUsd > 0) out.push({ key: `${id}:${s.teamId}`, label: `${names.get(id) ?? 'Project'} / ${team?.name ?? 'Floating agents'}`, cost: s.spentUsd });
      }
    }
    return out;
  });
  if (!lines || lines.length === 0) return null;
  return (
    <ul className="home-list" aria-label="Spend by team">
      {lines.map((l) => <li key={l.key} className="home-line"><span className="clip">{l.label}</span><span>{money(l.cost)}</span></li>)}
    </ul>
  );
}

/** The home page: what waits for you, what is running, and what has been spent. */
export function Home({ state, standalone, yolo, openProject, openAgent, openStandalone, openUsage, openSettings }: HomeProps) {
  const usage = useLive('usage', () => api.usage());
  const [day, setDay] = useState(() => localDay(new Date()));
  useEffect(() => { // "Today" rolls over at midnight
    const t = setInterval(() => setDay(localDay(new Date())), 60_000);
    return () => clearInterval(t);
  }, []);
  const ov = overview(state, standalone, usage ?? [], day);
  const waiting = state.approvals.length + state.overdue.length;
  const goAgent = (a: AgentUp) => (a.standalone ? openStandalone(a.id) : openAgent(a.projectId, a.id));
  return (
    <main className="page home">
      <h1>Dashboard</h1>

      {/* Two columns when there is room, else one, read in this order: everything in the first, then the second. */}
      <div className="home-cols">
      <div className="home-col">
      <section className="home-card" data-waiting={waiting > 0} aria-labelledby="home-approvals">
        <div className="row"><h2 id="home-approvals">Approvals</h2>{waiting > 0 && <span className="badge" title="Waiting for you">{waiting}</span>}</div>
        {waiting === 0
          ? <p className="hint">Nothing waiting for you</p>
          : <ApprovalList state={state} standalone={standalone}
              open={(a) => openAgent(a.projectId, a.id)} openStandalone={(a) => openStandalone(a.id)} />}
        <AgentDecisions state={state} standalone={standalone} />
      </section>

      <section className="home-card" aria-labelledby="home-running">
        <h2 id="home-running">Running</h2>
        <YoloList entries={yolo} />
        <h3>Running projects</h3>
        {ov.runningProjects.length === 0 ? <p className="hint">No project has an agent working right now.</p> : (
          <ul className="home-list" aria-label="Running projects">
            {ov.runningProjects.map((p) => (
              <li key={p.id}>
                <button className="home-row" onClick={() => openProject(p.id)}>
                  <span className="dot" data-state={p.dot} aria-hidden />
                  <span className="clip">{p.name}</span>
                  <small>{[p.working && `${p.working} working`, p.waiting && `${p.waiting} waiting for you`].filter(Boolean).join(', ')}</small>
                </button>
              </li>
            ))}
          </ul>
        )}
        <h3>Agents up</h3>
        {ov.agentsUp.length === 0 ? <p className="hint">No agents are up. Idle agents are not listed.</p> : (
          <ul className="home-list" aria-label="Agents up">
            {ov.agentsUp.map((a) => (
              <li key={a.id}>
                <button className="home-row" onClick={() => goAgent(a)}>
                  <span className="dot" data-state={a.dot} aria-hidden />
                  <span className="clip">{a.name}</span>
                  <small className="clip">{a.place}</small>
                  <span className="status-text clip" data-state={a.state} title={a.title}>{a.words ?? (a.state === 'working' ? 'Working' : 'Needs you')}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="home-card" aria-labelledby="home-usage">
        <div className="row"><h2 id="home-usage">Usage</h2><button className="link" onClick={openUsage}>View all</button></div>
        {!usage ? <p className="hint">Loading…</p> : <>
          <div className="home-totals">
            <div><small>Today</small><b aria-label="Spent today">{money(ov.usage.today)}</b></div>
            <div><small>All time</small><b aria-label="Spent all time">{money(ov.usage.allTime)}</b></div>
          </div>
          {ov.usage.lines.length === 0 ? <p className="hint">Nothing used yet.</p> : (
            <ul className="home-list" aria-label="Spend by project">
              {ov.usage.lines.map((l) => <li key={l.key} className="home-line"><span className="clip">{l.label}</span><span>{money(l.cost)}</span></li>)}
              {ov.usage.moreLines > 0 && <li className="hint">and {ov.usage.moreLines} more</li>}
            </ul>
          )}
          <TeamSpendLines projectIds={state.projects.map((p) => p.id)} names={new Map(state.projects.map((p) => [p.id, p.name]))} />
          <div role="status">
            {ov.usage.warnings.map((w) => (
              <p key={w.projectId} className="home-warn">
                {w.over ? `${w.name} has reached its budget` : `${w.name} is close to its budget`}: {money(w.spent)} of {money(w.budget)}.
              </p>
            ))}
          </div>
        </>}
      </section>
      </div>

      <div className="home-col">
      {/* 'todo' is the project page's Tasks view; the focus value of a project page can be a view name. */}
      <HomeTasks projects={state.projects} openTasks={(projectId) => openAgent(projectId, 'todo')} />

      <LocalModelsCard openSettings={openSettings} />
      </div>
      </div>
    </main>
  );
}
