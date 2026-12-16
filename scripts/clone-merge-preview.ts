/**
 * Read-only preview of the automatic clone merge.
 *   npx tsx scripts/clone-merge-preview.ts [path to hello-world.db | data dir]
 * Default: ~/.local/share/hello-world/hello-world.db (or $HELLO_WORLD_DATA_DIR).
 * The database (and its -wal/-shm files) is COPIED to a temp dir first; only the copy is opened, migrated and planned.
 * Nothing is applied and the original is never opened.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/core/db';
import { planCloneMerge } from '../src/core/clone-merge';

const arg = process.argv[2] ?? path.join(process.env.HELLO_WORLD_DATA_DIR ?? path.join(os.homedir(), '.local/share/hello-world'));
let src = path.resolve(arg);
if (fs.existsSync(src) && fs.statSync(src).isDirectory()) src = path.join(src, 'hello-world.db');
if (!fs.existsSync(src)) { console.error(`No database at ${src}`); process.exit(1); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-merge-preview-'));
const copy = path.join(tmp, 'hello-world.db');
for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(src + suffix)) fs.copyFileSync(src + suffix, copy + suffix);

const db = openDb(copy);
try {
  const plan = planCloneMerge(db);
  console.log(`Database copy of ${src}\n`);
  console.log(`Would merge automatically (identical settings) (${plan.merges.length}):`);
  for (const g of plan.merges) {
    console.log(`  "${g.base}" (project ${g.projectId}, team ${g.teamId ?? 'none'}): ${g.members.map((m) => `${m.cloneIndex}=${m.name}`).join(', ')}`);
  }
  console.log(`\nWould be offered for merge (permissions differ; head wins) (${plan.proposals.length}):`);
  for (const p of plan.proposals) {
    const kinds = [p.widens ? 'widens' : '', p.narrows ? 'narrows' : ''].filter(Boolean).join(' and ') || 'no net change in what is allowed';
    console.log(`  "${p.base}" (project ${p.projectId}, team ${p.teamId ?? 'none'}), head = agent ${p.headId}: ${kinds}`);
    console.log(`    ${p.summary}`);
    for (const m of p.members) {
      console.log(`    clone ${m.cloneIndex}: ${m.name} -> ${m.newName}${m.id === p.headId ? ' (head, unchanged)' : ''}`);
      for (const c of m.changes) console.log(`      [${c.kind}] ${c.text}`);
    }
  }
  const blocked = plan.skipped;
  console.log(`\nWill NOT merge (${blocked.length}):`);
  for (const s of blocked) {
    console.log(`  "${s.base}" [${s.reason}] ${s.agents.map((a) => a.name).join(', ')}${s.differing.length ? ` | not merged: differ in ${s.differing.join(', ')}` : ''}\n    ${s.detail}`);
  }
} finally {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
