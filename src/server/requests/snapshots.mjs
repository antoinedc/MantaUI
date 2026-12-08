import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, lstat, readdir, rm, unlink } from "node:fs/promises";
import { join, resolve, dirname, basename } from "node:path";
import { createHash } from "node:crypto";
import { statePath } from "../../shared/paths.mjs";

const run = async (args) => (await promisify(execFile)("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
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
 * `ref`) is still validated and prepared from that directory until the one-time migration pins it.
 */
export function createSnapshots({ root = statePath("requests", "snapshots"), journal, now = Date.now, warn = console.warn }) {
  const checkoutsRoot = join(root, "checkouts");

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

  // A temporary checkout of a commit: a worktree under `checkouts/`, which `releaseDirectory` removes.
  async function materialize(repository, commitSha, dest) {
    await mkdir(checkoutsRoot, { recursive: true, mode: 0o700 });
    if (await exists(dest)) {
      const observed = await cleanTree(dest);
      if (observed.commitSha !== commitSha) throw new Error("An interrupted checkout has different output; refusing to replace it");
      return observed;
    }
    await gitIn(repository, ["worktree", "prune"]);
    await gitIn(repository, ["worktree", "add", "--detach", dest, commitSha]);
    return cleanTree(dest);
  }
  /** Removes one temporary checkout (never anything outside `checkouts/`) and its worktree metadata. Returns false for a directory that isn't one. */
  async function releaseDirectory(directory) {
    const target = resolve(directory);
    if (dirname(target) !== checkoutsRoot) return false;
    if (await exists(target)) {
      if ((await lstat(target)).isSymbolicLink()) await unlink(target);
      else {
        const repository = await repositoryOf(target).catch(() => null);
        if (repository) {
          await gitIn(repository, ["worktree", "remove", "--force", target]);
          await gitIn(repository, ["worktree", "prune"]);
        } else await rm(target, { recursive: true, force: true });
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
    const directory = join(checkoutsRoot, keyHash(`checkout:${operation.operationId}`));
    const tree = await materialize(repository, snapshot.commitSha, directory);
    if (tree.treeSha !== revision.payload.treeSha) {
      await releaseDirectory(directory);
      throw new Error("The code version's tree changed");
    }
    return journal.put("code-checkout", operation.operationId, { ...tree, directory, repository, operationId: operation.operationId, codeVersionId: revision.id });
  }

  /** Removes the checkouts whose work is over. `finished(operationId)` says so; a checkout of work still going is left alone. */
  async function releaseFinished({ finished }) {
    const released = [];
    for (const { id, data } of journal.entries("code-checkout")) {
      if (data.released || !data.directory || dirname(resolve(data.directory)) !== checkoutsRoot) continue;
      if (!await finished(id)) continue;
      if (await releaseDirectory(data.directory)) released.push(id);
    }
    return released;
  }

  /**
   * One-time: every snapshot directory made before refs existed gets its commit pinned in its source repository, then its worktree is removed.
   * A directory is removed only once its commit is pinned; one that can't be pinned (the repository is gone, the commit isn't there) is left
   * and logged. A directory still in use by running work is left for a later boot, and the marker is not written until none is.
   */
  async function migrateLegacy({ finished }) {
    if (journal.get("migration", "snapshot-pins")) return { skipped: "done" };
    let names = [];
    try { names = await readdir(root); } catch (e) { if (e.code !== "ENOENT") throw e; }
    const result = { removed: [], left: [], inUse: [] };
    const byDirectory = new Map(journal.entries("snapshot").filter(({ data }) => data.directory && !data.ref).map((e) => [resolve(e.data.directory), e]));
    const checkouts = new Map(journal.entries("code-checkout").filter(({ data }) => data.directory).map((e) => [resolve(e.data.directory), e]));
    // Snapshot directories first: a checkout of the same commit is then already pinned by its snapshot's ref.
    const dirs = names.filter((n) => n !== "checkouts" && !n.startsWith(".")).map((n) => join(root, n)).sort((a, b) => (byDirectory.has(resolve(b)) ? 1 : 0) - (byDirectory.has(resolve(a)) ? 1 : 0));
    for (const dir of dirs) {
      const name = basename(dir);
      try {
        const st = await lstat(dir);
        if (st.isSymbolicLink() || !st.isDirectory() || !await exists(join(dir, ".git"))) { result.left.push({ name, why: "not a git worktree" }); continue; }
        const checkout = checkouts.get(resolve(dir));
        if (checkout && !await finished(checkout.id)) { result.inUse.push(name); continue; }
        const repository = await repositoryOf(dir);
        const snapshot = byDirectory.get(resolve(dir));
        const commitSha = snapshot ? snapshot.data.commitSha : await git(dir, ["rev-parse", "HEAD"]);
        await gitIn(repository, ["cat-file", "-e", `${commitSha}^{commit}`]);
        const ref = `${SNAPSHOT_REF_PREFIX}${name}`;
        const already = snapshot ? "" : await gitIn(repository, ["for-each-ref", "--points-at", commitSha, "--format=%(refname)", SNAPSHOT_REF_PREFIX]);
        await pin(repository, snapshot ? ref : (already.split("\n")[0] || ref), commitSha);
        if (snapshot) {
          const { directory: _gone, ...receipt } = snapshot.data;
          const migrated = { ...receipt, repository, ref };
          await validate(migrated); // the ref resolves to the receipt's own commit and tree, or nothing is changed
          journal.put("snapshot", snapshot.id, migrated);
        }
        await gitIn(repository, ["worktree", "remove", "--force", dir]);
        await gitIn(repository, ["worktree", "prune"]);
        result.removed.push(name);
        warn(`[requests] snapshot ${name}: commit ${commitSha.slice(0, 12)} pinned, checkout removed`);
      } catch (e) {
        result.left.push({ name, why: String(e?.message ?? e).split("\n")[0].slice(0, 160) });
        warn(`[requests] snapshot ${name}: left in place (${String(e?.message ?? e).split("\n")[0].slice(0, 160)})`);
      }
    }
    if (!result.inUse.length) journal.put("migration", "snapshot-pins", { at: now(), removed: result.removed.length, left: result.left });
    return result;
  }

  /**
   * Retention: a pin goes 90 days after the work that made it ended, once nothing of its request is still going (`settled(requestId)`).
   * A request has no state of its own here, only its operations: "finished" is "no operation of it is prepared, launching, started or unknown".
   * Work with no end on record is never pruned. A pruned receipt stays, marked, so a launch naming it is refused with a clear reason.
   */
  async function prune({ settled, maxAgeMs = NO_PRUNE_MS }) {
    const pruned = [];
    for (const { id, data } of journal.entries("snapshot")) {
      if (!data.ref || data.pruned) continue;
      const endedAt = journal.get("terminal", id)?.at;
      if (!Number.isFinite(endedAt) || now() - endedAt < maxAgeMs) continue;
      const requestId = journal.get("job", id)?.tracking?.request?.requestId;
      if (requestId && !settled(requestId)) continue;
      try {
        if (await exists(data.repository)) await gitIn(data.repository, ["update-ref", "-d", data.ref]);
        journal.put("snapshot", id, { ...data, pruned: true, prunedAt: now() });
        pruned.push(id);
      } catch (e) { warn(`[requests] snapshot ${id}: couldn't prune its ref (${String(e?.message ?? e).split("\n")[0].slice(0, 160)})`); }
    }
    return pruned;
  }

  return { capture, validate, prepare, releaseDirectory, releaseFinished, migrateLegacy, prune };
}
