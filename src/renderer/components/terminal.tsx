/** The panel with the user's own shell for a project. The shell runs in the main process; this only draws it and passes typing on. */
import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { AppEvent } from '../../shared/api';
import type { Project } from '../../shared/types';
import { api, onEvent } from '../client';

type TerminalEvent = Extract<AppEvent, { type: 'terminal:data' | 'terminal:exit' }>;

export function TerminalPanel({ project, onClose }: { project: Project; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [run, setRun] = useState(0); // a new number asks for a new shell
  const [ended, setEnded] = useState(false);
  const [problem, setProblem] = useState('');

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
      if (e.type === 'terminal:exit') { setEnded(true); term.write('\r\n[The shell ended.]\r\n'); } else if (e.end > view!.end) term.write(e.data);
    };
    const off = onEvent((e) => {
      if ((e.type !== 'terminal:data' && e.type !== 'terminal:exit') || e.projectId !== project.id) return;
      if (view) take(e); else early.push(e);
    });
    const fail = (e: Error) => { if (live) setProblem(e.message); };
    // While old output is replayed, xterm's answers to questions in it must not be typed into the shell again.
    term.onData((data) => { if (!replaying) api.terminalWrite(project.id, data).catch(fail); });
    term.onResize(({ cols, rows }) => { api.terminalResize(project.id, cols, rows).catch(fail); });
    setEnded(false);
    setProblem('');
    api.terminalOpen(project.id, Math.max(term.cols, 2), term.rows).then((v) => {
      if (!live) return;
      view = v;
      replaying = true;
      term.write(v.replay, () => { replaying = false; });
      for (const e of early.splice(0)) take(e);
      term.focus();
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
      off();
      size.disconnect();
      looks.disconnect();
      dark.removeEventListener('change', theme);
      lost();
      term.dispose();
    };
  }, [project.id, run]);

  return (
    <section className="terminal-panel" aria-label="Terminal">
      <div className="terminal-head row">
        <small className="clip" title={project.repoPath}>Your own shell (not sandboxed) · {project.repoPath}</small>
        <span className="links">
          {ended && <button onClick={() => setRun((n) => n + 1)}>New shell</button>}
          <button onClick={onClose}>Close</button>
        </span>
      </div>
      {problem && <p className="warn" role="alert">{problem}</p>}
      <div className="terminal-box" ref={box} />
    </section>
  );
}
