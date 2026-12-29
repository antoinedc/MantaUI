// The file calls of Manta's stores, under Node's own names. With the command lock off they are Node's. With it on, a path that
// is not already in the hidden folder is checked against where it really is, and the check holds for the whole call: a read
// reads the file it checked, and a write, rename or delete goes through the parent folder it checked (`/proc/self/fd/<n>`).
//
// `where` (tests): `{ home, hidden, checked }`; `checked()` runs between the check of a folder and the use of it.

import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, openSync, readFileSync as readSync, readlinkSync, realpathSync } from "node:fs";
import * as node from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { hiddenRoot, stateHome, throughLink as followLinks } from "../shared/paths.mjs";
import { launcherPath } from "./secretsMove.mjs";
import { RefusedFileError, isSecretPlace } from "./sendableFile.mjs";

const user = userInfo().username; // asked once: this is on every file call

/** What to check `path` against, or null when it is used as it is. */
function guard(path, where = {}) {
  const home = where.home ?? stateHome();
  const hidden = where.hidden ?? hiddenRoot(home, user);
  if (!existsSync(launcherPath(hidden))) return null;
  const rel = relative(hidden, resolve(path));
  if (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) return null;
  return { home, hidden, checked: where.checked };
}

/** The real location of `path`, which need not exist yet. */
function realPlace(path) {
  try {
    return realpathSync.native(path);
  } catch (e) {
    if ((e?.code !== "ENOENT" && e?.code !== "ENOTDIR") || dirname(path) === path) throw e;
    return join(realPlace(dirname(path)), basename(path));
  }
}

function checkOpenFile(fd, path, g) {
  if (isSecretPlace(readlinkSync(`/proc/self/fd/${fd}`), g)) throw new RefusedFileError(path);
}

/** `use(name)`, where `name` leads to `path` through its parent folder, held open and checked. */
async function pinned(path, where, use) {
  const g = guard(path, where);
  if (!g) return use(path);
  const full = resolve(path);
  // opened and closed synchronously: a folder costs microseconds, a trip to the thread pool many times that
  const folder = openSync(dirname(full), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const at = `/proc/self/fd/${folder}`;
    if (isSecretPlace(readlinkSync(at), g)) throw new RefusedFileError(path);
    g.checked?.();
    return await use(join(at, basename(full)));
  } finally {
    closeSync(folder);
  }
}

/** The file a write to `path` replaces: the end of its links, or `path` itself when they lead to a secret place. */
export function throughLink(path, where) {
  const end = followLinks(path);
  const g = end === path ? null : guard(path, where);
  if (!g) return end;
  return isSecretPlace(join(realPlace(dirname(end)), basename(end)), g) ? path : end;
}

export async function readFile(path, options, where) {
  const g = guard(path, where);
  if (!g) return node.readFile(path, options);
  const handle = await node.open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    checkOpenFile(handle.fd, path, g);
    return await handle.readFile(options);
  } finally {
    await handle.close();
  }
}

export function readFileSync(path, options, where) {
  const g = guard(path, where);
  if (!g) return readSync(path, options);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    checkOpenFile(fd, path, g);
    return readSync(fd, options);
  } finally {
    closeSync(fd);
  }
}

/** With the lock on, the file is always a new one renamed into place (keeping the old one's permissions). */
export async function writeFile(path, data, options, where) {
  if (!guard(path, where)) return node.writeFile(path, data, options);
  const opts = typeof options === "string" ? { encoding: options } : { ...options };
  return pinned(opts.flag === "wx" ? path : throughLink(path, where), where, async (name) => {
    if (opts.flag === "wx") return node.writeFile(name, data, opts);
    const before = await node.lstat(name).catch((e) => {
      if (e?.code === "ENOENT") return null;
      throw e;
    });
    const tmp = `${name}.manta-new-${randomBytes(6).toString("hex")}`;
    try {
      await node.writeFile(tmp, data, { ...opts, flag: "wx" });
      if (opts.mode === undefined && before?.isFile()) await node.chmod(tmp, before.mode & 0o7777);
      await node.rename(tmp, name);
    } catch (e) {
      await node.rm(tmp, { force: true });
      throw e;
    }
  });
}

/** With the lock on, only a new file can be opened. */
export async function open(path, flags, mode, where) {
  if (guard(path, where) && flags !== "wx") throw new Error(`only a new file can be opened here, not "${flags}": ${path}`);
  return pinned(path, where, (name) => node.open(name, flags, mode));
}

export async function chmod(path, mode, where) {
  if (!guard(path, where)) return node.chmod(path, mode);
  return pinned(path, where, async (name) => {
    const handle = await node.open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
  });
}

export async function mkdir(path, options, where) {
  const g = guard(path, where);
  if (!g) return node.mkdir(path, options);
  const make = () => pinned(path, where, (name) => node.mkdir(name, { mode: options?.mode }));
  if (!options?.recursive) return make();
  const there = async () => {
    if (!existsSync(path)) return false;
    if (isSecretPlace(realPlace(path), g)) throw new RefusedFileError(path);
    return (await node.stat(path)).isDirectory();
  };
  // another call may make it first: like Node's own, that is not an error
  const makeUnlessThere = () => make().catch(async (e) => {
    if (e?.code !== "EEXIST" || !(await there())) throw e;
  });
  if (await there()) return undefined;
  try {
    await makeUnlessThere();
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    await mkdir(dirname(resolve(path)), options, where);
    await makeUnlessThere();
  }
  return undefined;
}

export async function rename(from, to, where) {
  return pinned(from, where, (a) => {
    // one folder is opened once
    if (dirname(resolve(from)) === dirname(resolve(to))) return node.rename(a, join(dirname(a), basename(to)));
    return pinned(to, where, (b) => node.rename(a, b));
  });
}

export async function unlink(path, where) {
  return pinned(path, where, (name) => node.unlink(name));
}

export async function rm(path, options, where) {
  const g = options?.recursive ? guard(path, where) : null;
  try {
    if (!g) return await pinned(path, where, (name) => node.rm(name, options));
    // a folder is emptied in the hidden folder, where nothing can swap what is inside it
    const aside = join(g.hidden, `removing-${randomBytes(6).toString("hex")}`);
    await pinned(path, where, (name) => node.rename(name, aside));
    await node.rm(aside, options);
  } catch (e) {
    if (!(options?.force && e?.code === "ENOENT")) throw e;
  }
}
