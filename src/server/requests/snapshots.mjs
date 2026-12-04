import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { statePath } from "../../shared/paths.mjs";

export const git = async (directory, args) => (await promisify(execFile)("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", directory, ...args], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
const keyHash = (s) => createHash("sha256").update(s).digest("hex");
export async function cleanTree(directory) {
  if ((await lstat(directory)).isSymbolicLink()) throw new Error("A linked checkout isn't a review snapshot");
  if (await git(directory, ["status", "--porcelain", "--untracked-files=all", "--ignored"])) throw new Error("Commit all output: the reviewed checkout must be clean, including untracked/ignored inputs");
  const modes = await git(directory, ["ls-files", "--stage"]);
  if (modes.split("\n").some((line) => line && !/^100(?:644|755) /.test(line))) throw new Error("The review snapshot cannot include links or submodules");
  return { commitSha: await git(directory, ["rev-parse", "HEAD"]), treeSha: await git(directory, ["rev-parse", "HEAD^{tree}"]), dirty: false };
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
  async function capture({ directory, key }) {
    const previous = journal.get("snapshot", key);
    if (previous) { await validate(previous); return previous; }
    const tree = await cleanTree(directory);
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
      const prior = journal.get("review-checkout", operation.operationId);
      if (prior) { await validate(prior); return prior; }
      // Only a collector-owned receipt resolves a directory; model evidence
      // cannot inject a filesystem path through its payload.
      const snapshot = journal.rows("snapshot").find((s) => s.snapshotReceiptId === revision.payload.snapshotReceiptId);
      if (!snapshot) throw new Error("The captured revision snapshot is unavailable");
      await validate(snapshot);
      const directory = join(root, keyHash(`review:${operation.operationId}`));
      const tree = await copy(snapshot.directory, directory, snapshot.commitSha);
      if (tree.treeSha !== revision.payload.treeSha) throw new Error("The review input tree changed");
      return journal.put("review-checkout", operation.operationId, { ...tree, directory, revisionEvidenceId: revision.id });
    },
    async checkReview(operationId) {
      const checkout = journal.get("review-checkout", operationId);
      if (!checkout) throw new Error("No prepared review checkout");
      await validate(checkout);
      return checkout;
    },
    async html(snapshot) {
      await validate(snapshot);
      // Build bytes come from the approved immutable Git object, not a path
      // that could be swapped and restored between two clean-tree probes.
      const { stdout: bytes } = await promisify(execFile)("git", ["-c", "core.hooksPath=/dev/null", "-C", snapshot.directory, "show", `${snapshot.commitSha}:index.html`], { encoding: "buffer", timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
      await validate(snapshot);
      return bytes;
    },
  };
}
