import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSnapshots, git } from "./snapshots.mjs";

test("collector pins actual clean committed output; reviewer checkout cannot approve a mutated tree", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-trees-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo"); await mkdir(repo);
  await git(repo, ["init", "-q"]);
  await writeFile(join(repo, "index.html"), "original");
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Seed"]);
  const rows = new Map();
  const journal = { get: (k, id) => rows.get(`${k}:${id}`), put: (k, id, d) => (rows.set(`${k}:${id}`, d), d), rows: (k) => [...rows].filter(([key]) => key.startsWith(`${k}:`)).map(([, d]) => d) };
  const snapshots = createSnapshots({ root: join(root, "snapshots"), journal });
  await writeFile(join(repo, "untracked.txt"), "not reviewed");
  await assert.rejects(snapshots.capture({ directory: repo, key: "dirty" }), /clean|untracked/i);
  await rm(join(repo, "untracked.txt"));
  const snapshot = await snapshots.capture({ directory: repo, key: "C1" });
  const checkout = await snapshots.prepare({ operation: { operationId: "review1" }, revision: { id: "ev1", payload: snapshot } });
  assert.equal(checkout.treeSha, snapshot.treeSha);
  // Isolated crash window: deterministic worktree exists but its receipt save
  // was lost. Reopening must adopt the same clean Git object, not create again.
  rows.delete("snapshot:C1");
  let restored;
  await assert.doesNotReject(async () => { restored = await createSnapshots({ root: join(root, "snapshots"), journal }).capture({ directory: repo, key: "C1" }); });
  assert.deepEqual(restored, snapshot);
  await snapshots.checkReview("review1");
  await writeFile(join(checkout.directory, "index.html"), "changed while reviewing");
  await assert.rejects(snapshots.checkReview("review1"), /clean|changed/i);
});
