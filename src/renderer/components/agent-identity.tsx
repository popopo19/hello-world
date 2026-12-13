import { useEffect, useState, type ReactNode } from 'react';
import type { AgentIdentity, IdentityChange, TemplateConfig } from '../../shared/types';
import { api } from '../client';
import { Dialog, useOnce } from '../hooks';
import { ConfigFields, useConfigFields } from './config-fields';
import { loadSetup, type Setup } from './library';
import { Markdown } from './markdown';
import { ReadAccess } from './read-access';

/**
 * The Identity tab: everything that defines one agent, edited on that agent only (never the library template).
 * Used for project agents and standalone agents alike. `status` reloads it when the agent starts or stops.
 */
export function AgentIdentityTab({ agentId, status, footer }: { agentId: string; status: string; footer?: ReactNode }) {
  const [view, setView] = useState<AgentIdentity | null>(null);
  const [problem, setProblem] = useState('');
  const [result, setResult] = useState<Result>(null);
  const setup = useOnce(loadSetup);
  useEffect(() => { api.agentIdentity({ agentId }).then((v) => { setView(v); setProblem(''); }, (e: Error) => setProblem(e.message)); }, [agentId, status]);
  if (problem) return <div className="scroll"><p className="warn" role="alert">{problem}</p></div>;
  if (!view || !setup) return <div className="scroll"><p className="hint">Loading…</p></div>;
  // Keyed so the form reloads from what was stored after a save or reset; the saved/failed message lives out here and survives that.
  return <IdentityForm key={`${view.configVersion}:${view.sourceVersion}`} view={view} setup={setup} onView={setView} result={result} setResult={setResult} footer={footer} />;
}

type Result = { ok: boolean; text: string } | null;
function IdentityForm({ view, setup, onView, result, setResult, footer }: { view: AgentIdentity; setup: Setup; onView: (v: AgentIdentity) => void; result: Result; setResult: (r: Result) => void; footer?: ReactNode }) {
  const [form, setForm] = useState<TemplateConfig>(view.config);
  const [busy, setBusy] = useState(false);
  const [changes, setChanges] = useState<IdentityChange[] | null>(null);
  const set = (patch: Partial<TemplateConfig>) => { setResult(null); setForm((f) => ({ ...f, ...patch })); };
  const dirty = JSON.stringify(form) !== JSON.stringify(view.config);
  const { noTools, checking } = useConfigFields(form, setup);

  const run = async (fn: () => Promise<AgentIdentity>, done: string) => {
    setBusy(true);
    try { onView(await fn()); setResult({ ok: true, text: done }); } catch (e) { setResult({ ok: false, text: `Not saved: ${(e as Error).message}` }); } finally { setBusy(false); }
  };
  const openReset = async () => {
    setBusy(true);
    try { setChanges(await api.agentIdentityResetPreview({ agentId: view.agentId })); } catch (e) { setResult({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };

  return (
    <div className="scroll identity">
    <form className="identity" onSubmit={(e) => { e.preventDefault(); void run(() => api.agentIdentitySave({ agentId: view.agentId, config: form }), 'Saved on this agent. It takes effect on the next run.'); }}>
      <section aria-label="Where this agent came from">
        <h3>Template</h3>
        {view.notes.map((n) => <p key={n} className="hint">{n}</p>)}
      </section>
      <section aria-label="Instructions as saved">
        <h3>Instructions</h3>
        <div className="identity-prompt" tabIndex={0} aria-label="Instructions, rendered">
          {view.config.systemPrompt.trim() ? <Markdown text={view.config.systemPrompt} /> : <p className="hint">No instructions.</p>}
        </div>
      </section>
      <ConfigFields form={form} set={set} setup={setup} />
      <p className="hint">
        Saved on this agent only, not in the library. Takes effect on the next run, except permissions, which apply at once, even while it works.
        {view.running && ' This agent is running now: its current run keeps the other settings it started with.'}
      </p>
      <div className="row identity-actions">
        <span role="status" className={result && !result.ok ? 'warn' : 'hint'}>{result?.text ?? (dirty ? 'Unsaved changes.' : '')}</span>
        <span className="links">
          <button type="button" disabled={busy || !view.canReset} title={view.resetBlockedReason ?? undefined} onClick={() => void openReset()}>Reset to template…</button>
          <button className="primary" disabled={busy || !dirty || !form.name.trim() || noTools || checking}
            title={noTools ? 'This model does not support tools' : checking ? 'Checking tool support…' : undefined}>Save</button>
        </span>
      </div>
      {!view.canReset && view.resetBlockedReason && <p className="hint" data-testid="reset-blocked">Reset is not available: {view.resetBlockedReason}</p>}
      {changes && (
        <Dialog title="Reset to template?" onClose={() => setChanges(null)}>
          <p>This copies the settings of the library agent “{view.library?.name}” (v{view.library?.version}) onto {view.agentName}. The library agent is not changed. This replaces everything listed below, including this agent’s permissions and allowed commands, with the library agent’s, so permissions you added or approved for this agent are lost. Extra read access (the folders and files you picked) is kept.</p>
          <ul className="identity-changes" aria-label="What will change">
            {changes.map((c) => <li key={c.field}><b>{c.field}</b>: {c.before} → {c.after}</li>)}
          </ul>
          {view.running && <p className="warn">This agent is running now; permission changes apply at once; other changes apply from its next run.</p>}
          <div className="actions">
            <button type="button" onClick={() => setChanges(null)}>Cancel</button>
            <button type="button" className="danger" disabled={busy}
              onClick={() => { setChanges(null); void run(() => api.agentIdentityReset({ agentId: view.agentId, confirm: true }), 'Reset to the template. It takes effect on the next run.'); }}>Reset this agent</button>
          </div>
        </Dialog>
      )}
    </form>
    {/* Outside the form: its buttons must not submit it. Shows the permissions as edited, saved or not. */}
    <ReadAccess agent={{ id: view.agentId, name: view.agentName }} mode={form.permissions.modes.read_extra ?? 'ask'} network={form.permissions.modes.network ?? 'ask'} />
    {footer}
    </div>
  );
}
