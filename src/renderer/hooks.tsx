import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { onEvent } from './client';

/** Shows an error to the user. */
export const ErrorContext = createContext<(message: string) => void>(() => {});

/** Runs something async, reporting failure and ignoring clicks while it is busy. */
export function useAction() {
  const report = useContext(ErrorContext);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const act = useCallback(async (fn: () => Promise<unknown>) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    try { await fn(); report(''); } catch (e) { report((e as Error).message); } finally { locked.current = false; setBusy(false); }
  }, [report]);
  return { busy, act };
}

/** Loads something, and again whenever the app's state changes. key = what it is about. */
export function useLive<T>(key: string, load: () => Promise<T>): T | null {
  const report = useContext(ErrorContext);
  const [data, setData] = useState<T | null>(null);
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    let live = true;
    let newest = 0; // answers can arrive out of order
    const go = () => {
      const mine = ++newest;
      latest.current().then((d) => { if (live && mine === newest) setData(() => d); }, (e: Error) => { if (live) report(e.message); });
    };
    go();
    const stop = onEvent((e) => { if (e.type === 'changed') go(); });
    return () => { live = false; stop(); };
  }, [key, report]);
  return data;
}

/** Loads something once. */
export function useOnce<T>(load: () => Promise<T>): T | null {
  const report = useContext(ErrorContext);
  const [data, setData] = useState<T | null>(null);
  useEffect(() => { void load().then((d) => setData(() => d), (e: Error) => report(e.message)); }, []);
  return data;
}

/** A number box. Keeps what is typed, and reports null while it is empty. */
export function NumberInput({ value, onChange, ...rest }: { value: number | null; onChange: (n: number | null) => void } &
  Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'>) {
  return <input type="number" min={0} step="any" {...rest} defaultValue={value ?? ''}
    onChange={(e) => onChange(e.target.value === '' ? null : e.target.valueAsNumber)} />;
}

export function Dialog(props: { title: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (!ref.current!.open) ref.current!.showModal(); }, []);
  return (
    <dialog ref={ref} aria-label={props.title} onCancel={(e) => { e.preventDefault(); props.onClose(); }}>
      <h2>{props.title}</h2>
      {props.children}
    </dialog>
  );
}
