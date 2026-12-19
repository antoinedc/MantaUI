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
//     source "explicit"         the `base` the caller named (a local branch, a remote branch, a tag or a commit)
//     source "local-head"       no remote (or no way to tell its default branch): the primary checkout's HEAD (note says why)
//   Only an explicit `base` that names nothing throws (BASE_NOT_FOUND): that is the caller's mistake and is never guessed around.
//
// `git(args, { timeoutMs? })` is the injected runner (gitExec.mjs): it rejects with "git exited <code>: <stderr>".

export const FETCH_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 30_000;
const LOCK_RETRY_DELAY_MS = 300;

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
      await git(args, { timeoutMs });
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
async function defaultBranchOf(git, repoRoot, remote) {
  try {
    const ref = await text(git, ["-C", repoRoot, "symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
    const prefix = `refs/remotes/${remote}/`;
    if (ref.startsWith(prefix) && ref.length > prefix.length) return { branch: ref.slice(prefix.length) };
  } catch {
    /* no local record of the remote's HEAD: ask the remote */
  }
  try {
    const out = await text(git, ["-C", repoRoot, "ls-remote", "--symref", remote, "HEAD"], { timeoutMs: PROBE_TIMEOUT_MS });
    const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD\s*$/m.exec(out);
    if (m) return { branch: m[1] };
    return { error: `${remote} reported no default branch` };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

const short = (sha) => String(sha).slice(0, 8);
const BAD_BASE = /^-|\s|\.\.|[~^:?*[\\]|@\{/;

// ---- resolution ----------------------------------------------------------------------------------------------------------------
async function resolveExplicit({ repoRoot, base, remote, git, fetchTimeoutMs }) {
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
    const failure = await serialised(`fetch:${repoRoot}`, () => fetchBranch(git, repoRoot, remote, remoteBranch, fetchTimeoutMs));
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

export async function resolveJobBase({ repoRoot, base, git, fetchTimeoutMs = FETCH_TIMEOUT_MS }) {
  const remote = await remoteOf(git, repoRoot);
  if (typeof base === "string" && base.trim()) return resolveExplicit({ repoRoot, base, remote, git, fetchTimeoutMs });
  if (!remote) return localHead({ repoRoot, git, why: "this repository has no remote, so the job starts from the checkout's current commit" });

  const found = await defaultBranchOf(git, repoRoot, remote);
  if (found.error) {
    return localHead({ repoRoot, git, why: `couldn't read ${remote}'s default branch (${found.error}), so the job starts from the checkout's current commit, which may be far behind` });
  }
  const { branch } = found;
  const ref = `${remote}/${branch}`;
  const failure = await serialised(`fetch:${repoRoot}`, () => fetchBranch(git, repoRoot, remote, branch, fetchTimeoutMs));
  const sha = await commitOf(git, repoRoot, `refs/remotes/${remote}/${branch}`);
  if (!failure && sha) return { sha, ref, source: "remote-default" };
  if (sha) return { sha, ref, source: "cached-remote", note: `fetching ${ref} failed (${failure}); this is the last fetched copy and may be behind ${remote}` };
  return localHead({ repoRoot, git, why: `fetching ${ref} failed (${failure ?? "no such branch"}) and it was never fetched here, so the job starts from the checkout's current commit, which may be far behind` });
}

/** The line a job's first message opens with, e.g. "Based on origin/main @ 363048e8". A stale or fallback start says so. */
export function describeBase(b) {
  if (!b || !b.sha) return "";
  const head = `Based on ${b.ref} @ ${short(b.sha)}`;
  return b.note ? `${head}. Note: ${b.note}.` : head;
}
