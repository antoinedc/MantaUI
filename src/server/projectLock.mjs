// Writing files stays in the project (fix design docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md, brief 4). A project's
// chat, its tasks and its subagents don't write in another REAL project's folder (work/realProjects.mjs), its linked worktrees, or Manta's
// own folders. Everything else stays writable. The manta plugin asks before a file tool writes:
//
//   POST /api/agent/write-check {sessionID, paths} → {refuse: string|null}   (refused when it can't be told)
//
// Which project a session works on is brief 1's rule (agents.projectScope): Manta's own conversation has full reach.

import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { mantaFolders } from "./autonomy.mjs";
import { BOX_ID } from "./knowledge/identity.mjs";
import { scopeRefusal } from "./projectScope.mjs";

const MAX_LINKS = 40;

/** Is `path` the folder `dir` or inside it? */
export const isInside = (path, dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/**
 * Where a write to `path` really lands: every symbolic link followed, also one whose target doesn't exist yet. Parts that don't exist are
 * kept as written.
 */
export async function realTarget(path) {
  let rest = resolve(path).split(sep).filter(Boolean);
  let done = sep;
  let links = 0;
  while (rest.length) {
    const next = join(done, rest.shift());
    let st = null;
    try {
      st = await lstat(next);
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
    }
    if (!st?.isSymbolicLink()) {
      done = next;
      continue;
    }
    if (++links > MAX_LINKS) throw new Error(`too many symbolic links in ${path}`);
    rest = [...resolve(done, await readlink(next)).split(sep).filter(Boolean), ...rest];
    done = sep;
  }
  return done;
}

/** The linked worktrees of the repository whose main folder is `root` (read from its `.git/worktrees`, no git process). */
export async function linkedWorktrees(root) {
  const base = join(root, ".git", "worktrees");
  let names;
  try {
    names = await readdir(base);
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return [];
    throw e;
  }
  const out = [];
  for (const name of names) {
    try {
      const gitdir = (await readFile(join(base, name, "gitdir"), "utf8")).trim();
      if (gitdir) out.push(dirname(resolve(join(base, name), gitdir)));
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
  }
  return out;
}

const real = async (path) => {
  try {
    return await realpath(path);
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null;
    throw e;
  }
};

/**
 * @param {object} deps
 * @param {(sessionID: string) => Promise<{ kind: "all"|"project"|"unreadable", project?: string, name?: string, error?: string }>} deps.scope
 * @param {() => Promise<Array<{ slug: string, name: string, real: boolean }>>} deps.realProjects
 * @param {() => Promise<Array<{ slug: string, canonicalId: string, paths: string[], rootCommit?: string }>>} deps.projects the registry's records
 * @param {(folder: string) => Promise<string|null>} deps.rootCommitOf the first commit of the repository that folder is in today
 * @param {(sessionID: string) => Promise<string>} deps.sessionDirectory the folder relative file paths are resolved against
 * @param {string} deps.home
 */
export function createProjectLock({ scope, realProjects, projects, rootCommitOf, sessionDirectory, home }) {
  /**
   * The folders of one project: what the registry recorded, and each one's linked worktrees. With `firstCommit`, a recorded folder counts
   * only while the repository there still starts with it: one swapped for a link to another repository is not this project's. Known
   * limit: a project of plain folders without git has no commit to compare.
   */
  async function foldersOf(record, firstCommit) {
    const out = new Set();
    for (const path of record?.paths ?? []) {
      const main = await real(path);
      if (!main || (firstCommit && (await rootCommitOf(main)) !== firstCommit)) continue;
      out.add(main);
      for (const tree of await linkedWorktrees(main)) {
        const there = await real(tree);
        if (there) out.add(there);
      }
    }
    return [...out];
  }

  /**
   * `{ lock: false }` for full reach, else `{ lock: true, name, error?, protect: [{path, name}], own: [path] }`. `error` is set when the
   * session's project can't be told: then nothing is its own.
   */
  async function plan(sessionID) {
    const reach = await scope(sessionID);
    if (reach.kind === "all") return { lock: false };
    const own = reach.kind === "project" ? reach.project : null;
    const [records, listed] = await Promise.all([projects(), realProjects()]);
    const realSlugs = new Map(listed.filter((p) => p.real).map((p) => [p.slug, p.name]));
    const homes = [home, await real(home)].filter(Boolean);
    // never the home folder or one above it, whatever the list says: that would lock everything
    const tooWide = (path) => homes.some((h) => isInside(h, path));
    const protect = [];
    let mine = [];
    for (const record of records) {
      if (record.slug === own) mine = await foldersOf(record, record.rootCommit);
      else if (realSlugs.has(record.slug) && record.canonicalId !== BOX_ID) {
        for (const path of await foldersOf(record)) if (!tooWide(path)) protect.push({ path, name: realSlugs.get(record.slug) });
      }
    }
    for (const folder of mantaFolders(home)) {
      const path = await real(folder);
      if (path && !tooWide(path)) protect.push({ path, name: "Manta" });
    }
    return { lock: true, name: reach.name ?? null, ...(reach.kind === "unreadable" ? { error: reach.error } : {}), protect, own: mine };
  }

  /** The project (or "Manta") whose folder a write to `target` would land in, or null. The session's own folders win where both hold it. */
  function ownerOf(target, { protect, own }) {
    const deepest = (paths) => paths.filter((p) => isInside(target, p)).reduce((n, p) => Math.max(n, p.length), 0);
    const mine = deepest(own);
    let found = null;
    for (const p of protect) if (isInside(target, p.path) && p.path.length > mine && p.path.length > (found?.path.length ?? 0)) found = p;
    return found?.name ?? null;
  }

  /** The sentence a file tool's write is refused with, or null. Throws when it can't be told (the caller refuses). */
  async function checkWrite(sessionID, paths) {
    const p = await plan(sessionID);
    if (!p.lock) return null;
    if (p.error) return p.error;
    const directory = await sessionDirectory(sessionID);
    for (const path of paths) {
      // opencode may or may not expand `~`: both readings must be allowed
      const readings = [path, ...(path === "~" || path.startsWith("~/") ? [join(home, path.slice(2))] : [])];
      for (const reading of readings) {
        if (!isAbsolute(reading) && !directory) throw new Error("the chat's folder can't be read");
        const name = ownerOf(await realTarget(resolve(directory || sep, reading)), p);
        if (name) return scopeRefusal(p.name, name, "written");
      }
    }
    return null;
  }

  return { checkWrite };
}

/** `{ action }` for its path, else null. */
export function matchProjectLockPath(path) {
  const m = /^\/api\/agent\/(write-check)$/.exec(typeof path === "string" ? path : "");
  return m ? { action: m[1] } : null;
}

/** `{ status, body }` for one call. */
export async function projectLockResponse(action, body, lock) {
  const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
  if (!sessionID) return { status: 400, body: { error: "sessionID is required" } };
  const paths = Array.isArray(body?.paths) ? body.paths.filter((p) => typeof p === "string" && p) : [];
  if (!paths.length) return { status: 400, body: { error: "paths is required" } };
  return { status: 200, body: { refuse: await lock.checkWrite(sessionID, paths) } };
}
