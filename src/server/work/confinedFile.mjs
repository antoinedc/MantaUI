// Reading a file an agent named, confined to a folder, with nothing left to swap between the check and the read (HTML artifacts review, item 2).
//
// The old shape was "realpath it, compare, then read the path": a path can be swapped for a symlink between the check and the read. Here the file is opened ONCE and everything after that is about the open handle:
//   1. `open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`: a final component that is a symlink is refused by the kernel (ELOOP), and a FIFO or device can't hang the open;
//   2. the handle's own place is looked up: `/proc/self/fd/<fd>` where the box has it (Linux: the kernel's own answer for THIS open file), else the path's realpath, accepted only when it is the very
//      inode the handle holds (device and inode equal), which a later swap can't change;
//   3. that place must be inside the folder's real path, and the handle must be a regular file (fstat on the handle, not stat on a name);
//   4. the bytes come from the handle, in chunks, and the size cap is enforced WHILE reading (the size fstat gave is not trusted: the file can grow).
// `hooks` exist for the tests that swap the path at exactly those moments.
import { constants } from "node:fs";
import { isSecretPlace } from "../sendableFile.mjs";
import { open, readlink, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

/** A refusal the caller can word: `code` is one of "missing", "outside", "not-file", "too-large", "changed". */
export class ConfinedFileError extends Error {
  constructor(code, message) { super(message); this.name = "ConfinedFileError"; this.code = code; }
}

const CHUNK = 64 * 1024;
const inside = (root, p) => { const rel = relative(root, p); return !!rel && !rel.startsWith("..") && !isAbsolute(rel); };

/** Where the open handle really is: the kernel's answer when there is one, else the realpath of the name provided it is the same file. */
async function placeOf(handle, lexical) {
  try { return await readlink(`/proc/self/fd/${handle.fd}`); }
  catch (e) { if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR" && e?.code !== "EACCES") throw e; }
  const real = await realpath(lexical);
  const [a, b] = [await handle.stat(), await stat(real)];
  if (a.dev !== b.dev || a.ino !== b.ino) throw new ConfinedFileError("changed", "The file changed while it was being read");
  return real;
}

/**
 * @param {string} folder  the conversation's folder
 * @param {string} path    as the model gave it (relative to the folder, or absolute)
 * @param {{ maxBytes: number, hooks?: { afterOpen?: () => Promise<void>|void, afterCheck?: () => Promise<void>|void } }} o
 * @returns {Promise<Buffer>} what was read from the handle
 */
export async function readConfinedFile(folder, path, { maxBytes, hooks = {} }) {
  const lexical = resolve(folder, path);
  let root;
  try { root = await realpath(folder); } catch (e) { if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw new ConfinedFileError("missing", "The conversation's folder isn't there"); throw e; }
  let handle;
  try { handle = await open(lexical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw new ConfinedFileError("missing", `No file at "${path}"`);
    if (e?.code === "ELOOP") throw new ConfinedFileError("not-file", `"${path}" is a link, not a file; deliver the file itself`);
    throw e;
  }
  try {
    await hooks.afterOpen?.();
    const place = await placeOf(handle, lexical);
    if (!inside(root, place) || (await isSecretPlace(place))) throw new ConfinedFileError("outside", "A delivered file must be inside this conversation's folder");
    const info = await handle.stat();
    if (!info.isFile()) throw new ConfinedFileError("not-file", `"${path}" is not a file`);
    if (info.size > maxBytes) throw new ConfinedFileError("too-large", "too large");
    await hooks.afterCheck?.();
    const chunks = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw new ConfinedFileError("too-large", "too large");
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}
