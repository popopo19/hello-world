import { useState } from 'react';
import type { AppState } from '../../shared/api';
import type { Team } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';

export function TeamForm({ team, state, onSaved, onDeleted }: { team?: Team; state: AppState; onSaved: (id: string) => void; onDeleted: () => void }) {
  const [name, setName] = useState(team?.name ?? '');
  // Rows have ids, so removing one does not confuse it with another.
  const [rows, setRows] = useState(() => (team?.members ?? []).map((m, id) => ({ id, ...m })));
  const [nextId, setNextId] = useState(1000);
  const [deleting, setDeleting] = useState(false);
  const { busy, act } = useAction();
  const { templates } = state;
  const members = rows.map(({ templateId, name: n }) => ({ templateId, name: n }));
  const dirty = !team || name !== team.name || JSON.stringify(members) !== JSON.stringify(team.members);
  const freeName = (base: string, taken: string[]) => {
    const used = new Set(taken.map((t) => t.toLowerCase()));
    if (!used.has(base.toLowerCase())) return base;
    for (let n = 2; ; n++) if (!used.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
  };
  const add = () => {
    const t = templates[0]!;
    setRows([...rows, { id: nextId, templateId: t.id, name: freeName(t.name, rows.map((r) => r.name)) }]);
    setNextId(nextId + 1);
  };
  const copy = (projectId: string) => {
    const agents = state.agents.filter((a) => a.projectId === projectId);
    setRows(agents.map((a, i) => ({ id: nextId + i, templateId: a.templateId, name: a.name })));
    setNextId(nextId + agents.length);
    if (!name) setName(state.projects.find((p) => p.id === projectId)?.name ?? '');
  };
  const projects = state.projects.filter((p) => state.agents.some((a) => a.projectId === p.id));
  return <>
    <form className="pane form" onSubmit={(e) => { e.preventDefault(); void act(async () => onSaved((await api.saveTeam(team?.id ?? null, name, members)).id)); }}>
      <header className="row"><h2>{team ? team.name : 'New team'}</h2></header>
      <div className="team">
        <p className="hint">A set of agents you can add to a project all at once. Each gets its permissions from the library.</p>
        <label className="field"><span>Team title</span><input required value={name} onChange={(e) => setName(e.target.value)} /></label>
        {projects.length > 0 && (
          <label className="field"><span>Copy the agents from a project</span>
            <select value="" onChange={(e) => copy(e.target.value)}>
              <option value="">Choose a project</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        )}
        <h3>Agents</h3>
        {rows.length === 0 && <p className="hint">None yet.</p>}
        {rows.map((r) => {
          const change = (patch: { templateId?: string; name?: string }) => setRows((all) => all.map((x) => (x.id === r.id ? { ...x, ...patch } : x)));
          return (
            <div key={r.id} className="member">
              <select aria-label="Agent" value={r.templateId} onChange={(e) => {
                const t = templates.find((x) => x.id === e.target.value)!;
                change({ templateId: t.id, name: freeName(t.name, rows.filter((x) => x.id !== r.id).map((x) => x.name)) });
              }}>{templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
              <input aria-label="Its title in the project" required value={r.name} onChange={(e) => change({ name: e.target.value })} />
              <button type="button" className="danger" onClick={() => setRows((all) => all.filter((x) => x.id !== r.id))}>Remove</button>
            </div>
          );
        })}
        <button type="button" disabled={!templates.length} onClick={add}>Add an agent</button>
      </div>
      <div style={{ flex: 1 }} />
      <footer className="row">
        <small>{team ? 'Projects that already have these agents are not changed.' : ''}</small>
        <span className="links">
          {team && <button type="button" className="danger" onClick={() => setDeleting(true)}>Delete team…</button>}
          <button className="primary" disabled={busy || !dirty || !name.trim() || !rows.length}>{team ? 'Save team' : 'Create team'}</button>
        </span>
      </footer>
    </form>
    {deleting && team && (
      <Dialog title={`Delete ${team.name}?`} onClose={() => setDeleting(false)}>
        <p>The agents themselves stay in your library and projects.</p>
        <div className="actions">
          <button onClick={() => setDeleting(false)}>Cancel</button>
          <button className="danger" disabled={busy} onClick={() => act(async () => { await api.deleteTeam(team.id); onDeleted(); })}>Delete team</button>
        </div>
      </Dialog>
    )}
  </>;
}
