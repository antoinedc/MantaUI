import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, lstat, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createSnapshots, git } from "./snapshots.mjs";
import { createDeliveryJournal } from "./delivery.mjs";
import { createRequestStore } from "./store.mjs";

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
    // every snapshot, so that `prune`'s own checks are what decide here; the store's narrower query has its own test below
    duePins: () => [...rows].filter(([key]) => key.startsWith("snapshot:")).map(([key, data]) => ({ id: key.slice(9), data })),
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

test("preparing and releasing a checkout never forgets another worktree whose disk is unmounted", async (t) => {
  const w = await world(t);
  const disk = join(w.root, "disk"), kept = join(disk, "kept-job");
  await mkdir(disk);
  await git(w.repo, ["worktree", "add", "-q", "-b", "job/kept", kept]);
  const snapshot = await w.snapshots.capture({ directory: w.repo, key: "C1" });
  const registered = await w.worktrees();
  await rename(disk, join(w.root, "unplugged"));
  const checkout = await w.snapshots.prepare({ operation: { operationId: "op1" }, revision: { id: "ev1", payload: snapshot } });
  assert.equal((await w.worktrees()).includes(registered[1]), true, "kept after preparing a checkout");
  await w.snapshots.releaseDirectory(checkout.directory);
  assert.deepEqual(await w.worktrees(), registered, "kept after releasing it; the checkout's own record is gone");
  await rename(join(w.root, "unplugged"), disk);
  assert.equal(await git(kept, ["branch", "--show-current"]), "job/kept", "the worktree works again once the disk is back");
});

test("a checkout deleted behind git's back is prepared again", async (t) => {
  const w = await world(t);
  const snapshot = await w.snapshots.capture({ directory: w.repo, key: "C1" });
  const request = { operation: { operationId: "op1" }, revision: { id: "ev1", payload: snapshot } };
  const first = await w.snapshots.prepare(request);
  await rm(first.directory, { recursive: true, force: true });
  const again = await w.snapshots.prepare(request);
  assert.equal(again.directory, first.directory);
  assert.equal(await readFile(join(again.directory, "index.html"), "utf8"), "original");
  assert.equal((await w.worktrees()).length, 2);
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

test("with a data volume the temporary checkouts are made on it, and are released there even once it is no longer named", async (t) => {
  const w = await world(t);
  const data = join(w.root, "data");
  const snapshot = await w.snapshots.capture({ directory: w.repo, key: "C1" });
  const onVolume = createSnapshots({ root: w.snapshotRoot, journal: w.journal, env: { MANTA_WORKTREE_ROOT: data } });
  const checkout = await onVolume.prepare({ operation: { operationId: "on-volume" }, revision: { id: "ev", payload: snapshot } });
  assert.equal(dirname(checkout.directory), join(data, ".manta-snapshot-checkouts"));
  assert.equal(await exists(join(w.snapshotRoot, "checkouts")), false);
  assert.deepEqual(await w.snapshots.releaseFinished({ finished: async () => true }), ["on-volume"]);
  assert.equal(await exists(checkout.directory), false);
  assert.deepEqual(await w.worktrees(), [await git(w.repo, ["rev-parse", "--show-toplevel"])]);
});

// ---- older snapshot directories: still usable exactly as before, and never touched by Manta ------------------------------------------
// What is on disk for one legacy directory, so "untouched" is a comparison and not an assertion about a few files.
async function fingerprint(w, dir) {
  return { head: await git(dir, ["rev-parse", "HEAD"]), status: await git(dir, ["status", "--porcelain", "--untracked-files=all", "--ignored"]), files: (await readdir(dir)).sort(), gitFile: await readFile(join(dir, ".git"), "utf8") };
}

test("a receipt that names a directory (no ref) still validates and prepares exactly as before", async (t) => {
  const w = await world(t);
  const one = await legacy(w, "one");
  const tree = await w.snapshots.validate(one.receipt);
  assert.deepEqual(tree, { commitSha: one.receipt.commitSha, treeSha: one.receipt.treeSha, dirty: false });
  const checkout = await w.snapshots.prepare({ operation: { operationId: "op-from-legacy" }, revision: { id: "ev", payload: one.receipt } });
  assert.equal(await git(checkout.directory, ["rev-parse", "HEAD"]), one.receipt.commitSha, "the temporary checkout is of the receipt's commit");
  assert.equal(checkout.directory.startsWith(join(w.snapshotRoot, "checkouts")), true);
  assert.equal(await exists(one.dir), true, "preparing from it leaves the directory in place");
  await writeFile(join(one.dir, "later.txt"), "edited after it was recorded");
  await assert.rejects(w.snapshots.validate(one.receipt), /clean|changed/i, "a legacy directory that changed is still refused");
});

test("a legacy snapshot directory is never removed or modified by retention or the housekeeping sweep", async (t) => {
  const w = await world(t);
  const day = 24 * 60 * 60 * 1000;
  const clean = await legacy(w, "clean"), notes = await legacy(w, "notes"), shared = await legacy(w, "shared");
  await writeFile(join(notes.dir, "mine.txt"), "my notes");
  // A checkout receipt naming a legacy directory whose work is over, and an unreceipted worktree sitting in the same root.
  w.journal.put("code-checkout", "op-old", { commitSha: clean.receipt.commitSha, treeSha: clean.receipt.treeSha, dirty: false, directory: clean.dir });
  const stray = join(w.snapshotRoot, "stray");
  await git(w.repo, ["worktree", "add", "-q", "--detach", stray, "HEAD"]);
  // Every legacy receipt ended long ago on a request with nothing going: the most prunable a receipt can be.
  for (const key of ["clean", "notes", "shared"]) { w.journal.put("job", key, { tracking: { request: { requestId: "r-done" } } }); w.journal.put("terminal", key, { at: w.clock() - 400 * day, complete: true }); }
  const dirs = [clean.dir, notes.dir, shared.dir, stray];
  const before = await Promise.all(dirs.map((d) => fingerprint(w, d)));
  const receipts = ["clean", "notes", "shared"].map((k) => structuredClone(w.journal.get("snapshot", k)));
  const worktreesBefore = await w.worktrees();
  const rowsBefore = [...w.rows.keys()].sort();

  assert.deepEqual(await w.snapshots.releaseFinished({ finished: async () => true }), [], "the sweep releases only what is under checkouts/");
  assert.deepEqual(await w.snapshots.prune({ settled: () => true }), [], "retention acts only on pins");

  assert.deepEqual(await Promise.all(dirs.map((d) => fingerprint(w, d))), before, "every directory is as it was");
  assert.equal(await readFile(join(notes.dir, "mine.txt"), "utf8"), "my notes");
  assert.deepEqual(["clean", "notes", "shared"].map((k) => w.journal.get("snapshot", k)), receipts, "the receipts still name their directories");
  assert.deepEqual(await w.worktrees(), worktreesBefore, "git still lists every worktree");
  assert.deepEqual([...w.rows.keys()].sort(), rowsBefore, "no row was added or removed: no marker, no migrated receipt");
  assert.equal(await git(w.repo, ["for-each-ref", "refs/manta/snapshots/"]), "", "no pin was made for them");
  assert.equal(w.warnings.length, 0, w.warnings.join("\n"));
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

test("retention asks the store only for the due pins, and they are the same ones reading every record would pick", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-due-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "state.sqlite");
  const store = createRequestStore({ path });
  t.after(() => store.close());
  const journal = createDeliveryJournal(store, path);
  const now = 1_000 * DAY;
  const cutoff = now - 90 * DAY;
  const snapshotVariants = {
    pin: { ref: "refs/manta/snapshots/a" },
    pruningMark: { ref: "refs/manta/snapshots/b", pruning: true },
    notPrunedYet: { ref: "refs/manta/snapshots/c", pruned: false },
    pruned: { ref: "refs/manta/snapshots/d", pruned: true },
    directoryReceipt: { directory: "/somewhere" },
    emptyRef: { ref: "" },
  };
  const endVariants = { longAgo: { at: 1 }, atCutoff: { at: cutoff }, justAfter: { at: cutoff + 1 }, justNow: { at: now }, noTime: { at: null }, textTime: { at: "1" }, noRecord: null };
  for (const [s, snapshot] of Object.entries(snapshotVariants)) {
    for (const [e, end] of Object.entries(endVariants)) {
      const id = `${s}.${e}`;
      journal.put("snapshot", id, { ...snapshot, repository: join(root, "gone"), commitSha: "0" });
      journal.put("job", id, { tracking: { request: { requestId: "r1" } } });
      if (end) journal.put("terminal", id, end);
    }
  }
  const byReadingAll = journal.entries("snapshot").filter(({ id, data }) => {
    if (!data.ref || data.pruned) return false;
    const endedAt = journal.get("terminal", id)?.at;
    return Number.isFinite(endedAt) && now - endedAt >= 90 * DAY;
  });
  assert.deepEqual(byReadingAll.map((r) => r.id), ["pin", "pruningMark", "notPrunedYet"].flatMap((s) => [`${s}.longAgo`, `${s}.atCutoff`]));
  assert.deepEqual(journal.duePins(cutoff), byReadingAll);

  const warnings = [];
  const snapshots = createSnapshots({ root: join(root, "snapshots"), journal: { ...journal, entries: () => assert.fail("retention read every record") }, now: () => now, warn: (w) => warnings.push(w) });
  assert.deepEqual(await snapshots.prune({ settled: () => true }), [], "their repository can't be opened, so nothing goes");
  assert.deepEqual(warnings.map((w) => /snapshot (\S+):/.exec(w)[1]), byReadingAll.map((r) => r.id), "it went through exactly the due ones");
});
