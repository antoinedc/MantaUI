// signIn.test.mjs — Manta's own GitHub sign-in store and the one-time move out of shared secrets
// (docs/superpowers/specs/2026-12-19-github-signin-out-of-shared-secrets.md, FR-001 / FR-004, US-1 / US-2 / US-4).
// Every case uses its own temp file: the suite runs on a live box and never touches the real store.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, stat, rm, mkdir, chmod, readdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverOnlyRoot, statePath, stateHome } from "../../shared/paths.mjs";
import { readGithubSignIn, saveGithubSignIn, deleteGithubSignIn, sharedMoveDone, moveSharedSignIn, STORE_PATH } from "./signIn.mjs";

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "signin-test-"));
  return { path: join(dir, "forge-signin.json"), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const quiet = () => {
  const lines = [];
  return { lines, info: (m) => lines.push(["info", m]), warn: (m) => lines.push(["warn", m]) };
};

const shared = (value, over = {}) => ({ id: "s1", key: "GITHUB_TOKEN", value, scope: "shared", sessionID: null, project: null, ...over });

// The next start after a failed move: it completes and deletes the shared entry.
async function assertRetryMoves(path) {
  const removed = [];
  const retry = await moveSharedSignIn({ path, loadSecrets: () => [shared("gho_old")], removeSecret: async (id) => (removed.push(id), { ok: true }), log: quiet() });
  assert.deepEqual(retry, { status: "moved" });
  assert.deepEqual(removed, ["s1"]);
}

test("a saved sign-in reads back, in an owner-only file; none yet reads null", async () => {
  const s = await scratch();
  try {
    assert.equal(await readGithubSignIn({ path: s.path }), null);
    await saveGithubSignIn("gho_new", { path: s.path });
    assert.equal(await readGithubSignIn({ path: s.path }), "gho_new");
    assert.equal((await stat(s.path)).mode & 0o777, 0o600);
    await saveGithubSignIn("gho_newer", { path: s.path });
    assert.equal(await readGithubSignIn({ path: s.path }), "gho_newer", "a new sign-in replaces the old one");
  } finally {
    await s.cleanup();
  }
});

test("deleting the sign-in removes the token and keeps the move marker", async () => {
  const s = await scratch();
  try {
    assert.equal(await deleteGithubSignIn({ path: s.path }), false, "nothing to delete");
    await saveGithubSignIn("gho_new", { path: s.path });
    await moveSharedSignIn({ path: s.path, loadSecrets: () => [], log: quiet() });
    assert.equal(await deleteGithubSignIn({ path: s.path }), true);
    assert.equal(await readGithubSignIn({ path: s.path }), null);
    assert.equal(await sharedMoveDone({ path: s.path }), true, "a Disconnect never makes the move run again");
    assert.ok(!(await readFile(s.path, "utf-8")).includes("gho_new"));
  } finally {
    await s.cleanup();
  }
});

test("an unreadable store throws instead of reading as 'no sign-in', and never quotes the file", async () => {
  const s = await scratch();
  try {
    await writeFile(s.path, '{"github":{"token":"gho_secretvalue" oops');
    await assert.rejects(readGithubSignIn({ path: s.path }), (e) => !/gho_secretvalue/.test(e.message) && /valid JSON/.test(e.message));
  } finally {
    await s.cleanup();
  }
});

test("US-2: a shared gho_ GITHUB_TOKEN moves into the store, the shared entry is deleted, the move is recorded", async () => {
  const s = await scratch();
  const log = quiet();
  const removed = [];
  try {
    const r = await moveSharedSignIn({
      path: s.path,
      loadSecrets: () => [shared("gho_old"), { id: "s2", key: "OTHER", value: "v", scope: "shared" }],
      removeSecret: async (id) => (removed.push(id), { ok: true, deleted: true }),
      log,
    });
    assert.deepEqual(r, { status: "moved" });
    assert.equal(await readGithubSignIn({ path: s.path }), "gho_old");
    assert.deepEqual(removed, ["s1"], "only the GITHUB_TOKEN entry is deleted");
    assert.equal(await sharedMoveDone({ path: s.path }), true);
    assert.equal(log.lines.length, 1);
    assert.ok(!JSON.stringify(log.lines).includes("gho_old"), "the log never holds the value");
    // restarting changes nothing: it doesn't even read the secrets
    const again = await moveSharedSignIn({ path: s.path, loadSecrets: () => assert.fail("must not read secrets again"), removeSecret: () => assert.fail("must not delete again"), log });
    assert.deepEqual(again, { status: "already-done" });
  } finally {
    await s.cleanup();
  }
});

test("US-3: a shared GITHUB_TOKEN that isn't gho_ is left alone (and the move is recorded)", async () => {
  for (const value of ["ghp_hand_made", "github_pat_abc"]) {
    const s = await scratch();
    try {
      const r = await moveSharedSignIn({ path: s.path, loadSecrets: () => [shared(value)], removeSecret: () => assert.fail("must not delete"), log: quiet() });
      assert.deepEqual(r, { status: "left-alone" });
      assert.equal(await readGithubSignIn({ path: s.path }), null);
      assert.equal(await sharedMoveDone({ path: s.path }), true);
    } finally {
      await s.cleanup();
    }
  }
});

test("only a SHARED GITHUB_TOKEN counts: a project- or session-scoped one is not moved", async () => {
  const s = await scratch();
  try {
    const r = await moveSharedSignIn({
      path: s.path,
      loadSecrets: () => [shared("gho_x", { scope: "project", project: "p" }), shared("gho_y", { id: "s3", scope: "session", sessionID: "ses_1" })],
      removeSecret: () => assert.fail("must not delete"),
      log: quiet(),
    });
    assert.deepEqual(r, { status: "left-alone" });
    assert.equal(await readGithubSignIn({ path: s.path }), null);
  } finally {
    await s.cleanup();
  }
});

test("US-4: a failed write keeps the shared entry, warns once naming the step (never the value), and the next start retries", async () => {
  const s = await scratch();
  const log = quiet();
  try {
    const r = await moveSharedSignIn({ path: s.path, loadSecrets: () => [shared("gho_old")], save: async () => { throw new Error("ENOSPC: no space left on device"); }, removeSecret: () => assert.fail("the shared entry must not be deleted before the store holds the token"), log });
    assert.deepEqual(r, { status: "failed", step: "writing the sign-in to Manta's own store" });
    assert.equal(log.lines.length, 1);
    assert.equal(log.lines[0][0], "warn");
    assert.match(log.lines[0][1], /writing the sign-in to Manta's own store/);
    assert.ok(!log.lines[0][1].includes("gho_old"));
    // the next start, with a writable store, completes
    await assertRetryMoves(s.path);
  } finally {
    await s.cleanup();
  }
});

test("US-4: a failed delete keeps the sign-in stored, leaves the move undone, and the retry only deletes", async () => {
  const s = await scratch();
  const log = quiet();
  try {
    const r = await moveSharedSignIn({ path: s.path, loadSecrets: () => [shared("gho_old")], removeSecret: async () => { throw new Error("EACCES"); }, log });
    assert.deepEqual(r, { status: "failed", step: "deleting the shared GITHUB_TOKEN" });
    assert.equal(await readGithubSignIn({ path: s.path }), "gho_old", "the store holds it before the shared entry goes");
    assert.equal(await sharedMoveDone({ path: s.path }), false);
    await assertRetryMoves(s.path);
    assert.equal(await sharedMoveDone({ path: s.path }), true);
  } finally {
    await s.cleanup();
  }
});

test("a sign-in already in the store wins over the shared one it is replacing", async () => {
  const s = await scratch();
  try {
    await saveGithubSignIn("gho_current", { path: s.path });
    const r = await moveSharedSignIn({ path: s.path, loadSecrets: () => [shared("gho_stale")], removeSecret: async () => ({ ok: true }), log: quiet() });
    assert.deepEqual(r, { status: "moved" });
    assert.equal(await readGithubSignIn({ path: s.path }), "gho_current");
  } finally {
    await s.cleanup();
  }
});

test("an unreadable secrets store fails the move (retry next start) instead of counting as 'nothing to move'", async () => {
  const s = await scratch();
  try {
    const r = await moveSharedSignIn({ path: s.path, loadSecrets: () => { throw new Error("unreadable"); }, log: quiet() });
    assert.deepEqual(r, { status: "failed", step: "reading the shared secrets" });
    assert.equal(await sharedMoveDone({ path: s.path }), false);
  } finally {
    await s.cleanup();
  }
});

// Tracker #132 (isolation spec FR-002a, tech check Q-S1): layer 1 of the agent-command isolation grants the whole state folder, so the
// sign-in lives in the server-only folder next to it, which layer 1 never grants.
test("the sign-in store sits in the server-only folder, inside the sandboxed state home and outside the state folder", () => {
  assert.equal(STORE_PATH, join(serverOnlyRoot(), "forge-signin.json"));
  assert.ok(STORE_PATH.startsWith(`${stateHome()}/`), "the test sandbox covers it");
  assert.ok(!STORE_PATH.startsWith(`${statePath()}/`), "not inside ~/.manta");
});

test("the folder that holds the sign-in is created owner-only (0700), and an existing looser one is tightened", async () => {
  const s = await scratch();
  try {
    const dir = join(s.path, "..", "server-only");
    await saveGithubSignIn("gho_new", { path: join(dir, "forge-signin.json") });
    assert.equal((await stat(dir)).mode & 0o777, 0o700, "a new folder");
    await chmod(dir, 0o755);
    await saveGithubSignIn("gho_newer", { path: join(dir, "forge-signin.json") });
    assert.equal((await stat(dir)).mode & 0o777, 0o700, "an existing folder with looser rights");
    assert.equal(await readGithubSignIn({ path: join(dir, "forge-signin.json") }), "gho_newer");
    await rm(dir, { recursive: true, force: true });
  } finally {
    await s.cleanup();
  }
});

// The boot sweep of leftover temp files (#192) covers the state folder only, so the sign-in's own leftovers are removed here: the start
// routine runs on every boot.
test("a server start removes an old leftover temp file of an interrupted sign-in write, and keeps a fresh one", async () => {
  const s = await scratch();
  try {
    await saveGithubSignIn("gho_kept", { path: s.path });
    const stale = `${s.path}.tmp-1-1-0`;
    await writeFile(stale, "leftover");
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(stale, old, old);
    await writeFile(`${s.path}.tmp-1-2-0`, "a write in flight");
    await moveSharedSignIn({ path: s.path, loadSecrets: () => [], log: {} });
    const names = await readdir(join(s.path, ".."));
    assert.ok(!names.includes("forge-signin.json.tmp-1-1-0"), "the old leftover is gone");
    assert.ok(names.includes("forge-signin.json.tmp-1-2-0"), "a fresh one is kept");
    assert.equal(await readGithubSignIn({ path: s.path }), "gho_kept");
  } finally {
    await s.cleanup();
  }
});

// Tracker #324 (isolation spec FR-002a / FR-008): boxes that ran main before #132 still have the sign-in file in the state folder. No file of
// it may be left there, and a sign-in or a completed shared-secrets move recorded in it is carried over first.
async function boxWithOldFile(doc) {
  const s = await scratch();
  const oldDir = join(s.path, "..", "state");
  await mkdir(oldDir);
  const legacyPath = join(oldDir, "forge-signin.json");
  await writeFile(legacyPath, JSON.stringify(doc), { mode: 0o600 });
  return { ...s, legacyPath, oldDir };
}

// A shared gho_ secret that a box whose move already ran must leave alone.
const startOn = (s, over = {}) => moveSharedSignIn({ path: s.path, legacyPath: s.legacyPath, loadSecrets: () => [shared("gho_later")], removeSecret: async () => assert.fail("the shared-secrets move ran twice"), log: quiet(), ...over });

test("a server start removes a tokenless old sign-in file and keeps its record that the shared move ran", async () => {
  const s = await boxWithOldFile({ v: 1, sharedMoveDone: true });
  try {
    assert.deepEqual(await startOn(s), { status: "already-done" });
    assert.deepEqual(await readdir(s.oldDir), []);
    assert.equal(await readGithubSignIn({ path: s.path }), null);
    assert.equal(await sharedMoveDone({ path: s.path }), true);
  } finally {
    await s.cleanup();
  }
});

test("a sign-in in the old file moves to the new place, and no copy of it (temp files included) stays behind", async () => {
  const s = await boxWithOldFile({ v: 1, github: { token: "gho_window", savedAt: 1 }, sharedMoveDone: true });
  try {
    await writeFile(`${s.legacyPath}.tmp-1-2-0`, "gho_window"); // fresh: the state folder's boot sweep would keep it
    await startOn(s);
    assert.equal(await readGithubSignIn({ path: s.path }), "gho_window");
    assert.equal((await stat(s.path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(s.oldDir), []);
  } finally {
    await s.cleanup();
  }
});

test("a sign-in already in the new place wins over the old file's", async () => {
  const s = await boxWithOldFile({ v: 1, github: { token: "gho_older", savedAt: 1 }, sharedMoveDone: true });
  try {
    await saveGithubSignIn("gho_current", { path: s.path });
    await startOn(s);
    assert.equal(await readGithubSignIn({ path: s.path }), "gho_current");
    assert.deepEqual(await readdir(s.oldDir), []);
  } finally {
    await s.cleanup();
  }
});

test("when the new place can't be written, the old file stays, one line says why without the token, and the next start retries", async () => {
  const s = await boxWithOldFile({ v: 1, github: { token: "gho_window", savedAt: 1 }, sharedMoveDone: true });
  const log = quiet();
  try {
    const blocker = join(s.path, "..", "blocker");
    await writeFile(blocker, "a file where the folder should be");
    const r = await startOn(s, { path: join(blocker, "forge-signin.json"), log });
    assert.equal(r.status, "failed");
    assert.match(r.step, /old sign-in file/);
    assert.equal(log.lines.length, 1);
    assert.ok(!log.lines[0][1].includes("gho_window"));
    assert.equal(await readGithubSignIn({ path: s.legacyPath }), "gho_window");
    await startOn(s);
    assert.equal(await readGithubSignIn({ path: s.path }), "gho_window");
    assert.deepEqual(await readdir(s.oldDir), []);
  } finally {
    await s.cleanup();
  }
});

test("by default the old file is the one in the state folder", async () => {
  const s = await scratch();
  const legacyPath = statePath("forge-signin.json");
  try {
    await mkdir(statePath(), { recursive: true });
    await writeFile(legacyPath, JSON.stringify({ v: 1, sharedMoveDone: true }));
    await moveSharedSignIn({ path: s.path, loadSecrets: () => [], log: quiet() });
    await assert.rejects(stat(legacyPath), { code: "ENOENT" });
  } finally {
    await rm(legacyPath, { force: true });
    await s.cleanup();
  }
});
