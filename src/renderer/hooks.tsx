import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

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
    try { await fn(); } catch (e) { report((e as Error).message); } finally { locked.current = false; setBusy(false); }
  }, [report]);
  return { busy, act };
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
