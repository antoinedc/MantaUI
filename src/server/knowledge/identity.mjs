// identity.mjs — project identity (spec §3.1): canonical id, slug, and the
// committed project registry (`projects.json`) with aliases.
//
//   canonical id   origin remote, else the alphabetically first remote, parsed
//                  with detectForge + repoKey into `host/owner/repo`; another
//                  host is normalised the same way (scheme, credentials and
//                  `.git` stripped, host lowercased) into `host/path`; no
//                  remote → `path:<realpath of the main worktree>`; a directory
//                  outside any repo → its own project `path:<realpath>` (a
//                  handbook folder), except the box user's home, the filesystem
//                  root and Manta's own folders → the pseudo-project `box`.
//   slug           `<name>-<h>` — pinned in `slugFor`.
//
// Pure functions + a resolver/registry over an injected git runner and fs.

import { createHash } from "node:crypto";
import { realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename } from "node:path";
import { detectForge, repoKey } from "../../shared/forge.mjs";

export const BOX_ID = "box";
export const SLUG_RE = /^[a-z0-9-]{1,40}-[0-9a-f]{10}$/;

const sha256hex = (s) => createHash("sha256").update(String(s)).digest("hex");

/** Lowercase, non-[a-z0-9] runs → `-`, trimmed of `-`, cut to 40; empty → "project". */
export function slugName(name) {
  const base = String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return base === "" ? "project" : base;
}

/** `<name>-<first 10 hex of sha256(canonicalId)>`; matches SLUG_RE, no dots. */
export function slugFor(canonicalId, name) {
  return `${slugName(name)}-${sha256hex(canonicalId).slice(0, 10)}`;
}

/**
 * A git remote URL → `{ id, name }` or null (a local-path remote, a non-URL, an
 * empty string). GitHub/GitLab go through detectForge + repoKey so ssh and https
 * forms of one repository agree; any other host is `host/path` lowercased host,
 * credentials, scheme, `.git` and slashes stripped, path case kept.
 */
export function normalizeRemote(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  const input = remoteUrl.trim();
  if (input === "") return null;
  const forge = detectForge(input);
  if (forge) return { id: repoKey(forge), name: forge.repo };

  let host;
  let path;
  const scp = input.match(/^[^@\s/]+@([^:\s/]+):(?!\/\/)(.+)$/);
  if (scp) {
    host = scp[1];
    path = scp[2];
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    let url;
    try {
      url = new URL(input);
    } catch {
      return null;
    }
    if (url.protocol === "file:") return null;
    host = url.hostname;
    path = url.pathname;
  } else {
    return null; // an absolute/relative path or a bare word
  }
  host = String(host).toLowerCase();
  path = String(path).replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").replace(/\/+$/g, "");
  if (host === "" || path === "") return null;
  const name = path.split("/").pop();
  return { id: `${host}/${path}`, name };
}

/** origin, else the alphabetically first remote name; null when there is none. */
export function pickRemoteName(names) {
  const list = [...new Set((names ?? []).map((n) => String(n).trim()).filter(Boolean))].sort();
  if (list.length === 0) return null;
  return list.includes("origin") ? "origin" : list[0];
}

/**
 * `git remote -v` → `{ names, fetchUrls }`: every remote's name, and each one's fetch URL (what `git remote get-url <name>` prints, with
 * `url.<base>.insteadOf` rewriting applied). One run answers both questions the resolver used to ask in two.
 */
export function parseRemotes(verbose) {
  const names = [];
  const fetchUrls = new Map();
  for (const line of String(verbose ?? "").split("\n")) {
    const m = /^(\S+)\t(.*) \((fetch|push)\)$/.exec(line.trimEnd());
    if (!m) continue;
    names.push(m[1]);
    if (m[3] === "fetch" && !fetchUrls.has(m[1])) fetchUrls.set(m[1], m[2]);
  }
  return { names, fetchUrls };
}

/** First `worktree <path>` of `git worktree list --porcelain` = the main worktree. */
export function parseMainWorktree(porcelain) {
  for (const line of String(porcelain ?? "").split("\n")) {
    if (line.startsWith("worktree ")) return line.slice("worktree ".length).trim();
  }
  return null;
}

const BOX_PROJECT = Object.freeze({ canonicalId: BOX_ID, name: "Box", repoRoot: null, kind: "box" });

/**
 * Resolve a directory to its project identity.
 * deps: git (a gitRunner), realpath, isDirectory, now, cacheMs, staleMs (0: off), home, isBoxFolder.
 * `isBoxFolder(realDir)`: folders that belong to no project besides the home folder and the filesystem root (Manta's own folders).
 * `staleMs`: for that long AFTER an answer expired it is still returned at once while one lookup in the background renews it — a
 * folder's project almost never changes, and the Fleet page must not wait for git on every cache expiry.
 * `resolve(dir)` → `{ canonicalId, name, repoRoot, kind: "remote"|"path"|"box" }`
 * or null when the directory no longer exists / cannot be read.
 */
export function createIdentityResolver({ git, realpath = fsRealpath, isDirectory, now = Date.now, cacheMs = 5 * 60_000, staleMs = 0, home = homedir(), isBoxFolder = () => false } = {}) {
  const isDir =
    isDirectory ??
    (async (p) => {
      try {
        return (await fsStat(p)).isDirectory();
      } catch {
        return false;
      }
    });
  const cache = new Map(); // dir → { at, value }
  const inFlight = new Map(); // dir → the lookup under way: concurrent askers about one folder share it

  // A git failure is NEVER read as "not a repository" unless git says so: a timeout, a dubious-ownership refusal or a
  // locked repo says nothing about what the directory is, and a wrong `box`/`path:` identity would be permanent.
  const TRANSIENT = Symbol("transient");
  async function gitOut(cwd, args, { tolerate = false } = {}) {
    try {
      return await git.run(args, { cwd });
    } catch (e) {
      if (tolerate) return null;
      const text = `${e?.stderr ?? ""}\n${e?.message ?? ""}`;
      if (/not a git repository/i.test(text)) return NOT_A_REPO;
      return TRANSIENT;
    }
  }
  const NOT_A_REPO = Symbol("not-a-repo");

  /** The folders that are no project of their own: the filesystem root, the box user's home (as written and as it really is), Manta's own folders. */
  async function isBox(dir) {
    const homes = [home];
    try {
      homes.push(await realpath(home));
    } catch {
      /* the plain path stands */
    }
    return dir === "/" || homes.includes(dir) || isBoxFolder(dir);
  }

  /** A folder outside any repository is a project of its own, keyed by its real path: `git init` there later keeps the same id (the remote-less path id). */
  function plainFolderProject(dir) {
    const id = `path:${dir}`;
    // no repository means no root commit to look up (a later `git init` resolves through the repository branch above)
    return { canonicalId: id, name: basename(dir), repoRoot: dir, kind: "path", pathId: id, rootCommit: null };
  }

  /** The identity, or TRANSIENT when git could not answer (never cached, retried by the next caller). */
  async function resolveUncached(directory) {
    if (!(await isDir(directory))) return null;
    let dir;
    try {
      dir = await realpath(directory);
    } catch {
      return null;
    }
    // these folders are no project whatever git says about them (a home folder under version control is a dotfiles setup, not a project)
    if (await isBox(dir)) return { ...BOX_PROJECT };
    // the three questions are independent: asked together (a cold lookup used to wait for four git runs one after another, and
    // the Fleet page asks about several folders at once); the answers are read in the same order as before. `remote -v` gives the
    // remote names AND their URLs, so a repository with a remote costs three git runs, not four (each is a process start from a
    // 1–2 GB server: docs/reviews/2026-12-20-fix-design-backend-speed.md B2).
    const [top, wtOut, remotesOut] = await Promise.all([
      gitOut(dir, ["rev-parse", "--show-toplevel"]),
      gitOut(dir, ["worktree", "list", "--porcelain"]),
      gitOut(dir, ["remote", "-v"]),
    ]);
    if (top === NOT_A_REPO) return plainFolderProject(dir);
    if (top === TRANSIENT || String(top).trim() === "") return TRANSIENT;
    if (wtOut === TRANSIENT || wtOut === NOT_A_REPO) return TRANSIENT;
    const wt = parseMainWorktree(wtOut);
    let root = wt ?? top.trim();
    try {
      root = await realpath(root);
    } catch {
      /* keep as reported */
    }
    if (remotesOut === TRANSIENT || remotesOut === NOT_A_REPO) return TRANSIENT;
    const { names, fetchUrls } = parseRemotes(remotesOut);
    const remoteName = pickRemoteName(names);
    if (remoteName) {
      const url = fetchUrls.get(remoteName);
      if (url === undefined) return TRANSIENT; // a remote with no fetch URL line: git could not say (as a failing `remote get-url` was)
      const parsed = normalizeRemote(url);
      if (parsed) return withLazyRoot({ canonicalId: parsed.id, name: parsed.name, repoRoot: root, kind: "remote", pathId: `path:${root}` }, dir);
    }
    return withLazyRoot({ canonicalId: `path:${root}`, name: basename(root), repoRoot: root, kind: "path", pathId: `path:${root}` }, dir);
  }

  // The root commit costs a `git rev-list`, and only two moments need it (registering a project, a path-match carry-over),
  // so it is a lazy, memoised, non-enumerable `rootCommitOf()` on the identity rather than a field computed on every resolve.
  function withLazyRoot(identity, dir) {
    let memo = null;
    Object.defineProperty(identity, "rootCommitOf", { value: () => (memo ??= rootCommitOf(dir)), enumerable: false });
    return identity;
  }

  /** The repository's first root commit (sorted, so it is stable); null for an empty repository. */
  async function rootCommitOf(dir) {
    const out = await gitOut(dir, ["rev-list", "--max-parents=0", "HEAD"], { tolerate: true });
    const first = out ? out.split("\n").map((l) => l.trim()).filter(Boolean).sort()[0] : null;
    return first && /^[0-9a-f]{7,64}$/.test(first) ? first : null;
  }

  return {
    async resolve(directory) {
      if (typeof directory !== "string" || directory === "") return null;
      const t = now();
      const hit = cache.get(directory);
      if (hit && t - hit.at < cacheMs) return hit.value;
      const lookup = () => {
        let pending = inFlight.get(directory);
        if (!pending) {
          pending = resolveUncached(directory)
            .then((value) => {
              if (value !== TRANSIENT && value !== null) {
                cache.set(directory, { at: t, value });
                if (cache.size > 2000) cache.delete(cache.keys().next().value);
              }
              return value;
            })
            .finally(() => inFlight.delete(directory));
          inFlight.set(directory, pending);
        }
        return pending;
      };
      // an answer that expired a moment ago is served while ONE lookup renews it (the renewal's failure changes nothing)
      if (hit && staleMs > 0 && t - hit.at < cacheMs + staleMs) {
        lookup().catch(() => {});
        return hit.value;
      }
      const value = await lookup();
      if (value === TRANSIENT) return null;
      return value;
    },
    invalidate(directory) {
      if (directory === undefined) cache.clear();
      else cache.delete(directory);
    },
  };
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const emptyRegistry = () => ({ version: 1, projects: {} });

/**
 * The committed project registry (`projects.json`):
 * `{ version: 1, projects: { <slug>: { canonicalId, slug, displayName, aliases[], paths[] } } }`.
 * `paths` are the main-worktree real paths seen for the project; they are how a
 * changed id (a remote added later, a remote renamed) finds its project again.
 * `removed: { <slug>: { canonicalId, aliases[], at } }` lists the projects the user's lead took out of the list (`remove`): `identify` registers none of them
 * again for a background read (it answers null, "no project"), only for a conversation the user opens in its folder (`identify(dir, { userOpened: true })`).
 * deps: resolver, load() → doc, save(doc, message) (persists + commits).
 */
export function createProjectRegistry({ resolver, load, save, now = Date.now } = {}) {
  let doc = null;
  const read = async () => {
    const loaded = await load();
    doc = loaded && typeof loaded === "object" && loaded.projects && typeof loaded.projects === "object" ? loaded : emptyRegistry();
    // projects.json is hand-editable: a slug becomes a file path and a config key, so only well-formed entries are kept.
    for (const [key, p] of Object.entries(doc.projects)) {
      if (!SLUG_RE.test(key) || !p || typeof p !== "object" || p.slug !== key || typeof p.canonicalId !== "string") delete doc.projects[key];
      else {
        p.aliases = Array.isArray(p.aliases) ? p.aliases.filter((a) => typeof a === "string") : [];
        p.paths = Array.isArray(p.paths) ? p.paths.filter((a) => typeof a === "string") : [];
      }
    }
    const removed = doc.removed && typeof doc.removed === "object" && !Array.isArray(doc.removed) ? doc.removed : {};
    for (const [key, p] of Object.entries(removed)) {
      if (!SLUG_RE.test(key) || !p || typeof p !== "object" || typeof p.canonicalId !== "string") delete removed[key];
      else p.aliases = Array.isArray(p.aliases) ? p.aliases.filter((a) => typeof a === "string") : [];
    }
    doc.removed = removed;
    return doc;
  };
  // One load for every first reader: a second one finishing later would replace `doc`, losing what was registered in between.
  let loading = null;
  const ensure = () =>
    (loading ??= read().catch((e) => {
      loading = null; // a failed read is not kept: the next caller reads again
      throw e;
    }));
  /** The removed project this identity belongs to (by canonical id, alias or the folder's path id), or null. */
  const removedMatch = (d, r) => Object.entries(d.removed).find(([slug, p]) => [r.canonicalId, r.pathId].some((id) => id && (p.canonicalId === id || p.aliases.includes(id))) || slug === slugFor(r.canonicalId, r.name))?.[0] ?? null;
  const byId = (d, id) => Object.values(d.projects).find((p) => p.canonicalId === id || p.aliases.includes(id));
  const addUnique = (arr, v) => {
    if (v && !arr.includes(v)) arr.push(v);
  };

  async function persist(message) {
    await save(doc, message);
  }

  return {
    async list() {
      return Object.values((await ensure()).projects).map((p) => ({ ...p, aliases: [...p.aliases], paths: [...p.paths] }));
    },
    async get(slug) {
      const p = (await ensure()).projects[slug];
      return p ? { ...p, aliases: [...p.aliases], paths: [...p.paths] } : null;
    },
    /**
     * Takes a project out of the registry (the project list); returns the removed record, or null when there is none with that slug. It touches nothing else:
     * not the folder, not the repository, not what is stored under the slug (tracker items, notes). The slug goes on the `removed` list: no background read
     * (Fleet, Needs you, routines, the tracker's caller, a session's pin) registers it again; the next conversation the user opens in its folder
     * (`identify(dir, { userOpened: true })`) does, with the same slug. A save that fails puts the record back and throws.
     */
    async remove(slug) {
      const d = await ensure();
      const p = d.projects[slug];
      if (!p) return null;
      delete d.projects[slug];
      d.removed[slug] = { canonicalId: p.canonicalId, aliases: [...p.aliases], paths: [...p.paths], at: now() };
      try {
        await persist(`Remove project ${slug}`);
      } catch (e) {
        d.projects[slug] = p;
        delete d.removed[slug];
        throw e;
      }
      return { ...p, aliases: [...p.aliases], paths: [...p.paths] };
    },
    /** The slugs of the removed projects (the tracker stops sorting and launching for them). */
    async removedSlugs() {
      return Object.keys((await ensure()).removed);
    },
    /** The removed projects with the folders they had (none for one removed before they were kept): a name they could mean stays theirs. */
    async removed() {
      return Object.entries((await ensure()).removed).map(([slug, p]) => ({
        slug,
        canonicalId: p.canonicalId,
        aliases: [...p.aliases],
        paths: Array.isArray(p.paths) ? p.paths.filter((a) => typeof a === "string") : [],
      }));
    },
    async findById(id) {
      const p = byId(await ensure(), id);
      return p ? { ...p } : null;
    },
    /**
     * A READ-ONLY identify: the registered project whose canonical id or alias `directory` resolves to, else null. Unlike
     * `identify` it never registers a project, records a path or saves anything — it only answers "is this folder that project?".
     * `strict`: a folder the resolver can't answer about (git failed or timed out) throws instead of reading as "no project".
     */
    async lookup(directory, { strict = false } = {}) {
      const r = await resolver.resolve(directory);
      if (!r && strict) throw new Error(`couldn't tell which project ${directory} belongs to`);
      if (!r) return null;
      const p = byId(await ensure(), r.canonicalId);
      return p ? { slug: p.slug, canonicalId: p.canonicalId, displayName: p.displayName } : null;
    },
    /** The first commit of the repository `directory` is in today, else null. A read: nothing is registered. */
    async rootCommitOf(directory) {
      return (await (await resolver.resolve(directory))?.rootCommitOf?.()) ?? null;
    },
    /**
     * Resolve `directory` to its registered project, registering it on first
     * sight. `movedFrom` (an old directory) lets a caller that knows a
     * directory moved carry the project across the move. Returns
     * `{ slug, canonicalId, displayName, created, changed }` or null when the
     * directory cannot be resolved, or belongs to a removed project and `userOpened`
     * is not set: only a conversation the user opens there (`userOpened: true`) lists it again.
     */
    async identify(directory, { movedFrom, userOpened = false } = {}) {
      const r = await resolver.resolve(directory);
      if (!r) return null;
      const d = await ensure();
      let project = byId(d, r.canonicalId);
      let changed = false;
      let created = false;
      let message = "";
      if (!project) {
        const gone = removedMatch(d, r);
        if (gone) {
          if (!userOpened) return null;
          delete d.removed[gone]; // saved with the registration below
          changed = true;
          message = `Register project ${gone} again`;
        }
      }
      // resolvers (and tests) may hand a ready `rootCommit`; the real one gives a lazy `rootCommitOf()`
      const rootOf = async () => ("rootCommit" in r ? (r.rootCommit ?? null) : r.rootCommitOf ? ((await r.rootCommitOf()) ?? null) : null);

      if (!project) {
        // The id changed (remote added/renamed, directory moved): find the project by the
        // path it lived at, or by the old directory the caller names.
        let oldRoot = r.repoRoot;
        if (movedFrom) {
          const prev = await resolver.resolve(movedFrom);
          oldRoot = prev?.repoRoot ?? movedFrom;
        }
        const candidates = [r.pathId, oldRoot ? `path:${oldRoot}` : null].filter(Boolean);
        // A path match carries a project over only when it is still the same repository: the root commit matches the
        // one recorded, or the project was identified by path in the first place (nothing else to compare). A different
        // repository cloned into a reused folder is a new project.
        const pathMatches = Object.values(d.projects).filter((p) => oldRoot && p.paths.includes(oldRoot));
        const needsRoot = pathMatches.some((p) => !p.canonicalId.startsWith("path:") && p.rootCommit);
        const here = needsRoot ? await rootOf() : null;
        const sameRepo = (p) => p.canonicalId.startsWith("path:") || (!!p.rootCommit && !!here && p.rootCommit === here);
        project = pathMatches.find(sameRepo) ?? candidates.map((id) => byId(d, id)).find(Boolean);
        if (project && project.canonicalId !== r.canonicalId) {
          addUnique(project.aliases, project.canonicalId);
          project.canonicalId = r.canonicalId;
          changed = true;
          message = `Re-identify ${project.slug}`;
        }
      }
      if (!project) {
        const slug = slugFor(r.canonicalId, r.name);
        const root = r.kind === "box" ? null : await rootOf();
        project = { canonicalId: r.canonicalId, slug, displayName: r.name, aliases: [], paths: [], ...(root ? { rootCommit: root } : {}) };
        d.projects[slug] = project;
        created = true;
        changed = true;
        message = `Register project ${slug}`;
      }
      if (!project.rootCommit && r.kind !== "box") {
        const root = await rootOf();
        if (root) {
          project.rootCommit = root;
          changed = true;
          message ||= `Record root commit for ${project.slug}`;
        }
      }
      if (r.repoRoot && !project.paths.includes(r.repoRoot)) {
        project.paths.push(r.repoRoot);
        if (project.paths.length > 8) project.paths.shift();
        changed = true;
        message ||= `Record path for ${project.slug}`;
      }
      if (r.kind !== "box" && project.displayName !== r.name && created === false && r.kind === "remote") {
        project.displayName = r.name;
        changed = true;
        message ||= `Rename ${project.slug}`;
      }
      if (changed) await persist(message);
      return { slug: project.slug, canonicalId: project.canonicalId, displayName: project.displayName, created, changed, at: now() };
    },
  };
}
