// Writing files stays in the project (fix design docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md, brief 4). A project's
// chat, its tasks and its subagents don't write in another REAL project's folder (work/realProjects.mjs), its linked worktrees, or Manta's
// own folders. Everything else stays writable. Two users of one answer, both asked by the manta plugin:
//
//   POST /api/agent/write-check {sessionID, paths} → {refuse: string|null}   before a file tool writes (refused when it can't be told)
//   POST /api/agent/shell-lock  {sessionID}        → {locked, protect?, beside?}  before a shell command, and the session's policy file is
//                                                    written for the launcher (shell-lock/shell-lock.c)
//
// Which project a session works on is brief 1's rule (agents.projectScope): Manta's own conversation has full reach.

import { lstat, readdir, readFile, readlink, realpath, rename, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { mantaFolders } from "./autonomy.mjs";
import { BOX_ID } from "./knowledge/identity.mjs";
import { scopeRefusal } from "./projectScope.mjs";

export const POLICY_MAX_AGE_MS = 24 * 3_600_000; // a policy file is rewritten before every command; an old one belongs to nothing
export const PLAN_REUSE_MS = 5 * 60_000;
export const PLAN_REFRESH_MS = 30_000; // a kept plan older than this is remade behind the command, not on every one
const SESSION_RE = /^ses_[A-Za-z0-9_-]{1,120}$/;
const MAX_LINKS = 40;
// a folder a task made to work in under the temp dir is no project to keep others out of, and protecting it would refuse new temp files
export const SCRATCH_DIRS = Object.freeze(["/tmp", "/var/tmp"]);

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
 * @param {() => Promise<Array<{ slug: string, canonicalId: string, paths: string[] }>>} deps.projects the registry's records
 * @param {(sessionID: string) => Promise<string>} deps.sessionDirectory the folder relative file paths are resolved against
 * @param {string} deps.home
 * @param {string} deps.policyDir
 */
export function createProjectLock({ scope, realProjects, projects, sessionDirectory, home, policyDir, scratch = SCRATCH_DIRS, now = Date.now, log = console }) {
  const plans = new Map(); // sessionID → { at, plan }
  const computing = new Map(); // sessionID → promise
  const exists = async (path) => !!(await stat(path).catch((e) => (e?.code === "ENOENT" || e?.code === "ENOTDIR" ? null : Promise.reject(e))));

  /** A plain folder that holds other projects (the folder all the checkouts sit in) is not a project to keep others out of. */
  async function isContainer(record, folder, records) {
    if (!record.canonicalId.startsWith("path:") || (await exists(join(folder, ".git")))) return false;
    return records.some((other) => other !== record && other.paths.some((p) => p !== folder && isInside(p, folder)));
  }

  /** The folders of one project: what the registry recorded, and each one's linked worktrees. */
  async function foldersOf(record, records) {
    const out = new Set();
    for (const path of record?.paths ?? []) {
      const main = await real(path);
      if (!main || (await isContainer(record, main, records))) continue;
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
    const tooWide = (path) => homes.some((h) => isInside(h, path)) || scratch.some((d) => isInside(path, d));
    const protect = [];
    let mine = [];
    for (const record of records) {
      if (record.slug === own) mine = await foldersOf(record, records);
      else if (realSlugs.has(record.slug) && record.canonicalId !== BOX_ID) {
        for (const path of await foldersOf(record, records)) if (!tooWide(path)) protect.push({ path, name: realSlugs.get(record.slug) });
      }
    }
    for (const folder of mantaFolders(home)) {
      const path = await real(folder);
      // Manta's own are protected wherever they are
      if (path) protect.push({ path, name: "Manta" });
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

  const policyFile = (sessionID) => join(policyDir, sessionID);

  /** The parents of the protected folders: nothing new can be created directly in them from a locked shell. */
  function besideOf(protect) {
    const out = new Set();
    for (const { path } of protect) for (let d = dirname(path); d !== dirname(d); d = dirname(d)) out.add(d);
    return [...out];
  }

  async function writePolicy(sessionID, p) {
    const beside = new Set(besideOf(p.protect));
    const homes = [home, await real(home)].filter(Boolean);
    // a worktree beside the repository can be removed: its last step deletes the folder's entry in the folder above (never in home)
    const removable = [...new Set(p.own.map((x) => dirname(x)))].filter((d) => beside.has(d) && !homes.some((h) => isInside(h, d)));
    const lines = [
      ...p.protect.map((x) => `protect ${x.path}`),
      ...p.own.map((x) => `own ${x}`),
      ...removable.map((x) => `removable ${x}`),
    ].filter((line) => !line.includes("\n"));
    await mkdir(policyDir, { recursive: true, mode: 0o700 });
    const tmp = `${policyFile(sessionID)}.tmp-${process.pid}`;
    await writeFile(tmp, `${lines.join("\n")}\n`, { mode: 0o600 });
    await rename(tmp, policyFile(sessionID));
  }

  function refresh(sessionID) {
    let running = computing.get(sessionID);
    if (!running) {
      running = (async () => {
        const p = await plan(sessionID);
        if (!p.lock) await rm(policyFile(sessionID), { force: true });
        // a project that can't be told right now keeps the last policy; with none, every project is protected
        else if (!p.error || !(await exists(policyFile(sessionID)))) await writePolicy(sessionID, p);
        plans.set(sessionID, { at: now(), plan: p });
        return p;
      })().finally(() => computing.delete(sessionID));
      computing.set(sessionID, running);
    }
    return running;
  }

  /**
   * Put the session's policy file in place before a shell command. A plan made in the last few minutes answers at once and is remade in the
   * background, so a command doesn't wait for it.
   */
  async function shellLock(sessionID) {
    if (!SESSION_RE.test(sessionID)) throw new Error("not a session id");
    const kept = plans.get(sessionID);
    let p;
    if (kept && now() - kept.at < PLAN_REUSE_MS && (!kept.plan.lock || (await exists(policyFile(sessionID))))) {
      p = kept.plan;
      if (now() - kept.at >= PLAN_REFRESH_MS) refresh(sessionID).catch((e) => log.warn?.(`[project-lock] couldn't remake the write lock of ${sessionID}: ${e?.message ?? e}`));
    } else p = await refresh(sessionID);
    return p.lock ? { locked: true, protect: p.protect.map((x) => x.path), beside: besideOf(p.protect) } : { locked: false };
  }

  /** Drop the policy files of sessions that ran nothing for a day. */
  async function sweep() {
    let names;
    try {
      names = await readdir(policyDir);
    } catch (e) {
      if (e?.code === "ENOENT") return;
      throw e;
    }
    for (const name of names) {
      if (!name.startsWith("ses_")) continue;
      const path = join(policyDir, name);
      const st = await stat(path).catch(() => null); // removed meanwhile
      if (st && now() - st.mtimeMs > POLICY_MAX_AGE_MS) await rm(path, { force: true });
    }
    for (const [sessionID, kept] of plans) if (now() - kept.at > POLICY_MAX_AGE_MS) plans.delete(sessionID);
  }

  /** Resolves when no plan is being remade. */
  const settled = () => Promise.allSettled([...computing.values()]);

  return { checkWrite, shellLock, sweep, settled };
}

/** `{ action }` for the two paths, else null. */
export function matchProjectLockPath(path) {
  const m = /^\/api\/agent\/(write-check|shell-lock)$/.exec(typeof path === "string" ? path : "");
  return m ? { action: m[1] } : null;
}

/** `{ status, body }` for one call. */
export async function projectLockResponse(action, body, lock) {
  const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
  if (!sessionID) return { status: 400, body: { error: "sessionID is required" } };
  if (action === "shell-lock") return { status: 200, body: await lock.shellLock(sessionID) };
  const paths = Array.isArray(body?.paths) ? body.paths.filter((p) => typeof p === "string" && p) : [];
  if (!paths.length) return { status: 400, body: { error: "paths is required" } };
  return { status: 200, body: { refuse: await lock.checkWrite(sessionID, paths) } };
}
