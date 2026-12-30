import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, lstat, rm, unlink } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { statePath } from "../../shared/paths.mjs";
import { isSnapshotCheckoutDir, snapshotCheckoutDir } from "../dataVolume.mjs";
import { hardenGitArgs } from "../gitHardening.mjs";

const run = async (args) => (await promisify(execFile)("git", hardenGitArgs(args), { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
export const git = (directory, args) => run(["-C", directory, ...args]);
// The same, against a repository's git directory (its objects and refs), not any one checkout of it.
const gitIn = (repository, args) => run(["--git-dir", repository, ...args]);
const keyHash = (s) => createHash("sha256").update(s).digest("hex");
const exists = async (p) => { try { await lstat(p); return true; } catch (e) { if (e.code === "ENOENT") return false; throw e; } };
const NO_PRUNE_MS = 90 * 24 * 60 * 60 * 1000;

/** Where a snapshot's commit is kept: one ref per snapshot, in the source repository itself. */
export const SNAPSHOT_REF_PREFIX = "refs/manta/snapshots/";

/** The commit and tree a checkout is on. A plain fact about the checkout: whether it is clean, or holds links, is not asked. */
export async function headOf(directory) {
  return { commitSha: await git(directory, ["rev-parse", "HEAD"]), treeSha: await git(directory, ["rev-parse", "HEAD^{tree}"]), dirty: null };
}
// A snapshot is a git checkout of one commit, so symlinks and submodule entries in the tree are reproduced as git records them (a
// submodule's own files aren't part of the commit's tree, so the tree sha is still exact). They are not a reason to refuse: a repository
// that tracks `CLAUDE.md -> AGENTS.md` is ordinary, and refusing it stopped every tracked launch in such a project.
export async function cleanTree(directory) {
  if ((await lstat(directory)).isSymbolicLink()) throw new Error("A linked checkout isn't a code snapshot");
  if (await git(directory, ["status", "--porcelain", "--untracked-files=all", "--ignored"])) throw new Error("Commit all output: the checkout must be clean, including untracked/ignored inputs");
  return { ...(await headOf(directory)), dirty: false };
}
/** The git directory that holds the objects and refs a checkout (any worktree of it) shares. */
export async function repositoryOf(directory) {
  return resolve(directory, await git(directory, ["rev-parse", "--git-common-dir"]));
}

/**
 * A code version is a COMMIT, and a commit is immutable: what the box must guarantee is that the job's committed output stays reachable once
 * its worktree is cleaned up. So `capture` pins the commit with a ref in the source repository (no copy of the files), and `prepare` — only
 * when a caller needs files on disk — checks it out into a temporary worktree that is removed when its operation is done.
 *
 * Receipt: `{commitSha, treeSha, dirty:false, snapshotReceiptId, repository, ref}`. A receipt written before refs (it has `directory` and no
 * `ref`) is still validated and prepared from that directory, exactly as before. Those older directories are never moved, pinned,
 * removed or otherwise touched by Manta: nothing here (boot, `releaseFinished`, `prune`) acts on a path outside `checkouts/` (or the data volume's checkout folder) or on a receipt without a `ref`.
 */
export function createSnapshots({ root = statePath("requests", "snapshots"), journal, now = Date.now, warn = console.warn, env = process.env }) {
  const checkoutsRoot = join(root, "checkouts");
  /** Is `directory` a temporary checkout made here, or on a data volume? Nothing else is ever released. */
  const isCheckout = (directory) => dirname(directory) === checkoutsRoot || isSnapshotCheckoutDir(dirname(directory));

  async function pin(repository, ref, commitSha) {
    const current = await gitIn(repository, ["rev-parse", "--verify", "--quiet", ref]).catch(() => "");
    if (current && current !== commitSha) throw new Error("An interrupted snapshot has different output; refusing to replace it");
    // The empty old value means "the ref must not exist": a racing pin of the same snapshot can't be overwritten by another commit.
    if (!current) await gitIn(repository, ["update-ref", ref, commitSha, ""]);
  }
  async function pinned(snapshot) {
    try {
      const commitSha = await gitIn(snapshot.repository, ["rev-parse", "--verify", `${snapshot.ref}^{commit}`]);
      const treeSha = await gitIn(snapshot.repository, ["rev-parse", "--verify", `${snapshot.ref}^{tree}`]);
      return { commitSha, treeSha, dirty: false };
    } catch { throw new Error("The pinned snapshot is no longer in its repository"); }
  }
  async function validate(snapshot) {
    if (snapshot.pruned) throw new Error("The snapshot was pruned after its retention period");
    if (snapshot.pruning) throw new Error("The snapshot is being pruned after its retention period");
    const tree = snapshot.ref ? await pinned(snapshot) : await cleanTree(snapshot.directory);
    if (tree.commitSha !== snapshot.commitSha || tree.treeSha !== snapshot.treeSha) throw new Error("The immutable snapshot changed");
    return tree;
  }
  // `committedOnly`: pin the checkout's HEAD commit without requiring the working tree to be clean.
  async function capture({ directory, key, committedOnly = false }) {
    const previous = journal.get("snapshot", key);
    if (previous) { await validate(previous); return previous; }
    const tree = committedOnly ? { commitSha: await git(directory, ["rev-parse", "HEAD"]), treeSha: await git(directory, ["rev-parse", "HEAD^{tree}"]), dirty: false } : await cleanTree(directory);
    const repository = await repositoryOf(directory);
    const ref = `${SNAPSHOT_REF_PREFIX}${keyHash(`snapshot:${key}`)}`;
    await pin(repository, ref, tree.commitSha);
    const receipt = { ...tree, snapshotReceiptId: `snapshot_${keyHash(key)}`, repository, ref };
    await validate(receipt);
    return journal.put("snapshot", key, receipt);
  }

  // A temporary checkout of a commit: a worktree under `checkouts/` (on the data volume when the box has one), which `releaseDirectory` removes.
  async function materialize(repository, commitSha, dest) {
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    if (await exists(dest)) {
      const observed = await cleanTree(dest);
      if (observed.commitSha !== commitSha) throw new Error("An interrupted checkout has different output; refusing to replace it");
      return observed;
    }
    // Never `git worktree prune` here: it forgets every missing worktree of the user's repository, one on an unmounted disk included.
    // `--force` takes over a leftover registration of `dest` only (its directory was removed behind git's back).
    await gitIn(repository, ["worktree", "add", "--force", "--detach", dest, commitSha]);
    return cleanTree(dest);
  }
  /** Removes one temporary checkout (never anything outside `checkouts/`) and its worktree metadata. Returns false for a directory that isn't one. */
  async function releaseDirectory(directory) {
    const target = resolve(directory);
    if (!isCheckout(target)) return false;
    if (await exists(target)) {
      if ((await lstat(target)).isSymbolicLink()) await unlink(target);
      else {
        const repository = await repositoryOf(target).catch(() => null);
        if (repository) await gitIn(repository, ["worktree", "remove", "--force", target]); // drops its registration too
        else await rm(target, { recursive: true, force: true });
      }
    }
    for (const { id, data } of journal.entries("code-checkout")) {
      if (data.directory === target && !data.released) journal.put("code-checkout", id, { ...data, released: true, releasedAt: now() });
    }
    return true;
  }

  async function prepare({ operation, revision }) {
    const prior = journal.get("code-checkout", operation.operationId);
    if (prior && !prior.released && await exists(prior.directory)) { await validate(prior); return prior; }
    // Only a collector-owned receipt resolves a commit; model evidence cannot inject a filesystem path through its payload.
    const snapshot = journal.rows("snapshot").find((s) => s.snapshotReceiptId === revision.payload.snapshotReceiptId);
    if (!snapshot) throw new Error("The captured revision snapshot is unavailable");
    await validate(snapshot);
    const repository = snapshot.repository ?? await repositoryOf(snapshot.directory);
    const directory = join(snapshotCheckoutDir(env) ?? checkoutsRoot, keyHash(`checkout:${operation.operationId}`));
    const tree = await materialize(repository, snapshot.commitSha, directory);
    if (tree.treeSha !== revision.payload.treeSha) {
      await releaseDirectory(directory);
      throw new Error("The code version's tree changed");
    }
    return journal.put("code-checkout", operation.operationId, { ...tree, directory, repository, operationId: operation.operationId, codeVersionId: revision.id });
  }

  /** Removes the checkouts whose work is over. `finished(operationId)` says so; a checkout of work still going is left alone. */
  async function releaseFinished({ finished, release = (_id, directory) => releaseDirectory(directory) }) {
    const released = [];
    for (const { id, data } of journal.entries("code-checkout")) {
      if (data.released || !data.directory || !isCheckout(resolve(data.directory))) continue;
      if (!await finished(id)) continue;
      // One checkout that can't be released (`release` throws) is logged and left for the next pass; the others still go.
      try { if (await release(id, data.directory)) released.push(id); } catch (e) { warn(`[requests] checkout ${id}: left in place (${String(e?.message ?? e).split("\n")[0].slice(0, 160)})`); }
    }
    return released;
  }

  /**
   * Retention: a pin goes 90 days after the work that made it ended, once nothing of its request is still going (`settled(requestId)`).
   * A request has no state of its own here, only its operations: "finished" is "no operation of it is prepared, launching, started or unknown".
   * Work with no end on record, or whose request isn't known, is never pruned. Nothing is pruned from a repository that can't be opened
   * (it may have moved): the pin is kept as it is and tried again. A receipt is marked pruned only once the ref is confirmed gone; it stays,
   * marked, so a launch naming it is refused with a clear reason.
   *
   * The decision and the mark that stops new launches from using the pin (`pruning`) happen in one synchronous step after every await, so a
   * launch is either already reserved (then the request isn't settled and the pin stays) or comes after the mark (then it is refused).
   */
  async function prune({ settled, maxAgeMs = NO_PRUNE_MS }) {
    const pruned = [];
    for (const { id, data } of journal.duePins(now() - maxAgeMs)) {
      if (!data.ref || data.pruned) continue;
      const endedAt = journal.get("terminal", id)?.at;
      if (!Number.isFinite(endedAt) || now() - endedAt < maxAgeMs) continue;
      const requestId = journal.get("job", id)?.tracking?.request?.requestId;
      if (!requestId) { warn(`[requests] snapshot ${id}: kept, its request isn't known`); continue; }
      let marked = false;
      try {
        await gitIn(data.repository, ["rev-parse", "--git-dir"]); // throws when the repository can't be opened
        const at = await gitIn(data.repository, ["rev-parse", "--verify", "--quiet", `${data.ref}^{commit}`]).catch(() => "");
        if (at && at !== data.commitSha) throw new Error("its ref points at another commit");
        const fresh = journal.get("snapshot", id);
        const { pruning: _was, ...plain } = fresh ?? {};
        if (!fresh || fresh.pruned) continue;
        if (!settled(requestId)) { if (fresh.pruning) journal.put("snapshot", id, plain); continue; }
        journal.put("snapshot", id, { ...plain, pruning: true });
        marked = true;
        if (at) await gitIn(data.repository, ["update-ref", "-d", data.ref, at]);
        if (await gitIn(data.repository, ["rev-parse", "--verify", "--quiet", data.ref]).catch(() => "")) throw new Error("its ref is still there");
        journal.put("snapshot", id, { ...plain, pruned: true, prunedAt: now() });
        pruned.push(id);
      } catch (e) {
        if (marked) { const { pruning: _m, ...plain } = journal.get("snapshot", id) ?? data; journal.put("snapshot", id, plain); }
        warn(`[requests] snapshot ${id}: couldn't prune its ref (${String(e?.message ?? e).split("\n")[0].slice(0, 160)})`);
      }
    }
    return pruned;
  }

  return { capture, validate, prepare, releaseDirectory, releaseFinished, prune };
}
