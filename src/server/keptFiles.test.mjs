// How long the files kept in `<uploads>/<project>/kept/` stay (#716): 30 days after they were last attached or
// opened, and no longer than their conversation. Files are attached through the real send step; the dates are
// injected with utimes and a mocked clock.

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { uploadRoot } from "../shared/paths.mjs";
import { splitPromptAttachments } from "./promptAttachments.mjs";
import { createFixtureDb, withFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { forgetKeptFiles, startUploadCleanupPoller, sweepKeptFiles } from "./uploads.mjs";

const DAY = 24 * 3600_000;
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), Buffer.alloc(20 * 1024)]);
const NOW = Date.now();
const daysAgo = (n) => new Date(NOW - n * DAY);

const root = uploadRoot();
const fresh = () => rm(root, { recursive: true, force: true });

/** An upload as the route stores it. */
async function upload(name = "a.zip", batch = "1700000000000", project = "p") {
  const path = join(root, project, batch, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, ZIP);
  return path;
}

/** Attach `path` in a conversation on `when`; the kept copy's path. */
async function attach(path, sessionId, when = new Date(NOW)) {
  mock.timers.enable({ apis: ["Date"], now: when.getTime() });
  try {
    const { saved } = await splitPromptAttachments([{ remotePath: path, mime: "application/zip" }], { sessionId });
    // The folder's own date comes from the disk's clock, which the mock doesn't move.
    await utimes(dirname(saved[0].path), when, when);
    return saved[0].path;
  } finally {
    mock.timers.reset();
  }
}

/**
 * Run `fn` with OpenCode's history holding these chats; a deleted chat is one that isn't listed. `text` is a message in it.
 * @param {{ id: string, forkOf?: string, text?: string }[]} chats
 */
async function withChats(chats, fn) {
  const fixture = await createFixtureDb({
    sessions: chats,
    messages: chats.filter((c) => c.text).map((c) => ({ id: `msg_${c.id}`, sessionId: c.id, data: { role: "user", text: c.text } })),
  });
  try {
    return await withFixtureDb(fixture, fn);
  } finally {
    fixture.close();
  }
}

/** A read on a disk that records one only when the last-opened date is older than the last-modified one (a Mac). */
async function open(path, when) {
  const s = await stat(path);
  if (s.atimeMs < s.mtimeMs) await utimes(path, when, s.mtime);
}

test("attached 30+ days ago and never opened: the file and its empty folders go", async () => {
  await fresh();
  const kept = await attach(await upload(), "ses_a", daysAgo(31));
  const young = await attach(await upload("b.zip", "1700000000001", "q"), "ses_a", daysAgo(29));
  const removed = await sweepKeptFiles({ now: NOW });
  assert.equal(existsSync(kept), false);
  assert.equal(existsSync(join(root, "p", "kept")), false, "the empty folders are gone");
  assert.equal(existsSync(young), true);
  assert.deepEqual(removed, { files: 1, bytes: ZIP.length });
});

test("a file a Mac would record only once stays while it is opened: each sweep lets the next opening count", async () => {
  await fresh();
  const kept = await attach(await upload(), "ses_a", daysAgo(40));
  await open(kept, daysAgo(35));
  await sweepKeptFiles({ now: daysAgo(34).getTime() });
  await open(kept, daysAgo(5));
  await sweepKeptFiles({ now: NOW });
  assert.equal(existsSync(kept), true);
});

test("attached 40 days ago and attached again today from where it is kept: it stays, in both chats", async () => {
  await fresh();
  const kept = await attach(await upload(), "ses_a", daysAgo(40));
  const same = await attach(kept, "ses_a");
  assert.equal(same, kept);
  const other = await attach(kept, "ses_b");
  assert.equal(other, join(root, "p", "kept", "ses_b", dirname(kept).split("/").at(-1), "a.zip"), "the folder's name doesn't grow");
  await sweepKeptFiles({ now: NOW });
  assert.equal(existsSync(kept), true);
  assert.equal(existsSync(other), true);
});

test("a file unpacked beside an attachment keeps its folder while used; then all of it goes", async () => {
  await fresh();
  const kept = await attach(await upload(), "ses_a", daysAgo(60));
  const unpacked = join(dirname(kept), "out", "inner.txt");
  await mkdir(dirname(unpacked));
  await writeFile(unpacked, "x");
  await utimes(unpacked, daysAgo(1), daysAgo(50));
  await utimes(dirname(kept), daysAgo(60), daysAgo(60));
  await sweepKeptFiles({ now: NOW });
  assert.equal(existsSync(kept), true);
  await sweepKeptFiles({ now: NOW + 30 * DAY });
  assert.equal(existsSync(dirname(kept)), false);
});

test("links are not followed: what one points at is untouched", async () => {
  await fresh();
  const outside = await mkdtemp(join(tmpdir(), "manta-outside-"));
  await writeFile(join(outside, "mine"), "x");
  await utimes(join(outside, "mine"), daysAgo(100), daysAgo(100));
  const kept = await attach(await upload(), "ses_a", daysAgo(40));
  await symlink(outside, join(dirname(kept), "link"));
  await symlink(join(outside, "mine"), join(dirname(kept), "file-link"));
  await utimes(dirname(kept), daysAgo(40), daysAgo(40));
  await sweepKeptFiles({ now: NOW + 31 * DAY });
  assert.equal(existsSync(dirname(kept)), false);
  const s = await stat(join(outside, "mine"));
  // (a disk keeps fractions of a millisecond)
  assert.deepEqual([s.atimeMs, s.mtimeMs].map(Math.round), [daysAgo(100).getTime(), daysAgo(100).getTime()]);
  await rm(outside, { recursive: true });
});

test("a folder kept before conversations had their own follows the age rule", async () => {
  await fresh();
  const old = join(root, "p", "kept", "1700000000000-42", "a.zip");
  await mkdir(dirname(old), { recursive: true });
  await writeFile(old, "x");
  await utimes(old, daysAgo(40), daysAgo(40));
  await utimes(dirname(old), daysAgo(40), daysAgo(40));
  await sweepKeptFiles({ now: NOW });
  assert.equal(existsSync(old), false);
});

test("a date that can't be read: that file stays and the others are still handled", async () => {
  await fresh();
  const bad = await attach(await upload("bad.zip"), "ses_a", daysAgo(40));
  const good = await attach(await upload("good.zip", "1700000000001"), "ses_a", daysAgo(40));
  const warn = mock.method(console, "warn", () => {});
  await sweepKeptFiles({ now: NOW, lstatImpl: (p) => (p === bad ? Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })) : lstat(p)) });
  warn.mock.restore();
  assert.equal(existsSync(bad), true);
  assert.equal(existsSync(good), false);
  assert.equal(warn.mock.callCount(), 1);
});

test("with the upload cleanup on Never nothing is removed for age, and one log line says what a sweep removed", async () => {
  await fresh();
  const kept = await attach(await upload(), "ses_a", daysAgo(40));
  await sweepKeptFiles({ now: NOW, expire: false });
  assert.equal(existsSync(kept), true);

  const log = mock.method(console, "log", () => {});
  let asked;
  const read = new Promise((resolve) => (asked = resolve));
  let hours = 0;
  const run = async () => {
    const poller = startUploadCleanupPoller({ configGet: async () => (asked(), { uploadCleanupHours: hours }), intervalMs: DAY });
    await read;
    poller.stop();
  };
  await run();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(existsSync(kept), true, "Never (keep)");
  hours = 24;
  asked = () => {};
  const poller = startUploadCleanupPoller({ configGet: async () => ({ uploadCleanupHours: hours }), intervalMs: DAY });
  for (let i = 0; i < 200 && log.mock.callCount() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  poller.stop();
  log.mock.restore();
  assert.equal(existsSync(kept), false);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [`[uploads] removed 1 kept file(s) unused for 30 days (${ZIP.length} bytes)`]);
});

test("deleting a conversation removes its files and, when no other chat keeps them, the original uploads", async () => {
  await fresh();
  const original = await upload();
  const inA = await attach(original, "ses_a");
  const inB = await attach(original, "ses_b");

  await withChats([], () => forgetKeptFiles("ses_a"));
  assert.equal(existsSync(inA), false);
  assert.equal(existsSync(inB), true);
  assert.equal(existsSync(original), true);

  await withChats([], () => forgetKeptFiles("ses_b"));
  assert.equal(existsSync(inB), false);
  assert.equal(existsSync(original), false);
  assert.equal(existsSync(dirname(original)), false);
  assert.deepEqual(await readdir(root).catch(() => []), []);
});

test("an id that isn't a conversation's keeps nothing under it and deletes nothing", async () => {
  await fresh();
  const kept = await attach(await upload(), "ses_a");
  for (const id of ["..", "", "ses_a/../ses_a", "../kept", undefined]) {
    await forgetKeptFiles(id);
    assert.equal(existsSync(kept), true, String(id));
  }
  const loose = await attach(await upload("b.zip"), "../..");
  assert.equal(dirname(dirname(loose)), join(root, "p", "kept"));
});

test("an empty folder a send is just filling stays; left empty for 30 days it goes", async () => {
  await fresh();
  const folder = join(root, "p", "kept", "ses_a", "1700000000000-7");
  await mkdir(folder, { recursive: true });
  await sweepKeptFiles({ now: NOW });
  assert.equal(existsSync(folder), true);
  await sweepKeptFiles({ now: NOW + 31 * DAY });
  assert.equal(existsSync(folder), false);
});

test("the uploads folder may itself be a link (moved to another disk): kept files still go", async () => {
  await fresh();
  const real = await mkdtemp(join(tmpdir(), "manta-disk-"));
  await symlink(real, root);
  const old = await attach(await upload(), "ses_a", daysAgo(31));
  const original = await upload("b.zip", "1700000000001");
  const deleted = await attach(original, "ses_b");
  await sweepKeptFiles({ now: NOW });
  assert.equal(existsSync(old), false);
  await withChats([], () => forgetKeptFiles("ses_b"));
  assert.equal(existsSync(deleted), false);
  assert.equal(existsSync(original), false);
  await rm(root);
  await rm(real, { recursive: true });
});

// Deleting a conversation another was forked from: the fork names the same files.

/** A file attached in `ses_a`: its upload and kept copy. */
async function attachedInA() {
  await fresh();
  const original = await upload();
  return { original, kept: await attach(original, "ses_a") };
}

for (const [name, chats] of [
  ["a fork of it", [{ id: "ses_fork", forkOf: "ses_a" }]],
  ["a fork of its fork", [{ id: "ses_fork", forkOf: "ses_a" }, { id: "ses_fork2", forkOf: "ses_fork" }]],
]) {
  test(`deleting a conversation while ${name} exists keeps its files, until they are 30 days unused`, async () => {
    const { original, kept } = await attachedInA();
    await withChats(chats, () => forgetKeptFiles("ses_a"));
    assert.equal(existsSync(kept), true);
    assert.equal(existsSync(original), true);
    await sweepKeptFiles({ now: NOW + 31 * DAY });
    assert.equal(existsSync(kept), false);
  });
}

test("the fork between was deleted: a fork of a deleted conversation keeps the files its messages name", async () => {
  const { kept } = await attachedInA();
  await withChats([{ id: "ses_fork2", forkOf: "ses_gone", text: `look at ${kept}` }], () => forgetKeptFiles("ses_a"));
  assert.equal(existsSync(kept), true);
});

test("a fork of a deleted conversation that doesn't name the files, and a fork of another chat, don't hold them", async () => {
  const { original, kept } = await attachedInA();
  const chats = [
    { id: "ses_orphan", forkOf: "ses_gone", text: "no file here" },
    { id: "ses_other" },
    { id: "ses_fork", forkOf: "ses_other" },
  ];
  await withChats(chats, () => forgetKeptFiles("ses_a"));
  assert.equal(existsSync(kept), false);
  assert.equal(existsSync(original), false);
});

test("deleting a fork leaves the files of the conversation it came from", async () => {
  const { original, kept } = await attachedInA();
  await withChats([{ id: "ses_a" }], () => forgetKeptFiles("ses_fork"));
  assert.equal(existsSync(kept), true);
  assert.equal(existsSync(original), true);
});

test("a fork that attached its own file and is deleted frees that file only", async () => {
  const { kept } = await attachedInA();
  const own = await attach(await upload("b.zip", "1700000000001"), "ses_fork");
  await withChats([{ id: "ses_a" }], () => forgetKeptFiles("ses_fork"));
  assert.equal(existsSync(own), false);
  assert.equal(existsSync(kept), true);
});

test("when it can't be told whether a fork exists, the files stay and the failure is reported", async () => {
  const { original, kept } = await attachedInA();
  await withChats([], async () => {
    const db = new DatabaseSync(process.env.MANTA_OPENCODE_DB);
    db.exec("ALTER TABLE session_v2 DROP COLUMN fork_session_id");
    db.close();
    await assert.rejects(forgetKeptFiles("ses_a"), /fork_session_id/);
  });
  assert.equal(existsSync(kept), true);
  assert.equal(existsSync(original), true);
});

// index.mjs can't be imported by a test, so this reads its event pump (as the other index.mjs wiring tests do).
test("the server's event pump forgets a deleted conversation's files", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const pump = index.slice(index.indexOf("function pumpRest("), index.indexOf("\n}\n", index.indexOf("function pumpRest(")));
  assert.match(pump, /^\s*if \(evt\.type === "session\.deleted"\) forgetKeptFiles\(evt\.properties\?\.sessionID\)\.catch\(/m);
});
