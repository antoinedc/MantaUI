import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { statePath } from "../../shared/paths.mjs";

export const git = async (directory, args) => (await promisify(execFile)("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", directory, ...args], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
const keyHash = (s) => createHash("sha256").update(s).digest("hex");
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

export function createSnapshots({ root = statePath("requests", "snapshots"), journal }) {
  async function copy(directory, dest, commitSha) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    let exists = false;
    try { await lstat(dest); exists = true; } catch (e) { if (e.code !== "ENOENT") throw e; }
    if (exists) {
      const observed = await cleanTree(dest);
      if (observed.commitSha !== commitSha) throw new Error("An interrupted snapshot has different output; refusing to replace it");
      return observed;
    }
    await git(directory, ["worktree", "add", "--detach", dest, commitSha]);
    return cleanTree(dest);
  }
  // `committedOnly`: pin the checkout's HEAD commit without requiring the working tree to be clean (the copy is still checked clean).
  async function capture({ directory, key, committedOnly = false }) {
    const previous = journal.get("snapshot", key);
    if (previous) { await validate(previous); return previous; }
    const tree = committedOnly ? { commitSha: await git(directory, ["rev-parse", "HEAD"]), treeSha: await git(directory, ["rev-parse", "HEAD^{tree}"]), dirty: false } : await cleanTree(directory);
    const dest = join(root, keyHash(`snapshot:${key}`));
    const copied = await copy(directory, dest, tree.commitSha);
    if (copied.treeSha !== tree.treeSha) throw new Error("The captured output tree changed");
    return journal.put("snapshot", key, { ...tree, snapshotReceiptId: `snapshot_${keyHash(key)}`, directory: dest });
  }
  async function validate(snapshot) {
    const tree = await cleanTree(snapshot.directory);
    if (tree.commitSha !== snapshot.commitSha || tree.treeSha !== snapshot.treeSha) throw new Error("The immutable snapshot changed");
    return tree;
  }
  return {
    capture, validate,
    async prepare({ operation, revision }) {
      const prior = journal.get("code-checkout", operation.operationId);
      if (prior) { await validate(prior); return prior; }
      // Only a collector-owned receipt resolves a directory; model evidence
      // cannot inject a filesystem path through its payload.
      const snapshot = journal.rows("snapshot").find((s) => s.snapshotReceiptId === revision.payload.snapshotReceiptId);
      if (!snapshot) throw new Error("The captured revision snapshot is unavailable");
      await validate(snapshot);
      const directory = join(root, keyHash(`checkout:${operation.operationId}`));
      const tree = await copy(snapshot.directory, directory, snapshot.commitSha);
      if (tree.treeSha !== revision.payload.treeSha) throw new Error("The code version's tree changed");
      return journal.put("code-checkout", operation.operationId, { ...tree, directory, codeVersionId: revision.id });
    },
  };
}
