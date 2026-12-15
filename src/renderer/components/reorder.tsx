import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../client';
import '../reorder.css';

interface Named { id: string; name: string }

/**
 * Order of a project's agents with drag-and-drop and keyboard reordering.
 * The list arrives already sorted by saved order; changes show at once and are saved in the background.
 */
export function useReorder<T extends Named>(projectId: string, incoming: T[], save: (ids: string[]) => Promise<unknown> = (ids) => api.reorderAgents(projectId, ids)) {
  const [override, setOverride] = useState<string[] | null>(null); // optimistic order
  const [frozen, setFrozen] = useState<T[] | null>(null); // list held while dragging, so live updates do not shift rows under the pointer
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);
  const [live, setLive] = useState('');
  const [error, setError] = useState('');
  const refocus = useRef<string | null>(null);
  const dragging = useRef(false);
  dragging.current = dragId !== null;
  const key = incoming.map((a) => a.id).join(',');

  // New data from the app replaces the optimistic order, unless a drag is in progress.
  // Only when the data changes: ending a drag must not drop the order just chosen before the app confirms it.
  // While a save is still in flight, keep the order too: the reply to an older save must not show its older order.
  const latestSave = useRef(0);
  const settledSave = useRef(0);
  const [settled, setSettled] = useState(0);
  useEffect(() => { if (!dragging.current && settledSave.current === latestSave.current) setOverride(null); }, [key, settled]);

  const source = frozen ?? incoming;
  const byId = new Map(source.map((a) => [a.id, a]));
  const items = override
    ? [...override.flatMap((id) => byId.get(id) ?? []), ...source.filter((a) => !override.includes(a.id))]
    : source;

  useEffect(() => {
    if (!refocus.current) return;
    const el = document.querySelector<HTMLElement>(`[data-handle-for="${CSS.escape(refocus.current)}"]`);
    (el?.querySelector<HTMLElement>('.item') ?? el)?.focus();
    refocus.current = null;
  });

  // `group` limits the announced position to one group of rows (ids of that group).
  const commit = (ids: string[], movedId: string, group?: string[]) => {
    const prev = items.map((a) => a.id);
    if (ids.join() === prev.join()) return;
    const name = items.find((a) => a.id === movedId)?.name ?? '';
    const within = (list: string[]) => (group ? list.filter((x) => group.includes(x)) : list);
    setOverride(ids);
    setError('');
    setLive(`${name} moved to position ${within(ids).indexOf(movedId) + 1} of ${within(ids).length}`);
    const mine = ++latestSave.current;
    save(ids).then(() => {
      if (mine === latestSave.current) { settledSave.current = mine; setSettled(mine); }
    }, () => {
      if (mine !== latestSave.current) return; // an older save failed; the newer move stands
      settledSave.current = mine;
      setOverride(null);
      setError(`Could not save the new order for ${name}. It is back where it was.`);
      setLive(`Could not save the new order. ${name} is back at position ${within(prev).indexOf(movedId) + 1} of ${within(prev).length}`);
    });
  };

  const move = (id: string, to: number, group?: string[]) => {
    const ids = items.map((a) => a.id);
    const from = ids.indexOf(id);
    if (from < 0 || to < 0 || to >= ids.length || to === from) return;
    ids.splice(to, 0, ...ids.splice(from, 1));
    refocus.current = id;
    commit(ids, id, group);
  };

  const endDrag = () => { setDragId(null); setOver(null); setFrozen(null); };

  const drop = (group?: string[]) => {
    if (dragId && over && over.id !== dragId) {
      const ids = items.map((a) => a.id).filter((id) => id !== dragId);
      const at = ids.indexOf(over.id) + (over.after ? 1 : 0);
      ids.splice(at, 0, dragId);
      commit(ids, dragId, group);
    }
    endDrag();
  };

  return { items, live, error, dragId, over, move, drop, endDrag, start: (id: string) => { setFrozen(items); setDragId(id); setError(''); }, setOver };
}

export type Reorder<T extends Named> = ReturnType<typeof useReorder<T>>;

/** One row that drags as a whole; the row's own content stays exactly as it was. */
export function ReorderRow<T extends Named>({ r, agent, children, testId = 'agent-row' }: { r: Reorder<T>; agent: T; children: ReactNode; testId?: string }) {
  const fromMenu = useRef(false);
  const pos = r.items.findIndex((a) => a.id === agent.id);
  const cls = ['agent-row', r.dragId === agent.id && 'dragging', r.over?.id === agent.id && r.dragId !== agent.id && (r.over.after ? 'drop-after' : 'drop-before')].filter(Boolean).join(' ');
  const keys = (e: React.KeyboardEvent) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    r.move(agent.id, pos + (e.key === 'ArrowUp' ? -1 : 1));
  };
  // No handle: the whole row drags, and a plain click still opens it. Alt+Up/Down works on the row's focused button.
  return (
    <div className={`${cls} whole-row`} data-testid={testId} data-handle-for={agent.id} draggable
      onMouseDownCapture={(e) => { fromMenu.current = !!(e.target as HTMLElement).closest?.('.agent-menu'); }}
      onDragStart={(e) => {
        // The drag event's target is the row itself, so remember where the press began.
        if (fromMenu.current || (e.target as HTMLElement).closest?.('.agent-menu')) { e.preventDefault(); return; }
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', agent.id);
        r.start(agent.id);
      }}
      onDragEnd={r.endDrag}
      onKeyDown={keys}
      onDragOver={(e) => {
        if (!r.dragId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const box = e.currentTarget.getBoundingClientRect();
        r.setOver({ id: agent.id, after: e.clientY > box.top + box.height / 2 });
      }}
      onDrop={(e) => { e.preventDefault(); r.drop(); }}>
      {children}
    </div>
  );
}

/** Screen-reader announcement and a short visible message when saving failed. */
export function ReorderStatus<T extends Named>({ r }: { r: Reorder<T> }) {
  return <>
    <div className="sr-only" aria-live="polite" role="status">{r.live}</div>
    {r.error && <div className="reorder-error">{r.error}</div>}
  </>;
}
