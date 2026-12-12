import { useState } from 'react';
import type { Project, Todo } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction, useLive } from '../hooks';
import { when } from '../labels';
import { Markdown } from './markdown';
import { ReorderRow, ReorderStatus, useReorder } from './reorder';

type Row = Todo & { name: string }; // the reorder helper wants a name

export function Todos({ project }: { project: Project }) {
  const [tick, setTick] = useState(0);
  const list = useLive(`${project.id}:todos:${tick}`, () => api.todoList(project.id));
  const { busy, act } = useAction();
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [editing, setEditing] = useState<Todo | null>(null);
  const [deleting, setDeleting] = useState<Todo | null>(null);
  const open: Row[] = (list ?? []).filter((t) => !t.done).map((t) => ({ ...t, name: t.title }));
  const done = (list ?? []).filter((t) => t.done);
  const reload = () => setTick((n) => n + 1);
  const reorder = useReorder(project.id, open, async (ids) => { try { await api.todoReorder({ projectId: project.id, ids }); } finally { reload(); } });
  const run = (fn: () => Promise<unknown>) => act(async () => { try { await fn(); } finally { reload(); } });

  return (
    <section className="pane">
      <div className="scroll todos">
        <h2>To-do</h2>
        <p className="hint">Things to do in this project, highest priority first. Agents with the “Read to-dos” permission can read this list.</p>
        <form className="todo-add" onSubmit={(e) => {
          e.preventDefault();
          void run(async () => { await api.todoAdd({ projectId: project.id, title: title.trim(), details }); setTitle(''); setDetails(''); });
        }}>
          <input aria-label="To-do title" placeholder="What needs doing?" required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
          <textarea aria-label="To-do details" placeholder="Details (optional, Markdown)" rows={2} maxLength={5000} value={details} onChange={(e) => setDetails(e.target.value)} />
          <div className="actions"><button className="primary" disabled={busy || !title.trim()}>Add to-do</button></div>
        </form>
        <div className="todo-cols">
          <div className="todo-col" aria-label="Open to-dos" role="region">
            <h3>Open <small>{open.length}</small></h3>
            {list && open.length === 0 && <p className="hint" data-testid="todo-empty-open">Nothing to do. Add something above.</p>}
            {reorder.items.map((t) => (
              <ReorderRow key={t.id} r={reorder} agent={t} testId="todo-row">
                <div className="todo">
                  <b className="todo-title">{t.title}</b>
                  {t.details && <div className="todo-details"><Markdown text={t.details} /></div>}
                  <div className="todo-actions">
                    <button disabled={busy} aria-label={`Done: ${t.title}`} onClick={() => run(() => api.todoComplete(t.id))}>Done</button>
                    <button disabled={busy} aria-label={`Edit ${t.title}`} onClick={() => setEditing(t)}>Edit</button>
                    <button disabled={busy} aria-label={`Delete open to-do ${t.title}`} onClick={() => setDeleting(t)}>Delete</button>
                  </div>
                </div>
              </ReorderRow>
            ))}
            <ReorderStatus r={reorder} />
          </div>
          <div className="todo-col" aria-label="Completed to-dos" role="region">
            <h3>Completed <small>{done.length}</small></h3>
            {list && done.length === 0 && <p className="hint" data-testid="todo-empty-done">Nothing completed yet.</p>}
            {done.map((t) => (
              <div key={t.id} className="todo done" data-testid="todo-done-row">
                <b className="todo-title">{t.title}</b>
                {t.details && <div className="todo-details"><Markdown text={t.details} /></div>}
                <small>{t.completedAt ? `Completed ${when(t.completedAt)}` : 'Completed'}</small>
                <div className="todo-actions">
                  <button disabled={busy} aria-label={`Reopen ${t.title}`} onClick={() => run(() => api.todoReopen(t.id))}>Reopen</button>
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
