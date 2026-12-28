// local.mjs — implements the "local" IPC channels for the mobile server.
//
// On the desktop (Electron), many of these channels talk to the user's Mac:
// clipboard, drag-drop file paths, shell.openExternal, SSH for git/fs, etc.
// On the mobile server we ARE the remote Linux box, so git/fs run natively,
// config persists to a JSON file, and desktop-only concepts (Mac clipboard,
// drag-drop local paths, peek-remote-file-then-open-in-Mac-app, mosh transport)
// are no-ops documented below.

import { proposedRoot } from "./sessionNaming.mjs";
import { run } from "./tmux.mjs";
import { gitRun } from "./gitExec.mjs";
import { hardenGitArgs } from "./gitHardening.mjs";
import { armChildDeadline } from "./childDeadline.mjs";
import { spawn as nodeSpawn } from "node:child_process";
import { readdir, readFile, stat, realpath, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, basename, isAbsolute, resolve } from "node:path";
import { statePath, expandTilde } from "../shared/paths.mjs";
import { deriveWorktree, isWorktreeDirtyError } from "../shared/worktree.mjs";
import { resolveJobBase, serialised } from "./jobBase.mjs";
import { unlockMantaWorktree } from "./worktreeLock.mjs";
import { headIsReferenced } from "./gitState.mjs";
import { slugifyProjectName, uniqueSessionName } from "../shared/projectName.mjs";
import { detectForge, repoKey } from "../shared/forge.mjs";
import { runLoginShell } from "./launchers.mjs";
import { createMutex, readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { dropRetiredLogKeys, migrateCacheTtlChoice, migrateCacheTtlDefault, migrateHandoffModeDefault } from "../shared/configMigration.mjs";
import { withHandSetLimit } from "./jobLimit.mjs";
import { limitError } from "../shared/limits.mjs";

// ============================================================
// Config persistence (real implementation — renderer depends on it)
// ============================================================
//
// store.ts reads cfg.chatAutoAllow (toggleable from Settings).
// If chatAutoAllow returns a falsy value the UI renders fine (it's just off).
//
// Shape mirrors src/main/config.ts DEFAULT_CONFIG + AppConfig from shared/types.ts:
//   { projects, chatAutoAllow }
//
// On the mobile server we ARE the remote Linux box, so git/fs run natively
// and desktop-only concepts (Mac clipboard, drag-drop local paths, peek-remote-file)
// are no-ops documented below.

const CONFIG_PATH = statePath("config.json");

// atomic writes route through jsonStore.mjs (single source of truth for the
// temp-file-then-rename dance). `writeJsonAtomic` takes already-serialized
// bytes, so it works for the config JSON and the plain-text ~/.tmux.conf
// rewrites alike.

const DEFAULT_CONFIG = {
  projects: [],
  chatAutoAllow: false,
  // Auto-handoff (spec 2026-10-26): "auto" replaces a conversation that outgrew
  // its context budget with a fresh one carrying a handoff prompt; "suggest"
  // only offers the prompt as a card; "off" never acts on its own (manual and
  // agent entries still work). This is the BOX default; each session may carry
  // its own mode (handoff engine state). Default suggest since 2026-10-27; the
  // marker makes a fresh config count as already migrated, so a deliberate
  // choice is never reset by migrateHandoffModeDefault.
  handoffMode: "suggest",
  handoffModeDefaultMigrated: true,
  // `cacheTtl` is deliberately NOT a default: absent means "never chosen" (conversations 1 hour, background work 5 minutes).
  // The marker makes a fresh config count as already migrated, so a later deliberate "5m" is never dropped by
  // migrateCacheTtlChoice.
  cacheTtlChoiceMigrated: true,
  // BET-246: per-session worktree defaults (settings-only — read via the
  // generic configGet/configUpdate channel like every other AppConfig field).
  worktreePerSession: false,
  worktreeCleanOnClose: false,
  // BET-427: hours an upload batch dir survives before the hourly sweep in
  // uploads.mjs deletes it. 0 disables cleanup. Default 24h (more forgiving
  // than the old 1h so a file survives a long session).
  uploadCleanupHours: 24,
  // BET-834: hours a voice note's audio survives before the voiceNotes.mjs
  // sweep deletes the file (transcript + waveform are kept forever). 0 = keep
  // forever. Default 168 (7 days).
  voiceNoteTtlHours: 168,
  // BET-799: user-configured self-hosted forge hosts — `[{ host, kind, apiBase? }]`.
  // Lets a self-hosted GitHub/GitLab instance (which `detectForge` deliberately
  // rejects) resolve to its forge + API root. `kind` is "github" | "gitlab".
  forgeHosts: [],
  // Model routing (BET-1215): the balance dial for Automatic Manta Routing.
  // Auto's on/off switch is the composer's per-conversation model picker, not
  // this block — there is no config gate that turns routing on/off globally.
  modelRouting: {
    preset: "balanced",
  },
  // Background work budget (spec 2026-11-17): ONE budget for shared knowledge.
  // `level` (off | light | normal) is the share of a subscription plan's quota windows it may use;
  // `dailyCapUsd` is the cap per local day on pay-per-token keys. Written only through
  // `config:update`'s validate-and-merge (backgroundBudget.mjs); a partial stored value reads as its defaults.
  backgroundWork: { level: "normal", dailyCapUsd: 5, runWhenBusy: false },
  // Voice mode (spec 2026-12-27-voice-mode-v1): "on" turns it on; anything else is off. No Settings row.
  voiceMode: "off",
  // What Manta says and shows in a voice call: "en" or "fr". No Settings row.
  voiceLanguage: "en",
  // The desktop's IANA timezone, adopted by the box (src/server/boxTimeZone.mjs).
  // null until a desktop has reported one.
  boxTimeZone: null,
};

let _config = null;

/** Old project shape (id/name) → { tmuxSession, defaultCwd }. */
const currentShape = (p) => (p.tmuxSession ? p : { tmuxSession: p.name ?? "untitled", defaultCwd: p.defaultCwd ?? "~" });

async function getConfig() {
  if (_config) return withHandSetLimit(_config);
  const parsed = readJsonSync(CONFIG_PATH, null);
  if (parsed) {
    if (parsed.projects) parsed.projects = parsed.projects.map(currentShape);
    // One-time correction of the wrong "1h" prompt-cache default (opencode
    // measurably requests 5m). Pure logic + rationale live in
    // shared/configMigration.mjs; it is idempotent and self-marking, so it is
    // safe to run on every load and a later deliberate "1h" pick sticks.
    const migrated = dropRetiredLogKeys(migrateCacheTtlChoice(migrateHandoffModeDefault(migrateCacheTtlDefault(parsed))));
    _config = { ...DEFAULT_CONFIG, ...migrated };
    // One-time migrations (handoff default auto → suggest; "5m" cache TTL → never chosen): write the marker and the
    // value together, so a migration can never run twice and undo a later pick. Retired keys are written out as soon as seen.
    const hasRetiredKeys = "axiomToken" in parsed || "axiomDataset" in parsed;
    if (parsed.handoffModeDefaultMigrated !== true || parsed.cacheTtlChoiceMigrated !== true || hasRetiredKeys) {
      try {
        await writeJsonAtomic(CONFIG_PATH, JSON.stringify(migrated, null, 2));
      } catch (e) {
        console.warn("[config] couldn't persist the config migrations:", e?.message ?? e);
      }
    }
  } else {
    _config = { ...DEFAULT_CONFIG };
  }
  return _config;
}

async function saveConfig(cfg) {
  await writeJsonAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  _config = cfg;
}

/** The one-time corrections made at the first load: a later change keeps their marks, so none runs again over a later pick. */
const CORRECTION_MARKS = ["cacheTtlDefaultMigrated", "cacheTtlChoiceMigrated", "handoffModeDefaultMigrated"];
const configTurn = createMutex();

/**
 * Every change of config.json: one at a time, from what is on disk now, so a hand edit or another save is never put back.
 * A file that is missing or isn't JSON leaves what was last loaded to start from.
 */
function changeConfig(change) {
  return configTurn.runExclusive(async () => {
    const loaded = await getConfig();
    const disk = readJsonSync(CONFIG_PATH, null);
    let current = loaded;
    if (disk && typeof disk === "object" && !Array.isArray(disk)) {
      const marks = Object.fromEntries(CORRECTION_MARKS.filter((k) => loaded[k] === true).map((k) => [k, true]));
      current = { ...DEFAULT_CONFIG, ...marks, ...dropRetiredLogKeys(disk) };
      if (disk.projects) current.projects = disk.projects.map(currentShape);
    }
    const next = change(current);
    await saveConfig(next);
    return next;
  });
}

export async function configGet() {
  return getConfig();
}

/**
 * The user's autonomy settings (`agentAutonomy`) read STRICTLY from disk for an enforcement decision (Agents Phase 3 §2):
 * never the in-memory cache, which falls back to defaults when the file is bad. A missing file, or a file without the
 * key, is `undefined` (Balanced); a file that can't be read or parsed THROWS, so the caller refuses instead of guessing.
 */
export async function readAgentAutonomyStrict(path = CONFIG_PATH) {
  let text;
  try {
    text = await readFile(path, "utf-8");
  } catch (e) {
    if (e?.code === "ENOENT") return undefined;
    throw e;
  }
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config.json is not an object");
  return parsed.agentAutonomy;
}

/** → "editable", or "unreadable": a config.json that isn't JSON is never written over by a limit. `path`: tests. */
export function taskLimitState(path = CONFIG_PATH) {
  try {
    const config = JSON.parse(readFileSync(path, "utf8"));
    return config && typeof config === "object" && !Array.isArray(config) ? "editable" : "unreadable";
  } catch (e) {
    return e.code === "ENOENT" ? "editable" : "unreadable";
  }
}

/**
 * The box's task limit, as the user sets it in Settings → Servers (`jobLimit.mjs` reads it at each question). → `{ ok: true }`, or
 * `{ ok: false, code, message }` with a sentence that is safe to show.
 */
export async function setTaskLimit(value, { state = taskLimitState, update = configUpdate, log = (line) => console.warn(`[limits] ${line}`) } = {}) {
  const invalid = limitError("maxRunningJobs", value);
  if (invalid) return { ok: false, code: "invalid", message: invalid };
  if (state() === "unreadable") {
    log("config.json can't be read as JSON: the task limit is not written over it");
    return { ok: false, code: "failed", message: "Your box’s settings file can’t be read, so nothing was changed. Ask Manta to fix it." };
  }
  try {
    await update({ maxRunningJobs: value });
  } catch (e) {
    log(`the task limit can't be saved: ${e?.message ?? e}`);
    const why = e?.code === "ENOSPC" ? "its disk is full" : "it couldn’t write its settings file";
    return { ok: false, code: "failed", message: `Your box didn’t save this: ${why}.` };
  }
  return { ok: true };
}

// configUpdate(patch) — merge patch, persist, return full config. Dotted keys
// (e.g. "knowledge.enabled") are written as nested paths so the schemas that address
// nested config land where the server reads them. Flat keys merge as
// before. Deep objects are merged one level.
// preload: ipcRenderer.invoke(IPC.configUpdate, patch) → args[0] = patch
export function configUpdate(patch, { remove = [] } = {}) {
  return changeConfig((current) => {
    const next = { ...current };
    // `remove`: stored keys to drop (retired settings); applied before the patch, so a patch may still set one.
    for (const key of Array.isArray(remove) ? remove : []) delete next[key];
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (typeof key === "string" && key.includes(".")) {
        const [head, ...rest] = key.split(".");
        const target = { ...(next[head] ?? {}) };
        let cur = target;
        for (let i = 0; i < rest.length - 1; i++) {
          cur[rest[i]] = { ...(cur[rest[i]] ?? {}) };
          cur = cur[rest[i]];
        }
        cur[rest[rest.length - 1]] = value;
        next[head] = target;
      } else {
        next[key] = value;
      }
    }
    return next;
  });
}

// projectMetaUpsert(meta: ProjectMeta) → AppConfig
// preload: ipcRenderer.invoke(IPC.projectMetaUpsert, meta) → args[0] = meta
// meta shape: { tmuxSession: string; defaultCwd: string }
export function projectMetaUpsert(meta) {
  return changeConfig((cfg) => ({ ...cfg, projects: [...cfg.projects.filter((p) => p.tmuxSession !== meta.tmuxSession), meta] }));
}

// projectMetaDelete(tmuxSession: string) → AppConfig
// preload: ipcRenderer.invoke(IPC.projectMetaDelete, tmuxSession) → args[0] = tmuxSession
export function projectMetaDelete(tmuxSession) {
  return changeConfig((cfg) => ({ ...cfg, projects: cfg.projects.filter((p) => p.tmuxSession !== tmuxSession) }));
}

// projectIdentityPersist({ upserts, removes }) — the §4.1 durable-key write
// path (§4.1): upserts REPLACE records by
// tmuxSession, removes drop by name, applied in ONE read-modify-write so a
// rebind (move a record's name, keep its minted projectId) can never strand
// two records carrying the same id. Same discipline as projectMetaUpsert:
// additive metadata only; no wholesale config replace.
export function projectIdentityPersist({ upserts = [], removes = [] } = {}) {
  return changeConfig((cfg) => {
    let projects = (cfg.projects ?? []).filter((p) => !removes.includes(p?.tmuxSession));
    for (const upsert of upserts) {
      if (!upsert || typeof upsert.tmuxSession !== "string" || upsert.tmuxSession.length === 0) {
        throw new Error("projectIdentityPersist: upsert requires a non-empty tmuxSession");
      }
      projects = projects.filter((p) => p?.tmuxSession !== upsert.tmuxSession);
      projects.push(upsert);
    }
    return { ...cfg, projects };
  });
}

// ============================================================
// Git: list worktrees (real implementation)
// ============================================================
//
// Parses the porcelain output of `git worktree list --porcelain`.
// Exported for direct unit-testing without spawning a process.
//
// WorktreeInfo shape from shared/types.ts:
//   { path, head, branch: string|null, bare, detached }

export function parseWorktrees(porcelain) {
  const result = [];
  for (const block of porcelain.split(/\n\n+/)) {
    if (!block.trim()) continue;
    let path = "";
    let head = "";
    let branch = null;
    let bare = false;
    let detached = false;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9);
      else if (line.startsWith("HEAD ")) head = line.slice(5);
      else if (line.startsWith("branch ")) {
        const ref = line.slice(7);
        branch = ref.startsWith("refs/heads/") ? ref.slice(11) : ref;
      } else if (line === "bare") bare = true;
      else if (line === "detached") detached = true;
    }
    if (!path) continue;
    result.push({ path, head, branch, bare, detached });
  }
  return result;
}

// gitListWorktrees(cwd: string) → WorktreeInfo[]
// preload: ipcRenderer.invoke(IPC.gitListWorktrees, cwd) → args[0] = cwd
export async function gitListWorktrees(cwd) {
  if (!cwd || !cwd.trim()) return [];
  const { stdout } = await gitRun(["-C", cwd, "worktree", "list", "--porcelain"])
    .catch(() => ({ stdout: "" }));
  return parseWorktrees(stdout);
}

// gitAddWorktree({ cwd, name }) → { path, branch }
// preload: ipcRenderer.invoke(IPC.gitAddWorktree, { cwd, name }) → args[0] = { cwd, name }
// Resolve repoRoot via `git -C <cwd> rev-parse --show-toplevel`; pick a
// non-colliding path + branch via the pure deriveWorktree helper (a sibling of the repo, or under
// MANTA_WORKTREE_ROOT when the box sets it — one place for every worktree Manta makes: sessions, jobs, routines);
// then run `git worktree add -b <branch> <path>` from the repo root. Errors
// propagate (fail-closed) so the renderer's createSession can surface them
// without falling back to the shared dir. Pure naming + collision logic
// lives in src/shared/worktree.mjs — keep all string-shape work there.
// Git runs through `gitRun` (60 s default), NOT tmux's 10 s helper: checking out a large tree on a loaded box takes longer than
// 10 s, and the launch was refused with "git timed out after 10s". `worktree add` gets WORKTREE_ADD_TIMEOUT_MS. `git` is an
// injection seam for tests.
export const WORKTREE_ADD_TIMEOUT_MS = 120_000;

//
// `lockReason` (a background job's worktree): the worktree is created LOCKED with that reason, in the same `git worktree add`, so there
// is no moment between creating it and protecting it (see worktreeLock.mjs). Without it the worktree is an ordinary, unlocked one.
//
// `fromRemote: true` (a new background job) and/or `base` (a branch, remote branch, tag or commit) give the branch an explicit start point
// instead of the primary checkout's current commit: `base` when named, else the remote's default branch, freshly fetched (see
// jobBase.mjs for the fallbacks, which are returned in `base.note`, never silent). The result then also carries `base: { ref, sha,
// source, note? }`. Without either, nothing changes (the renderer's own new-session worktrees keep branching from HEAD).
//
// MANTA_WORKTREE_ROOT: an absolute directory that holds every new worktree, so a box can keep them off a small system disk
// whatever disk each checkout lives on. Unset or blank = beside the repo (the default). A relative value is refused: it would
// resolve against whatever directory the server happens to run in.
export function worktreeRootFromEnv(env) {
  const raw = env?.MANTA_WORKTREE_ROOT;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const root = raw.trim();
  if (!isAbsolute(root)) throw new Error(`MANTA_WORKTREE_ROOT must be an absolute path, got "${root}"`);
  return resolve(root);
}

// The branches and folders kept background-job records still name. A follow-up (`delegate_send`) restores or reuses them after the job's
// clean-up has removed both, so no new worktree may take them while the record is kept. An unreadable job store throws.
// (imported on demand: the job engine is far heavier than this module)
async function jobRecords() {
  const { loadJobsStrictShared } = await import("./delegate.mjs");
  return loadJobsStrictShared();
}

// `branches` plus those a job of THIS repository still names (branch names are shared by all of a repository's checkouts).
// Git is asked once per folder, not per record: a box keeps hundreds of records in a handful of folders, and the add lock is held here.
async function claimedBranches(records, repoRoot, git) {
  const commonDir = async (dir) => ((await git(["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout ?? "").trim();
  const here = await commonDir(repoRoot);
  const claimed = new Set();
  const dirs = new Map(); // parentDirectory -> its repository
  for (const { branch, parentDirectory } of records) {
    if (!branch || claimed.has(branch)) continue;
    let there = dirs.get(parentDirectory);
    if (there === undefined) {
      try {
        there = await commonDir(parentDirectory);
      } catch {
        there = here; // that checkout can't be read (it may be a removed worktree of this repository): keep the name reserved
      }
      dirs.set(parentDirectory, there);
    }
    if (there === here) claimed.add(branch);
  }
  return claimed;
}

export async function gitAddWorktree({ cwd, name, base, fromRemote = false, lockReason }, { git = gitRun, env = process.env, records = jobRecords } = {}) {
  if (!cwd || !cwd.trim()) throw new Error("cwd is required");
  if (!name || !name.trim()) throw new Error("name is required");
  const root = worktreeRootFromEnv(env);
  const { stdout: repoRootRaw } = await git([
    "-C", cwd, "rev-parse", "--show-toplevel",
  ]);
  const repoRoot = (repoRootRaw ?? "").trim();
  if (!repoRoot) throw new Error("not a git repository");
  // fetched OUTSIDE the add lock: a slow network must not hold up the other launches' branch names
  const startsAt = fromRemote || (typeof base === "string" && base.trim()) ? await resolveJobBase({ repoRoot, base, git }) : null;
  // One at a time per repository: the branch name is derived from the branches that exist, so two launches choosing at once would pick the same one.
  return serialised(`add:${repoRoot}`, async () => {
    // Pre-resolve the full branch set so deriveWorktree's collision check
    // matches reality in a single pass (avoids a per-candidate git fork).
    const { stdout: branchesRaw } = await git([
      "-C", repoRoot, "for-each-ref", "--format=%(refname:short)", "refs/heads",
    ]);
    const branchSet = new Set(
      (branchesRaw ?? "").split("\n").map((b) => b.trim()).filter(Boolean),
    );
    const kept = await records();
    const keptFolders = new Set(kept.map((j) => j.worktree).filter(Boolean));
    const keptBranches = await claimedBranches(kept, repoRoot, git);
    const { path, branch } = deriveWorktree({
      repoRoot,
      name,
      root,
      dirExists: (p) => existsSync(p) || keptFolders.has(p),
      branchExists: (b) => branchSet.has(b) || keptBranches.has(b),
    });
    try {
      const lock = typeof lockReason === "string" && lockReason ? ["--lock", "--reason", lockReason] : [];
      await git(["-C", repoRoot, "worktree", "add", ...lock, "-b", branch, path, ...(startsAt ? [startsAt.sha] : [])], { timeoutMs: WORKTREE_ADD_TIMEOUT_MS });
    } catch (err) {
      // Re-throw with the git stderr in the message so the renderer can show
      // it without having to inspect the raw error object.
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(msg);
    }
    return startsAt ? { path, branch, base: startsAt } : { path, branch };
  });
}

// gitRemoveWorktree({ path, force }) → { removed, reason? }
// preload: ipcRenderer.invoke(IPC.gitRemoveWorktree, { path, force }) → args[0] = { path, force }
// `keepUnreferenced` (the background-job engine's cleanup at a task's end): refuse, as "unreferenced-commits", when no branch or tag holds HEAD.
// Safe-first remove; on git's "dirty checkout" refusal, return
// { removed:false, reason:"dirty" } so the renderer can confirm before
// retrying with --force. Any OTHER error rethrows so the renderer can show
// it verbatim. The renderer MUST NOT string-match git output — all of it
// lives in isWorktreeDirtyError (src/shared/worktree.mjs).
//
// `unlockManta` (set only by the background-job engine, for a run that has ended): lift Manta's own lock ("manta job <id> running")
// before removing. Any other lock, and every caller that does not set it (the renderer, a person), meets git's refusal.
/** Removing a big tree (node_modules) is slow: the box's own cleanups give git this long. A removal killed half way leaves a folder nothing finishes. */
export const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;

export async function gitRemoveWorktree({ path: wtPath, force, keepUnreferenced = false }, { git = gitRun, unlockManta = false } = {}) {
  if (!wtPath || !wtPath.trim()) throw new Error("path is required");
  if (unlockManta) await unlockMantaWorktree(git, wtPath, wtPath);
  if (keepUnreferenced && !(await headIsReferenced((a) => git(["-C", wtPath, ...a])))) return { removed: false, reason: "unreferenced-commits" };
  // Resolve branch BEFORE removal: after `worktree remove` the worktree
  // directory is gone and `git -C <wt>` would fail. Best-effort branch
  // delete — a non-clean branch with `-d` will refuse, and that's fine
  // (the renderer chose not to force the worktree, so we don't force
  // the branch either).
  let branch = "";
  let parentRepo = "";
  try {
    const { stdout } = await git([
      "-C", wtPath, "rev-parse", "--abbrev-ref", "HEAD",
    ]);
    branch = (stdout ?? "").trim();
    const { stdout: commonDir } = await git([
      "-C", wtPath, "rev-parse", "--path-format=absolute", "--git-common-dir",
    ]);
    // git-common-dir is the shared .git dir; the repo root for branch
    // commands is its grandparent (or the same dir for non-linked worktrees).
    parentRepo = dirname((commonDir ?? "").trim() || wtPath);
  } catch {
    // branch resolution failed → skip the branch delete (best-effort).
  }
  let removeErr = null;
  try {
    const args = ["worktree", "remove", ...(force ? ["--force"] : []), wtPath];
    await git(["-C", wtPath, ...args], unlockManta ? { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS } : undefined);
  } catch (err) {
    removeErr = err;
  }
  if (removeErr) {
    // gitRun's rejection message already embeds the stderr ("git exited N: <stderr>"),
    // so feed err.message straight into the classifier — no separate stderr field.
    const msg = removeErr instanceof Error ? removeErr.message : String(removeErr);
    if (!force && isWorktreeDirtyError(msg)) {
      return { removed: false, reason: "dirty" };
    }
    throw new Error(msg);
  }
  if (branch && parentRepo) {
    try {
      await git([
        "-C", parentRepo, "branch", force ? "-D" : "-d", branch,
      ]);
    } catch {
      // Best-effort: an unmerged branch will refuse -d; that's fine.
    }
  }
  return { removed: true };
}

// ============================================================
// Scratch project — create an empty, git-initialised directory (BET-1091)
// ============================================================
//
// createScratchProject({ root, name }) → { path, name }
// preload: ipcRenderer.invoke(IPC.projectCreateScratch, { root, name })
//   → args[0] = { root: string, name: string }
//
// Creates an empty project directory directly under `root` and initialises git
// in it, returning the REAL absolute path. The renderer (stage 4) feeds that
// path into the existing session-creation call exactly as if the user had
// browsed to the folder, so nothing downstream changes.
//
// The requested `name` is slugified via the shared `slugifyProjectName` and
// de-duplicated against the directories already present under `root` via the
// shared `uniqueSessionName` (`name`, `name-2`, `name-3`, …). A missing root
// is NOT an error — `mkdir` with `recursive:true` creates it. The git init is
// NON-FATAL: a plain directory without git is still a usable workspace, and
// the box may have no git. Errors from the root/name guards and the mkdir
// propagate (fail-closed) so the renderer can show them inline.
export async function createScratchProject({ root, name }) {
  if (!root || !root.trim()) throw new Error("root is required");
  const slug = slugifyProjectName(name);
  if (!slug) throw new Error("name is required");
  const baseRoot = expandTilde(root.trim());
  // Build the set of names already taken directly under root. A missing /
  // unreadable root is not an error here — the recursive mkdir below creates
  // it, so treat it as an empty set.
  let taken = new Set();
  try {
    const entries = await readdir(baseRoot, { withFileTypes: true });
    taken = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
  } catch {
    taken = new Set();
  }
  const resolvedName = uniqueSessionName(slug, taken);
  const path = join(baseRoot, resolvedName);
  await mkdir(path, { recursive: true });
  // NON-FATAL: a box without git still gets a usable directory.
  try {
    await gitRun(["-C", path, "init"]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`createScratchProject: git init failed (non-fatal): ${msg}`);
  }
  return { path, name: resolvedName };
}

// ============================================================
// FS: directory listing (real implementation)
// ============================================================
//
// fsListDirs takes a directory to LIST (no parent/prefix splitting — the
// type-ahead prefix filter lives in the renderer, which already knows the
// typed text). It returns a DirListing of absolute paths only; a leading `~`
// is expanded via the shared `expandTilde` and no tilde ever crosses the RPC
// boundary in either direction. Every subdirectory is returned — there is no
// cap, and dot-directories are present (flag `hidden:true`) for the renderer
// to filter. An unreadable / missing directory returns an empty entry list.
//
// fsListDirs(dir: string) → Promise<DirListing>
// preload: ipcRenderer.invoke(IPC.fsListDirs, partial) → args[0] = partial

export async function fsListDirs(dirPath) {
  // Empty/missing input lists $HOME. A leading `~` is expanded here — this
  // is the box's edge, and it must never survive past it.
  const raw = (dirPath ?? "").trim();
  const dir = expandTilde(raw === "" || raw === "~" ? "~" : raw);

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { dir, entries: [] };
  }

  const dirEntries = [];
  for (const e of entries) {
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) {
      // A symlink counts as a directory only when it resolves to one. A
      // broken symlink (stat throws) is treated as "not a directory".
      try {
        isDir = (await stat(join(dir, e.name))).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    dirEntries.push({
      name: e.name,
      path: join(dir, e.name),
      hidden: e.name.startsWith("."),
    });
  }
  dirEntries.sort((a, b) => a.name.localeCompare(b.name));
  return { dir, entries: dirEntries };
}

// ============================================================
// tmux config status / setup / restore (real implementation)
// ============================================================
//
// Desktop: shells to the remote over SSH with runSshOnce().
// Mobile: we ARE the box, so run the same shell logic locally.
// This is low-risk (read-only for status; setup/restore touch ~/.tmux.conf
// which the user can revert — same risk as on desktop).
//
// TmuxConfigStatus shape from shared/types.ts:
//   { mantaManaged: boolean; backupExists: boolean }

const MANTA_BEGIN = "# --- manta begin ---";
const MANTA_END   = "# --- manta end ---";

const MANTA_BLOCK_BODY = [
  "set -g status off",
  "set -g escape-time 10",
  "set -g focus-events on",
].join("\n");

const MANTA_BLOCK = `\n${MANTA_BEGIN}\n${MANTA_BLOCK_BODY}\n${MANTA_END}\n`;

export async function tmuxConfigStatus() {
  // Read ~/.tmux.conf and ~/.tmux.conf.pre-manta directly — no SSH needed.
  const tmuxConf = join(homedir(), ".tmux.conf");
  const tmuxConfBak = join(homedir(), ".tmux.conf.pre-manta");
  let mantaManaged = false;
  let backupExists = false;
  try {
    const content = await readFile(tmuxConf, "utf-8");
    mantaManaged = content.includes(MANTA_BEGIN);
  } catch {
    mantaManaged = false;
  }
  backupExists = existsSync(tmuxConfBak);
  return { mantaManaged, backupExists };
}

export async function tmuxSetupConfig() {
  const tmuxConf = join(homedir(), ".tmux.conf");
  const tmuxConfBak = join(homedir(), ".tmux.conf.pre-manta");

  // Read current config (may not exist)
  let current = "";
  try { current = await readFile(tmuxConf, "utf-8"); } catch { current = ""; }

  if (!current.includes(MANTA_BEGIN)) {
    // Backup original if not already backed up
    if (current && !existsSync(tmuxConfBak)) {
      await writeJsonAtomic(tmuxConfBak, current);
    }
    // Append manta block (full-file rewrite — atomic to avoid blank tmux.conf on crash)
    await writeJsonAtomic(tmuxConf, current + MANTA_BLOCK);
    // Try to source it into the live tmux server (best-effort)
    await run("tmux", ["source-file", tmuxConf]).catch(() => {});
  }

  return tmuxConfigStatus();
}

export async function tmuxRestoreConfig() {
  const tmuxConf = join(homedir(), ".tmux.conf");
  const tmuxConfBak = join(homedir(), ".tmux.conf.pre-manta");

  if (existsSync(tmuxConfBak)) {
    // Restore original backup (full-file rewrite — atomic to avoid blank tmux.conf on crash)
    const original = await readFile(tmuxConfBak, "utf-8");
    await writeJsonAtomic(tmuxConf, original);
  } else {
    // Strip manta block in place (full-file rewrite — atomic)
    try {
      const content = await readFile(tmuxConf, "utf-8");
      // Remove from MANTA_BEGIN line to MANTA_END line (inclusive)
      const stripped = content.replace(
        new RegExp(`\\n?${escapeRegex(MANTA_BEGIN)}[\\s\\S]*?${escapeRegex(MANTA_END)}\\n?`, "g"),
        "",
      );
      await writeJsonAtomic(tmuxConf, stripped);
    } catch { /* no config to restore */ }
  }

  // Unset the live server options (best-effort)
  await run("tmux", ["set-option", "-gu", "status"]).catch(() => {});
  await run("tmux", ["set-option", "-gu", "escape-time"]).catch(() => {});
  await run("tmux", ["set-option", "-gu", "focus-events"]).catch(() => {});
  await run("tmux", ["source-file", tmuxConf]).catch(() => {});

  return tmuxConfigStatus();
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ============================================================
// Repo probe — scan the box for git repos + read origins + gh CLI (BET-786)
// ============================================================
//
// First-run affordance (spec §7): ask "what repos do you already have?" without
// the user typing a path. Pure scanning/detection logic is exported for tests;
// the walk + git spawns stay here. Server-side only, ships no UI.

// gitRemoteOrigin(cwd) → string | null
// Returns `git -C <cwd> remote get-url origin` trimmed, or null on any failure
// (no remote, not a repo, git missing). Never throws.
export async function gitRemoteOrigin(cwd) {
  try {
    const { stdout } = await gitRun(["-C", cwd, "remote", "get-url", "origin"]);
    const url = (stdout ?? "").trim();
    return url || null;
  } catch {
    return null;
  }
}

// Network git gets its OWN path (BET-794 §2, BET-796 §3).
//
// The shared `run()` helper in tmux.mjs kills at 10s, which is tuned for local
// commands and WILL kill a real push or a cold clone (both routinely exceed
// it). This ONE shared spawn helper (`spawnGitLong`) carries the long
// timeout + streamed progress for every network-git operation — push (ship)
// and clone (fresh-box) share it. Do NOT raise the shared helper's timeout —
// that would silently change every local git call in the server.
//
// `onProgress(chunk)` receives incremental stdout/stderr lines as they arrive
// (best-effort; a throwing callback is swallowed). Arguments are an argv array
// under a fixed `cwd` — never an interpolated shell string. `signal` aborts
// the child (used by clone cancel).
const GIT_NET_TIMEOUT_MS = 120_000;

export function spawnGitLong(
  { cwd, args, timeoutMs = GIT_NET_TIMEOUT_MS, spawn = nodeSpawn, onProgress, signal, env },
  { errorPrefix = "git" } = {},
) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let p;
    try {
      p = spawn("git", hardenGitArgs(["-C", cwd, ...args]), { stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
    } catch (e) {
      reject(e);
      return;
    }
    // Not a bare timer: a frozen main thread must not time out a git that already finished (childDeadline.mjs).
    const deadline = armChildDeadline(p, timeoutMs, {
      label: errorPrefix,
      onExpire() {
        try { p.kill("SIGKILL"); } catch { /* already gone */ }
        settled = true;
        reject(new Error(`${errorPrefix} timed out after ${Math.round(timeoutMs / 1000)}s`));
      },
    });
    const onAbort = () => {
      if (settled) return;
      settled = true;
      deadline.clear();
      try { p.kill("SIGKILL"); } catch { /* already gone */ }
      const e = new Error("cancelled");
      e.cancelled = true;
      reject(e);
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const finish = () => { if (!settled) { settled = true; deadline.clear(); } };
    const emit = (chunk) => {
      if (typeof onProgress !== "function") return;
      try { onProgress(chunk); } catch { /* progress is best-effort */ }
    };
    p.stdout.on("data", (b) => { const s = b.toString(); stdout += s; emit(s); });
    p.stderr.on("data", (b) => { const s = b.toString(); stderr += s; emit(s); });
    p.on("error", (e) => { finish(); reject(e); });
    p.on("close", (code) => {
      finish();
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const e = new Error(`${errorPrefix} exited ${code}: ${stderr.trim() || stdout.trim()}`);
        e.status = code;
        reject(e);
      }
    });
  });
}

// gitPush — push a branch (BET-794). Reuses spawnGitLong (the one long-timeout
// network-git path). `onProgress(line)` streams raw output; errors reject with
// a message embedding git's stderr (same shape as run()'s rejection).
export function gitPush(
  { cwd, branch, remote = "origin", setUpstream = false, onProgress } = {},
  { timeoutMs = GIT_NET_TIMEOUT_MS, spawn = nodeSpawn } = {},
) {
  const args = ["push", ...(setUpstream ? ["-u"] : [])];
  if (branch) args.push(remote, branch);
  return spawnGitLong(
    {
      cwd,
      args,
      onProgress,
      timeoutMs,
      spawn,
    },
    { errorPrefix: "git push" },
  );
}

// parseCloneProgress(line) → { percent, bytes } | null
// Parse a `git clone --progress` stderr line for the determinate progress bar
// (§4.3: git reports real byte counts against a known total — the ONE place a
// determinate bar is correct). Only "Receiving objects" / "Checking out files"
// lines are parsed; `remote:` lines that also contain `100%` must NOT fire an
// early full bar, and lines with no percentage (e.g. "Cloning into 'x'...")
// fall through to null. `bytes` is a best-effort parse of the transferred size.
export function parseCloneProgress(line) {
  if (typeof line !== "string") return null;
  const m = /^\s*(?:Receiving objects|Checking out files):\s+(\d{1,3})%/.exec(line);
  if (!m) return null;
  const percent = Math.max(0, Math.min(100, parseInt(m[1], 10)));
  const b = /\b([\d.]+)\s*(GiB|MiB|KiB|B)\b/.exec(line);
  let bytes = 0;
  if (b) {
    const v = parseFloat(b[1]);
    const unit = b[2];
    const mult = unit === "GiB" ? 1024 ** 3 : unit === "MiB" ? 1024 ** 2 : unit === "KiB" ? 1024 : 1;
    bytes = Math.round(v * mult);
  }
  return { percent, bytes };
}

// gitClone — clone a remote repo with real progress (BET-796 §3). Uses the
// shared long-timeout spawn: a cold clone of a large repo is not fast, and the
// shared 10s `run()` would kill it. `--progress` is asserted so stderr carries
// the byte-count lines parseCloneProgress reads. `onProgress` receives a
// `{ percent, bytes }` snapshot (the latest parseable state) as chunks arrive.
// An optional `token` is injected as an HTTP extraheader through git's
// environment config (GIT_CONFIG_COUNT/KEY_n/VALUE_n, the same way the
// knowledge writer's authed git does it) so private-repo clones authenticate
// without the token in the displayed URL, in git's command line (visible to
// every same-user process via `ps`), or in the new repo's `.git/config`. The
// credential uses GitHub's documented HTTP **Basic** scheme with the token as
// the password under the `x-access-token` username (server-side GitHub tokens
// are rejected under `Authorization: Bearer`). An ambient GIT_CONFIG_COUNT is
// extended, not replaced. Injected `spawn`/`parse` seam for tests.
export async function gitClone(
  { url, dest, onProgress, timeoutMs = GIT_NET_TIMEOUT_MS, signal, token } = {},
  { spawn = nodeSpawn, parse = parseCloneProgress } = {},
) {
  let progress = { percent: 0, bytes: 0 };
  const emit =
    typeof onProgress === "function"
      ? (chunk) => {
          for (const line of String(chunk).split("\n")) {
            const parsed = parse(line);
            if (parsed) progress = parsed;
          }
          try { onProgress(progress); } catch { /* progress is best-effort */ }
        }
      : undefined;
  let env;
  if (token) {
    const n = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
    env = {
      ...process.env,
      GIT_CONFIG_COUNT: String(n + 1),
      [`GIT_CONFIG_KEY_${n}`]: "http.extraheader",
      [`GIT_CONFIG_VALUE_${n}`]: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    };
  }
  return spawnGitLong(
    {
      cwd: "/",
      args: ["clone", "--progress", url, ...(dest ? [dest] : [])],
      env,
      onProgress: emit,
      timeoutMs,
      spawn,
      signal,
    },
    { errorPrefix: "git clone" },
  );
}

// Directories we never descend into during a scan (in addition to anything
// whose name starts with `.`).
const SKIP_DIR = new Set(["node_modules", "vendor", "target", "dist", "build"]);

// shouldSkipDir(name) → boolean — helper for the scanner; pure, and the test
// pins the skip list (dotfiles + the five heavy/build dirs).
export function shouldSkipDir(name) {
  if (typeof name !== "string" || name === "") return true;
  if (name.startsWith(".")) return true;
  return SKIP_DIR.has(name);
}

// dedupeRepoHits(hits) → RepoHit[] — drop hits whose resolved real path we've
// already seen. `_realPath` is stamped by the scanner (node:fs realpath) so a
// symlinked root does not report the same repo twice; falls back to `path`.
export function dedupeRepoHits(hits) {
  const seen = new Set();
  const out = [];
  for (const h of hits) {
    const real = h._realPath ?? h.path;
    if (seen.has(real)) continue;
    seen.add(real);
    out.push(h);
  }
  return out;
}

// sortRepoHits(hits) → RepoHit[] — recency order (most recent lastCommitAt
// first), and hits with a repoKey sort above hits without (forge-known repos
// lead the list). Pure copy — does not mutate the input.
export function sortRepoHits(hits) {
  return [...hits].sort((a, b) => {
    const aKey = a.repoKey ? 1 : 0;
    const bKey = b.repoKey ? 1 : 0;
    if (aKey !== bKey) return bKey - aKey;
    return (b.lastCommitAt ?? 0) - (a.lastCommitAt ?? 0);
  });
}

// parseGhAuthStatus(text) → string | null — best-effort extraction of the
// login name from `gh auth status` output. Returns null for "not logged in"
// output, multi-host text with no logged-in account, garbage, and any value
// that looks like a token (never return a secret). Pure.
export function parseGhAuthStatus(text) {
  if (typeof text !== "string") return null;
  // Legacy gh: "Logged in to github.com as octocat (…)". Modern gh no longer
  // emits the "as …" phrasing — it prints "account octocat (…)" instead
  // ("Logged in to github.com account octocat"). Accept both forms.
  const m = /(?:as |account )([^()\n]+?)\s*\(/.exec(text);
  if (!m) return null;
  const login = m[1].trim();
  if (!login) return null;
  if (isTokenLike(login)) return null;
  return login;
}

function isTokenLike(s) {
  return (
    /^gh[pousr]_/.test(s) ||
    /^github_pat_/.test(s) ||
    /^[0-9a-f]{40}$/.test(s) ||
    /^[0-9a-f]{64}$/.test(s)
  );
}

// detectForgeCli() → { installed, authenticated, login }
// Runs `gh auth status` through a login shell (gh lives in ~/.local/bin or a
// Homebrew prefix that a bare spawn PATH cannot see — same trap launchers.mjs
// already learned). Reports presence and identity only; never reads or returns
// the token itself.
export async function detectForgeCli() {
  let text = "";
  try {
    const { stdout } = await runLoginShell("gh auth status", { timeoutMs: 8000 });
    text = stdout ?? "";
  } catch (err) {
    // `gh auth status` exits non-zero when not logged in but still prints the
    // "not logged in" report; only a missing binary leaves stdout empty.
    const stdout = err?.stdout;
    if (typeof stdout !== "string" || stdout === "") {
      return { installed: false, authenticated: false, login: null };
    }
    text = stdout;
  }
  const login = parseGhAuthStatus(text);
  if (login !== null) return { installed: true, authenticated: true, login };
  return { installed: true, authenticated: false, login: null };
}

// Default roots for a scan: $HOME plus its common code dirs. Project defaultCwds
// (from configGet().projects) are added on top by forgeProbe — an existing
// user's known paths are free and authoritative.
const DEFAULT_SUBDIRS = ["projects", "code", "src", "dev", "work", "repos", "git"];

export function buildRoots(projectCwds = [], home = homedir()) {
  const roots = new Set([home]);
  for (const sub of DEFAULT_SUBDIRS) roots.add(join(home, sub));
  for (const cwd of projectCwds) {
    if (!cwd || typeof cwd !== "string") continue;
    roots.add(cwd === "~" ? home : expandTilde(cwd));
  }
  return [...roots];
}

// scanRepos({ roots, maxDepth, maxResults, timeoutMs }) → { repos, partial }
// A bounded walk. maxDepth (2), maxResults (50), timeoutMs (4000) are fixed
// server-side and NOT exposable from the renderer (spec: a renderer-supplied
// depth is a DoS on the user's own box). On timeout / cap, returns what it has
// so far — a partial result is correct and expected, never an error.
export async function scanRepos({
  roots,
  maxDepth = 2,
  maxResults = 50,
  timeoutMs = 4000,
  readdir: readdirImpl = readdir,
  readFile: readFileImpl = readFile,
  realpath: realpathImpl = realpath,
  stat: statImpl = stat,
  gitRun = run,
  home = homedir(),
} = {}) {
  const start = Date.now();
  const deadline = start + timeoutMs;
  const hits = [];
  const seenReal = new Set();

  const rootList = await dedupeHitsByReal(roots ?? buildRoots([], home));
  for (const root of rootList) {
    if (hits.length >= maxResults) break;
    await walkRoot(root, 0, {
      maxDepth,
      maxResults,
      deadline,
      hits,
      seenReal,
      readdir: readdirImpl,
      readFile: readFileImpl,
      realpath: realpathImpl,
      stat: statImpl,
      gitRun,
      home,
    });
  }

  const partial = hits.length >= maxResults || Date.now() >= deadline;
  const repoHits = dedupeRepoHits(hits).map(({ _realPath, ...rest }) => rest);
  return { repos: sortRepoHits(repoHits), partial };

  async function dedupeHitsByReal(paths) {
    const seen = new Set();
    const out = [];
    for (const p of paths) {
      if (!p || typeof p !== "string") continue;
      const expanded = p === "~" ? home : expandTilde(p);
      let real;
      try {
        real = await realpathImpl(expanded);
      } catch {
        real = expanded;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(expanded);
    }
    return out;
  }
}

async function walkRoot(dir, depth, ctx) {
  if (ctx.hits.length >= ctx.maxResults || Date.now() >= ctx.deadline) return;
  let entries;
  try {
    entries = await ctx.readdir(dir, { withFileTypes: true });
  } catch {
    return; // unreadable / missing — skip quietly
  }
  // A directory holding a real `.git` is a repo. Detect by readdir, NOT by
  // spawning git, and do not descend into it — the outermost repo wins. When
  // the `.git` entry is not a real one, keep descending as usual. The home
  // root is the one exception: home is never offered as a workspace even when
  // it holds a `.git` (recordRepo skips it), so its children are still scanned.
  if (await isRepoDir(entries, dir, ctx)) {
    await recordRepo(dir, ctx);
    if (dir !== ctx.home) return;
  }
  if (depth >= ctx.maxDepth) return;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (shouldSkipDir(e.name)) continue;
    await walkRoot(join(dir, e.name), depth + 1, ctx);
    if (ctx.hits.length >= ctx.maxResults || Date.now() >= ctx.deadline) return;
  }
}

async function isRepoDir(entries, dir, ctx) {
  const git = entries.find((e) => e.name === ".git");
  if (!git) return false;
  // A `.git` directory is a normal checkout. No extra I/O in this common case.
  if (git.isDirectory()) return true;
  // A `.git` file is a linked worktree / submodule only when its first bytes
  // are "gitdir:". Anything else named `.git` is not a repository — recording
  // it would offer the user a workspace no git command will work in.
  if (!git.isFile()) return false;
  let text;
  try {
    text = await ctx.readFile(join(dir, ".git"), "utf8");
  } catch {
    return false;
  }
  return typeof text === "string" && text.startsWith("gitdir:");
}

async function recordRepo(dir, ctx) {
  // Dedupe by resolved real path first (a symlinked root must not double-report).
  let real;
  try {
    real = await ctx.realpath(dir);
  } catch {
    real = dir;
  }
  // The home directory itself is never a workspace, even when it holds a
  // `.git` (dotfiles kept in a repo). It stays a scan root — its children are
  // still scanned — but it is not offered as a project. Compare on the
  // resolved real path so a symlinked home is caught too.
  if (ctx.home && real === ctx.home) return;
  if (ctx.seenReal.has(real)) return;
  ctx.seenReal.add(real);

  // Spawn git only for confirmed repos — two calls each.
  let branch = null;
  try {
    const { stdout } = await ctx.gitRun("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"]);
    const b = (stdout ?? "").trim();
    if (b && b !== "HEAD") branch = b;
  } catch { /* detached or not a branch */ }

  let originUrl = null;
  try {
    const { stdout } = await ctx.gitRun("git", ["-C", dir, "remote", "get-url", "origin"]);
    originUrl = (stdout ?? "").trim() || null;
  } catch { /* no origin */ }

  const forge = originUrl ? detectForge(originUrl) : null;
  const key = forge ? repoKey(forge) : null;

  // lastCommitAt: prefer the mtime of .git/HEAD (cheap, no spawn) — used only
  // for sort order, so approximate is fine.
  let lastCommitAt = null;
  try {
    const st = await ctx.stat(join(dir, ".git", "HEAD"));
    lastCommitAt = typeof st.mtimeMs === "number" ? st.mtimeMs : null;
  } catch { /* ignore */ }

  ctx.hits.push({
    path: dir,
    name: basename(dir),
    branch,
    originUrl,
    forge: forge ? forge.kind : null,
    repoKey: key,
    lastCommitAt,
    _realPath: real,
  });
}

// forgeProbe() → { repos: RepoHit[], cli, partial }
// The single RPC channel behind the probe. Cached in server memory for 60s
// (one box, keyed by nothing) — the renderer calls this on every zero-state
// mount and a repeat filesystem walk per mount is waste.
const FORGE_PROBE_TTL_MS = 60_000;
let _forgeCache = null;

export async function forgeProbe() {
  const now = Date.now();
  if (_forgeCache && now - _forgeCache.at < FORGE_PROBE_TTL_MS) {
    return _forgeCache.result;
  }
  const cfg = await getConfig();
  const projectCwds = (cfg.projects ?? []).map((p) => p.defaultCwd).filter(Boolean);
  const { repos, partial } = await scanRepos({ roots: buildRoots(projectCwds) });
  const cli = await detectForgeCli();
  // WS11 D5 (S3): where new workspaces go, decided here (boundary-aware) so both clients show one answer.
  const result = { repos, cli, partial, homeDir: homedir(), proposedRoot: proposedRoot(repos.map((r) => r.path), homedir()) };
  _forgeCache = { at: now, result };
  return result;
}

// ============================================================
// STUBS — desktop-only concepts with no server-side equivalent
// ============================================================

// clipboardWriteText — on desktop: Electron clipboard.writeText(text).
// On mobile: the terminal's OSC 52 clipboard write goes directly to the
// device's WebView; there is no server-side clipboard. Safe no-op.
export async function clipboardWriteText() {}

// clipboardReadImage — on desktop: read Mac clipboard PNG → ArrayBuffer.
// On mobile: screenshot detection is driven by the device camera/share-sheet
// in Capacitor, not the server clipboard. Returning null means the renderer
// sees no clipboard image, which is correct. Safe no-op returning null.
export async function clipboardReadImage() {
  return null;
}

// openExternal — on desktop: shell.openExternal(url) opens Mac browser.
// On mobile: the Capacitor app handles deep links / URL opening natively.
// Links in ChatPanel are rendered as <a href> tags; this channel is only
// called on explicit "open in browser" actions from Electron menus.
// STUB: no server-side URL opener. KNOWN LIMITATION: because the shim still
// defines openExternal, ChatPanel's link handler calls e.preventDefault() then
// this no-op, so chat markdown links don't open on mobile. Proper fix is
// shim-layer (httpApi omit openExternal so native <a target=_blank> works, or
// Capacitor Browser.open). Tracked as a follow-up.
export async function openExternal() {}

// peekRemoteFile — on desktop: scp a remote file to a Mac tmp dir + open
// in the Mac default viewer. On mobile we ARE the remote, and there is no
// "open in default app" concept. A no-op means the file just isn't previewed,
// which degrades gracefully (no crash, no error toast in the renderer).
export async function peekRemoteFile() {}

// uploadFiles — on desktop: scps local Mac paths to the remote box.
// preload: uploadFiles({ projectName, localPaths }) → string[]
// On mobile: localPaths are paths that live on the CLIENT device, not on the
// server. The mobile client uses uploadBuffer (/api/upload) for file attachments
// instead (see ChatPanel.tsx — uploadBuffer path handles base64/ArrayBuffer).
// Returning [] means "no paths uploaded" — the caller falls back gracefully.
// Safe stub: confirmed by grepping ChatPanel.tsx where drag-drop local-path flow
// is the Desktop watcher path (screenshot from Mac Desktop) not the mobile path.
export async function uploadFiles() {
  return [];
}
