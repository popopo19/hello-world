import type { SettingsStore } from '../settings';
import type { Store } from '../store';
import type { AgentTemplate, MemoryEntry, Run, Usage } from '../../shared/types';

/** One short model call. */
export type Completer = (template: AgentTemplate, prompt: string) => Promise<{ text: string; usage: Usage[] }>;

const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

/** Each agent's private memory. Every method takes the agent's id, and none can reach another's. */
export class Memory {
  constructor(private store: Store, private settings: SettingsStore, private complete: Completer, private record: (runId: string, u: Usage) => void) {}

  /** Best matches first; newer first among equals. */
  search(instanceId: string, query: string): MemoryEntry[] {
    const want = words(query);
    return this.store.listMemory(instanceId).reverse()
      .map((e) => { const has = words(e.text); return { e, score: [...want].filter((w) => has.has(w)).length }; })
      .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).map((x) => x.e);
  }

  /** What to tell the agent at the start of a run: what bears on the task, then what is most recent. */
  relevant(instanceId: string, task: string): MemoryEntry[] {
    const all = this.store.listMemory(instanceId);
    const ranked = [...all.filter((e) => e.type === 'compacted'), ...this.search(instanceId, task), ...all.reverse()];
    const picked = new Set<MemoryEntry['id']>();
    let room = this.settings.get().memoryLimitChars / 2;
    for (const e of ranked) {
      if (picked.has(e.id) || e.text.length > room) continue;
      picked.add(e.id);
      room -= e.text.length;
    }
    return this.store.listMemory(instanceId).filter((e) => picked.has(e.id));
  }

  /** After a run: remember what happened, then tidy up. Falls back to plain text if the model is unavailable. */
  async afterRun(run: Run, template: AgentTemplate): Promise<void> {
    if (run.status === 'cancelled') return;
    const outcome = run.status === 'failed' ? `It failed: ${run.error}` : run.output ?? '';
    let summary = `Task: ${clip(run.input, 300)}\nResult: ${clip(outcome, 500)}`;
    try {
      const r = await this.complete(template,
        `Summarize this finished task in at most three sentences, as a note the same coding agent will read before future tasks. ` +
        `Keep decisions, file names and unfinished work. Reply with only the summary.\n\n<task>\n${clip(run.input, 4000)}\n</task>\n\n<result>\n${clip(outcome, 8000)}\n</result>`);
      for (const u of r.usage) this.record(run.id, u);
      if (r.text.trim()) summary = clip(r.text.trim(), 1500);
    } catch { /* keep the plain version */ }
    this.store.addMemory(run.instanceId, 'summary', summary);
    await this.compact(run, template);
  }

  /** Past the limit, the older half becomes one entry. */
  private async compact(run: Run, template: AgentTemplate): Promise<void> {
    const limit = this.settings.get().memoryLimitChars;
    const all = this.store.listMemory(run.instanceId);
    const size = (es: MemoryEntry[]) => es.reduce((n, e) => n + e.text.length, 0);
    if (size(all) <= limit) return;
    const old: MemoryEntry[] = [];
    for (const e of all) { if (size(old) >= size(all) / 2) break; old.push(e); }
    if (old.length < 2) return;
    try {
      const r = await this.complete(template,
        `These are a coding agent's oldest notes. Merge them into one note of at most ${Math.floor(limit / 8)} characters that keeps every fact, decision ` +
        `and unfinished task still worth knowing. Reply with only the note.\n\n${old.map((e) => `<note type="${e.type}">\n${e.text}\n</note>`).join('\n')}`);
      for (const u of r.usage) this.record(run.id, u);
      // If any were edited or deleted meanwhile, leave them for next time.
      const now = new Map(this.store.listMemory(run.instanceId).map((e) => [e.id, e.text]));
      if (r.text.trim() && old.every((e) => now.get(e.id) === e.text)) this.store.replaceMemory(run.instanceId, old, clip(r.text.trim(), limit / 4));
    } catch { /* try again after the next run */ }
  }
}
