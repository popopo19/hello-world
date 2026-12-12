import { useEffect, useState } from 'react';
import { api } from '../client';
import { MODELS } from './runtime';

export const LOCAL_OLLAMA = 'ollama';

/** True/false when known, null when unknown or the server is down, 'pending' while a check is waiting or running. */
export type ToolSupport = boolean | null | 'pending';

type Servers = { id: string; baseUrl: string }[];

/** True when the provider is the local Ollama server: the built-in `ollama` id, or a custom server on a loopback address. */
export function isLocalOllama(provider: string, servers: Servers = []): boolean {
  if (provider === LOCAL_OLLAMA) return true;
  const s = servers.find((x) => x.id === provider);
  if (!s) return false;
  try {
    const h = new URL(s.baseUrl.includes('://') ? s.baseUrl : 'http://' + s.baseUrl).hostname.replace(/^\[|\]$/g, '');
    return (h === 'localhost' || h === '127.0.0.1' || h === '::1') && (new URL(s.baseUrl.includes('://') ? s.baseUrl : 'http://' + s.baseUrl).port || '11434') === '11434';
  } catch { return false; }
}

/** Looks up tool support for a model on the local Ollama server. Null while unknown or if the server is down. */
export function useToolSupport(local: boolean, model: string): ToolSupport {
  const [state, setState] = useState<{ key: string; value: boolean | null }>({ key: '', value: null });
  const key = model.trim();
  useEffect(() => {
    if (!local || !key) return;
    let live = true;
    const t = setTimeout(() => {
      api.ollamaCapabilities(key).then(
        (r) => { if (live) setState({ key, value: r.supportsTools }); },
        () => { if (live) setState({ key, value: null }); },
      );
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [local, key]);
  if (!local || !key) return null;
  return state.key === key ? state.value : 'pending';
}

/** Model input with suggestions: installed Ollama models for the local server, else the known list. Free text always works. */
export function ModelField({ provider, local, value, onChange, builtin, supportsTools }: {
  provider: string; local: boolean; value: string; onChange: (v: string) => void; builtin: boolean; supportsTools: ToolSupport;
}) {
  const [installed, setInstalled] = useState<string[]>([]);
  useEffect(() => {
    setInstalled([]);
    if (!local) return;
    let live = true;
    api.ollamaModelList().then((l) => { if (live) setInstalled(l.map((m) => m.name)); }, () => {}); // server down: free text only
    return () => { live = false; };
  }, [local]);
  const suggestions = local ? installed : MODELS[provider] ?? [];
  return (
    <label className="field"><span>Model</span>
      <input required list="models" value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={builtin && supportsTools === false} />
      <datalist id="models">{suggestions.map((m) => <option key={m} value={m} />)}</datalist>
      {builtin && supportsTools === false && (
        <small role="alert">This model does not support tools, and the Built-in runtime needs them to work on files. Choose another model, or another runtime.</small>
      )}
      {builtin && supportsTools === 'pending' && <small>Checking…</small>}
      {supportsTools === null && local && value.trim() !== '' && (
        <small>Could not check whether this model supports tools.</small>
      )}
    </label>
  );
}
