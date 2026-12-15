import { useState } from 'react';
import type { Project, Todo } from '../../shared/types';
import { api } from '../client';
import { Dialog, useLive } from '../hooks';
import { Icon } from './icons';
import { SubcategoryInput } from './todos';

/** Each column shows this many tasks until "Show more" is used (per column, not saved). Same as the project's Tasks page. */
const LIMIT = 10;
/** The project last picked in "Add task", kept while the app is open. */
let lastProjectId = '';

interface Row { todo: Todo; projectName: string }

/**
 * Dashboard card: the Open and In progress tasks of every project. Projects in project order, each project's tasks in its own
 * priority order. Window only; adding goes through the same call as the project's Tasks page.
 */
export function HomeTasks({ projects, openTasks }: { projects: Project[]; openTasks: (projectId: string) => void }) {
  const rows = useLive('dashboard-tasks', () => api.dashboardTasks());
  const [adding, setAdding] = useState(false);
  return (
    <section className="home-card home-tasks" aria-labelledby="home-tasks">
      <div className="row">
        <h2 id="home-tasks">Tasks</h2>
        <button className="link" disabled={projects.length === 0} onClick={() => setAdding(true)}>Add task</button>
      </div>
      {projects.length === 0 ? <p className="hint">You have no projects yet. Create a project to add tasks.</p>
        : !rows ? <p className="hint">Loading…</p>
        : (
          <div className="home-task-cols">
            <Column name="Open" status="open" rows={rows} openTasks={openTasks} />
            <Column name="In progress" status="in_progress" rows={rows} openTasks={openTasks} />
          </div>
        )}
      {adding && <AddTask projects={projects} onClose={() => setAdding(false)} />}
    </section>
  );
}

function Column({ name, status, rows, openTasks }: { name: string; status: string; rows: Row[]; openTasks: (projectId: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  const items = rows.filter((r) => r.todo.status === status);
  const shown = expanded ? items : items.slice(0, LIMIT);
  const hidden = items.length - LIMIT;
  return (
    <div className="home-task-col" role="group" aria-label={`${name} tasks`}>
      <h3>{name} <span className="hint" aria-label={`${items.length} tasks`}>{items.length}</span></h3>
      {items.length === 0 ? <p className="hint">No tasks.</p> : (
        <ul className="home-list" aria-label={`${name} tasks`}>
          {shown.map((r) => (
            <li key={r.todo.id}>
              <button className="home-row home-task" title={`Open the Tasks page of ${r.projectName}`} onClick={() => openTasks(r.todo.projectId)}>
                <span className="clip">{r.todo.title}</span>
                <small className="clip">{r.todo.subcategory ? `${r.projectName} · ${r.todo.subcategory}` : r.projectName}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 && <>
        {!expanded && <small className="home-task-showing" data-testid="home-tasks-showing">Showing {LIMIT} of {items.length}</small>}
        <button type="button" className="todo-more" aria-expanded={expanded} aria-label={expanded ? `Show fewer tasks in ${name}` : `Show ${hidden} more tasks in ${name}`} onClick={() => setExpanded(!expanded)}>
          <Icon name={expanded ? 'chevronUp' : 'chevronDown'} /><span>{expanded ? 'Show fewer tasks' : `Show ${hidden} more task${hidden === 1 ? '' : 's'}`}</span>
        </button>
      </>}
    </div>
  );
}

function AddTask({ projects, onClose }: { projects: Project[]; onClose: () => void }) {
  const [projectId, setProjectId] = useState(projects.some((p) => p.id === lastProjectId) ? lastProjectId : projects[0]!.id);
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [subcategory, setSubcategory] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await api.todoAdd({ projectId, title: title.trim(), details, subcategory: subcategory.trim() });
      lastProjectId = projectId;
      onClose();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog title="Add task" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label className="field"><span>Project</span>
          <select value={projectId} onChange={(e) => { setProjectId(e.target.value); setError(''); }}>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="field"><span>Title</span><input required maxLength={200} placeholder="What needs doing?" value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label className="field"><span>Details</span><textarea rows={4} maxLength={5000} placeholder="Optional, Markdown" value={details} onChange={(e) => setDetails(e.target.value)} /></label>
        <label className="field"><span>Subcategory</span><SubcategoryInput projectId={projectId} placeholder="Optional" value={subcategory} onChange={setSubcategory} /></label>
        <p className="hint">The task starts in Open, at the bottom.</p>
        {error && <p className="warn" role="alert">{error}</p>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !title.trim()}>Add task</button></div>
      </form>
    </Dialog>
  );
}
