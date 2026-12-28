// Where a NEW background job's branch starts.
//
// A job's worktree used to be made with `git worktree add -b <name> <path>` and no start point, so every job branched from whatever the
// project's primary checkout happened to have checked out (ronda's sat on a weeks-old feature branch: 226 job branches started there).
// A new job now starts from the remote's default branch, freshly fetched, or from an explicit `base` the launching agent names.
// Nothing here moves or resets the primary checkout or any local branch: only the remote-tracking ref of the branch is updated.
//
//   resolveJobBase({ repoRoot, base?, git }) → { sha, ref, source, note? }
//     source "remote-default"   the remote's default branch, fetched just now
//     source "cached-remote"    the fetch failed; the last fetched copy of it (note says why)
//     source "local-ahead"      the fetch worked but the local default branch has unpushed commits on top of it: start at the local one
//     source "explicit"         the `base` the caller named (a local branch, a remote branch, a tag or a commit)
//     source "local-head"       no remote (or no way to tell its default branch): the primary checkout's HEAD (note says why)
//   A "remote-default" start whose note says local commits are not in the job: the local default branch has diverged from the remote's.
//   Only an explicit `base` that names nothing throws (BASE_NOT_FOUND): that is the caller's mistake and is never guessed around.
//
// `git(args, { timeoutMs?, env? })` is the injected runner (gitExec.mjs): it rejects with "git exited <code>: <stderr>".

export const FETCH_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 30_000;
const LOCK_RETRY_DELAY_MS = 300;
export const SINGLE_FLIGHT_MS = 5_000;

export class BaseNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = "BaseNotFoundError";
    this.code = "BASE_NOT_FOUND";
  }
}

// ---- per-repository serialisation ------------------------------------------------------------------------------------------
// Two launches on one repository must not fetch (or pick a branch name) at the same moment: git refuses the second with a ref-lock
// error. Work under one key runs one at a time, in order; a failure of one never blocks the next.
const tails = new Map();
export function serialised(key, fn) {
  const prev = tails.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}

// ---- one network call per burst --------------------------------------------------------------------------------------------
// A burst of launches on one repository must not each pay the network: with a dead remote every one would wait out its own 30 s timeout
// (ten launches ≈ 5 min). A call under a key joins the one already running, or one that finished less than `windowMs` ago, and gets its
// result (a failure included, which the callers turn into the note). Different keys never share. Entries are dropped once stale.
const flights = new Map();
export function singleFlight(key, fn, windowMs = SINGLE_FLIGHT_MS) {
  const now = Date.now();
  for (const [k, f] of flights) if (f.settledAt !== null && now - f.settledAt >= windowMs) flights.delete(k);
  const current = flights.get(key);
  if (current) return current.promise;
  const entry = { settledAt: null, promise: null };
  const settle = () => { entry.settledAt = Date.now(); };
  entry.promise = Promise.resolve().then(fn);
  entry.promise.then(settle, settle);
  flights.set(key, entry);
  return entry.promise;
}

// A credential prompt can never be answered here: it would wait out the whole timeout.
const NO_PROMPT = Object.freeze({ GIT_TERMINAL_PROMPT: "0" });

// ---- helpers -----------------------------------------------------------------------------------------------------------------
const text = async (git, args, opts) => String((await git(args, opts)).stdout ?? "").trim();

/** The commit `rev` names, or "" when it names none (a probe: git exits 1 for a ref that isn't there). */
async function commitOf(git, repoRoot, rev) {
  try {
    return await text(git, ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  } catch {
    return "";
  }
}

const isLockError = (e) => /cannot lock ref|unable to create '.*\.lock'|\.lock'?: File exists/i.test(String(e?.message ?? e));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `git fetch <remote> <branch>` into the remote-tracking ref; one retry when git reports a ref lock. Resolves `null` on success, else the error text. */
async function fetchBranch(git, repoRoot, remote, branch, timeoutMs) {
  const args = ["-C", repoRoot, "fetch", "--no-tags", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`];
  for (let attempt = 0; ; attempt++) {
    try {
      await git(args, { timeoutMs, env: NO_PROMPT });
      return null;
    } catch (e) {
      if (attempt === 0 && isLockError(e)) {
        await sleep(LOCK_RETRY_DELAY_MS);
        continue;
      }
      return String(e?.message ?? e);
    }
  }
}

/** The remote a job branches from: `origin` when there is one, else the first remote; "" when the repository has none. */
async function remoteOf(git, repoRoot) {
  const names = (await text(git, ["-C", repoRoot, "remote"])).split("\n").map((s) => s.trim()).filter(Boolean);
  return names.includes("origin") ? "origin" : names[0] ?? "";
}

/** The remote's default branch: its HEAD symref as last recorded locally, else asked of the remote. `{ branch }` or `{ error }`. */
export async function defaultBranchOf(git, repoRoot, remote, singleFlightMs) {
  try {
    const ref = await text(git, ["-C", repoRoot, "symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
    const prefix = `refs/remotes/${remote}/`;
    if (ref.startsWith(prefix) && ref.length > prefix.length) return { branch: ref.slice(prefix.length) };
  } catch {
    /* no local record of the remote's HEAD: ask the remote */
  }
  // shared by a burst of launches (see singleFlight)
  return singleFlight(`probe:${repoRoot}:${remote}`, async () => {
    try {
      const out = await text(git, ["-C", repoRoot, "ls-remote", "--symref", remote, "HEAD"], { timeoutMs: PROBE_TIMEOUT_MS, env: NO_PROMPT });
      const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD\s*$/m.exec(out);
      if (m) return { branch: m[1] };
      return { error: `${remote} reported no default branch` };
    } catch (e) {
      return { error: String(e?.message ?? e) };
    }
  }, singleFlightMs);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The remote's default branch was just fetched to `sha`. Unpushed work on the LOCAL branch of the same name must not be silently left out:
 *  - local strictly ahead of the fetched commit → start at the local branch (note: how many commits, not pushed);
 *  - diverged → keep the remote start, the note says how many local commits are not in the job;
 *  - equal, behind or no such local branch → null (nothing to say).
 * Never reads the checkout's HEAD and never moves a branch.
 */
async function localDefaultVersusRemote({ repoRoot, git, branch, ref, sha }) {
  const localSha = await commitOf(git, repoRoot, `refs/heads/${branch}`);
  if (!localSha || localSha === sha) return null;
  let behind, ahead;
  try {
    [behind, ahead] = (await text(git, ["-C", repoRoot, "rev-list", "--left-right", "--count", `${sha}...${localSha}`])).split(/\s+/).map(Number);
    if (!Number.isInteger(behind) || !Number.isInteger(ahead)) throw new Error("unreadable commit count");
  } catch (e) {
    return { note: `couldn't compare local ${branch} with ${ref} (${String(e?.message ?? e)}); any unpushed commits on local ${branch} are not in this job's branch` };
  }
  if (ahead === 0) return null;
  if (behind === 0) {
    return { start: { sha: localSha, ref: `local ${branch}`, source: "local-ahead", note: `local ${branch} is ${plural(ahead, "commit")} ahead of ${ref} (not pushed); starting there` } };
  }
  return { note: `local ${branch} has ${plural(ahead, "commit")} not on ${ref}; they are not in this job's branch` };
}

/** Fetch one branch, once per burst: serialised per repository (git's ref lock), shared across launches (singleFlight). Resolves null or the error text. */
const fetchShared = ({ git, repoRoot, remote, branch, fetchTimeoutMs, singleFlightMs }) =>
  singleFlight(`fetch:${repoRoot}:${remote}/${branch}`, () => serialised(`fetch:${repoRoot}`, () => fetchBranch(git, repoRoot, remote, branch, fetchTimeoutMs)), singleFlightMs);

const short = (sha) => String(sha).slice(0, 8);
const BAD_BASE = /^-|\s|\.\.|[~^:?*[\\]|@\{/;

// ---- resolution ----------------------------------------------------------------------------------------------------------------
async function resolveExplicit({ repoRoot, base, remote, git, fetchTimeoutMs, singleFlightMs }) {
  const name = String(base).trim();
  if (!name || BAD_BASE.test(name)) throw new BaseNotFoundError(`base "${name}" is not a usable branch name or commit`);
  // a local branch (what delegate_list shows for another job) wins, then a remote branch, then anything git can name (origin/x, a tag, a commit)
  let sha = await commitOf(git, repoRoot, `refs/heads/${name}`);
  if (sha) return { sha, ref: name, source: "explicit" };
  let remoteBranch = "";
  if (remote && (await commitOf(git, repoRoot, `refs/remotes/${remote}/${name}`))) remoteBranch = name;
  else if (remote && name.startsWith(`${remote}/`)) remoteBranch = name.slice(remote.length + 1);
  if (remoteBranch) {
    // a remote branch is refreshed first, like the default branch; a failed fetch is said, never hidden
    const failure = await fetchShared({ git, repoRoot, remote, branch: remoteBranch, fetchTimeoutMs, singleFlightMs });
    sha = await commitOf(git, repoRoot, `refs/remotes/${remote}/${remoteBranch}`);
    if (sha) {
      return {
        sha,
        ref: `${remote}/${remoteBranch}`,
        source: "explicit",
        ...(failure ? { note: `fetching ${remote}/${remoteBranch} failed (${failure}); this is the last fetched copy and may be behind` } : {}),
      };
    }
  }
  sha = await commitOf(git, repoRoot, name);
  if (sha) return { sha, ref: name, source: "explicit" };
  throw new BaseNotFoundError(`base "${name}" is not a branch, a remote branch or a commit in this repository`);
}

async function localHead({ repoRoot, git, why }) {
  const sha = await commitOf(git, repoRoot, "HEAD");
  if (!sha) throw new Error("the repository has no commit to branch from");
  let branch = "";
  try {
    branch = await text(git, ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"]);
  } catch {
    branch = "";
  }
  return { sha, ref: branch && branch !== "HEAD" ? `local ${branch}` : "local HEAD", source: "local-head", note: why };
}

export async function resolveJobBase({ repoRoot, base, git, fetchTimeoutMs = FETCH_TIMEOUT_MS, singleFlightMs = SINGLE_FLIGHT_MS }) {
  const remote = await remoteOf(git, repoRoot);
  if (typeof base === "string" && base.trim()) return resolveExplicit({ repoRoot, base, remote, git, fetchTimeoutMs, singleFlightMs });
  if (!remote) return localHead({ repoRoot, git, why: "this repository has no remote, so the job starts from the checkout's current commit" });

  const found = await defaultBranchOf(git, repoRoot, remote, singleFlightMs);
  if (found.error) {
    return localHead({ repoRoot, git, why: `couldn't read ${remote}'s default branch (${found.error}), so the job starts from the checkout's current commit, which may be far behind` });
  }
  const { branch } = found;
  const ref = `${remote}/${branch}`;
  const failure = await fetchShared({ git, repoRoot, remote, branch, fetchTimeoutMs, singleFlightMs });
  const sha = await commitOf(git, repoRoot, `refs/remotes/${remote}/${branch}`);
  if (!failure && sha) {
    const local = await localDefaultVersusRemote({ repoRoot, git, branch, ref, sha });
    if (local?.start) return local.start;
    return { sha, ref, source: "remote-default", ...(local?.note ? { note: local.note } : {}) };
  }
  if (sha) return { sha, ref, source: "cached-remote", note: `fetching ${ref} failed (${failure}); this is the last fetched copy and may be behind ${remote}` };
  return localHead({ repoRoot, git, why: `fetching ${ref} failed (${failure ?? "no such branch"}) and it was never fetched here, so the job starts from the checkout's current commit, which may be far behind` });
}

/** The line a job's first message opens with, e.g. "Based on origin/main @ 363048e8". A stale or fallback start says so. */
export function describeBase(b) {
  if (!b || !b.sha) return "";
  const head = `Based on ${b.ref} @ ${short(b.sha)}`;
  return b.note ? `${head}. Note: ${b.note}.` : head;
}
