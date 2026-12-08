import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, lstat, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSnapshots, git } from "./snapshots.mjs";

const COMMIT = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm"];
async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "request-trees-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo"); await mkdir(repo);
  await git(repo, ["init", "-q"]);
  await writeFile(join(repo, "index.html"), "original");
  await git(repo, ["add", "."]);
  await git(repo, [...COMMIT, "Seed"]);
  const rows = new Map(); // `${kind}:${id}` -> data
  const journal = {
    get: (k, id) => rows.get(`${k}:${id}`) ?? null,
    put: (k, id, d) => (rows.set(`${k}:${id}`, d), d),
    rows: (k) => [...rows].filter(([key]) => key.startsWith(`${k}:`)).map(([, d]) => d),
    entries: (k) => [...rows].filter(([key]) => key.startsWith(`${k}:`)).map(([key, data]) => ({ id: key.slice(k.length + 1), data })),
  };
  const warnings = [];
  let clock = 1_000_000;
  const snapshotRoot = join(root, "snapshots");
  const snapshots = createSnapshots({ root: snapshotRoot, journal, now: () => clock, warn: (...a) => warnings.push(a.join(" ")) });
  const worktrees = async () => (await git(repo, ["worktree", "list", "--porcelain"])).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
  return { root, repo, rows, journal, snapshots, snapshotRoot, warnings, worktrees, tick: (ms) => { clock += ms; }, clock: () => clock };
}
const exists = async (p) => { try { await lstat(p); return true; } catch { return false; } };

test("capture pins the commit with a ref instead of copying files; a prepared checkout reports a mutated tree", async (t) => {
  const w = await world(t);
  await writeFile(join(w.repo, "untracked.txt"), "not committed");
  await assert.rejects(w.snapshots.capture({ directory: w.repo, key: "dirty" }), /clean|untracked/i);
  await rm(join(w.repo, "untracked.txt"));
  const snapshot = await w.snapshots.capture({ directory: w.repo, key: "C1" });
  assert.match(snapshot.ref, /^refs\/manta\/snapshots\/[0-9a-f]{64}$/);
  assert.equal(snapshot.directory, undefined, "no checkout is kept for a snapshot");
  assert.equal(await git(w.repo, ["rev-parse", snapshot.ref]), snapshot.commitSha);
  assert.equal(await exists(w.snapshotRoot), false, "nothing was written under the snapshot root");
  assert.deepEqual(await w.worktrees(), [await git(w.repo, ["rev-parse", "--show-toplevel"])], "no worktree was made");
  const checkout = await w.snapshots.prepare({ operation: { operationId: "checkout1" }, revision: { id: "ev1", payload: snapshot } });
  assert.equal(checkout.treeSha, snapshot.treeSha);
  assert.equal(checkout.directory.startsWith(join(w.snapshotRoot, "checkouts")), true);
  assert.equal(await git(checkout.directory, ["rev-parse", "HEAD"]), snapshot.commitSha);
  // Isolated crash window: the ref exists but the receipt save was lost. Reopening adopts the same pin.
  w.rows.delete("snapshot:C1");
  const restored = await w.snapshots.capture({ directory: w.repo, key: "C1" });
  assert.deepEqual(restored, snapshot);
  await w.snapshots.validate(checkout);
  await writeFile(join(checkout.directory, "index.html"), "changed after it was prepared");
  await assert.rejects(w.snapshots.validate(checkout), /clean|changed/i);
});

test("the pin outlives the job's worktree and branch: validate and prepare still work after cleanup and gc", async (t) => {
  const w = await world(t);
  const job = join(w.root, "job-worktree");
  await git(w.repo, ["worktree", "add", "-q", "-b", "job/one", job]);
  await writeFile(join(job, "out.txt"), "the job's output");
  await git(job, ["add", "."]);
  await git(job, [...COMMIT, "Job output"]);
  const snapshot = await w.snapshots.capture({ directory: job, key: "job-1", committedOnly: true });
  // What delegate's cleanup does: the worktree goes, and the job's branch with it.
  await git(w.repo, ["worktree", "remove", "--force", job]);
  await git(w.repo, ["branch", "-D", "job/one"]);
  await git(w.repo, ["gc", "-q", "--prune=now"]);
  assert.equal((await w.snapshots.validate(snapshot)).commitSha, snapshot.commitSha);
  const checkout = await w.snapshots.prepare({ operation: { operationId: "op-after-cleanup" }, revision: { id: "ev", payload: snapshot } });
  assert.equal(await git(checkout.directory, ["show", "HEAD:out.txt"]), "the job's output");
});

test("validate refuses a snapshot whose ref was removed or moved", async (t) => {
  const w = await world(t);
  const snapshot = await w.snapshots.capture({ directory: w.repo, key: "C1" });
  await writeFile(join(w.repo, "next.txt"), "x"); await git(w.repo, ["add", "."]); await git(w.repo, [...COMMIT, "Next"]);
  await git(w.repo, ["update-ref", snapshot.ref, "HEAD"]);
  await assert.rejects(w.snapshots.validate(snapshot), /changed/);
  await git(w.repo, ["update-ref", "-d", snapshot.ref]);
  await assert.rejects(w.snapshots.validate(snapshot), /no longer/);
});

test("releaseDirectory removes the temporary checkout and its worktree record, and refuses any other directory", async (t) => {
  const w = await world(t);
  const snapshot = await w.snapshots.capture({ directory: w.repo, key: "C1" });
  const checkout = await w.snapshots.prepare({ operation: { operationId: "op1" }, revision: { id: "ev1", payload: snapshot } });
  assert.equal((await w.worktrees()).length, 2);
  assert.equal(await w.snapshots.releaseDirectory(checkout.directory), true);
  assert.equal(await exists(checkout.directory), false);
  assert.equal((await w.worktrees()).length, 1, "the worktree metadata went with it");
  assert.equal(w.journal.get("code-checkout", "op1").released, true);
  assert.equal(await w.snapshots.releaseDirectory(checkout.directory), true, "idempotent");
  assert.equal(await w.snapshots.releaseDirectory(w.repo), false, "never a directory outside checkouts/");
  assert.equal(await exists(join(w.repo, "index.html")), true);
  // Prepared again for the same operation, the checkout is made again from the pin.
  const again = await w.snapshots.prepare({ operation: { operationId: "op1" }, revision: { id: "ev1", payload: snapshot } });
  assert.equal(await exists(again.directory), true);
  assert.equal(again.released, undefined);
});

test("releaseFinished removes only the checkouts whose work is over", async (t) => {
  const w = await world(t);
  const snapshot = await w.snapshots.capture({ directory: w.repo, key: "C1" });
  const a = await w.snapshots.prepare({ operation: { operationId: "done" }, revision: { id: "ev", payload: snapshot } });
  const b = await w.snapshots.prepare({ operation: { operationId: "running" }, revision: { id: "ev", payload: snapshot } });
  const released = await w.snapshots.releaseFinished({ finished: async (id) => id === "done" });
  assert.deepEqual(released, ["done"]);
  assert.equal(await exists(a.directory), false);
  assert.equal(await exists(b.directory), true);
});

// What the code made before refs: `git worktree add --detach <root>/<hash> <commit>` per snapshot, receipts holding `directory`.
async function legacy(w, key, { file = key } = {}) {
  await writeFile(join(w.repo, `${file}.txt`), key); await git(w.repo, ["add", "."]); await git(w.repo, [...COMMIT, `Work ${key}`]);
  const commitSha = await git(w.repo, ["rev-parse", "HEAD"]), treeSha = await git(w.repo, ["rev-parse", "HEAD^{tree}"]);
  const dir = join(w.snapshotRoot, `legacy-${key}`);
  await mkdir(w.snapshotRoot, { recursive: true });
  await git(w.repo, ["worktree", "add", "-q", "--detach", dir, commitSha]);
  const receipt = { commitSha, treeSha, dirty: false, snapshotReceiptId: `snapshot_${key}`, directory: dir };
  w.journal.put("snapshot", key, receipt);
  return { receipt, dir };
}

test("migration pins every older snapshot, removes its checkout, keeps the receipt valid, and runs once", async (t) => {
  const w = await world(t);
  const one = await legacy(w, "one"), two = await legacy(w, "two");
  // A finished review checkout of the first commit, and one still in use by running work.
  const checkoutDir = join(w.snapshotRoot, "legacy-checkout");
  await git(w.repo, ["worktree", "add", "-q", "--detach", checkoutDir, one.receipt.commitSha]);
  w.journal.put("code-checkout", "op-old", { commitSha: one.receipt.commitSha, treeSha: one.receipt.treeSha, dirty: false, directory: checkoutDir });
  const result = await w.snapshots.migrateLegacy({ finished: async () => true });
  assert.deepEqual(result.removed.sort(), ["legacy-checkout", "legacy-one", "legacy-two"]);
  assert.deepEqual(await readdir(w.snapshotRoot), [], "nothing left under the snapshot root");
  assert.equal((await w.worktrees()).length, 1, "worktree records are gone");
  for (const { receipt } of [one, two]) {
    const migrated = w.journal.get("snapshot", receipt.snapshotReceiptId.slice(9));
    assert.equal(migrated.directory, undefined);
    assert.equal(migrated.commitSha, receipt.commitSha);
    assert.equal(await git(w.repo, ["rev-parse", migrated.ref]), receipt.commitSha);
    await w.snapshots.validate(migrated);
  }
  const prepared = await w.snapshots.prepare({ operation: { operationId: "new-op" }, revision: { id: "ev", payload: w.journal.get("snapshot", "two") } });
  assert.equal(await git(prepared.directory, ["rev-parse", "HEAD"]), two.receipt.commitSha, "prepare works from a migrated receipt");
  assert.ok(w.journal.get("migration", "snapshot-pins"), "the marker is written");
  const refs = (await git(w.repo, ["for-each-ref", "--format=%(refname)", "refs/manta/snapshots/"])).split("\n");
  assert.equal(refs.length, 2, "the checkout's commit was already pinned by its snapshot: no extra ref");
  // Once: a new legacy-looking directory after the marker is not touched.
  const late = await legacy(w, "late");
  assert.deepEqual(await w.snapshots.migrateLegacy({ finished: async () => true }), { skipped: "done" });
  assert.equal(await exists(late.dir), true);
});

test("migration leaves what it cannot pin, logs it, and waits for a checkout still in use", async (t) => {
  const w = await world(t);
  const gone = join(w.root, "other-repo"); await mkdir(gone); await git(gone, ["init", "-q"]);
  await writeFile(join(gone, "f"), "f"); await git(gone, ["add", "."]); await git(gone, [...COMMIT, "S"]);
  const orphan = join(w.snapshotRoot, "legacy-orphan"); await mkdir(w.snapshotRoot, { recursive: true });
  await git(gone, ["worktree", "add", "-q", "--detach", orphan, "HEAD"]);
  await rm(gone, { recursive: true, force: true }); // its repository is gone: the worktree is the only copy
  const plain = join(w.snapshotRoot, "notes"); await mkdir(plain); await writeFile(join(plain, "keep.txt"), "mine");
  const busy = await legacy(w, "busy");
  w.journal.put("code-checkout", "op-running", { commitSha: busy.receipt.commitSha, treeSha: busy.receipt.treeSha, directory: busy.dir });
  const result = await w.snapshots.migrateLegacy({ finished: async () => false });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.inUse, ["legacy-busy"]);
  assert.deepEqual(result.left.map((l) => l.name).sort(), ["legacy-orphan", "notes"]);
  assert.equal(await exists(orphan), true);
  assert.equal(await exists(join(plain, "keep.txt")), true);
  assert.equal(await exists(busy.dir), true);
  assert.equal(w.journal.get("migration", "snapshot-pins"), null, "not done while a checkout is in use: the next boot retries");
  assert.match(w.warnings.join("\n"), /legacy-orphan.*left in place/);
  // The work ends: the next pass removes it (and writes the marker).
  const again = await w.snapshots.migrateLegacy({ finished: async () => true });
  assert.deepEqual(again.removed, ["legacy-busy"]);
  assert.equal(await exists(busy.dir), false);
  assert.ok(w.journal.get("migration", "snapshot-pins"));
});

test("retention prunes a pin 90 days after its work ended, once its request has nothing going; never earlier, never while going", async (t) => {
  const w = await world(t);
  const day = 24 * 60 * 60 * 1000;
  const make = async (key, requestId, endedAgoDays) => {
    await writeFile(join(w.repo, `${key}.txt`), key); await git(w.repo, ["add", "."]); await git(w.repo, [...COMMIT, key]);
    const s = await w.snapshots.capture({ directory: w.repo, key });
    w.journal.put("job", key, { tracking: { request: { requestId } } });
    w.journal.put("terminal", key, { at: w.clock() - endedAgoDays * day, complete: true });
    return s;
  };
  const old = await make("old", "r-done", 100), recent = await make("recent", "r-done", 30), going = await make("going", "r-going", 200);
  await make("fresh", "r-done", 0); // ended just now
  const pruned = await w.snapshots.prune({ settled: (id) => id !== "r-going" });
  assert.deepEqual(pruned, ["old"]);
  await assert.rejects(git(w.repo, ["rev-parse", "--verify", "--quiet", old.ref]));
  await assert.rejects(w.snapshots.validate(w.journal.get("snapshot", "old")), /pruned/);
  await w.snapshots.validate(recent);
  await w.snapshots.validate(going);
  assert.deepEqual(await w.snapshots.prune({ settled: () => true }), ["going"], "once its request has nothing going it follows");
});

// ---- migration only removes what it has proven it can lose nothing from ------------------------------------------------------------
test("migration leaves a legacy directory holding an untracked or ignored file, and keeps its receipt as it was", async (t) => {
  const w = await world(t);
  const untracked = await legacy(w, "untracked"), ignored = await legacy(w, "ignored");
  await writeFile(join(untracked.dir, "note.txt"), "my notes");
  await writeFile(join(w.repo, ".git", "info", "exclude"), "*.log\n"); // shared by every worktree of the repository
  await writeFile(join(ignored.dir, "build.log"), "output");
  const result = await w.snapshots.migrateLegacy({ finished: async () => true });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.left.map((l) => l.name).sort(), ["legacy-ignored", "legacy-untracked"]);
  assert.equal(await readFile(join(untracked.dir, "note.txt"), "utf8"), "my notes", "the file is still there");
  assert.equal(await readFile(join(ignored.dir, "build.log"), "utf8"), "output");
  assert.deepEqual(w.journal.get("snapshot", "untracked"), untracked.receipt, "its receipt still names the directory");
  assert.match(w.warnings.join("\n"), /legacy-untracked.*left in place/);
  assert.ok(result.left.every((l) => /uncommitted, untracked or ignored/.test(l.why)), JSON.stringify(result.left));
});

test("migration leaves a directory whose HEAD moved on from the recorded commit, and loses no commit", async (t) => {
  const w = await world(t);
  const one = await legacy(w, "one");
  await writeFile(join(one.dir, "later.txt"), "later"); await git(one.dir, ["add", "."]); await git(one.dir, [...COMMIT, "Later work"]);
  const advanced = await git(one.dir, ["rev-parse", "HEAD"]);
  const result = await w.snapshots.migrateLegacy({ finished: async () => true });
  assert.deepEqual(result.removed, []);
  assert.equal(await exists(one.dir), true);
  assert.equal(await git(one.dir, ["rev-parse", "HEAD"]), advanced);
});

test("migration only removes a linked worktree it has a receipt for, physically inside the snapshot root", async (t) => {
  const w = await world(t);
  await mkdir(w.snapshotRoot, { recursive: true });
  // No receipt: a worktree that merely sits where Manta's used to be.
  const stray = join(w.snapshotRoot, "stray");
  await git(w.repo, ["worktree", "add", "-q", "--detach", stray, "HEAD"]);
  // A symlink in the root to a worktree somewhere else, with a receipt.
  const elsewhere = join(w.root, "elsewhere");
  await git(w.repo, ["worktree", "add", "-q", "--detach", elsewhere, "HEAD"]);
  const link = join(w.snapshotRoot, "linked"); await symlink(elsewhere, link);
  w.journal.put("snapshot", "linked", { commitSha: await git(w.repo, ["rev-parse", "HEAD"]), treeSha: await git(w.repo, ["rev-parse", "HEAD^{tree}"]), dirty: false, snapshotReceiptId: "snapshot_linked", directory: link });
  // A full clone (its .git is a directory) with a receipt.
  const clone = join(w.snapshotRoot, "clone");
  await git(w.root, ["clone", "-q", w.repo, clone]);
  w.journal.put("snapshot", "clone", { commitSha: await git(clone, ["rev-parse", "HEAD"]), treeSha: await git(clone, ["rev-parse", "HEAD^{tree}"]), dirty: false, snapshotReceiptId: "snapshot_clone", directory: clone });
  const result = await w.snapshots.migrateLegacy({ finished: async () => true });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.left.map((l) => l.name).sort(), ["clone", "linked", "stray"]);
  for (const dir of [stray, elsewhere, clone]) assert.equal(await exists(join(dir, "index.html")), true, `${dir} is untouched`);
});

test("migration leaves a directory whose repository borrows its objects, since the pin would not keep them", async (t) => {
  const w = await world(t);
  const lender = w.repo, borrower = join(w.root, "borrower");
  await git(w.root, ["clone", "-q", "--shared", lender, borrower]);
  const dir = join(w.snapshotRoot, "legacy-shared"); await mkdir(w.snapshotRoot, { recursive: true });
  await git(borrower, ["worktree", "add", "-q", "--detach", dir, "HEAD"]);
  w.journal.put("snapshot", "shared", { commitSha: await git(dir, ["rev-parse", "HEAD"]), treeSha: await git(dir, ["rev-parse", "HEAD^{tree}"]), dirty: false, snapshotReceiptId: "snapshot_shared", directory: dir });
  const result = await w.snapshots.migrateLegacy({ finished: async () => true });
  assert.deepEqual(result.removed, []);
  assert.match(result.left[0].why, /borrow/);
  assert.equal(await exists(join(dir, "index.html")), true);
});

test("migration waits while ANY checkout receipt naming the directory is unfinished", async (t) => {
  const w = await world(t);
  const one = await legacy(w, "one");
  const sha = one.receipt.commitSha;
  w.journal.put("code-checkout", "live-op", { commitSha: sha, treeSha: one.receipt.treeSha, directory: one.dir });
  w.journal.put("code-checkout", "done-op", { commitSha: sha, treeSha: one.receipt.treeSha, directory: one.dir });
  const result = await w.snapshots.migrateLegacy({ finished: async (id) => id === "done-op" });
  assert.deepEqual(result.inUse, ["legacy-one"]);
  assert.equal(await exists(one.dir), true);
});

// ---- retention -------------------------------------------------------------------------------------------------------------------
const DAY = 24 * 60 * 60 * 1000;
async function ended(w, key, { requestId = "r1", daysAgo = 100, mapped = true } = {}) {
  await writeFile(join(w.repo, `${key}.txt`), key); await git(w.repo, ["add", "."]); await git(w.repo, [...COMMIT, key]);
  const s = await w.snapshots.capture({ directory: w.repo, key });
  if (mapped) w.journal.put("job", key, { tracking: { request: { requestId } } });
  w.journal.put("terminal", key, { at: w.clock() - daysAgo * DAY, complete: true });
  return s;
}

test("retention decides after its checks, so a request that became busy meanwhile keeps its pin", async (t) => {
  const w = await world(t);
  const s = await ended(w, "k");
  let settled = true;
  const pass = w.snapshots.prune({ settled: () => settled });
  settled = false; // a launch reserved an operation of the request just after the pass began
  assert.deepEqual(await pass, []);
  assert.equal(await git(w.repo, ["rev-parse", "--verify", s.ref]), s.commitSha, "the ref is still there");
  assert.equal(w.journal.get("snapshot", "k").pruned, undefined);
  assert.equal(w.journal.get("snapshot", "k").pruning, undefined, "and nothing is left marked");
  await w.snapshots.validate(w.journal.get("snapshot", "k"));
});

test("retention never prunes a pin whose request isn't known", async (t) => {
  const w = await world(t);
  const s = await ended(w, "k", { mapped: false });
  assert.deepEqual(await w.snapshots.prune({ settled: () => true }), []);
  await w.snapshots.validate(s);
  assert.match(w.warnings.join("\n"), /request isn't known/);
});

test("a pin being pruned refuses new use, and one whose request turned out busy is released again", async (t) => {
  const w = await world(t);
  const s = await ended(w, "k");
  w.journal.put("snapshot", "k", { ...s, pruning: true });
  await assert.rejects(w.snapshots.validate(w.journal.get("snapshot", "k")), /being pruned/);
  assert.deepEqual(await w.snapshots.prune({ settled: () => false }), []);
  assert.equal(w.journal.get("snapshot", "k").pruning, undefined);
  await w.snapshots.validate(w.journal.get("snapshot", "k"));
});

test("retention leaves a pin alone while its repository can't be opened, and prunes it for real once it can", async (t) => {
  const w = await world(t);
  const s = await ended(w, "k");
  const moved = `${w.repo}-moved`;
  await rename(w.repo, moved);
  assert.deepEqual(await w.snapshots.prune({ settled: () => true }), []);
  assert.equal(w.journal.get("snapshot", "k").pruned, undefined, "not marked pruned: nothing was removed");
  assert.equal(w.journal.get("snapshot", "k").pruning, undefined);
  assert.match(w.warnings.join("\n"), /couldn't prune/);
  assert.equal(await git(moved, ["rev-parse", "--verify", s.ref]), s.commitSha, "the ref is untouched in the moved repository");
  await rename(moved, w.repo);
  assert.deepEqual(await w.snapshots.prune({ settled: () => true }), ["k"]);
  await assert.rejects(git(w.repo, ["rev-parse", "--verify", "--quiet", s.ref]));
});
