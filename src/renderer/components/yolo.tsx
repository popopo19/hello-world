import { useEffect, useRef, useState } from 'react';
import type { Project } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';
import { Switch } from './switch';

/** The red bar above the whole app while any project is in YOLO mode. It has no way to be hidden except turning YOLO off. */
export function YoloBar({ projects }: { projects: Project[] }) {
  const { busy, act } = useAction();
  const ref = useRef<HTMLDivElement>(null);
  const shown = projects.length > 0;
  // Publish the bar's real height so a modal's backdrop can leave it solid, however many rows or wrapped lines it has.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const set = () => root.style.setProperty('--yolo-bar-h', `${el.getBoundingClientRect().height}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty('--yolo-bar-h'); };
  }, [shown]);
  if (!shown) return null;
  return (
    <div className="yolo-bar" role="alert" ref={ref}>
      {projects.map((p) => (
        <div key={p.id} className="yolo-row">
          <b>YOLO MODE: {p.name} — everything runs without asking</b>
          <button disabled={busy} onClick={() => void act(() => api.yoloSet(p.id, false))}>Turn off<span className="sr-only"> YOLO for {p.name}</span></button>
        </div>
      ))}
    </div>
  );
}

/** The switch in a project's header. Turning on needs the user to confirm. */
export function YoloSwitch({ project, on }: { project: Project; on: boolean }) {
  const [asking, setAsking] = useState(false);
  const { busy, act } = useAction();
  return (
    <div className="yolo-switch">
      <Switch label="YOLO mode" checked={on} disabled={busy}
        onChange={(next) => (next ? setAsking(true) : void act(() => api.yoloSet(project.id, false)))} />
      {asking && (
        <Dialog title="Turn on YOLO mode?" onClose={() => setAsking(false)}>
          <p>For <b>{project.name}</b>, the agents will be allowed to do everything they would normally ask you about, without asking:</p>
          <ul>
            <li>running any command</li>
            <li>reading and writing files in their own worktree</li>
            <li>committing</li>
            <li>reading the project folder</li>
            <li>calling other agents</li>
            <li>assigning tasks to other agents</li>
            <li>posting updates to the board</li>
            <li>editing the project doc</li>
            <li>editing memory</li>
            <li>merging an agent's branch into main</li>
          </ul>
          <p>Anything already waiting for your approval is allowed too.</p>
          <p>It stays inside each agent's own worktree and sandbox. The network is <b>not</b> allowed, and anything you turned off stays blocked. Other projects are not affected.</p>
          <p>YOLO mode switches off when the app closes.</p>
          <div className="actions">
            <button onClick={() => setAsking(false)}>Cancel</button>
            <button className="danger" disabled={busy} onClick={() => void act(async () => { await api.yoloSet(project.id, true, true); setAsking(false); })}>Turn on YOLO</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

export function AutoBadge() {
  return <span className="auto-badge" title="Allowed without asking because YOLO mode was on">auto-allowed</span>;
}
