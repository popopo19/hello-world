import { useEffect, useState } from 'react';
import type { OllamaImportCandidate as Candidate, OllamaImportProgress, OllamaImportResult as ImportResult } from '../../shared/types';
import { api, onEvent } from '../client';
import { Dialog } from '../hooks';
import { formatBytes } from './local-server';

const importApi = api;

// Copy of the rule in src/core/ollama-import.ts (validateImportName): keep in sync.
const MAX_NAME = 64;
const NAME_RE = /^[a-z0-9][a-z0-9._-]*(:[a-z0-9][a-z0-9._-]*)?$/;
const nameOk = (n: string) => n.length > 0 && n.length <= MAX_NAME && !n.includes('..') && NAME_RE.test(n);
/** Same headroom as DISK_MARGIN in src/core/ollama-import.ts. */
const DISK_MARGIN = 64 * 1024 * 1024;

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
  return Object.keys(MESSAGES).concat('NAME_EXISTS', 'REFUSED').find((c) => m.includes(`${c}:`)) ?? null;
}
/** The text after "CODE: " when the error carries one. */
function textOf(e: unknown): string {
  return ((e as Error).message ?? '').replace(/^(?:Error invoking[^:]*: )?(?:Error: )?[A-Z_]+: /, '');
}
function describe(e: unknown): string {
  const c = codeOf(e);
  if (c === 'REFUSED') return textOf(e);
  return c ? MESSAGES[c]! : (e as Error).message;
}

/** "Add your own model (.gguf)": pick a file, confirm the copy, import with progress. */
export function OllamaImport({ onChanged, disabled = false }: { onChanged: () => Promise<void>; disabled?: boolean }) {
  const [cand, setCand] = useState<Candidate | null>(null);
  const [name, setName] = useState('');
  const [working, setWorking] = useState<string | null>(null); // model name while importing
  const [progress, setProgress] = useState<OllamaImportProgress | null>(null);
  const [error, setError] = useState('');
  const [clash, setClash] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    if (!working) return;
    return onEvent((e) => { if (e.type === 'ollama:import-progress') setProgress(e.progress); });
  }, [working]);

  const pick = async () => {
    setError(''); setResult(null); setPicking(true);
    try {
      const c = await importApi.ollamaImportPick();
      if (c) { setCand(c); setName(c.suggestedName); setClash(false); }
    } catch (e) { setError(describe(e)); }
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
      else {
        setError(describe(e));
        // The token stays valid after these, so the dialog stays open for a retry.
        setCand(code === 'BAD_NAME' || code === 'TOO_LARGE' || code === 'SERVER_NOT_RUNNING' ? cand : null);
      }
    } finally { setWorking(null); }
  };

  const nameValid = nameOk(name.trim());
  const fits = cand ? cand.sizeBytes + DISK_MARGIN <= cand.freeBytes : false;
  const dialogOpen = cand !== null && working === null;

  return <>
    <h4>Add your own model</h4>
    <p className="hint">Use a model file (.gguf) you already have. It is copied into the local model store.</p>
    <div className="key single">
      <button type="button" disabled={disabled || picking || working !== null} onClick={pick}>Add your own model (.gguf)</button>
    </div>
    {error && <p className="warn" role="alert">{error}</p>}
    {working && <div className="install-progress">
      <progress aria-label="Model import progress" max={progress?.total || undefined} value={progress?.total ? progress.completed : undefined} />
      <span className="hint">Importing {working}{progress?.total ? ` (${progress.status}: ${formatBytes(progress.completed)} of ${formatBytes(progress.total)})` : progress ? ` (${progress.status})` : ''}</span>
      <button type="button" onClick={() => { void importApi.ollamaImportCancel(); }}>Cancel import</button>
    </div>}
    {result && <div role="status">
      <p className="hint">Imported {result.name}.</p>
      {!result.toolsSupported && <p className="warn">This model can't use tools. Imported files often have no chat template. The Built-in runtime can't use it.</p>}
      {result.note && <p className="hint">{result.note}</p>}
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
