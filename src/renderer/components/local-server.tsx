import { useEffect, useState } from 'react';
import type { LocalServerStatus } from '../../shared/api';
import { api } from '../client';
import { useAction } from '../hooks';

const LABEL = { 'not-installed': 'Not installed', installed: 'Installed, not running', running: 'Running' } as const;

/** Status, Start and Stop for the local Ollama server. */
export function LocalServerControl({ reload }: { reload: () => Promise<void> }) {
  const [status, setStatus] = useState<LocalServerStatus | null>(null);
  const { busy, act } = useAction();
  const refresh = async () => { setStatus(await api.localServerStatus()); await reload(); };
  useEffect(() => { void api.localServerStatus().then(setStatus, () => {}); }, []);
  const run = (call: () => Promise<LocalServerStatus>) => act(async () => { setStatus(await call()); await reload(); });
  return <>
    <h3>Ollama (this computer)</h3>
    <p className="hint">Runs models on this computer, on this computer only (127.0.0.1). {status ? LABEL[status.state] : 'Checking…'}
      {status?.state === 'running' && !status.startedByApp ? ' (started outside friendship, so friendship will not stop it)' : ''}.</p>
    <div className="key">
      <button type="button" disabled={busy || !status || status.state !== 'installed'} onClick={() => run(() => api.localServerStart())}>Start Ollama</button>
      <button type="button" disabled={busy || !status?.startedByApp} onClick={() => run(() => api.localServerStop())}>Stop Ollama</button>
      <button type="button" disabled={busy} onClick={() => act(refresh)}>Check again</button>
    </div>
  </>;
}
