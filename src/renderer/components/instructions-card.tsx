import { useMemo, useState } from 'react';
import { diffInstructions, segments, type DiffRow } from '../../shared/instructions-diff';
import type { AgentInstance, ApprovalDecision, ApprovalRequest, InstructionsProposal } from '../../shared/types';
import { api } from '../client';
import { useAction } from '../hooks';
import '../instructions.css';

const lines = (n: number) => `${n} line${n === 1 ? '' : 's'}`;

function Row({ row }: { row: DiffRow }) {
  if (row.type === 'same') return <div className="instr-same">{lines(row.count)} unchanged</div>;
  const removed = row.type.startsWith('del');
  return (
    <div className={removed ? 'instr-del' : 'instr-add'}>
      <span className="instr-no">{removed ? '−' : '+'} {row.no}</span>
      <span className="instr-line">
        {'count' in row ? <mark>⟨{row.count} blank lines⟩</mark>
          : row.line === '' ? <mark>⟨empty line⟩</mark>
            : segments(row.line).map((s, i) => (s.mark ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}
      </span>
    </div>
  );
}

/** An agent's proposal to change its own instructions. Everything it wrote is plain text, never Markdown or HTML, and nothing is cut. */
export function InstructionsCard({ request, agent }: { request: ApprovalRequest; agent?: AgentInstance }) {
  const { before, after, name, clones, approver } =request.payload as unknown as InstructionsProposal;
  const diff = useMemo(() => diffInstructions(before, after), [before, after]);
  const [note, setNote] = useState('');
  const { busy, act } = useAction();
  const answer = (d: ApprovalDecision) => act(() => api.resolveApproval(request.id, d));
  const who = agent?.name ?? name;
  return (
    <section className="approval instructions" aria-label="Request">
      <b>{who} is asking to change its instructions</b>
      {clones > 1 && <p>This applies to all {clones} clones of {name}.</p>}
      {approver && <p className="warn">{who} has "Approve other agents' requests" on: these instructions also decide what it approves.</p>}
      <p className="instr-reason" tabIndex={0}>{who} says: <q dir="auto">{request.reason}</q></p>
      <p><strong>{lines(diff.removed)} removed, {lines(diff.added)} added.</strong> Length: {before.length} → {after.length} characters.</p>
      {diff.warnings.map((w) => <p key={w} className="warn">{w}</p>)}
      <div className="instr-diff" tabIndex={0} role="group" aria-label="Changed lines">
        {diff.rows.map((row, i) => <Row key={i} row={row} />)}
      </div>
      <details><summary>Full current instructions</summary><pre className="instr-full" tabIndex={0}>{before}</pre></details>
      <details><summary>Full proposed instructions</summary><pre className="instr-full" tabIndex={0}>{after}</pre></details>
      <p className="hint">Only the instructions change. It takes effect from the next run.</p>
      <div className="row instr-actions">
        <input aria-label="Note if you refuse" placeholder="Note if you refuse (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        <button disabled={busy} onClick={() => answer({ approved: false, message: note.trim() || undefined })}>Refuse</button>
        <button className="primary" disabled={busy} onClick={() => answer({ approved: true, scope: 'once' })}>Approve change</button>
      </div>
    </section>
  );
}
