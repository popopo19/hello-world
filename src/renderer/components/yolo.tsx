import { useEffect, useRef, useState } from 'react';
import type { Project, StandaloneAgent } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';
import { Switch } from './switch';

type YoloTarget = { kind: 'project' | 'standalone'; id: string };
export type YoloEntry = YoloTarget & { name: string };

const setYolo = (t: YoloTarget, on: boolean, confirm?: boolean) => (t.kind === 'project' ? api.yoloSet(t.id, on, confirm) : api.standaloneYoloSet(t.id, on, confirm));

/** The red bar above the whole app while any project or standalone agent is in YOLO mode. It has no way to be hidden except turning YOLO off. */
export function YoloBar({ entries }: { entries: YoloEntry[] }) {
  const { busy, act } = useAction();
  const ref = useRef<HTMLDivElement>(null);
  const shown = entries.length > 0;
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
      {entries.map((p) => (
        <div key={`${p.kind}:${p.id}`} className="yolo-row">
          <b>YOLO MODE: {p.name} — everything runs without asking</b>
          <button disabled={busy} onClick={() => void act(() => setYolo(p, false))}>Turn off<span className="sr-only"> YOLO for {p.name}</span></button>
        </div>
      ))}
    </div>
  );
}

/** The switch in a project's header. Turning on needs the user to confirm. */
export function YoloSwitch({ project, on }: { project: Project; on: boolean }) {
  return <YoloControl target={{ kind: 'project', id: project.id }} name={project.name} on={on} />;
}

/** The same switch in a standalone agent's header. */
export function StandaloneYoloSwitch({ agent, on }: { agent: StandaloneAgent; on: boolean }) {
  return <YoloControl target={{ kind: 'standalone', id: agent.id }} name={agent.name} on={on} />;
}

function YoloControl({ target, name, on }: { target: YoloTarget; name: string; on: boolean }) {
  const standalone = target.kind === 'standalone';
  const [asking, setAsking] = useState(false);
  const { busy, act } = useAction();
  return (
    <div className="yolo-switch">
      <Switch label="YOLO mode" checked={on} disabled={busy}
        onChange={(next) => (next ? setAsking(true) : void act(() => setYolo(target, false)))} />
      {asking && (
        <Dialog title="Turn on YOLO mode?" onClose={() => setAsking(false)}>
          <p>For <b>{name}</b>, {standalone ? 'the agent' : 'the agents'} will be allowed to do everything {standalone ? 'it' : 'they'} would normally ask you about, without asking:</p>
          {standalone ? <ul>
            <li>running any command</li>
            <li>reading and writing files in its own folder</li>
            <li>editing its memory</li>
          </ul> : <ul>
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
          </ul>}
          <p>Anything already waiting for your approval is allowed too, except reads through <b>Extra read access</b> (folders and files you added for an agent): those always ask.</p>
          <p>{standalone ? "It stays inside the agent's own folder and sandbox." : "It stays inside each agent's own worktree and sandbox."} The network is <b>not</b> allowed, and anything you turned off stays blocked. {standalone ? 'Nothing else is affected.' : 'Other projects are not affected.'}</p>
          <p>YOLO mode switches off when the app closes.</p>
          <div className="actions">
            <button onClick={() => setAsking(false)}>Cancel</button>
            <button className="danger" disabled={busy} onClick={() => void act(async () => { await setYolo(target, true, true); setAsking(false); })}>Turn on YOLO</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

export function AutoBadge() {
  return <span className="auto-badge" title="Allowed without asking because YOLO mode was on">auto-allowed</span>;
}
