/** The panel with the user's own shells for a project. The shells run in the main process; this only draws them and passes typing on. */
import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { AppEvent } from '../../shared/api';
import type { Project } from '../../shared/types';
import { api, onEvent } from '../client';

type TerminalEvent = Extract<AppEvent, { type: 'terminal:data' | 'terminal:exit' }>;

const TAB_LIMIT = 20; // the main process refuses more
/** The tab last looked at in each project, so reopening the panel shows it again. */
const lastShown = new Map<string, number>();

interface Tab { id: number; run: number; ended: boolean; problem: string } // a new run asks for a new shell
const newTab = (id: number): Tab => ({ id, run: 0, ended: false, problem: '' });

export function TerminalPanel({ project, takeFocus, onClose }: { project: Project; takeFocus: boolean; onClose: () => void }) {
  const [tabs, setTabs] = useState<Tab[]>([]); // empty until the main process has said which there are
  const [shown, setShown] = useState(0);
  const [picks, setPicks] = useState(0); // counts clicks on the tabs, to hand the keyboard back to the shell
  const [listProblem, setListProblem] = useState('');

  const show = (id: number) => { lastShown.set(project.id, id); setShown(id); setPicks((n) => n + 1); };
  const change = (id: number, to: Partial<Tab>) => setTabs((all) => all.map((t) => (t.id === id ? { ...t, ...to } : t)));

  useEffect(() => {
    let live = true;
    const start = (ids: number[]) => {
      if (!live) return;
      const all = ids.length ? ids : [1];
      const last = lastShown.get(project.id);
      setTabs(all.map(newTab));
      const first = last !== undefined && all.includes(last) ? last : all[0]!;
      if (takeFocus) show(first); else setShown(first);
    };
    api.terminalList(project.id).then(start, (e: Error) => { if (live) setListProblem(e.message); });
    return () => { live = false; };
  }, [project.id]);

  const add = () => {
    const id = Math.max(0, ...tabs.map((t) => t.id)) + 1;
    setTabs([...tabs, newTab(id)]);
    show(id);
  };
  const close = (id: number) => {
    api.terminalClose(project.id, id).catch((e: Error) => setListProblem(e.message));
    const at = tabs.findIndex((t) => t.id === id);
    const rest = tabs.filter((t) => t.id !== id);
    setTabs(rest);
    if (!rest.length) { lastShown.delete(project.id); onClose(); return; }
    show(id === shown ? rest[Math.min(at, rest.length - 1)]!.id : shown);
  };

  const current = tabs.find((t) => t.id === shown);
  const problem = current?.problem || listProblem;
  return (
    <section className="terminal-panel" aria-label="Terminal">
      <div className="terminal-head row">
        <small className="clip" title={project.repoPath}>Your own shell (not sandboxed) · {project.repoPath}</small>
        <span className="links">
          {current?.ended && <button onClick={() => { change(current.id, { run: current.run + 1, ended: false, problem: '' }); setPicks((n) => n + 1); }}>New shell</button>}
          <button onClick={onClose}>Close</button>
        </span>
      </div>
      <div className="terminal-tabs">
        <div role="tablist" aria-label="Terminals">
          {tabs.map((t) => (
            <span key={t.id} className={t.id === shown ? 'terminal-tab on' : 'terminal-tab'}>
              <button role="tab" aria-selected={t.id === shown} onClick={() => show(t.id)}>Shell {t.id}</button>
              <button aria-label={`Close shell ${t.id}`} title={`Close shell ${t.id}`} onClick={() => close(t.id)}>×</button>
            </span>
          ))}
        </div>
        <button aria-label="New terminal" title="New terminal" disabled={!tabs.length || tabs.length >= TAB_LIMIT} onClick={add}>+</button>
      </div>
      {problem && <p className="warn" role="alert">{problem}</p>}
      <div className="terminal-stack">
        {/* Every tab stays drawn, so switching loses nothing; only the chosen one is visible. */}
        {tabs.map((t) => (
          <Shell key={`${t.id}:${t.run}`} projectId={project.id} tab={t.id} shown={t.id === shown} picks={picks}
            onEnded={() => change(t.id, { ended: true })} onProblem={(m) => change(t.id, { problem: m })} />
        ))}
      </div>
    </section>
  );
}

function Shell({ projectId, tab, shown, picks, onEnded, onProblem }: {
  projectId: string; tab: number; shown: boolean; picks: number; onEnded: () => void; onProblem: (message: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null); // set once the shell's output is drawn
  const isShown = useRef(shown);
  isShown.current = shown;
  const picked = useRef(picks); // nothing picked yet: the panel was restored, and leaves the keyboard where it is
  picked.current = picks;

  useEffect(() => { if (shown) terminal.current?.focus(); }, [shown, picks]);

  useEffect(() => {
    const el = box.current!;
    const style = getComputedStyle(el);
    // The minimum contrast keeps the standard colours readable on a light background too.
    const term = new Terminal({ fontFamily: style.getPropertyValue('--mono'), fontSize: 13, scrollback: 5000, minimumContrastRatio: 4.5, cursorBlink: true });
    const theme = () => {
      const { color, backgroundColor } = getComputedStyle(el);
      term.options.theme = { foreground: color, background: backgroundColor, cursor: color, selectionBackground: 'rgba(128, 128, 128, .35)' };
    };
    const fit = new FitAddon();
    term.loadAddon(fit);
    theme();
    // What is printed must not make links to click (OSC 8) or write to the clipboard (OSC 52).
    term.parser.registerOscHandler(8, () => true);
    term.parser.registerOscHandler(52, () => true);
    term.attachCustomKeyEventHandler((e) => {
      if (!e.ctrlKey || !e.shiftKey || (e.code !== 'KeyC' && e.code !== 'KeyV')) return true;
      // Copy: xterm puts its selection on the clipboard. Paste: left to the browser's own Ctrl+Shift+V, which xterm receives.
      if (e.code === 'KeyC') { e.preventDefault(); if (e.type === 'keydown') document.execCommand('copy'); }
      return false;
    });
    term.open(el);
    fit.fit();

    let view: { session: number; end: number } | null = null;
    let replaying = false;
    let live = true;
    const early: TerminalEvent[] = []; // arrived before we knew what the replay already holds
    const take = (e: TerminalEvent) => {
      if (e.session !== view!.session) return;
      if (e.type === 'terminal:exit') { onEnded(); term.write('\r\n[The shell ended.]\r\n'); } else if (e.end > view!.end) term.write(e.data);
    };
    const off = onEvent((e) => {
      if ((e.type !== 'terminal:data' && e.type !== 'terminal:exit') || e.projectId !== projectId || e.tab !== tab) return;
      if (view) take(e); else early.push(e);
    });
    const fail = (e: Error) => { if (live) onProblem(e.message); };
    // While old output is replayed, xterm's answers to questions in it must not be typed into the shell again.
    term.onData((data) => { if (!replaying) api.terminalWrite(projectId, tab, data).catch(fail); });
    term.onResize(({ cols, rows }) => { api.terminalResize(projectId, tab, cols, rows).catch(fail); });
    api.terminalOpen(projectId, tab, Math.max(term.cols, 2), term.rows).then((v) => {
      if (!live) return;
      view = v;
      replaying = true;
      term.write(v.replay, () => { replaying = false; });
      for (const e of early.splice(0)) take(e);
      terminal.current = term;
      if (isShown.current && picked.current) term.focus();
    }, fail);

    const focus = (on: boolean) => () => { void api.terminalFocus(on); };
    const gained = focus(true), lost = focus(false);
    term.textarea!.addEventListener('focus', gained);
    term.textarea!.addEventListener('blur', lost);
    const size = new ResizeObserver(() => fit.fit());
    size.observe(el);
    const looks = new MutationObserver(theme);
    looks.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    dark.addEventListener('change', theme);
    return () => {
      live = false;
      terminal.current = null;
      off();
      size.disconnect();
      looks.disconnect();
      dark.removeEventListener('change', theme);
      if (document.activeElement === term.textarea) lost(); // another tab's shell may be the focused one
      term.dispose();
    };
  }, []);

  return <div className={shown ? 'terminal-box' : 'terminal-box off'} ref={box} />;
}
