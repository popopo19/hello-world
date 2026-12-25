import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { git } from '../workspace/git';
import type { Store } from '../store';
import type { DocFileStatus } from '../../shared/types';

export const DOC_DIR = '.hello';
export const DOC_FILE = `${DOC_DIR}/PROJECT.md`;
const MAX = 1_000_000;


const hash = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Keeps `.hello/PROJECT.md` in the project's own checkout (never an agent worktree) as a copy of the doc.
 * The database is the truth. The app overwrites the file only when it is untouched since the app last wrote it;
 * otherwise it reports a conflict and writes nothing until the user chooses. It never commits.
 */
export class DocFile {
  constructor(private store: Store, private repoPath: (projectId: string) => string) {}

  private paths(projectId: string) {
    const root = this.repoPath(projectId);
    return { root, dir: path.join(root, DOC_DIR), file: path.join(root, DOC_FILE) };
  }

  /** null if absent; 'blocked' if the folder or file is a symlink or not a regular file. */
  private read(projectId: string): { content: string | null } | 'blocked' {
    const { root, dir, file } = this.paths(projectId);
    // A missing (moved) folder is never recreated: that would get in the way of reconnecting the team to where it went.
    if (!fs.existsSync(root)) return 'blocked';
    for (const [p, wantDir] of [[dir, true], [file, false]] as const) {
      let st: fs.Stats;
      try { st = fs.lstatSync(p); } catch { return { content: null }; }
      if (st.isSymbolicLink() || (wantDir ? !st.isDirectory() : !st.isFile() || st.size > MAX)) return 'blocked';
    }
    return { content: fs.readFileSync(file, 'utf8') };
  }

  private write(projectId: string, content: string): void {
    const { dir, file } = this.paths(projectId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, content, { flag: 'w' });
    this.store.setDocFileHash(projectId, hash(content));
  }

  private async uncommitted(projectId: string): Promise<boolean> {
    try {
      return (await git(['status', '--porcelain', '--', DOC_FILE], { cwd: this.paths(projectId).root })).trim() !== '';
    } catch { return false; }
  }

  /** Brings the file up to date with the doc where that is safe, and says what state it is in. */
  async sync(projectId: string): Promise<DocFileStatus> {
    const doc = this.store.getDoc(projectId);
    const cur = this.read(projectId);
    if (cur === 'blocked') return { state: 'blocked', uncommitted: false };
    if (cur.content === doc) {
      this.store.setDocFileHash(projectId, hash(doc));
    } else if (cur.content === null || hash(cur.content) === this.store.docFileHash(projectId)) {
      this.write(projectId, doc);
    } else {
      return { state: 'conflict', uncommitted: await this.uncommitted(projectId), fileContent: cur.content, fileHash: hash(cur.content) };
    }
    return { state: 'synced', uncommitted: await this.uncommitted(projectId) };
  }

  /**
   * Before the app commits the doc: git would refuse to fast-forward over an untracked copy, so remove it if it is exactly the doc
   * (nothing is lost). Call sync() afterwards.
   */
  async clearUntrackedCopy(projectId: string): Promise<void> {
    const cur = this.read(projectId);
    if (cur === 'blocked' || cur.content === null || cur.content !== this.store.getDoc(projectId)) return;
    const tracked = await git(['ls-files', '--', DOC_FILE], { cwd: this.paths(projectId).root }).then((o) => o.trim() !== '', () => true);
    if (!tracked) fs.rmSync(this.paths(projectId).file);
  }

  /** The user's choice on a conflict. 'file' takes the file as the doc; 'app' overwrites the file with the doc. */
  async resolve(projectId: string, use: 'file' | 'app', shownHash?: string): Promise<DocFileStatus> {
    const cur = this.read(projectId);
    if (cur === 'blocked') throw new Error(`${DOC_FILE} is not a plain file, so the app will not touch it.`);
    // "Use file" takes only the content the user was shown.
    if (use === 'file' && cur.content !== null && (!shownHash || hash(cur.content) !== shownHash)) {
      throw new Error(`${DOC_FILE} has changed since you looked at it. Review it again, then choose.`);
    }
    if (use === 'app' || cur.content === null) this.write(projectId, this.store.getDoc(projectId));
    else {
      this.store.setDoc(projectId, cur.content, 'User', `Used ${DOC_FILE} from the repository`);
      this.store.setDocFileHash(projectId, hash(cur.content));
    }
    return this.sync(projectId);
  }
}
