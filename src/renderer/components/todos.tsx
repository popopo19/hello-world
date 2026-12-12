import { useEffect, useRef, useState, type DragEvent } from 'react';
import type { Project, Todo, TodoStatus } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction, useLive } from '../hooks';
import { when } from '../labels';
import { Markdown } from './markdown';
// Columns: Open and In progress are in priority order (drag the card anywhere, or Alt+Up/Down on it); Completed is newest first.
// The whole card is the drag source. A drag never starts from a button, menu or field, and the details text can be selected.

interface Over { status: TodoStatus; id: string | null; after: boolean } // id null: the column itself (bottom)

export function Todos({ project }: { project: Project }) {
  const [tick, setTick] = useState(0);
  const list = useLive(`${project.id}:todos:${tick}`, () => api.todoList(project.id));
  const { busy, act } = useAction();
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [newStatus, setNewStatus] = useState<TodoStatus>('open');
  const [editing, setEditing] = useState<Todo | null>(null);
  const [deleting, setDeleting] = useState<Todo | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<Over | null>(null);
  const [live, setLive] = useState('');
  const [error, setError] = useState('');
  const col = (s: TodoStatus) => (list ?? []).filter((t) => t.status === s);
  const reload = () => setTick((n) => n + 1);
  const run = (fn: () => Promise<unknown>) => act(async () => { try { await fn(); } finally { reload(); } });
  const move = (id: string, status: TodoStatus) => run(() => api.todoMove({ id, status }));
  const endDrag = () => { setDragId(null); setOver(null); };
  // A release outside the window, or the window losing focus, must not leave a drag half-started.
  useEffect(() => {
    const reset = () => { setDragId(null); setOver(null); };
    window.addEventListener('blur', reset);
    window.addEventListener('dragend', reset);
    window.addEventListener('drop', reset);
    document.addEventListener('mouseleave', reset);
    return () => {
      window.removeEventListener('blur', reset);
      window.removeEventListener('dragend', reset);
      window.removeEventListener('drop', reset);
      document.removeEventListener('mouseleave', reset);
    };
  }, []);

  /** Put a to-do at a place in a column (before/after another card, or at the bottom). */
  const place = (id: string, status: TodoStatus, at: Over | null, announce = false) => run(async () => {
    const t = (list ?? []).find((x) => x.id === id);
    if (!t) return;
    setError('');
    let moved = false; // the status change went through, so a later failure leaves the card in the new column
    try {
      if (status === 'done') { if (t.status !== 'done') await api.todoMove({ id, status }); return; }
      const ids = col(status).map((x) => x.id).filter((x) => x !== id);
      const i = at?.id ? ids.indexOf(at.id) : -1;
      ids.splice(i < 0 ? ids.length : i + (at?.after ? 1 : 0), 0, id);
      if (t.status !== status) { await api.todoMove({ id, status }); moved = true; }
      else if (ids.join() === col(status).map((x) => x.id).join()) return;
      if (t.status !== status && ids[ids.length - 1] === id) { setLive(`${t.title} moved to ${status === 'open' ? 'Open' : 'In progress'}`); return; }
      await api.todoReorder({ projectId: project.id, ids, status });
      if (announce || t.status !== status) setLive(`${t.title} moved to position ${ids.indexOf(id) + 1} of ${ids.length}`);
    } catch {
      // run() reloads the list afterwards, so the columns show where the card really is.
      setError(moved
        ? `Could not finish moving “${t.title}”. It is now in ${status === 'open' ? 'Open' : 'In progress'}, but not at the place you chose.`
        : `Could not move “${t.title}”. It was not moved.`);
    }
  });
  const dnd = {
    dragId, over, setOver, endDrag,
    start: (id: string) => { setError(''); setTimeout(() => setDragId(id), 0); }, // after the browser has taken its drag image
    drop: (status: TodoStatus) => { const id = dragId, at = over; endDrag(); if (id) void place(id, status, at && at.status === status ? at : null); },
    key: (t: Todo, delta: number) => {
      const ids = col(t.status).map((x) => x.id), to = ids.indexOf(t.id) + delta;
      if (t.status === 'done' || to < 0 || to >= ids.length) return;
      void place(t.id, t.status, { status: t.status, id: ids[to] ?? null, after: delta > 0 }, true).then(() => setTimeout(() => document.querySelector<HTMLElement>(`[data-todo-id="${CSS.escape(t.id)}"]`)?.focus(), 150));
    },
  };
  const actions = { busy, move, run, onEdit: setEditing, onDelete: setDeleting, dnd, loaded: !!list };

  return (
    <section className="pane">
      <div className="scroll todos">
        <h2>To-do</h2>
        <p className="hint">Things to do in this project, highest priority first. Move them between Open, In progress and Completed by dragging or with the Move menu. Agents with the “Read to-dos” permission can read this list, and with “Edit to-dos” they can change it (never delete).</p>
        <form className="todo-add" onSubmit={(e) => {
          e.preventDefault();
          setError('');
          void run(async () => {
            const t = await api.todoAdd({ projectId: project.id, title: title.trim(), details });
            setTitle(''); setDetails('');
            if (newStatus !== 'open') {
              try { await api.todoMove({ id: t.id, status: newStatus }); }
              catch { setError(`“${t.title}” was added to Open, but could not be moved to ${newStatus === 'done' ? 'Completed' : 'In progress'}.`); }
            }
            setNewStatus('open');
          });
        }}>
          <input aria-label="To-do title" placeholder="What needs doing?" required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
          <textarea aria-label="To-do details" placeholder="Details (optional, Markdown)" rows={2} maxLength={5000} value={details} onChange={(e) => setDetails(e.target.value)} />
          <div className="actions">
            <select aria-label="To-do status" value={newStatus} onChange={(e) => setNewStatus(e.target.value as TodoStatus)}><StatusOptions /></select>
            <button className="primary" disabled={busy || !title.trim()}>Add to-do</button>
          </div>
        </form>
        <div className="todo-cols">
          <TodoColumn status="open" heading="Open" label="Open to-dos" items={col('open')} empty="Nothing to do. Add something above." emptyId="todo-empty-open" rowId="todo-row" {...actions} />
          <TodoColumn status="in_progress" heading="In progress" label="In progress to-dos" items={col('in_progress')} empty="Nothing in progress." emptyId="todo-empty-doing" rowId="todo-doing-row" {...actions} />
          <TodoColumn status="done" heading="Completed" label="Completed to-dos" items={col('done')} empty="Nothing completed yet." emptyId="todo-empty-done" rowId="todo-done-row" {...actions} />
        </div>
        <div className="sr-only" aria-live="polite" role="status">{live}</div>
        {error && <div className="reorder-error" role="alert">{error}</div>}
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
    <select className="todo-move" title="Move to another column" disabled={busy} aria-label={`Move ${todo.title}`} value={todo.status} onChange={(e) => void move(todo.id, e.target.value as TodoStatus)}>
      <StatusOptions />
    </select>
  );
}

function StatusOptions() {
  return (<>
    <option value="open">Open</option>
    <option value="in_progress">In progress</option>
    <option value="done">Completed</option>
  </>);
}

interface Dnd {
  dragId: string | null; over: Over | null; setOver: (o: Over | null) => void; endDrag: () => void;
  start: (id: string) => void; drop: (status: TodoStatus) => void; key: (t: Todo, delta: number) => void;
}
interface ColumnProps {
  status: TodoStatus; heading: string; label: string; items: Todo[]; loaded: boolean; empty: string; emptyId: string; rowId: string;
  busy: boolean; move: (id: string, s: TodoStatus) => unknown; run: (fn: () => Promise<unknown>) => unknown;
  onEdit: (t: Todo) => void; onDelete: (t: Todo) => void; dnd: Dnd;
}

/** One column. It accepts drops anywhere on it (the bottom of the column unless over a card). */
function TodoColumn(p: ColumnProps) {
  const { dnd } = p;
  const targeted = dnd.dragId !== null && dnd.over?.status === p.status;
  return (
    <div className={`todo-col${targeted ? ' drop-target' : ''}`} aria-label={p.label} role="region"
      onDragOver={(e: DragEvent<HTMLElement>) => {
        if (!dnd.dragId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (dnd.over?.status !== p.status || dnd.over.id !== null) dnd.setOver({ status: p.status, id: null, after: true });
      }}
      onDragLeave={(e: DragEvent<HTMLElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) dnd.setOver(null); }}
      onDrop={(e: DragEvent<HTMLElement>) => { if (!dnd.dragId) return; e.preventDefault(); dnd.drop(p.status); }}>
      <h3>{p.heading} <small>{p.items.length}</small></h3>
      {p.loaded && p.items.length === 0 && <p className="hint" data-testid={p.emptyId}>{p.empty}</p>}
      {p.items.map((t) => <Card key={t.id} t={t} {...p} />)}
      {targeted && dnd.over?.id === null && p.items.length > 0 && <div className="todo-drop-end" aria-hidden="true" />}
    </div>
  );
}

const NO_DRAG = 'button, select, input, textarea, a, label';

function Card({ t, status, rowId, busy, move, run, onEdit, onDelete, dnd }: ColumnProps & { t: Todo }) {
  const ref = useRef<HTMLDivElement>(null);
  const blocked = useRef(false);
  const { over } = dnd;
  const cls = ['todo-card', dnd.dragId === t.id && 'dragging', over?.id === t.id && dnd.dragId !== t.id && (over.after ? 'drop-after' : 'drop-before')].filter(Boolean).join(' ');
  return (
    <div ref={ref} className={cls} data-testid={rowId} data-todo-id={t.id} role="group" aria-label={t.title} draggable tabIndex={0}
      onMouseEnter={() => { blocked.current = false; if (ref.current) ref.current.draggable = true; }}
      onMouseDown={(e) => {
        const el = e.target as Element;
        blocked.current = !!el.closest(NO_DRAG);
        // Dragging would stop the details text from being selected, so a press there selects instead.
        if (el.closest('.todo-details') && ref.current) {
          ref.current.draggable = false;
          const restore = () => {
            if (ref.current) ref.current.draggable = true;
            blocked.current = false;
            window.removeEventListener('mouseup', restore);
            window.removeEventListener('blur', restore);
            document.removeEventListener('mouseleave', restore);
          };
          window.addEventListener('mouseup', restore);
          window.addEventListener('blur', restore);
          document.addEventListener('mouseleave', restore);
        }
      }}
      onMouseUp={() => { blocked.current = false; }}
      onDragStart={(e) => {
        if (blocked.current || e.target !== e.currentTarget) { e.preventDefault(); return; }
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', t.id);
        dnd.start(t.id);
      }}
      onDragEnd={dnd.endDrag}
      onDragOver={(e) => {
        if (!dnd.dragId) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        if (status === 'done') { if (over?.status !== 'done' || over.id !== null) dnd.setOver({ status, id: null, after: true }); return; }
        const box = e.currentTarget.getBoundingClientRect();
        const after = e.clientY > box.top + box.height / 2;
        if (over?.id !== t.id || over.after !== after) dnd.setOver({ status, id: t.id, after });
      }}
      onKeyDown={(e) => {
        if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || (e.target as Element).closest('input, textarea, select')) return;
        e.preventDefault();
        dnd.key(t, e.key === 'ArrowUp' ? -1 : 1);
      }}>
      <div className={`todo${status === 'done' ? ' done' : ''}`}>
        <b className="todo-title">{t.title}</b>
        {t.details && <div className="todo-details"><Markdown text={t.details} /></div>}
        {status === 'done' && <small>{t.completedAt ? `Completed ${when(t.completedAt)}` : 'Completed'}</small>}
        {t.lastChangedByAgent && <small>Last changed by {t.lastChangedByAgent}</small>}
        <div className="todo-actions">
          {status === 'done'
            ? <button disabled={busy} aria-label={`Reopen ${t.title}`} onClick={() => run(() => api.todoReopen(t.id))}>Reopen</button>
            : <button disabled={busy} aria-label={`Done: ${t.title}`} onClick={() => run(() => api.todoComplete(t.id))}>Done</button>}
          <button disabled={busy} aria-label={`Edit ${t.title}`} onClick={() => onEdit(t)}>Edit</button>
          <MoveSelect todo={t} busy={busy} move={move} />
          <button disabled={busy} aria-label={`Delete ${status === 'done' ? 'completed' : status === 'open' ? 'open' : 'in-progress'} to-do ${t.title}`} onClick={() => onDelete(t)}>Delete</button>
        </div>
      </div>
    </div>
  );
}

function EditTodo({ todo, onClose, onSaved }: { todo: Todo; onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState(todo.title);
  const [details, setDetails] = useState(todo.details);
  const [status, setStatus] = useState<TodoStatus>(todo.status);
  const [error, setError] = useState('');
  const { busy, act } = useAction();
  return (
    <Dialog title="Edit to-do" onClose={onClose}>
      <form onSubmit={(e) => {
        e.preventDefault();
        setError('');
        void act(async () => {
          try { await api.todoEdit({ id: todo.id, title: title.trim(), details }); }
          catch (err) { setError((err as Error).message); return; } // keep the dialog open so nothing typed is lost
          try { if (status !== todo.status) await api.todoMove({ id: todo.id, status }); }
          finally { onSaved(); } // text is saved; the list reloads, so it shows what was really saved
        });
      }}>
        <label className="field"><span>Title</span><input required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label className="field"><span>Details</span><textarea rows={5} maxLength={5000} value={details} onChange={(e) => setDetails(e.target.value)} /></label>
        <label className="field"><span>Status</span><select value={status} onChange={(e) => setStatus(e.target.value as TodoStatus)}><StatusOptions /></select></label>
        {error && <div className="reorder-error" role="alert">{error}</div>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !title.trim()}>Save</button></div>
      </form>
    </Dialog>
  );
}
