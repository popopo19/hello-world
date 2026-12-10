import { useState } from 'react';
import type { AccessMode, PermissionSet } from '../../shared/types';
import { AVAILABLE, MODE } from '../labels';

/**
 * Edits a template's grants, or with `base`, one agent's exceptions to its template.
 * The commands box holds raw text so a half-typed line is not trimmed away.
 */
export function PermissionEditor(props: { value: PermissionSet; onChange: (p: PermissionSet) => void; base?: PermissionSet }) {
  const { value, onChange, base } = props;
  const [commands, setCommands] = useState(value.commands.join('\n'));
  const setMode = (id: (typeof AVAILABLE)[number]['id'], mode: string) => {
    const modes = { ...value.modes };
    if (mode) modes[id] = mode as AccessMode; else delete modes[id];
    onChange({ ...value, modes });
  };
  return (
    <div className="perms">
      {AVAILABLE.map((c, i) => [
        c.group !== AVAILABLE[i - 1]?.group && <h4 key={c.group}>{c.group}</h4>,
        <label key={c.id} className="perm">
          <span><b>{c.label}</b><small>{c.help}</small></span>
          <select value={value.modes[c.id] ?? (base ? '' : 'ask')} data-mode={value.modes[c.id] ?? base?.modes[c.id] ?? 'ask'}
            onChange={(e) => setMode(c.id, e.target.value)}>
            {base && <option value="">From template ({MODE[base.modes[c.id] ?? 'ask']})</option>}
            {(['allow', 'ask', 'deny'] as const).map((m) => <option key={m} value={m}>{MODE[m]}</option>)}
          </select>
        </label>,
      ])}
      <label className="field">
        <span>{base ? 'More commands allowed without asking' : 'Commands allowed without asking'}</span>
        <textarea className="mono" rows={3} value={commands} placeholder={'npm test\nnpm run lint *'}
          onChange={(e) => {
            setCommands(e.target.value);
            onChange({ ...value, commands: e.target.value.split('\n').map((s) => s.trim()).filter(Boolean) });
          }} />
        <small>One per line. End a line with “ *” to allow any plain arguments.{base?.commands.length ? ` The template already allows: ${base.commands.join(', ')}.` : ''}</small>
      </label>
    </div>
  );
}
