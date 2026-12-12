import { useEffect, useState } from 'react';
import type { OllamaPullState } from '../../shared/types';
import { api } from '../client';
import { Dialog } from '../hooks';
import { formatBytes } from './local-server';

// Local shapes for the import calls (the shared API carries the same fields).
interface Candidate { token: string; fileName: string; sizeBytes: number; freeBytes: number; suggestedName: string; ownServer: boolean }
interface ImportResult { name: string; capabilities: string[]; toolsSupported: boolean }
interface ImportApi {
  ollamaImportPick(): Promise<Candidate | null>;
  ollamaImportStart(arg: { token: string; name: string; confirm: true; overwrite?: boolean }): Promise<ImportResult>;
  ollamaImportCancel(): Promise<void>;
}
const importApi = api as unknown as ImportApi & { ollamaModelPullStatus(): Promise<OllamaPullState> };

const NAME_OK = /^[a-z0-9][a-z0-9._-]{0,63}(:[a-z0-9._-]{1,32})?$/;

const MESSAGES: Record<string, string> = {
  NOT_GGUF: 'That file is not a .gguf model file, so it was not imported.',
  TOO_LARGE: 'That file is larger than the free disk space, so it was not imported.',
  BAD_NAME: 'That model name is not allowed. Use lowercase letters, digits, dots, dashes and underscores.',
  SERVER_NOT_RUNNING: 'The local server is not running. Start Ollama, then try again.',
  IMPORT_FAILED: 'Importing the file failed. Nothing was added.',
  CANCELLED: 'Importing was cancelled. Nothing was added.',
};
function codeOf(e: unknown): string | null {
  const m = (e as Error).message ?? '';
  return Object.keys(MESSAGES).concat('NAME_EXISTS').find((c) => m.includes(c)) ?? null;
}

/** "Add your own model (.gguf)": pick a file, confirm the copy, import with progress. */
export function OllamaImport({ onChanged }: { onChanged: () => Promise<void> }) {
  const [cand, setCand] = useState<Candidate | null>(null);
  const [name, setName] = useState('');
  const [working, setWorking] = useState<string | null>(null); // model name while importing
  const [progress, setProgress] = useState<OllamaPullState | null>(null);
  const [error, setError] = useState('');
  const [clash, setClash] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    if (!working) return;
    let live = true;
    const timer = setInterval(() => {
      void importApi.ollamaModelPullStatus().then((s) => { if (live) setProgress(s); }, () => {});
    }, 300);
    return () => { live = false; clearInterval(timer); };
  }, [working]);

  const pick = async () => {
    setError(''); setResult(null); setPicking(true);
    try {
      const c = await importApi.ollamaImportPick();
      if (c) { setCand(c); setName(c.suggestedName); setClash(false); }
    } catch (e) { setError(codeOf(e) ? MESSAGES[codeOf(e)!] ?? (e as Error).message : (e as Error).message); }
    finally { setPicking(false); }
  };

  const start = async (overwrite: boolean) => {
    if (!cand) return;
    const wanted = name.trim();
    setError(''); setResult(null); setProgress(null); setClash(false);
    setWorking(wanted);
    try {
      const r = await importApi.ollamaImportStart({ token: cand.token, name: wanted, confirm: true, ...(overwrite ? { overwrite: true } : {}) });
      setResult(r); setCand(null);
      await onChanged();
    } catch (e) {
      const code = codeOf(e);
      if (code === 'NAME_EXISTS') setClash(true);
      else { setError(code ? MESSAGES[code]! : (e as Error).message); setCand(code === 'BAD_NAME' || code === 'TOO_LARGE' ? cand : null); }
    } finally { setWorking(null); }
  };

  const nameValid = NAME_OK.test(name.trim());
  const fits = cand ? cand.sizeBytes <= cand.freeBytes : false;
  const dialogOpen = cand !== null && working === null;

  return <>
    <h4>Add your own model</h4>
    <p className="hint">Use a model file (.gguf) you already have. It is copied into the local model store.</p>
    <div className="key">
      <button type="button" disabled={picking || working !== null} onClick={pick}>Add your own model (.gguf)</button>
    </div>
    {error && <p className="warn" role="alert">{error}</p>}
    {working && <div className="install-progress">
      <progress aria-label="Model import progress" max={progress?.totalBytes || undefined} value={progress?.totalBytes ? progress.completedBytes : undefined} />
      <span className="hint">Importing {working}{progress?.totalBytes ? ` (${formatBytes(progress.completedBytes)} of ${formatBytes(progress.totalBytes)})` : ''}</span>
      <button type="button" onClick={() => { void importApi.ollamaImportCancel(); }}>Cancel import</button>
    </div>}
    {result && <div role="status">
      <p className="hint">Imported {result.name}.</p>
      {!result.toolsSupported && <p className="warn">This model can't use tools. Imported files often have no chat template. The Built-in runtime can't use it.</p>}
    </div>}
    {dialogOpen && cand && <Dialog title="Add your own model" onClose={() => setCand(null)}>
      <dl className="facts">
        <dt>File</dt><dd>{cand.fileName}</dd>
        <dt>Size</dt><dd>{formatBytes(cand.sizeBytes)}</dd>
        <dt>Free disk space</dt><dd>{formatBytes(cand.freeBytes)}</dd>
      </dl>
      <label>Model name
        <input aria-label="Imported model name" value={name} aria-invalid={!nameValid} onChange={(e) => { setName(e.target.value); setClash(false); }} />
      </label>
      {!nameValid && <p className="warn" role="alert">Use lowercase letters, digits, dots, dashes and underscores (up to 64 characters).</p>}
      <p>The file is copied into the local model store, so it uses {formatBytes(cand.sizeBytes)} of extra disk space. The original file is left untouched.</p>
      {cand.ownServer && <p>The model will be added to your own Ollama's store.</p>}
      {!fits && <p className="warn" role="alert">This file is bigger than the free disk space.</p>}
      {clash && <p className="warn" role="alert">A model named {name.trim()} already exists. Replace it or choose another name.</p>}
      <div className="actions">
        <button type="button" onClick={() => setCand(null)}>Cancel</button>
        {clash && <button type="button" disabled={!nameValid || !fits} onClick={() => start(true)}>Replace it</button>}
        <button type="button" className="primary" disabled={!nameValid || !fits} onClick={() => start(false)}>Import model</button>
      </div>
    </Dialog>}
  </>;
}
