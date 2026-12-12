import { useState, type DragEvent } from 'react';
import type { Project, Todo, TodoStatus } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction, useLive } from '../hooks';
import { when } from '../labels';
import { Markdown } from './markdown';
import { ReorderRow, ReorderStatus, useReorder } from './reorder';
// Columns: Open and In progress are in priority order (drag, Alt+Up/Down); Completed is newest first.

type Row = Todo & { name: string }; // the reorder helper wants a name

export function Todos({ project }: { project: Project }) {
  const [tick, setTick] = useState(0);
  const list = useLive(`${project.id}:todos:${tick}`, () => api.todoList(project.id));
  const { busy, act } = useAction();
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [editing, setEditing] = useState<Todo | null>(null);
  const [deleting, setDeleting] = useState<Todo | null>(null);
  const rows = (s: TodoStatus): Row[] => (list ?? []).filter((t) => t.status === s).map((t) => ({ ...t, name: t.title }));
  const open = rows('open'), doing = rows('in_progress');
  const done = (list ?? []).filter((t) => t.status === 'done');
  const reload = () => setTick((n) => n + 1);
  const run = (fn: () => Promise<unknown>) => act(async () => { try { await fn(); } finally { reload(); } });
  const move = (id: string, status: TodoStatus) => run(() => api.todoMove({ id, status }));
  // Dropping a dragged to-do on another column moves it to the bottom of that column.
  const colDrop = (status: TodoStatus) => ({
    onDragOver: (e: DragEvent<HTMLElement>) => { if (e.dataTransfer.types.includes('text/plain')) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } },
    onDrop: (e: DragEvent<HTMLElement>) => {
      const id = e.dataTransfer.getData('text/plain');
      const t = (list ?? []).find((x) => x.id === id);
      if (!t || t.status === status) return;
      e.preventDefault();
      void move(id, status);
    },
  });
  const actions = { busy, move, run, onEdit: setEditing, onDelete: setDeleting };

  return (
    <section className="pane">
      <div className="scroll todos">
        <h2>To-do</h2>
        <p className="hint">Things to do in this project, highest priority first. Move them between Open, In progress and Completed by dragging or with the Move menu. Agents with the “Read to-dos” permission can read this list, and with “Edit to-dos” they can change it (never delete).</p>
        <form className="todo-add" onSubmit={(e) => {
          e.preventDefault();
          void run(async () => { await api.todoAdd({ projectId: project.id, title: title.trim(), details }); setTitle(''); setDetails(''); });
        }}>
          <input aria-label="To-do title" placeholder="What needs doing?" required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
          <textarea aria-label="To-do details" placeholder="Details (optional, Markdown)" rows={2} maxLength={5000} value={details} onChange={(e) => setDetails(e.target.value)} />
          <div className="actions"><button className="primary" disabled={busy || !title.trim()}>Add to-do</button></div>
        </form>
        <div className="todo-cols">
          <TodoColumn projectId={project.id} status="open" heading="Open" label="Open to-dos" items={open} loaded={!!list} empty="Nothing to do. Add something above." emptyId="todo-empty-open" rowId="todo-row" drop={colDrop('open')} {...actions} reload={reload} />
          <TodoColumn projectId={project.id} status="in_progress" heading="In progress" label="In progress to-dos" items={doing} loaded={!!list} empty="Nothing in progress." emptyId="todo-empty-doing" rowId="todo-doing-row" drop={colDrop('in_progress')} {...actions} reload={reload} />
          <div className="todo-col" aria-label="Completed to-dos" role="region" {...colDrop('done')}>
            <h3>Completed <small>{done.length}</small></h3>
            {list && done.length === 0 && <p className="hint" data-testid="todo-empty-done">Nothing completed yet.</p>}
            {done.map((t) => (
              <div key={t.id} className="todo done" data-testid="todo-done-row">
                <b className="todo-title">{t.title}</b>
                {t.details && <div className="todo-details"><Markdown text={t.details} /></div>}
                <small>{t.completedAt ? `Completed ${when(t.completedAt)}` : 'Completed'}</small>
                {t.lastChangedByAgent && <small>Last changed by {t.lastChangedByAgent}</small>}
                <div className="todo-actions">
                  <button disabled={busy} aria-label={`Reopen ${t.title}`} onClick={() => run(() => api.todoReopen(t.id))}>Reopen</button>
                  <MoveSelect todo={t} busy={busy} move={move} />
                  <button disabled={busy} aria-label={`Delete completed to-do ${t.title}`} onClick={() => setDeleting(t)}>Delete</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {editing && <EditTodo todo={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); }} />}
      {deleting && (
        <Dialog title="Delete to-do" onClose={() => setDeleting(null)}>
          <p className="wrap">Delete “{deleting.title}”? This cannot be undone.</p>
          <div className="actions">
            <button onClick={() => setDeleting(null)}>Cancel</button>
            <button className="primary" disabled={busy} onClick={() => { const t = deleting; setDeleting(null); void run(() => api.todoDelete({ id: t.id, confirm: true })); }}>Delete</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

/** The visible, keyboard-reachable way to move a to-do to another column. */
function MoveSelect({ todo, busy, move }: { todo: Todo; busy: boolean; move: (id: string, s: TodoStatus) => unknown }) {
  return (
    <select className="todo-move" disabled={busy} aria-label={`Move ${todo.title}`} value={todo.status} onChange={(e) => void move(todo.id, e.target.value as TodoStatus)}>
      <option value="open">Open</option>
      <option value="in_progress">In progress</option>
      <option value="done">Completed</option>
    </select>
  );
}

interface ColumnProps {
  projectId: string; status: 'open' | 'in_progress'; heading: string; label: string; items: Row[]; loaded: boolean; empty: string; emptyId: string; rowId: string;
  drop: { onDragOver: (e: DragEvent<HTMLElement>) => void; onDrop: (e: DragEvent<HTMLElement>) => void };
  busy: boolean; move: (id: string, s: TodoStatus) => unknown; run: (fn: () => Promise<unknown>) => unknown; reload: () => void;
  onEdit: (t: Todo) => void; onDelete: (t: Todo) => void;
}

/** Open and In progress: both are in priority order and can be reordered. */
function TodoColumn(p: ColumnProps) {
  const reorder = useReorder(p.projectId, p.items, async (ids) => { try { await api.todoReorder({ projectId: p.projectId, ids, status: p.status }); } finally { p.reload(); } });
  const open = p.status === 'open';
  return (
    <div className="todo-col" aria-label={p.label} role="region" {...p.drop}>
      <h3>{p.heading} <small>{p.items.length}</small></h3>
      {p.loaded && p.items.length === 0 && <p className="hint" data-testid={p.emptyId}>{p.empty}</p>}
      {reorder.items.map((t) => (
        <ReorderRow key={t.id} r={reorder} agent={t} testId={p.rowId}>
          <div className="todo">
            <b className="todo-title">{t.title}</b>
            {t.details && <div className="todo-details"><Markdown text={t.details} /></div>}
            {t.lastChangedByAgent && <small>Last changed by {t.lastChangedByAgent}</small>}
            <div className="todo-actions">
              <button disabled={p.busy} aria-label={`Done: ${t.title}`} onClick={() => p.run(() => api.todoComplete(t.id))}>Done</button>
              <button disabled={p.busy} aria-label={`Edit ${t.title}`} onClick={() => p.onEdit(t)}>Edit</button>
              <MoveSelect todo={t} busy={p.busy} move={p.move} />
              <button disabled={p.busy} aria-label={`Delete ${open ? 'open' : 'in-progress'} to-do ${t.title}`} onClick={() => p.onDelete(t)}>Delete</button>
            </div>
          </div>
        </ReorderRow>
      ))}
      <ReorderStatus r={reorder} />
    </div>
  );
}

function EditTodo({ todo, onClose, onSaved }: { todo: Todo; onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState(todo.title);
  const [details, setDetails] = useState(todo.details);
  const { busy, act } = useAction();
  return (
    <Dialog title="Edit to-do" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void act(async () => { await api.todoEdit({ id: todo.id, title: title.trim(), details }); onSaved(); }); }}>
        <label className="field"><span>Title</span><input required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label className="field"><span>Details</span><textarea rows={5} maxLength={5000} value={details} onChange={(e) => setDetails(e.target.value)} /></label>
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !title.trim()}>Save</button></div>
      </form>
    </Dialog>
  );
}
