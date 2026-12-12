import { useEffect, useRef, useState } from 'react';
import type { OllamaCuratedModel, OllamaFit, OllamaModelDetails, OllamaModelInfo, OllamaPullState } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';
import { formatBytes } from './local-server';
import { OllamaImport } from './ollama-import';

const pulling = (s: OllamaPullState | null) => s !== null && s.phase === 'pulling';

/** Models in the local Ollama server: list, details, download and delete. Shown only while the server runs. */
export function OllamaModels() {
  const [models, setModels] = useState<OllamaModelInfo[] | null>(null);
  const [details, setDetails] = useState<OllamaModelDetails | null>(null);
  const [toDelete, setToDelete] = useState<OllamaModelInfo | null>(null);
  const [pull, setPull] = useState<OllamaPullState | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [choice, setChoice] = useState('');
  const [curated, setCurated] = useState<{ models: OllamaCuratedModel[]; fits: Record<string, OllamaFit> } | null>(null);
  const { busy, act } = useAction();

  const latest = useRef(0);
  // Only the newest call may change the screen, so overlapping loads cannot overwrite newer data.
  // keepError: a successful refresh must not hide a failure message that is already shown.
  const load = async (keepError = false) => {
    const mine = ++latest.current;
    try {
      const list = await api.ollamaModelList();
      if (mine !== latest.current) return;
      setModels(list); if (!keepError) setError('');
    } catch (e) { if (mine === latest.current) setError((e as Error).message); }
  };
  useEffect(() => {
    void load();
    void api.ollamaModelPullStatus().then(setPull, () => {});
  }, []);

  // The recommended list is optional: if it cannot load, the free-text box still works.
  // Fits depend on free disk space, so reload whenever the installed list changes (after a download or delete).
  const installedKey = models ? models.map((m) => m.name).sort().join('\n') : null;
  useEffect(() => {
    if (installedKey === null) return;
    let live = true;
    void api.ollamaCurated().then((c) => { if (live) setCurated(c); }, () => {});
    return () => { live = false; };
  }, [installedKey]);
  const base = (n: string) => (n.endsWith(':latest') ? n.slice(0, -7) : n);
  const installed = new Set((models ?? []).map((m) => base(m.name)));

  const active = pulling(pull);
  // While downloading, ask how far it got about twice a second.
  useEffect(() => {
    if (!active) return;
    let live = true;
    const timer = setInterval(() => {
      void api.ollamaModelPullStatus().then((s) => {
        if (!live) return;
        setPull(s);
        if (s.phase !== 'pulling') void load();
      }, () => {});
    }, 500);
    return () => { live = false; clearInterval(timer); };
  }, [active]);

  const download = () => {
    const wanted = choice || name.trim();
    if (!wanted) return;
    setPull({ phase: 'pulling', model: wanted, status: 'Starting', completedBytes: 0, totalBytes: 0 });
    setName(''); setChoice('');
    // Resolves when the download starts or ends; the poll above shows progress and the result either way.
    api.ollamaModelPull({ confirm: true, name: wanted }).then(
      async () => { setPull(await api.ollamaModelPullStatus()); await load(); },
      (e: Error) => setPull({ phase: 'error', model: wanted, status: '', completedBytes: 0, totalBytes: 0, error: e.message }),
    );
  };

  const remove = (m: OllamaModelInfo) => act(async () => {
    try {
      await api.ollamaModelDelete({ confirm: true, name: m.name });
    } finally {
      // Success or failure: close the dialog and refresh the list. A failure's message is shown by act().
      setToDelete(null);
      await load(true);
    }
  });

  return <>
    <h4>Installed models</h4>
    {error && <p className="warn" role="alert">{error}</p>}
    {models && models.length === 0 && <p className="hint">No models installed</p>}
    {models && models.length > 0 && <ul className="plain">
      {models.map((m) => <li key={m.name} className="key model-row">
        <span>{m.name} <span className="hint">{formatBytes(m.sizeBytes)}</span></span>
        <button type="button" aria-label={`Details ${m.name}`} disabled={busy} onClick={() => act(async () => setDetails(await api.ollamaModelShow({ name: m.name })))}>Details</button>
        <button type="button" aria-label={`Delete ${m.name}`} disabled={busy || (active && pull?.model === m.name)} onClick={() => setToDelete(m)}>Delete</button>
      </li>)}
    </ul>}
    <h4>Download a model</h4>
    <p className="hint">Downloads contact the model registry once. Your code never leaves this computer.</p>
    {curated && curated.models.length > 0 && <ul className="plain curated" role="radiogroup" aria-label="Recommended models">
      {curated.models.map((m) => {
        const fit = curated.fits[m.name];
        const have = installed.has(base(m.name));
        return <li key={m.name} className="curated-row">
          <label>
            <input type="radio" name="curated-model" checked={choice === m.name} disabled={active || have}
              onChange={() => { setChoice(m.name); setName(''); }} />
            {' '}<strong>{m.label}</strong> <span className="hint">{m.name}</span>
            {have && <> <span className="hint curated-installed">Installed</span></>}
          </label>
          {have ? <div className="hint">{m.note}</div> : <><div className="hint">
            Download {formatBytes(m.downloadBytes)} · needs about {m.approxMemoryGb} GB of memory · {m.note}
          </div>
          {fit && <div className="hint">
            <span className={fit.diskOk === false ? 'fit-warn' : ''}>{fit.diskOk === null ? 'Disk space unknown' : fit.diskOk ? 'Disk: enough free space' : 'Disk: not enough free space'}</span>
            {' · '}
            <span className={fit.ramOk ? '' : 'fit-warn'}>{fit.ramOk ? 'RAM: fits' : 'RAM: may be too small'}</span>
            {' · '}
            {fit.gpu === 'gpu' ? 'Runs on GPU' : fit.gpu === 'cpu' ? 'Runs on CPU (slower)' : 'GPU not detected'}
          </div>}</>}
        </li>;
      })}
    </ul>}
    <div className="key single">
      <input aria-label="Model name" placeholder="Other model name, such as llama3.2" value={name} disabled={active}
        onChange={(e) => { setName(e.target.value); if (e.target.value) setChoice(''); }} onKeyDown={(e) => { if (e.key === 'Enter' && !active) download(); }} />
      <button type="button" disabled={active || !(choice || name.trim())} onClick={download}>Download model</button>
    </div>
    {name.trim() && <p className="hint fit-warn">This model may not support tools, which agents need. No size or fit check is done for models you name yourself.</p>}
    {active && pull && <div className="install-progress">
      <progress aria-label="Model download progress" max={pull.totalBytes || undefined} value={pull.totalBytes ? pull.completedBytes : undefined} />
      <span className="hint">{pull.model}: {pull.status || 'Downloading'}
        {pull.totalBytes ? ` (${formatBytes(pull.completedBytes)} of ${formatBytes(pull.totalBytes)})` : ''}</span>
      <button type="button" onClick={() => { void api.ollamaModelPullCancel(); }}>Cancel download</button>
    </div>}
    {pull?.phase === 'error' && <p className="warn" role="alert">Downloading {pull.model} failed: {pull.error}</p>}
    {pull?.phase === 'cancelled' && <p className="hint">Downloading {pull.model} was cancelled.</p>}
    {pull?.phase === 'done' && <p className="hint">Downloaded {pull.model}.</p>}

    <OllamaImport disabled={active} onChanged={() => load(true)} />

    {details && <Dialog title={`Model ${details.name}`} onClose={() => setDetails(null)}>
      <dl className="facts">
        <dt>Size</dt><dd>{formatBytes(details.sizeBytes)}</dd>
        {details.family && <><dt>Family</dt><dd>{details.family}</dd></>}
        {details.parameterSize && <><dt>Parameters</dt><dd>{details.parameterSize}</dd></>}
        {details.quantization && <><dt>Quantization</dt><dd>{details.quantization}</dd></>}
        {details.format && <><dt>Format</dt><dd>{details.format}</dd></>}
        {details.contextLength !== undefined && <><dt>Context length</dt><dd>{details.contextLength}</dd></>}
        {details.capabilities.length > 0 && <><dt>Capabilities</dt><dd>{details.capabilities.join(', ')}</dd></>}
      </dl>
      {details.license && <pre className="license">{details.license.slice(0, 2000)}</pre>}
      <div className="actions"><button type="button" onClick={() => setDetails(null)}>Close</button></div>
    </Dialog>}

    {toDelete && <Dialog title="Delete model" onClose={() => setToDelete(null)}>
      <p>Delete <strong>{toDelete.name}</strong>? Frees {formatBytes(toDelete.sizeBytes)}. You can download it again later.</p>
      <div className="actions">
        <button type="button" onClick={() => setToDelete(null)}>Cancel</button>
        <button type="button" className="primary" disabled={busy} onClick={() => remove(toDelete)}>Delete model</button>
      </div>
    </Dialog>}
  </>;
}
