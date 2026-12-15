import type { Store } from '../store';
import { teamChain } from '../team-budget';

/** In the prompt, one team doc is cut after this many characters, and all team docs together after the total. The project doc is not cut here (as before). */
export const TEAM_DOC_PROMPT_CAP = 6_000;
export const TEAM_DOCS_TOTAL_CAP = 16_000;

/**
 * The docs an agent is given: the project doc, then its ancestor teams' docs top-down (root first), then its own team's doc.
 * Empty docs are left out. Each team doc is labelled with its team name. When the total cap is hit, the nearest teams keep
 * their text and the farthest are cut first. Floating agents and standalone agents get the project doc only (standalone: none).
 */
export function buildDocContext(store: Store, instance: { projectId: string; teamId?: string | null; folderKind?: string }): string {
  if (instance.folderKind) return '';
  const parts: string[] = [];
  const project = store.getDoc(instance.projectId).trim();
  if (project) parts.push(`<project_doc>\n${project}\n</project_doc>`);
  if (instance.teamId) {
    let left = TEAM_DOCS_TOTAL_CAP;
    const picked: string[] = [];
    // Nearest first, so the cap cuts the farthest ancestors.
    for (const t of teamChain(store, instance.teamId)) {
      const doc = String(t.doc ?? '').trim();
      if (!doc) continue;
      const room = Math.min(TEAM_DOC_PROMPT_CAP, left);
      if (room <= 0) continue;
      const text = doc.length > room ? `${doc.slice(0, room)}\n[cut: this team doc is longer than the prompt allows]` : doc;
      left -= Math.min(doc.length, room);
      picked.push(`<team_doc team="${String(t.name).replace(/["<>&]/g, '')}">\n${text}\n</team_doc>`);
    }
    parts.push(...picked.reverse());
  }
  return parts.join('\n\n');
}
