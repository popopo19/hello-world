import fs from 'node:fs';

/** Linux O_PATH (not in Node's constants): a handle on a folder that only serves to look things up in it. */
const O_PATH = 0o10000000;

/**
 * Opens `real` (an absolute path with no symlinks, as checkPath returns it) without following a link ANYWHERE on the way:
 * each part is opened inside the folder handle of the part before, so a file or parent folder swapped for a link at any moment
 * cannot lead elsewhere. The open file is then checked to be at exactly `real` (not moved or deleted meanwhile).
 * Never blocks on a FIFO. The caller checks the type with fstat and closes the descriptor.
 */
export function openNoLinks(real: string, flags: number = fs.constants.O_RDONLY): number {
  const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const parts = real.split('/').filter(Boolean);
  const changed = () => new Error(`Blocked: ${real} changed while it was being read, or is not what it seemed.`);
  let fd = fs.openSync('/', O_PATH | O_DIRECTORY);
  try {
    for (const [i, part] of parts.entries()) {
      const last = i === parts.length - 1;
      const next = fs.openSync(`/proc/self/fd/${fd}/${part}`, last ? flags | O_NOFOLLOW | O_NONBLOCK : O_PATH | O_DIRECTORY | O_NOFOLLOW);
      fs.closeSync(fd);
      fd = next;
    }
    if (fs.readlinkSync(`/proc/self/fd/${fd}`) !== real) throw changed();
    return fd;
  } catch (e) {
    fs.closeSync(fd);
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error(`${real} does not exist.`);
    if (code === 'ELOOP' || code === 'ENOTDIR') throw changed();
    if (code === 'ENXIO') throw new Error(`${real} is not a file.`);
    throw e;
  }
}

/** API limit is 5 MB of base64 per image (the strictest platforms); 3,750,000 bytes encode to 5,000,000 characters. */
export const IMAGE_MAX_BYTES = 3_750_000;
export const TEXT_MAX_BYTES = 1_000_000;

/** By content, never by name. SVG is text. */
export function imageType(b: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  const at = (offset: number, s: string) => b.subarray(offset, offset + s.length).toString('latin1') === s;
  if (at(0, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (at(0, '\xff\xd8\xff')) return 'image/jpeg';
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  return null;
}

/**
 * The bytes of a plain file at `real`, read from the descriptor that was checked. `shown` is the path as the agent wrote it.
 * `oneName`: refuse hard links (in another agent's worktree, a second name could stand for a file that would be refused).
 */
export function readVerified(real: string, shown: string, o: { oneName?: boolean } = {}): { data: Buffer; image: ReturnType<typeof imageType> } {
  const fd = openNoLinks(real);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${shown} is not a file.`);
    if (o.oneName && st.nlink > 1) throw new Error(`Blocked: ${shown} is a hard link, which cannot be read in another agent's worktree.`);
    const head = Buffer.alloc(12);
    const image = imageType(head.subarray(0, fs.readSync(fd, head, 0, 12, 0)));
    const max = image ? IMAGE_MAX_BYTES : TEXT_MAX_BYTES;
    const tooBig = () => new Error(image ? `${shown} is an image of over ${max} bytes, too large to show. Make a smaller copy.` : `${shown} is over 1 MB. Use run_command to look at part of it.`);
    if (st.size > max) throw tooBig();
    // Never more than the limit, even if the file grows while it is read.
    const data = Buffer.alloc(max + 1);
    let size = 0;
    for (let n = -1; n !== 0 && size < data.length; size += n) n = fs.readSync(fd, data, size, data.length - size, size);
    if (size > max) throw tooBig();
    return { data: data.subarray(0, size), image };
  } finally { fs.closeSync(fd); }
}
