// The one way a file named by a caller is read before Manta copies or serves it. The file is opened once, and what is checked and
// copied is that open file. Manta's own secret files are refused.

import { constants, realpathSync } from "node:fs";
import { open, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import * as homeFs from "./homeFs.mjs";
import { SECRETS_DIRNAME, SERVER_ONLY_DIRNAME, STATE_DIRNAME, hiddenRoot, stateHome } from "../shared/paths.mjs";
import { STATE_SECRET_FILES } from "./secretsMove.mjs";

export class RefusedFileError extends Error {
  constructor(path) {
    super(`"${path}" is one of Manta's own secret files; it can't be sent, saved or published.`);
    this.name = "RefusedFileError";
  }
}

const within = (dir, p) => {
  const rel = relative(dir, p);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};
const realOr = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
};

/** Is the real location `place` one of Manta's secret files? `/proc` too: it holds other processes' environments. */
export function isSecretPlace(place, { home = stateHome(), hidden = hiddenRoot() } = {}) {
  const trees = [hidden, join(home, SECRETS_DIRNAME), join(home, SERVER_ONLY_DIRNAME), "/proc"];
  for (const tree of trees) if (within(realOr(tree), place)) return true;
  const state = realOr(join(home, STATE_DIRNAME));
  return dirname(place) === state && STATE_SECRET_FILES.some((n) => basename(place) === n || basename(place).startsWith(`${n}.`));
}

/** `{ handle, info }` of the regular file at `path`; null when there is no readable regular file; throws for a secret one. */
export async function openSendable(path, where) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    // the kernel's own answer for this open file; without /proc (macOS), the path's, when it is still the same file
    let place = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
    const info = await handle.stat();
    if (place === null) {
      place = await realpath(path);
      const now = await stat(place);
      if (now.dev !== info.dev || now.ino !== info.ino) throw new Error(`"${path}" changed while it was being read`);
    }
    if (isSecretPlace(place, where)) throw new RefusedFileError(path);
    if (info.isFile()) return { handle, info };
  } catch (e) {
    await handle.close();
    throw e;
  }
  await handle.close();
  return null;
}

/** Write the open file to `dest` as a new file, outside Manta's secret places. */
export async function copyOpened({ handle }, dest, where) {
  if (isSecretPlace(await realpath(dirname(dest)), where)) throw new RefusedFileError(dest);
  await homeFs.rm(dest, { force: true }, where);
  const out = await homeFs.open(dest, "wx", undefined, where);
  try {
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) await out.writeFile(chunk);
  } finally {
    await out.close();
  }
}
