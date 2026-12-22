import { useState } from 'react';
import type { MergeProposal, MergeSkip } from '../../shared/types';
import { api } from '../client';
import { Dialog, useLive } from '../hooks';

/** "modelProvider" -> "model provider": the field names come from the core as they are stored. */
export const readableField = (f: string) => f.split('.').map((p) => p.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase()).join(': ');

const headline = (p: MergeProposal) =>
  p.widens && p.narrows ? 'This gives some clones more permissions and takes others away'
    : p.widens ? 'This gives some clones MORE permissions'
    : p.narrows ? 'This takes permissions AWAY from some clones'
    : 'No permissions change';

/** " (Team)" when any of these agents shares its name with another one in the project, so notices of different teams differ. */
export const teamSuffix = (label: (id: string, shown?: string) => string, ids: string[]) => ids.map((id) => label(id, '')).find(Boolean) ?? '';

function MergeDialog({ proposal, suffix, onClose, onDone }: { proposal: MergeProposal; suffix: string; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const go = async () => {
    setBusy(true);
    setError('');
    try {
      await api.mergeCloneGroup({ headId: proposal.headId, confirm: true });
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Dialog title={`Merge ${proposal.base}${suffix} into a group?`} onClose={() => { if (!busy) onClose(); }}>
      <p><b data-testid="merge-headline">{headline(proposal)}</b></p>
      <p>The first clone's permissions replace all the others'. Branches, worktrees, memory and history are kept.</p>
      <ul>
        {proposal.members.map((m) => (
          <li key={m.id}>
            <b>{m.name}</b>{m.newName !== m.name ? <> → <b>{m.newName}</b></> : null}
            {m.id === proposal.headId || m.changes.length === 0
              ? <span className="hint"> {m.id === proposal.headId ? '(first clone, unchanged)' : '(no changes)'}</span>
              : <ul>{m.changes.map((c, i) => <li key={i} data-change={c.kind}>{c.text}</li>)}</ul>}
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="wrap error-text" data-testid="merge-error">{error}</p>}
      <div className="actions">
        <button onClick={onClose} disabled={busy}>Cancel</button>
        <button className="primary" disabled={busy} onClick={() => void go()}>Merge into a group</button>
      </div>
    </Dialog>
  );
}

const skipText = (s: MergeSkip) => {
  const names = s.agents.map((a) => a.name).join(', ');
  if (s.reason === 'settings-differ') return `Not merged: ${s.base} agents differ in ${s.differing.map(readableField).join(', ') || 'their settings'}.`;
  if (s.reason === 'running') return `${names} ${s.agents.length === 1 ? 'is' : 'are'} working; the merge can be offered once idle.`;
  return `Not merged: ${s.detail}`;
};

/** Notice at the top of the project's agent list about numbered agents that could (or could not) become a clone group. */
export function CloneMergeNotice({ projectId, label }: { projectId: string; label: (id: string, shown?: string) => string }) {
  const [version, setVersion] = useState(0);
  const plan = useLive(`clone-merge:${projectId}:${version}`, () => api.cloneMergePlan());
  const [open, setOpen] = useState<MergeProposal | null>(null);
  if (!plan) return null;
  const proposals = plan.proposals.filter((p) => p.projectId === projectId);
  const skipped = plan.skipped.filter((s) => s.projectId === projectId);
  if (!proposals.length && !skipped.length) return null;
  return (
    <div className="clone-merge" data-testid="clone-merge">
      {proposals.map((p) => (
        <div key={p.headId} className="card" data-testid="clone-merge-proposal">
          <p>{p.summary}{teamSuffix(label, p.members.map((m) => m.id))}</p>
          <button onClick={() => setOpen(p)}>Review and merge</button>
        </div>
      ))}
      {skipped.map((s, i) => <p key={i} className="hint wrap" data-testid="clone-merge-skipped">{skipText({ ...s, base: `${s.base}${teamSuffix(label, s.agents.map((a) => a.id))}`, agents: s.agents.map((a) => ({ ...a, name: label(a.id, a.name) })) })}</p>)}
      {open && <MergeDialog proposal={open} suffix={teamSuffix(label, open.members.map((m) => m.id))}onClose={() => setOpen(null)} onDone={() => { setOpen(null); setVersion((v) => v + 1); }} />}
    </div>
  );
}
