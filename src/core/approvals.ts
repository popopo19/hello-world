import { EventEmitter } from 'node:events';
import type { Store } from './store';
import type { AgentQuestion, ApprovalDecision, ApprovalRequest } from '../shared/types';
import { validAnswers } from './questions';

type NewRequest = Pick<ApprovalRequest, 'kind' | 'projectId' | 'instanceId' | 'runId' | 'summary' | 'reason' | 'payload'>;
/** Saves what an 'instructions' request asks for. Returns why it could not, else null. */
type Apply = () => string | null;
interface Pending { request: ApprovalRequest; apply?: Apply; settle: (d: ApprovalDecision, cancelled: boolean) => void }

/** Everything waiting on the user. Emits "requested" and "resolved". */
export class Approvals extends EventEmitter<{
  requested: [ApprovalRequest]; resolved: [ApprovalRequest, ApprovalDecision];
}> {
  private pending = new Map<string, Pending>();
  constructor(private store: Store) { super(); }

  /** Waits as long as it takes. Aborting the signal counts as a denial. */
  request(input: NewRequest, signal?: AbortSignal, apply?: Apply): Promise<ApprovalDecision> {
    if (signal?.aborted) return Promise.resolve({ approved: false, message: 'Cancelled.' });
    const request = this.store.createApproval(input);
    return new Promise((done) => {
      const onAbort = () => this.settle(request.id, { approved: false, message: 'Cancelled.' }, true);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(request.id, {
        request,
        apply,
        settle: (decision, cancelled) => {
          signal?.removeEventListener('abort', onAbort);
          this.store.resolveApproval(request.id, cancelled ? 'cancelled' : decision.approved ? (decision.scope === 'queue' ? 'queued' : 'approved') : 'denied', decision);
          this.emit('resolved', request, decision);
          done(decision);
        },
      });
      this.emit('requested', request);
    });
  }

  resolve(id: string, decision: ApprovalDecision): void {
    if (!this.pending.has(id)) throw new Error('This request has already been resolved.');
    // "queue" counts as approved, so it must never reach a request that does not know what it means.
    const { kind, payload } = this.pending.get(id)!.request;
    // An agent may only ever decide a plain permission request: nothing lasting, nothing across a standalone connection.
    const action = payload.action as { kind?: string; across?: unknown } | undefined;
    if (decision.by && (kind !== 'permission' || action?.kind === 'access' || action?.across)) throw new Error('Only the user can answer this request.');
    // A question is answered with answers (never auto, never by YOLO) or declined; nothing else fits it.
    if (kind === 'question') {
      if (decision.approved && (decision.scope !== 'once' || decision.auto || !validAnswers(payload.questions as AgentQuestion[], decision.answers))) {
        throw new Error('That answer does not fit this question.');
      }
    } else if (decision.approved && decision.answers) throw new Error('That answer does not fit this request.');
    if (decision.approved && decision.scope !== 'once' && (decision.scope === 'queue') !== (kind === 'interrupt')) {
      throw new Error('That answer does not fit this request.');
    }
    // Only the user, once, each time: never YOLO (auto), never an agent (by, refused above). Saved here, in the same step as the answer.
    if (kind === 'instructions' && decision.approved) {
      if (decision.scope !== 'once' || decision.auto || decision.by) throw new Error('That answer does not fit this request.');
      const apply = this.pending.get(id)!.apply;
      const problem = apply ? apply() : 'This proposal can no longer be saved.';
      if (problem) {
        this.settle(id, { approved: false, message: problem }, false);
        throw new Error(problem);
      }
    }
    this.settle(id, decision, false);
  }

  list(): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  private settle(id: string, decision: ApprovalDecision, cancelled: boolean): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.settle(decision, cancelled);
  }
}
