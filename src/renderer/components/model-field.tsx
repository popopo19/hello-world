import { useEffect, useState } from 'react';
import { api } from '../client';
import { MODELS } from './runtime';

export const LOCAL_OLLAMA = 'ollama';

/** True when the chosen model is known to lack tool support and the runtime needs it. */
export type ToolSupport = boolean | null;

/** Looks up tool support for a model on the local Ollama server. Null while unknown or if the server is down. */
export function useToolSupport(provider: string, model: string): ToolSupport {
  const [state, setState] = useState<{ key: string; value: ToolSupport }>({ key: '', value: null });
  const key = `${provider}\n${model}`;
  useEffect(() => {
    if (provider !== LOCAL_OLLAMA || !model.trim()) return;
    let live = true;
    const t = setTimeout(() => {
      api.ollamaCapabilities(model.trim()).then(
        (r) => { if (live) setState({ key, value: r.supportsTools }); },
        () => { if (live) setState({ key, value: null }); },
      );
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [provider, model]);
  return provider === LOCAL_OLLAMA && state.key === key ? state.value : null;
}

/** Model input with suggestions: installed Ollama models for the local server, else the known list. Free text always works. */
export function ModelField({ provider, value, onChange, builtin, supportsTools }: {
  provider: string; value: string; onChange: (v: string) => void; builtin: boolean; supportsTools: ToolSupport;
}) {
  const [installed, setInstalled] = useState<string[]>([]);
  useEffect(() => {
    setInstalled([]);
    if (provider !== LOCAL_OLLAMA) return;
    let live = true;
    api.ollamaModelList().then((l) => { if (live) setInstalled(l.map((m) => m.name)); }, () => {}); // server down: free text only
    return () => { live = false; };
  }, [provider]);
  const suggestions = provider === LOCAL_OLLAMA ? installed : MODELS[provider] ?? [];
  return (
    <label className="field"><span>Model</span>
      <input required list="models" value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={builtin && supportsTools === false} />
      <datalist id="models">{suggestions.map((m) => <option key={m} value={m} />)}</datalist>
      {builtin && supportsTools === false && (
        <small role="alert">This model does not support tools, and the Built-in runtime needs them to work on files. Choose another model, or another runtime.</small>
      )}
      {supportsTools === null && provider === LOCAL_OLLAMA && value.trim() !== '' && (
        <small>Could not check whether this model supports tools.</small>
      )}
    </label>
  );
}
