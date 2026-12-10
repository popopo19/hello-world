import { useState } from 'react';
import type { Project } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';

/** The red bar above the whole app while any project is in YOLO mode. It has no way to be hidden except turning YOLO off. */
export function YoloBar({ projects }: { projects: Project[] }) {
  const { busy, act } = useAction();
  if (projects.length === 0) return null;
  return (
    <div className="yolo-bar" role="alert">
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
/** Edit here if merging is ever taken out of YOLO. */
const MERGE_TEXT = 'merging into the project’s main branch (this changes the real repo, outside the agent’s worktree)';

export function YoloSwitch({ project, on }: { project: Project; on: boolean }) {
  const [asking, setAsking] = useState(false);
  const { busy, act } = useAction();
  return (
    <div className="yolo-switch">
      <label className="check">
        <input type="checkbox" role="switch" checked={on} disabled={busy}
          onChange={() => (on ? void act(() => api.yoloSet(project.id, false)) : setAsking(true))} /> YOLO mode
      </label>
      {asking && (
        <Dialog title="Turn on YOLO mode?" onClose={() => setAsking(false)}>
          <p>For <b>{project.name}</b>, the agents will be allowed to do everything they would normally ask you about, without asking:</p>
          <ul>
            <li>running any command</li>
            <li>reading and writing files in their own worktree</li>
            <li>committing</li>
            <li>reading the project folder</li>
            <li>calling other agents and handing them tasks</li>
            <li>editing the project doc, memory and the message board</li>
            <li>{MERGE_TEXT}</li>
          </ul>
          <p>Anything already waiting for your approval is allowed too.</p>
          <p>Files and commands stay inside each agent's own worktree and sandbox. The network is <b>not</b> allowed, and anything you turned off stays blocked. Commands that need to write files still run read-only unless write access is granted. Budget limits, interrupt questions and the "too much talking" brake still ask. Other projects are not affected.</p>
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
