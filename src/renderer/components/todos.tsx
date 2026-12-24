import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { MAX_TODO_COLUMNS, MAX_TODO_COLUMN_NAME, type Project, type Todo, type TodoColumn, type TodoStatus } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction, useLive } from '../hooks';
import { when } from '../labels';
import { Icon } from './icons';
import { Markdown } from './markdown';
import { useAgentLabel } from './project-files';
// Columns: the three built-in ones (Open, In progress, Completed) and up to 7 the user adds. All but Completed are in priority order
// (drag the card anywhere, or Alt+Up/Down on it); Completed is newest first. Columns reorder by dragging the header or Alt+Left/Right on it.
// The whole card is the drag source. A drag never starts from a button, menu or field, and the details text can be selected.
// Column names are the user's text, shown as plain text only.

/** Each column shows this many cards until "Show more cards" is used (per column, not saved). */
const COLUMN_LIMIT = 10;
interface Over { status: TodoStatus; id: string | null; after: boolean } // id null: the column itself (bottom)
interface ColOver { id: string; after: boolean }

/**
 * The Subcategory field: free text (trimmed by the caller, 40 characters) with the project's already-used subcategories as native
 * suggestions. The list reloads when the project changes and after any task is saved. Plain-text options only.
 */
export function SubcategoryInput({ projectId, value, onChange, placeholder, ariaLabel }: {
  projectId: string; value: string; onChange: (v: string) => void; placeholder: string; ariaLabel?: string;
}) {
  const listId = useId();
  const loaded = useLive(`${projectId}:subcategories`, () => api.todoSubcategories(projectId).then((list) => ({ projectId, list })));
  const options = loaded?.projectId === projectId ? loaded.list : [];
  return (<>
    <input list={listId} aria-label={ariaLabel} maxLength={40} placeholder={placeholder} autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)} />
    <datalist id={listId}>{options.map((s) => <option key={s} value={s} />)}</datalist>
  </>);
}

export function Todos({ project }: { project: Project }) {
  const [tick, setTick] = useState(0);
  const list = useLive(`${project.id}:todos:${tick}`, () => api.todoList(project.id));
  const columns = useLive(`${project.id}:todocols:${tick}`, () => api.todoColumns(project.id)) ?? [];
  const { busy, act } = useAction();
  const nameOf = useAgentLabel();
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [subcategory, setSubcategory] = useState('');
  const [newCol, setNewCol] = useState('');
  const [editing, setEditing] = useState<Todo | null>(null);
  const [deleting, setDeleting] = useState<Todo | null>(null);
  const [renamingCol, setRenamingCol] = useState<TodoColumn | null>(null);
  const [deletingCol, setDeletingCol] = useState<TodoColumn | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<Over | null>(null);
  const [colDrag, setColDrag] = useState<string | null>(null);
  const [colOver, setColOver] = useState<ColOver | null>(null);
  const [expandedCols, setExpandedCols] = useState<Set<string>>(new Set());
  const toggleExpanded = (id: string) => setExpandedCols((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });
  const [live, setLive] = useState('');
  const [error, setError] = useState('');
  const col = (s: TodoStatus) => (list ?? []).filter((t) => t.status === s);
  const colName = (s: TodoStatus) => columns.find((c) => c.id === s)?.name ?? s;
  const reload = () => setTick((n) => n + 1);
  const run = (fn: () => Promise<unknown>) => act(async () => { try { await fn(); } finally { reload(); } });
  const move = (id: string, status: TodoStatus) => { setExpandedCols((s) => new Set(s).add(status)); /* the card lands at the bottom: do not hide it */ return run(() => api.todoMove({ id, status })); };
  const endDrag = () => { setDragId(null); setOver(null); };
  // A release outside the window, or the window losing focus, must not leave a drag half-started.
  useEffect(() => {
    const reset = () => { setDragId(null); setOver(null); setColDrag(null); setColOver(null); };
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

  /** Put a task at a place in a column (before/after another card, or at the bottom). */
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
      if (t.status !== status && ids[ids.length - 1] === id) { setLive(`${t.title} moved to ${colName(status)}`); return; }
      await api.todoReorder({ projectId: project.id, ids, status });
      if (announce || t.status !== status) setLive(`${t.title} moved to position ${ids.indexOf(id) + 1} of ${ids.length}`);
    } catch {
      // run() reloads the list afterwards, so the columns show where the card really is.
      setError(moved
        ? `Could not finish moving “${t.title}”. It is now in ${colName(status)}, but not at the place you chose.`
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
      if (to >= COLUMN_LIMIT) setExpandedCols((s) => new Set(s).add(t.status)); // the card crosses the 10th place: show all so it stays visible
      void place(t.id, t.status, { status: t.status, id: ids[to] ?? null, after: delta > 0 }, true).then(() => setTimeout(() => document.querySelector<HTMLElement>(`[data-todo-id="${CSS.escape(t.id)}"]`)?.focus(), 150));
    },
  };
  /** Put a column before/after another one (drag, or Alt+Left/Right, or the column menu). */
  const placeCol = (id: string, at: ColOver | null, announce = true) => run(async () => {
    setError('');
    const ids = columns.map((c) => c.id).filter((x) => x !== id);
    const i = at ? ids.indexOf(at.id) : -1;
    ids.splice(i < 0 ? ids.length : i + (at?.after ? 1 : 0), 0, id);
    if (ids.join() === columns.map((c) => c.id).join()) return;
    try {
      await api.todoColumnReorder({ projectId: project.id, ids });
      if (announce) setLive(`Column ${colName(id)} moved to position ${ids.indexOf(id) + 1} of ${ids.length}`);
    } catch (e) { setError(`Could not move the column: ${(e as Error).message}`); }
  });
  const moveCol = (id: string, delta: number) => {
    const ids = columns.map((c) => c.id), to = ids.indexOf(id) + delta;
    if (to < 0 || to >= ids.length) return;
    void placeCol(id, { id: ids[to]!, after: delta > 0 }).then(() => setTimeout(() => document.querySelector<HTMLElement>(`[data-col-id="${CSS.escape(id)}"] > .todo-col-head`)?.focus(), 150));
  };
  const colDnd: ColDnd = {
    dragging: colDrag, over: colOver, setOver: setColOver,
    start: (id) => { setError(''); setTimeout(() => setColDrag(id), 0); },
    end: () => { setColDrag(null); setColOver(null); },
    drop: () => { const id = colDrag, at = colOver; setColDrag(null); setColOver(null); if (id) void placeCol(id, at); },
    move: moveCol,
  };
  const actions = { nameOf, busy, move, run, onEdit: setEditing, onDelete: setDeleting, dnd, loaded: !!list && columns.length > 0, columns, colDnd, count: columns.length, onRenameCol: setRenamingCol, onDeleteCol: setDeletingCol };

  return (
    <section className="pane">
      <div className="scroll todos">
        <h2>Tasks</h2>
        <p className="hint">Things to do in this project, highest priority first. Move them between columns by dragging or with the Move menu. Add your own columns below (up to {MAX_TODO_COLUMNS}) and reorder columns by dragging their headings, or with Alt+Left/Right. Agents with the “Read tasks” permission can read this board, and with “Edit tasks” they can add, edit and move tasks, even into your columns, but never delete them or change columns.</p>
        <form className="todo-add" onSubmit={(e) => {
          e.preventDefault();
          setError('');
          void run(async () => {
            await api.todoAdd({ projectId: project.id, title: title.trim(), details, subcategory: subcategory.trim() });
            setTitle(''); setDetails(''); setSubcategory('');
            setExpandedCols((s) => new Set(s).add('open')); // a new card goes to the bottom of Open: do not hide it
          });
        }}>
          <input aria-label="Task title" placeholder="What needs doing?" required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
          <textarea aria-label="Task details" placeholder="Details (optional, Markdown)" rows={2} maxLength={5000} value={details} onChange={(e) => setDetails(e.target.value)} />
          <SubcategoryInput projectId={project.id} ariaLabel="Subcategory" placeholder="Subcategory (optional)" value={subcategory} onChange={setSubcategory} />
          <div className="actions">
            <button className="primary" disabled={busy || !title.trim()}>Add task</button>
          </div>
        </form>
        <form className="todo-colform" onSubmit={(e) => {
          e.preventDefault();
          setError('');
          void run(async () => {
            try { await api.todoColumnAdd({ projectId: project.id, name: newCol.trim() }); setNewCol(''); }
            catch (err) { setError((err as Error).message); }
          });
        }}>
          <input aria-label="New column name" placeholder={columns.length >= MAX_TODO_COLUMNS ? `At most ${MAX_TODO_COLUMNS} columns` : 'New column name'} maxLength={MAX_TODO_COLUMN_NAME} value={newCol} disabled={columns.length >= MAX_TODO_COLUMNS} onChange={(e) => setNewCol(e.target.value)} />
          <button disabled={busy || !newCol.trim() || columns.length >= MAX_TODO_COLUMNS}>Add column</button>
        </form>
        <div className="todo-cols" data-testid="todo-board">
          {columns.map((c) => {
            const builtin = c.builtin ? ({ open: ['Nothing to do. Add something above.', 'todo-empty-open', 'todo-row'], in_progress: ['Nothing in progress.', 'todo-empty-doing', 'todo-doing-row'], done: ['Nothing completed yet.', 'todo-empty-done', 'todo-done-row'] } as Record<string, string[]>)[c.id] : undefined;
            return <TodoColumn key={c.id} column={c} status={c.id} heading={c.name} label={`${c.name} tasks`} items={col(c.id)} expanded={expandedCols.has(c.id)} toggleExpanded={toggleExpanded} empty={builtin?.[0] ?? 'Nothing here yet.'} emptyId={builtin?.[1] ?? 'todo-empty-col'} rowId={builtin?.[2] ?? 'todo-col-row'} {...actions} />;
          })}
        </div>
        <div className="sr-only" aria-live="polite" role="status">{live}</div>
        {error && <div className="reorder-error" role="alert">{error}</div>}
      </div>
      {renamingCol && <RenameColumn column={renamingCol} projectId={project.id} onClose={() => { const id = renamingCol.id; setRenamingCol(null); refocusColMenu(id); }} onSaved={() => { const id = renamingCol.id; setRenamingCol(null); reload(); refocusColMenu(id); }} />}
      {deletingCol && (
        <Dialog title="Delete column" onClose={() => { const id = deletingCol.id; setDeletingCol(null); refocusColMenu(id); }}>
          <p className="wrap">Delete the column “{deletingCol.name}”? {col(deletingCol.id).length > 0 ? `Its ${col(deletingCol.id).length} task${col(deletingCol.id).length === 1 ? '' : 's'} will move to the bottom of Open. No task is deleted.` : 'It has no tasks.'}</p>
          <div className="actions">
            <button onClick={() => { const id = deletingCol.id; setDeletingCol(null); refocusColMenu(id); }}>Cancel</button>
            <button className="primary" disabled={busy} onClick={() => { const c = deletingCol; setDeletingCol(null); void run(async () => { try { await api.todoColumnDelete({ projectId: project.id, id: c.id, confirm: true }); } catch (err) { setError((err as Error).message); } }); }}>Delete column</button>
          </div>
        </Dialog>
      )}
      {editing && <EditTodo todo={editing} columns={columns} onClose={() => { const id = editing.id; setEditing(null); refocusMenu(id); }} onSaved={() => { setEditing(null); reload(); }} />}
      {deleting && (
        <Dialog title="Delete task" onClose={() => { const id = deleting.id; setDeleting(null); refocusMenu(id); }}>
          <p className="wrap">Delete “{deleting.title}”? This cannot be undone.</p>
          <div className="actions">
            <button onClick={() => { const id = deleting.id; setDeleting(null); refocusMenu(id); }}>Cancel</button>
            <button className="primary" disabled={busy} onClick={() => { const t = deleting; setDeleting(null); void run(() => api.todoDelete({ id: t.id, confirm: true })); }}>Delete</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

/** The visible, keyboard-reachable way to move a task to another column. */
function MoveSelect({ todo, busy, move, columns }: { todo: Todo; busy: boolean; move: (id: string, s: TodoStatus) => unknown; columns: TodoColumn[] }) {
  return (
    <select className="todo-move" title="Move to another column" disabled={busy} aria-label={`Move ${todo.title}`} value={todo.status} onChange={(e) => void move(todo.id, e.target.value)}>
      <StatusOptions columns={columns} />
    </select>
  );
}

/** Every column, as plain-text option labels. */
function StatusOptions({ columns }: { columns: TodoColumn[] }) {
  return <>{columns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</>;
}

interface Dnd {
  dragId: string | null; over: Over | null; setOver: (o: Over | null) => void; endDrag: () => void;
  start: (id: string) => void; drop: (status: TodoStatus) => void; key: (t: Todo, delta: number) => void;
}
interface ColDnd {
  dragging: string | null; over: ColOver | null; setOver: (o: ColOver | null) => void;
  start: (id: string) => void; end: () => void; drop: () => void; move: (id: string, delta: number) => void;
}
interface ColumnProps {
  column: TodoColumn; columns: TodoColumn[]; count: number; colDnd: ColDnd; onRenameCol: (c: TodoColumn) => void; onDeleteCol: (c: TodoColumn) => void;
  status: TodoStatus; heading: string; label: string; items: Todo[]; loaded: boolean; empty: string; emptyId: string; rowId: string;
  busy: boolean; move: (id: string, s: TodoStatus) => unknown; run: (fn: () => Promise<unknown>) => unknown;
  expanded: boolean; toggleExpanded: (id: string) => void;
  onEdit: (t: Todo) => void; onDelete: (t: Todo) => void; dnd: Dnd;
  nameOf: (id: string, shown: string) => string;
}

/** One column. It accepts card drops anywhere on it (the bottom of the column unless over a card); its heading is the handle for moving the column. */
function TodoColumn(p: ColumnProps) {
  const { dnd, colDnd, column } = p;
  const targeted = dnd.dragId !== null && dnd.over?.status === p.status;
  const headBlocked = useRef(false);
  const cd = colDnd.over?.id === column.id && colDnd.dragging !== null && colDnd.dragging !== column.id ? (colDnd.over.after ? ' col-drop-after' : ' col-drop-before') : '';
  const idx = p.columns.findIndex((c) => c.id === column.id);
  const menu: MenuItem[] = [
    ...(idx > 0 ? [{ label: 'Move left', aria: `Move column ${column.name} left`, run: () => colDnd.move(column.id, -1) }] : []),
    ...(idx < p.columns.length - 1 ? [{ label: 'Move right', aria: `Move column ${column.name} right`, run: () => colDnd.move(column.id, 1) }] : []),
    ...(column.builtin
      ? [{ label: 'Delete column', hint: 'Built-in column', aria: `Delete column ${column.name}, not available: built-in column`, danger: true, disabled: true, run: () => undefined }]
      : [
        { label: 'Rename', aria: `Rename column ${column.name}`, run: () => p.onRenameCol(column) },
        { label: 'Delete column', aria: `Delete column ${column.name}`, danger: true, run: () => p.onDeleteCol(column) },
      ]),
  ];
  const hidden = p.expanded ? 0 : Math.max(0, p.items.length - COLUMN_LIMIT);
  const shown = hidden ? p.items.slice(0, COLUMN_LIMIT) : p.items;
  return (
    <div className={`todo-col${targeted ? ' drop-target' : ''}${colDnd.dragging === column.id ? ' col-dragging' : ''}${cd}`} aria-label={p.label} role="region" data-col-id={column.id}
      onDragOver={(e: DragEvent<HTMLElement>) => {
        if (colDnd.dragging) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const box = e.currentTarget.getBoundingClientRect(), after = e.clientX > box.left + box.width / 2;
          if (colDnd.over?.id !== column.id || colDnd.over.after !== after) colDnd.setOver({ id: column.id, after });
          return;
        }
        if (!dnd.dragId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        // With cards hidden, "the column itself" means the top (the bottom would be among cards that are not shown).
        const first = hidden > 0 ? shown[0] : undefined;
        if (first) { if (dnd.over?.status !== p.status || dnd.over.id !== first.id || dnd.over.after) dnd.setOver({ status: p.status, id: first.id, after: false }); return; }
        if (dnd.over?.status !== p.status || dnd.over.id !== null) dnd.setOver({ status: p.status, id: null, after: true });
      }}
      onDragLeave={(e: DragEvent<HTMLElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) { dnd.setOver(null); colDnd.setOver(null); } }}
      onDrop={(e: DragEvent<HTMLElement>) => {
        if (colDnd.dragging) { e.preventDefault(); colDnd.drop(); return; }
        if (!dnd.dragId) return;
        e.preventDefault(); dnd.drop(p.status);
      }}>
      <div className="todo-col-head" data-testid="todo-col-head" tabIndex={0} draggable aria-label={`Column ${column.name}, ${idx + 1} of ${p.columns.length}. Alt+Left or Alt+Right moves it.`}
        onMouseDown={(e) => { headBlocked.current = !!(e.target as Element).closest('button'); }}
        onDragStart={(e) => {
          if (headBlocked.current || e.target !== e.currentTarget) { e.preventDefault(); return; }
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', column.id);
          colDnd.start(column.id);
        }}
        onDragEnd={colDnd.end}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || !e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
          e.preventDefault();
          colDnd.move(column.id, e.key === 'ArrowLeft' ? -1 : 1);
        }}>
        <h3>{p.heading} <small>{p.items.length}</small></h3>
        <PopMenu busy={p.busy} btnLabel={`Actions for column ${column.name}`} menuLabel={`${column.name} column actions`} dataAttr={['data-col-menu', column.id]} btnClass="todo-menu-btn" items={menu} />
      </div>
      {p.loaded && p.items.length === 0 && <p className="hint" data-testid={p.emptyId}>{p.empty}</p>}
      {shown.map((t) => <Card key={t.id} t={t} {...p} />)}
      {(hidden > 0 || (p.expanded && p.items.length > COLUMN_LIMIT)) && (<>
        {hidden > 0 && <small className="todo-showing" data-testid="todo-showing">Showing {COLUMN_LIMIT} of {p.items.length}</small>}
        <button type="button" className="todo-more" aria-expanded={p.expanded} aria-label={p.expanded ? `Show fewer cards in ${column.name}` : `Show ${hidden} more cards in ${column.name}`} onClick={() => p.toggleExpanded(column.id)}>
          <Icon name={p.expanded ? 'chevronUp' : 'chevronDown'} /><span>{p.expanded ? 'Show fewer cards' : `Show ${hidden} more card${hidden === 1 ? '' : 's'}`}</span>
        </button>
      </>)}
      {targeted && dnd.over?.id === null && p.items.length > 0 && <div className="todo-drop-end" aria-hidden="true" />}
    </div>
  );
}

const NO_DRAG = 'button, select, input, textarea, a, label';

function Card({ t, status, rowId, busy, move, run, onEdit, onDelete, dnd, columns, nameOf }: ColumnProps & { t: Todo }) {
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
        <div className="todo-head">
          <b className="todo-title">{t.title}</b>
          <CardMenu todo={t} busy={busy} onEdit={onEdit} onDelete={onDelete} />
        </div>
        {t.subcategory && <small className="todo-subcategory">{t.subcategory}</small>}
        {t.details && <Details todo={t} />}
        {status === 'done' && <small>{t.completedAt ? `Completed ${when(t.completedAt)}` : 'Completed'}</small>}
        {t.lastChangedByAgent && <small>Last changed by {t.lastChangedByAgentId ? nameOf(t.lastChangedByAgentId, t.lastChangedByAgent) : t.lastChangedByAgent}</small>}
        <div className="todo-actions">
          {status === 'done'
            ? <button disabled={busy} aria-label={`Reopen ${t.title}`} onClick={() => run(() => api.todoReopen(t.id))}>Reopen</button>
            : <button disabled={busy} aria-label={`Done: ${t.title}`} onClick={() => run(() => api.todoComplete(t.id))}>Done</button>}
          <MoveSelect todo={t} busy={busy} move={move} columns={columns} />
        </div>
      </div>
    </div>
  );
}

/** After a dialog opened from a card's ⋯ menu is cancelled, put focus back on that card's ⋯ button (once the dialog has gone). */
function refocusMenu(id: string) {
  setTimeout(() => document.querySelector<HTMLElement>(`[data-todo-menu="${CSS.escape(id)}"]`)?.focus(), 0);
}
function refocusColMenu(id: string) {
  setTimeout(() => document.querySelector<HTMLElement>(`[data-col-menu="${CSS.escape(id)}"]`)?.focus(), 0);
}

function RenameColumn({ column, projectId, onClose, onSaved }: { column: TodoColumn; projectId: string; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(column.name);
  const [error, setError] = useState('');
  const { busy, act } = useAction();
  return (
    <Dialog title="Rename column" onClose={onClose}>
      <form onSubmit={(e) => {
        e.preventDefault();
        setError('');
        void act(async () => {
          try { await api.todoColumnRename({ projectId, id: column.id, name: name.trim() }); }
          catch (err) { setError((err as Error).message); return; }
          onSaved();
        });
      }}>
        <label className="field"><span>Name</span><input required maxLength={MAX_TODO_COLUMN_NAME} value={name} onChange={(e) => setName(e.target.value)} /></label>
        {error && <div className="reorder-error" role="alert">{error}</div>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !name.trim()}>Save</button></div>
      </form>
    </Dialog>
  );
}

/** Details longer than this many lines (measured: the rendered text is taller than the collapsed box, see .todo-details.clamped in style.css) show a preview and an Expand button. Expanded state is per card and not saved. */
function Details({ todo }: { todo: Todo }) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (expanded) { // expanded text is never clipped: only fall back to collapsed if it has become short enough to need no preview
      const probe = () => { const lh = parseFloat(getComputedStyle(el).lineHeight) || 16; if (el.scrollHeight <= lh * 4 + 1) { setExpanded(false); setLong(false); } };
      probe();
      return;
    }
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [expanded, todo.details]);
  const clamped = long && !expanded;
  return (<>
    <div ref={ref} className={`todo-details${expanded ? '' : ' collapsible'}${clamped ? ' clamped' : ''}`}><Markdown text={todo.details} /></div>
    {long && (
      <button type="button" className="todo-more" aria-expanded={expanded} aria-label={`${expanded ? 'Show less' : 'Show more'} details of ${todo.title}`} onClick={() => setExpanded(!expanded)}>
        <Icon name={expanded ? 'chevronUp' : 'chevronDown'} /><span>{expanded ? 'Show less' : 'Show more'}</span>
      </button>
    )}
  </>);
}

/** The ⋯ button at the top right of a card, with a small menu (Edit, Delete). The menu is drawn on the page itself, so no column or scroll area clips it. */
function CardMenu({ todo, busy, onEdit, onDelete }: { todo: Todo; busy: boolean; onEdit: (t: Todo) => void; onDelete: (t: Todo) => void }) {
  return <PopMenu busy={busy} btnLabel={`Actions for ${todo.title}`} menuLabel={`${todo.title} actions`} dataAttr={['data-todo-menu', todo.id]} btnClass="todo-menu-btn"
    items={[{ label: 'Edit', aria: `Edit ${todo.title}`, run: () => onEdit(todo) }, { label: 'Delete', aria: `Delete ${todo.title}`, danger: true, run: () => onDelete(todo) }]} />;
}

/** A disabled item stays focusable (aria-disabled) so keyboard users can reach it and hear the reason in `hint`. */
interface MenuItem { label: string; aria: string; danger?: boolean; disabled?: boolean; hint?: string; run: () => void }
/** A ⋯ button with a small menu drawn on the page itself. Arrow keys, Home, End, Escape and Tab work as in any menu. */
function PopMenu({ busy, btnLabel, menuLabel, dataAttr, btnClass, items: menuItems }: { busy: boolean; btnLabel: string; menuLabel: string; dataAttr: [string, string]; btnClass: string; items: MenuItem[] }) {
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const close = (refocus: boolean) => { setOpen(false); setPos(null); if (refocus) btn.current?.focus(); };
  /** Put the menu under the button, or above it when there is no room, and inside the window sideways. Closes if the button has scrolled out of view. */
  const place = () => {
    if (!btn.current || !pop.current) return;
    const r = btn.current.getBoundingClientRect(), w = pop.current.offsetWidth, h = pop.current.offsetHeight;
    if (r.bottom < 0 || r.top > window.innerHeight) { close(false); return; }
    let top = r.bottom + 4, left = r.left;
    if (top + h > window.innerHeight - 8) top = r.top - 4 - h; // no room below: open upwards
    left = Math.max(8, Math.min(left, window.innerWidth - 8 - w));
    setPos({ top: Math.max(8, top), left });
  };
  useLayoutEffect(() => { if (open) place(); }, [open]);
  useLayoutEffect(() => { if (pos) pop.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus(); }, [pos !== null]); // focus once it is visible
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!pop.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) close(false); };
    const gone = () => place(); // the button moves when the page scrolls or resizes
    document.addEventListener('mousedown', away);
    window.addEventListener('resize', gone);
    window.addEventListener('scroll', gone, true);
    return () => { document.removeEventListener('mousedown', away); window.removeEventListener('resize', gone); window.removeEventListener('scroll', gone, true); };
  }, [open]);
  const items = () => [...(pop.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])];
  const onKey = (e: ReactKeyboardEvent) => {
    const list = items(), i = list.indexOf(document.activeElement as HTMLElement);
    e.stopPropagation(); // the menu is a React child of the card: Alt+Arrow here must not reorder it
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length]?.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); list[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); list[list.length - 1]?.focus(); }
    else if (e.key === 'Tab') close(false);
  };
  return (<>
    <button ref={btn} type="button" className={btnClass} {...{ [dataAttr[0]]: dataAttr[1] }} disabled={busy} aria-haspopup="menu" aria-expanded={open} aria-label={btnLabel}
      onClick={() => (open ? close(false) : setOpen(true))}>⋯</button>
    {open && createPortal(
      <div ref={pop} role="menu" aria-label={menuLabel} className="todo-menu-pop" onKeyDown={onKey}
        style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}>
        {menuItems.map((m) => <button key={m.label} role="menuitem" type="button" className={m.danger ? 'danger' : undefined} aria-disabled={m.disabled ? true : undefined} aria-label={m.aria} onClick={() => { if (m.disabled) return; close(false); m.run(); }}>{m.label}{m.hint && <small>{m.hint}</small>}</button>)}
      </div>, document.body)}
  </>);
}

function EditTodo({ todo, columns, onClose, onSaved }: { todo: Todo; columns: TodoColumn[]; onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState(todo.title);
  const [details, setDetails] = useState(todo.details);
  const [subcategory, setSubcategory] = useState(todo.subcategory);
  const [status, setStatus] = useState<TodoStatus>(todo.status);
  const [error, setError] = useState('');
  const { busy, act } = useAction();
  return (
    <Dialog title="Edit task" onClose={onClose}>
      <form onSubmit={(e) => {
        e.preventDefault();
        setError('');
        void act(async () => {
          try { await api.todoEdit({ id: todo.id, title: title.trim(), details, subcategory: subcategory.trim() }); }
          catch (err) { setError((err as Error).message); return; } // keep the dialog open so nothing typed is lost
          try { if (status !== todo.status) await api.todoMove({ id: todo.id, status }); }
          finally { onSaved(); } // text is saved; the list reloads, so it shows what was really saved
        });
      }}>
        <label className="field"><span>Title</span><input required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label className="field"><span>Details</span><textarea rows={5} maxLength={5000} value={details} onChange={(e) => setDetails(e.target.value)} /></label>
        <label className="field"><span>Subcategory</span><SubcategoryInput projectId={todo.projectId} placeholder="Optional" value={subcategory} onChange={setSubcategory} /></label>
        <label className="field"><span>Status</span><select value={status} onChange={(e) => setStatus(e.target.value)}><StatusOptions columns={columns} /></select></label>
        {error && <div className="reorder-error" role="alert">{error}</div>}
        <div className="actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !title.trim()}>Save</button></div>
      </form>
    </Dialog>
  );
}
