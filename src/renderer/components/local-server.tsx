import { useEffect, useState } from 'react';
import type { LocalServerStatus } from '../../shared/api';
import type { OllamaInstallPlan, OllamaInstallState, OllamaRemovePlan } from '../../shared/types';
import { api } from '../client';
import { Dialog, useAction } from '../hooks';
import { OllamaModels } from './ollama-models';

const LABEL = { 'not-installed': 'Not installed', installed: 'Installed, not running', running: 'Running' } as const;
const PHASE = { idle: 'Starting', downloading: 'Downloading', verifying: 'Checking the download', unpacking: 'Unpacking' } as const;

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(0)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

/** Status, Start and Stop for the local Ollama server, and installing it when it is missing. */
export function LocalServerControl({ reload }: { reload: () => Promise<void> }) {
  const [status, setStatus] = useState<LocalServerStatus | null>(null);
  const [plan, setPlan] = useState<OllamaInstallPlan | null>(null);
  const [install, setInstall] = useState<OllamaInstallState | null>(null);
  const { busy, act } = useAction();
  const refresh = async () => { setStatus(await api.localServerStatus()); await reload(); };
  useEffect(() => { void api.localServerStatus().then(setStatus, () => {}); }, []);
  const run = (call: () => Promise<LocalServerStatus>) => act(async () => { setStatus(await call()); await reload(); });
  const installing = install !== null && ['idle', 'downloading', 'verifying', 'unpacking'].includes(install.phase);

  // While installing, ask how far it got about twice a second.
  useEffect(() => {
    if (!installing) return;
    let live = true;
    const timer = setInterval(() => {
      void api.localServerInstallStatus().then((s) => {
        if (!live) return;
        setInstall(s);
        if (s.phase === 'done') void refresh();
      }, () => {});
    }, 500);
    return () => { live = false; clearInterval(timer); };
  }, [installing]);

  const openPlan = () => act(async () => {
    const p = await api.localServerInstallPlan();
    if (p.alreadyInstalled) { await refresh(); return; }
    setPlan(p);
  });
  const confirm = () => {
    if (!plan?.version || !plan.sha256) return;
    const { version, sha256 } = plan;
    setPlan(null);
    setInstall({ phase: 'idle', receivedBytes: 0, totalBytes: 0 });
    // Resolves when the install STARTS, not when it ends; the poll above shows progress and the final result.
    // The app refuses if the newest release is no longer the one shown, so the person reviews the new one.
    api.localServerInstall({ confirm: true, version, sha256 }).then(
      async () => { setInstall(await api.localServerInstallStatus()); await refresh(); },
      async (e: Error) => {
        setInstall({ phase: 'error', receivedBytes: 0, totalBytes: 0, error: e.message });
        try {
          const p = await api.localServerInstallPlan();
          if (!p.alreadyInstalled) setPlan(p);
        } catch { /* the error above is already shown */ }
      },
    );
  };

  const [removePlan, setRemovePlan] = useState<OllamaRemovePlan | null>(null);
  const [removeError, setRemoveError] = useState('');
  const [canRemove, setCanRemove] = useState(false);
  useEffect(() => {
    void api.ollamaRemovePlan().then((p) => setCanRemove(p.removable), () => setCanRemove(false));
  }, [status?.state]);
  const openRemove = () => act(async () => { setRemoveError(''); setRemovePlan(await api.ollamaRemovePlan()); });
  const confirmRemove = () => act(async () => {
    try {
      await api.ollamaRemove({ confirm: true });
      setRemovePlan(null);
      setCanRemove(false);
      await refresh();
    } catch (e) { setRemoveError((e as Error).message); }
  });

  return <>
    <h3>Ollama (this computer)</h3>
    <p className="hint">Runs models on this computer, on this computer only (127.0.0.1). {status ? LABEL[status.state] : 'Checking…'}
      {status?.state === 'running' && !status.startedByApp ? ' (started outside hello world, so hello world will not stop it)' : ''}.</p>
    <div className="key single">
      <button type="button" disabled={busy || !status || status.state !== 'installed'} onClick={() => run(() => api.localServerStart())}>Start Ollama</button>
      <button type="button" disabled={busy || !status?.startedByApp} onClick={() => run(() => api.localServerStop())}>Stop Ollama</button>
      <button type="button" disabled={busy} onClick={() => act(refresh)}>Check again</button>
      {status?.state === 'not-installed' && !installing &&
        <button type="button" disabled={busy} onClick={openPlan}>Install Ollama</button>}
      {canRemove && !installing &&
        <button type="button" disabled={busy} onClick={openRemove}>Remove local models and Ollama</button>}
    </div>
    {status?.state === 'not-installed' && <p className="hint">The local server is not reachable, so agents that use it cannot run until Ollama is installed again.</p>}
    {removePlan && <Dialog title="Remove local models and Ollama" onClose={() => setRemovePlan(null)}>
      {removePlan.removable ? <>
        <p>This deletes the folder <code>{removePlan.folder}</code> and everything in it:</p>
        <ul>{removePlan.items.map((i) => <li key={i}>{i}</li>)}</ul>
        <p>Space freed: {formatBytes(removePlan.bytes)}.</p>
        {removePlan.willStopServer && <p>The running Ollama server will be stopped first.</p>}
        <p>An Ollama you installed yourself, and its models, are never touched.</p>
      </> : <p>{removePlan.reason ?? 'There is nothing hello world can remove.'}</p>}
      {removeError && <p className="warn" role="alert">{removeError}</p>}
      <div className="actions">
        <button type="button" onClick={() => setRemovePlan(null)}>Cancel</button>
        <button type="button" className="primary" disabled={busy || !removePlan.removable} onClick={confirmRemove}>Remove</button>
      </div>
    </Dialog>}
    {status?.state === 'running' && <OllamaModels />}
    {installing && install && <div className="install-progress">
      <progress aria-label="Ollama install progress" max={install.totalBytes || undefined} value={install.totalBytes ? install.receivedBytes : undefined} />
      <span className="hint">{PHASE[install.phase as keyof typeof PHASE]}
        {install.totalBytes ? `: ${formatBytes(install.receivedBytes)} of ${formatBytes(install.totalBytes)}` : ''}</span>
      <button type="button" onClick={() => { void api.localServerInstallCancel(); }}>Cancel install</button>
    </div>}
    {install?.phase === 'error' && <p className="warn" role="alert">Installing Ollama failed: {install.error}</p>}
    {install?.phase === 'cancelled' && <p className="hint">Installing Ollama was cancelled.</p>}
    {plan && <Dialog title="Install Ollama" onClose={() => setPlan(null)}>
      <dl className="facts">
        {plan.version && <><dt>Version</dt><dd>{plan.version}</dd></>}
        {plan.file && <><dt>File</dt><dd>{plan.file}</dd></>}
        {plan.hosts && <><dt>Downloaded from</dt><dd>{plan.hosts.join(', ')}</dd></>}
        {plan.sizeBytes !== undefined && <><dt>Download size</dt><dd>{formatBytes(plan.sizeBytes)}</dd></>}
        {plan.diskNeededBytes !== undefined && <><dt>Disk space needed</dt><dd>{formatBytes(plan.diskNeededBytes)}</dd></>}
      </dl>
      <p>It is installed in your hello world data folder (<code>ollama</code> inside it), without root.</p>
      <p>The download is checked against the checksum published with the release, and both places that publish it must agree.
        This would not catch a release that was itself tampered with.</p>
      <div className="actions">
        <button type="button" onClick={() => setPlan(null)}>Cancel</button>
        <button type="button" className="primary" disabled={!plan.version || !plan.sha256} onClick={confirm}>Download and install</button>
      </div>
    </Dialog>}
  </>;
}
