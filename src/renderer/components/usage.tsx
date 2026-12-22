import { useState } from 'react';
import type { AppState } from '../../shared/api';
import { labeller } from '../../shared/agent-label';
import type { Project, StandaloneAgent, UsageRow } from '../../shared/types';
import { api } from '../client';
import { NumberInput, useAction, useLive } from '../hooks';
import { count, money } from '../labels';

interface Total { key: string; label: string; input: number; cached: number; output: number; cost: number }

function totals(rows: UsageRow[], by: (r: UsageRow) => [key: string, label: string]): Total[] {
  const out = new Map<string, Total>();
  for (const r of rows) {
    const [key, label] = by(r);
    const t = out.get(key) ?? { key, label, input: 0, cached: 0, output: 0, cost: 0 };
    out.set(key, { ...t, input: t.input + r.inputTokens, cached: t.cached + r.cachedTokens, output: t.output + r.outputTokens, cost: t.cost + r.costUsd });
  }
  return [...out.values()];
}

const SOLO = 'standalone';

export function Usage({ state, standalone }: { state: AppState; standalone: StandaloneAgent[] }) {
  const all = useLive('usage', () => api.usage());
  const [projectId, setProjectId] = useState('');
  if (!all) return <main className="page" />;
  const label = labeller(state);
  const isSolo =(r: UsageRow) => r.standalone === true;
  const rows = projectId === SOLO ? all.filter(isSolo) : projectId ? all.filter((r) => r.projectId === projectId && !isSolo(r)) : all;
  const project = (id: string) => state.projects.find((p) => p.id === id)?.name ?? 'Unknown';
  const place = (r: UsageRow): [string, string] => isSolo(r) ? [SOLO, 'Standalone agents'] : [r.projectId, project(r.projectId)];
  const costly = (a: Total, b: Total) => b.cost - a.cost || b.output - a.output;
  return (
    <main className="page">
      <div className="row">
        <h1>Usage</h1>
        <select className="inline" aria-label="Project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
          <option value="">All projects</option>
          {state.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          {standalone.length > 0 && <option value={SOLO}>Standalone agents</option>}
        </select>
      </div>
      <p className="hint">On a Claude subscription, costs are estimates of what the API would charge.</p>
      {rows.length === 0 ? <p className="hint">Nothing used yet.</p> : <>
        <Table title="By project" rows={totals(rows, place).sort(costly)} />
        <Table title="By agent" rows={totals(rows, (r) => [r.agentId, projectId ? label(r.agentId, r.agent) : `${label(r.agentId, r.agent)} (${place(r)[1]})`]).sort(costly)} />
        <Table title="By model" rows={totals(rows, (r) => [r.model, r.model]).sort(costly)} />
        <Table title="By day" rows={totals(rows, (r) => [r.day, r.day])} />
      </>}
      <h3>Project budgets</h3>
      <p className="hint">At its budget, a project's agents pause and ask you. Limits for single tasks are in the agent library and Settings.</p>
      {state.projects.length === 0 && <p className="hint">No projects yet.</p>}
      {state.projects.map((p) => <Budget key={`${p.id}:${p.budgetUsd}`} project={p} spent={all.filter((r) => r.projectId === p.id && !isSolo(r)).reduce((n, r) => n + r.costUsd, 0)} />)}
    </main>
  );
}

function Table({ title, rows }: { title: string; rows: Total[] }) {
  return <>
    <h3>{title}</h3>
    <table className="numbers">
      <thead><tr><th>{title.replace('By ', '').replace(/^./, (c) => c.toUpperCase())}</th><th>In</th><th>Cached</th><th>Out</th><th>Cost</th></tr></thead>
      <tbody>{rows.map((t) => <tr key={t.key}><td>{t.label}</td><td>{count(t.input)}</td><td>{count(t.cached)}</td><td>{count(t.output)}</td><td>{money(t.cost)}</td></tr>)}</tbody>
    </table>
  </>;
}

function Budget({ project, spent }: { project: Project; spent: number }) {
  const [usd, setUsd] = useState(project.budgetUsd);
  const { busy, act } = useAction();
  return (
    <form className="budget" onSubmit={(e) => { e.preventDefault(); void act(() => api.setProjectBudget(project.id, usd)); }}>
      <span className="clip">{project.name}</span>
      <small>{money(spent)} used of</small>
      <NumberInput aria-label={`Budget for ${project.name}, in dollars`} placeholder="No limit" value={usd} onChange={setUsd} />
      <button disabled={busy || usd === project.budgetUsd}>Save</button>
    </form>
  );
}
