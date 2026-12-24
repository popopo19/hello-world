import { useEffect, useState } from 'react';
import { api } from '../client';
import { MODELS, MODEL_NOTES } from './runtime';

export { LOCAL_OLLAMA, isLocalOllama } from '../../shared/local-ollama';

/** True/false when known, null when unknown or the server is down, 'pending' while a check is waiting or running. */
export type ToolSupport = boolean | null | 'pending';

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

const OTHER = '__other__';

/**
 * Dropdown of installed Ollama models for the local server, else the known list, with "Other…" for typing any id.
 * With no list (none known, server down or still loading) it is a text box. The value is never changed for the user.
 */
export function ModelField({ provider, local, value, onChange, builtin, codex = false, supportsTools, label = 'Model', hint }: {
  provider: string; local: boolean; value: string; onChange: (v: string) => void; builtin: boolean; codex?: boolean; supportsTools: ToolSupport;
  label?: string; hint?: string;
}) {
  const [installed, setInstalled] = useState<string[]>([]);
  useEffect(() => {
    setInstalled([]);
    if (!local) return;
    let live = true;
    api.ollamaModelList().then((l) => { if (live) setInstalled(l.map((m) => m.name)); }, () => {}); // server down: free text only
    return () => { live = false; };
  }, [local]);
  const models = local ? installed : MODELS[provider] ?? [];
  // The value while it is being typed: the text box stays open even if it comes to match a listed model.
  const [typed, setTyped] = useState<string | null>(null);
  const typing = typed === value || (value !== '' && !models.includes(value));
  const hasList = models.length > 0;
  const invalid = builtin && supportsTools === false;
  return (
    <div className="field model-field"><span>{label}</span>
      {hasList && (
        <select aria-label={label}required value={typing ? OTHER : value} aria-invalid={invalid}
          onChange={(e) => {
            if (e.target.value === OTHER) { setTyped(value); return; }
            setTyped(null);
            onChange(e.target.value);
          }}>
          <option value="" disabled>Choose a model…</option>
          {models.map((m) => <option key={m} value={m}>{!local && MODEL_NOTES[m] ? `${m}: ${MODEL_NOTES[m]}` : m}</option>)}
          <option value={OTHER}>Other…</option>
        </select>
      )}
      {(!hasList || typing) && (
        <input aria-label={hasList ? `Other ${label.toLowerCase()}` : label} required value={value} aria-invalid={invalid}
          onChange={(e) => { setTyped(e.target.value); onChange(e.target.value); }} />
      )}
      {hint && <small>{hint}</small>}
      {codex &&<small>A model needs a recent enough Codex CLI (run <code>codex --version</code>); gpt-6.3-astra needs 0.177.0 or newer.</small>}
      {builtin && supportsTools === false && (
        <small role="alert">This model does not support tools, and the Built-in runtime needs them to work on files. Choose another model, or another runtime.</small>
      )}
      {builtin && supportsTools === 'pending' && <small>Checking…</small>}
      {supportsTools === null && local && value.trim() !== '' && (
        <small>Could not check whether this model supports tools.</small>
      )}
    </div>
  );
}
