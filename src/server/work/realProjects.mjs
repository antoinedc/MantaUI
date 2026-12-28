// Which of the registry's projects are real for the rail, Home and `work:counts` (work-modes polish, 2026-12-19).
//
// The registry lists every folder a task or a chat ever ran in: 37 projects on the user's box, most of them junk (a task's worktree folder that is gone, a
// scratch folder, a second checkout of one repository). A project is REAL when its folder is usable and something says it is alive:
//   - a workspace: the folder of a tmux session the person runs (a window a task opened for itself, `job` or `view`, doesn't count; a chat Manta leads
//     lives in such a window, so a lead conversation is covered), or
//   - tracker items still open or active, or
//   - runs live now or ended within the last REAL_WINDOW_DAYS days.
// And it is NOT real, whatever else is true, when every folder recorded for it is inside the system's temporary folder (`temporary`: the status reads never list it,
// even while something waits in it; a mixed project is classified on its other folders), when its folder no longer exists, or when its folder is a linked git worktree of another repository (it is
// folded into that repository's project: `foldedInto`, when the registry knows it). A hidden project keeps showing while anything waits on the person in it (a decision, an unread Ready artifact, a failure nobody picked up)
// (the status reads keep it then; never a temporary one), and everything about it stays readable through `work:project`, `work:activity` and `work:item`.
//
// Load rule: the one statement (`SQL`) is one indexed seek per project (a covering item_project range, the partial item_run_live, item_run_ended); the folders
// are a stat and a read of a `.git` file of at most 2 KB each; the tmux listing is the box's own cached one. The answer is kept for 30 s, or until the set of
// projects with a workspace changes (`openKey`), and read by one caller at a time. This file is not one of the status reads' own (those never touch a file), which is why it is its own module.
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";

export const REAL_WINDOW_DAYS = 14;
export const KEEP_MS = 30_000;
const LOOKUP_PARALLEL = 4;
const DAY_MS = 86_400_000;
const join = (a, b) => `${a.replace(/\/+$/, "")}/${b}`;

export const SQL = Object.freeze({
  // one row per project handed in (JSON): has it an open or active item, a live run, a run that ended since `?`
  evidence: `SELECT p.value AS project_slug,
      EXISTS (SELECT 1 FROM item i WHERE i.project_slug=p.value AND i.state_category IN ('open','active')) AS items,
      (EXISTS (SELECT 1 FROM item_run r INDEXED BY item_run_live WHERE r.project_slug=p.value AND r.status IN ('queued','running'))
        OR EXISTS (SELECT 1 FROM item_run r INDEXED BY item_run_ended WHERE r.project_slug=p.value AND r.ended_at>=?)) AS runs
    FROM json_each(?) p`,
});

/**
 * What a folder is: `{ state: "missing" }`, `{ state: "worktree", root }` (a linked git worktree; `root` is the folder of the repository it belongs to) or
 * `{ state: "folder" }`. A folder that can't be read for another reason (permissions) is `folder`: nothing is hidden on a guess.
 */
export async function inspectFolder(path, { stat: statFn = stat, readFile: read = readFile } = {}) {
  try {
    await statFn(path);
  } catch (e) {
    return e?.code === "ENOENT" || e?.code === "ENOTDIR" ? { state: "missing" } : { state: "folder" };
  }
  try {
    const dotGit = join(path, ".git");
    if (!(await statFn(dotGit)).isFile()) return { state: "folder" };
    const text = String(await read(dotGit, "utf8")).slice(0, 2048);
    const gitdir = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
    const cut = gitdir ? gitdir.indexOf("/worktrees/") : -1;
    if (cut < 0) return { state: "folder" }; // a submodule's `.git` file points elsewhere
    const common = gitdir.slice(0, cut);
    return { state: "worktree", root: basename(common) === ".git" ? dirname(common) : common };
  } catch {
    return { state: "folder" }; // no `.git`, or one that can't be read: an ordinary folder
  }
}

/** Is `path` the folder `dir` or inside it, by whole path parts (`/tmpfoo` is not inside `/tmp`)? */
const within = (path, dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/**
 * The system's temporary folders, each as written and with links resolved (so either spelling of a project's folder matches). A root that holds the home folder is
 * left out: it would hide every project.
 */
export async function temporaryRootsOf({ tmp = tmpdir(), home = homedir(), realpath: real = realpath } = {}) {
  const both = async (path) => {
    try {
      return [resolve(path), await real(path)];
    } catch (e) {
      if (e?.code === "ENOENT") return [resolve(path)]; // not there: nothing to follow
      throw e;
    }
  };
  const homes = await both(home);
  const roots = (await Promise.all([tmp, "/tmp"].map(both))).filter((forms) => !forms.some((root) => homes.some((h) => within(h, root))));
  return [...new Set(roots.flat())];
}

/** One project's folder from its recorded folders: missing when none is left; a worktree when every one that is left is; else a folder (a project with no folder recorded is the box's own). */
export function folderOf(states) {
  if (states.length === 0) return { state: "folder" };
  const here = states.filter((s) => s.state !== "missing");
  if (here.length === 0) return { state: "missing" };
  return here.every((s) => s.state === "worktree") ? here[0] : { state: "folder" };
}

/**
 * The folders of the person's own workspaces, from the box's tmux listing: each session's folder and the live folder of each window the person opened (a window
 * a task or a viewer opened for itself says nothing about the person's work), leaving out the agents' own session. A folder tmux marks deleted is named without the mark.
 */
export function workspaceFoldersOf(sessions, { agentsSession = "manta-agents" } = {}) {
  const out = [];
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (s?.tmuxSession === agentsSession) continue;
    const own = (s?.windows ?? []).filter((w) => (w?.owner ?? "user") === "user");
    if (own.length === 0) continue;
    if (s.startPath) out.push(s.startPath);
    for (const w of own) if (w.paneCurrentPath) out.push(String(w.paneCurrentPath).replace(/ \(deleted\)$/, ""));
  }
  return out;
}

/**
 * The rule, pure. `projects`: registry entries (`slug`, `name`, `paths`); `folders`: slug → `folderOf(...)`; `evidence`: slug → `{ items, runs }` (0/1);
 * `workspaces`: slugs with a tmux workspace of the person's. Answers every project, in the registry's order, with `real` and the reason (`why`).
 */
export function classify({ projects, folders, evidence, workspaces }) {
  const bySlugOfRoot = (root) => projects.find((p) => (p.paths ?? []).includes(root))?.slug ?? null;
  return projects.map((p) => {
    const base = { slug: p.slug, name: p.name };
    const folder = folders.get(p.slug) ?? { state: "folder" };
    if (folder.state === "temporary") return { ...base, real: false, why: "temporary" };
    if (folder.state === "missing") return { ...base, real: false, why: "folder-missing" };
    if (folder.state === "worktree") return { ...base, real: false, why: "worktree", foldedInto: bySlugOfRoot(folder.root) };
    const e = evidence.get(p.slug) ?? {};
    if (workspaces.has(p.slug)) return { ...base, real: true, why: "workspace" };
    if (e.items) return { ...base, real: true, why: "items" };
    if (e.runs) return { ...base, real: true, why: "runs" };
    return { ...base, real: false, why: "quiet" };
  });
}

/**
 * @param {object} deps
 * @param {() => Promise<Array<{ slug: string, name: string, paths: string[] }>>} deps.list the registry's projects with the folders it recorded
 * @param {{ all: Function }} deps.handle the request store's `trackerHandle()`
 * @param {() => Promise<string[]>} deps.workspaceFolders the folders of the person's own tmux windows (and each workspace's folder), as the box lists them
 * @param {(folder: string) => Promise<string|null>} deps.slugOfFolder the registered project a folder belongs to (a read: nothing is registered)
 * @param {(path: string) => Promise<{state: string, root?: string}>} [deps.inspect]
 * @param {() => Promise<string[]>} [deps.temporaryRoots] the temporary folders: a project with no folder outside them is never real
 * @returns {(() => Promise<Array<{ slug: string, name: string, real: boolean, why: string, foldedInto?: string|null }>>) & { openKey: () => Promise<string> }}
 */
export function createRealProjects({ list, handle, workspaceFolders, slugOfFolder, inspect = inspectFolder, now = Date.now, keepMs = KEEP_MS, windowDays = REAL_WINDOW_DAYS, temporaryRoots = temporaryRootsOf, warn = console.warn }) {
  let kept = null; // { at, value, open }
  let inflight = null; // { open, promise }
  let open = ""; // the last `openKey` answer

  /** The projects that have a workspace now. */
  async function openSlugs() {
    const found = new Set();
    const queue = [...new Set(await workspaceFolders())];
    await Promise.all(Array.from({ length: Math.min(LOOKUP_PARALLEL, queue.length) }, async () => {
      for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) {
        const slug = await slugOfFolder(folder);
        if (slug) found.add(slug);
      }
    }));
    return found;
  }

  async function compute() {
    const projects = await list();
    const slugs = projects.map((p) => p.slug);
    const folders = new Map();
    const roots = await temporaryRoots();
    await Promise.all(projects.map(async (p) => {
      const paths = p.paths ?? [];
      const lasting = paths.filter((path) => !roots.some((root) => within(resolve(path), root)));
      folders.set(p.slug, paths.length && !lasting.length ? { state: "temporary" } : folderOf(await Promise.all(lasting.map((path) => inspect(path)))));
    }));
    const evidence = new Map(handle.all(SQL.evidence, now() - windowDays * DAY_MS, JSON.stringify(slugs)).map((r) => [r.project_slug, { items: r.items === 1, runs: r.runs === 1 }]));
    let workspaces = new Set();
    let known = true;
    try {
      workspaces = await openSlugs();
    } catch (e) {
      // the list of workspaces couldn't be read: no project is hidden for want of one (that would be a guess), and the next read asks again
      known = false;
      warn(`[work] couldn't read the workspaces, so no project is hidden for lack of one: ${e?.message ?? e}`);
    }
    const out = classify({ projects, folders, evidence, workspaces });
    return { known, out: known ? out : out.map((p) => (p.why === "quiet" ? { ...p, real: true, why: "workspaces-unknown" } : p)) };
  }

  async function realProjects() {
    const t = now();
    if (kept && kept.open === open && t - kept.at < keepMs) return kept.value;
    if (inflight?.open !== open) {
      const mine = open;
      const promise = compute()
        .then(({ known, out }) => { if (known) kept = { at: now(), value: out, open: mine }; return out; })
        .finally(() => { if (inflight?.promise === promise) inflight = null; });
      inflight = { open: mine, promise };
    }
    return inflight.promise;
  }
  /** Which projects have a workspace now, as one string: a reader that keeps this list reads it again when this changes. */
  realProjects.openKey = async () => {
    try {
      open = [...(await openSlugs())].sort().join();
    } catch {
      open = "unknown"; // the read that this change causes warns, and hides no project for lack of a workspace
    }
    return open;
  };
  return realProjects;
}
