import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, utimes, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOutbox, createOutboxScanner, pushArtifact, expireArtifacts } from "./outbox.mjs";

async function makeOutbox() {
  return mkdtemp(join(tmpdir(), "manta-outbox-test-"));
}

// ----------------------------------------------------------------------------
// listOutbox — pure-ish (fs) helper
// ----------------------------------------------------------------------------

test("listOutbox returns [] when the dir doesn't exist", async () => {
  const entries = await listOutbox(join(tmpdir(), "definitely-not-here-manta-xyz"));
  assert.deepEqual(entries, []);
});

test("listOutbox lists loose files at the root with size + null sessionID", async () => {
  const root = await makeOutbox();
  try {
    await writeFile(join(root, "report.pdf"), "hello");
    const entries = await listOutbox(root);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, "report.pdf");
    assert.equal(entries[0].size, 5);
    assert.equal(entries[0].sessionID, null);
    assert.equal(entries[0].path, join(root, "report.pdf"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("listOutbox scopes to a sessionID and omits loose root files", async () => {
  const root = await makeOutbox();
  try {
    await writeFile(join(root, "loose.txt"), "x");
    await mkdir(join(root, "ses_a"));
    await writeFile(join(root, "ses_a", "mine.txt"), "ab");
    await mkdir(join(root, "ses_b"));
    await writeFile(join(root, "ses_b", "theirs.txt"), "cd");
    const mine = await listOutbox(root, { sessionID: "ses_a" });
    assert.equal(mine.length, 1);
    assert.equal(mine[0].name, "mine.txt");
    assert.equal(mine[0].sessionID, "ses_a");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("listOutbox reports mtime + a 7-day expiresAt per file", async () => {
  const root = await makeOutbox();
  try {
    await mkdir(join(root, "ses_a"));
    await writeFile(join(root, "ses_a", "sub.txt"), "def");
    const entries = await listOutbox(root);
    assert.equal(entries.length, 1);
    assert.equal(typeof entries[0].mtime, "number");
    assert.ok(entries[0].mtime > 0);
    assert.equal(entries[0].expiresAt, entries[0].mtime + 7 * 24 * 3600 * 1000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("listOutbox does NOT descend past one subdir level", async () => {
  const root = await makeOutbox();
  try {
    await mkdir(join(root, "a", "b"), { recursive: true });
    await writeFile(join(root, "a", "b", "deep.txt"), "x");
    await writeFile(join(root, "a", "shallow.txt"), "y");
    const entries = await listOutbox(root);
    const names = entries.map((e) => e.name).sort();
    assert.deepEqual(names, ["shallow.txt"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ----------------------------------------------------------------------------
// createOutboxScanner — deterministic tick(), no timers
// ----------------------------------------------------------------------------

function fakeBus() {
  const events = [];
  return {
    events,
    publish(evt) {
      events.push(evt);
    },
  };
}

const fileEvents = (bus) => bus.events.filter((e) => e.kind === "agentFile");

// A file the user asked for: the sidecar carries `announce: true`, exactly
// what pushArtifact writes for `send_file` with `notify: true`.
async function writeRequested(path, body) {
  await writeFile(path, body);
  await writeFile(`${path}.manta.json`, JSON.stringify({ announce: true }));
}

test("scanner publishes one agentFile event for a present file", async () => {
  const root = await makeOutbox();
  const bus = fakeBus();
  await writeRequested(join(root, "a.txt"), "hi");
  const { tick } = createOutboxScanner(bus, root);
  try {
    await tick();
    const evs = fileEvents(bus);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].payload.name, "a.txt");
    assert.equal(evs[0].payload.autoPulled, false);
    assert.equal(evs[0].payload.sessionName, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scanner does not re-announce the same file across ticks", async () => {
  const root = await makeOutbox();
  const bus = fakeBus();
  await writeRequested(join(root, "a.txt"), "hi");
  const { tick } = createOutboxScanner(bus, root);
  try {
    await tick();
    await tick();
    await tick();
    assert.equal(fileEvents(bus).length, 1, "file announced exactly once");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scanner re-announces a same-named file after the prior one is removed", async () => {
  const root = await makeOutbox();
  const bus = fakeBus();
  await writeRequested(join(root, "a.txt"), "hi");
  const { tick } = createOutboxScanner(bus, root);
  try {
    await tick(); // announce #1
    await rm(join(root, "a.txt"));
    await rm(join(root, "a.txt.manta.json"));
    await tick(); // sees it gone → prunes seen-set
    await writeRequested(join(root, "a.txt"), "again");
    await tick(); // announce #2
    assert.equal(fileEvents(bus).length, 2, "announced again after removal");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// pushArtifact — copies a source file into the workspace-linked mailbox
test("pushArtifact copies the file under <sessionID>/ and returns its row", async () => {
  const root = await makeOutbox();
  const src = join(root, "..", "src-report.csv");
  await writeFile(src, "a;b\n1;2\n");
  try {
    const res = await pushArtifact(src, "ses_abc", { root });
    assert.equal(res.ok, true);
    assert.equal(res.row.name, "src-report.csv");
    assert.equal(res.row.sessionID, "ses_abc");
    assert.ok(res.row.path.includes(join("ses_abc", "src-report.csv")));
    assert.equal(typeof res.row.size, "number");
    assert.equal(typeof res.row.expiresAt, "number");
    // the source is kept, and a copy landed in the mailbox
    const listed = await listOutbox(root, { sessionID: "ses_abc" });
    assert.equal(listed.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("pushArtifact with a `name` copies the file under that name (a resolved symlink keeps the name it was asked for)", async () => {
  const root = await makeOutbox();
  const src = join(root, "..", "resolved-target.txt");
  await writeFile(src, "x");
  try {
    const res = await pushArtifact(src, "ses_abc", { root, name: "asked-for.txt" });
    assert.equal(res.ok, true);
    assert.equal(res.row.name, "asked-for.txt");
    assert.ok(res.row.path.includes(join("ses_abc", "asked-for.txt")));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("pushArtifact rejects a missing file and a blank sessionID", async () => {
  const root = await makeOutbox();
  try {
    const missing = await pushArtifact(join(root, "nope.txt"), "ses_a", { root });
    assert.equal(missing.ok, false);
    const noblank = await pushArtifact(join(root, "nope.txt"), "  ", { root });
    assert.equal(noblank.ok, false);
    assert.equal(noblank.error, "sessionID is required");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// expireArtifacts — TTL sweep removes expired files + prunes empty dirs
test("expireArtifacts removes files past TTL and prunes empty session dirs", async () => {
  const root = await makeOutbox();
  const ttl = 1000;
  try {
    await mkdir(join(root, "ses_a"));
    await mkdir(join(root, "ses_b"));
    await writeFile(join(root, "ses_a", "old.txt"), "x");
    await writeFile(join(root, "ses_a", "fresh.txt"), "y");
    await writeFile(join(root, "ses_b", "oldtoo.txt"), "z");
    const now = Date.now();
    // age `old.txt` beyond TTL by backdating its mtime
    await touchMtime(join(root, "ses_a", "old.txt"), now - ttl - 1000);
    await touchMtime(join(root, "ses_b", "oldtoo.txt"), now - ttl - 1000);
    const removed = await expireArtifacts(root, { ttlMs: ttl, now });
    assert.equal(removed, 2);
    const remaining = await listOutbox(root);
    const names = remaining.map((e) => e.name);
    assert.deepEqual(names, ["fresh.txt"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function touchMtime(p, ms) {
  await utimes(p, new Date(ms), new Date(ms));
}

// ----------------------------------------------------------------------------
// Sidecar metadata — messageID stamping + TTL persistence
// ----------------------------------------------------------------------------

test("pushArtifact writes a sidecar carrying the messageID; listOutbox returns it", async () => {
  const root = await makeOutbox();
  const src = join(root, "..", "src-msg.csv");
  await writeFile(src, "a\n");
  try {
    const res = await pushArtifact(src, "ses_m", { root, messageID: "msg-123" });
    assert.equal(res.ok, true);
    assert.equal(res.row.messageID, "msg-123");
    const listed = await listOutbox(root, { sessionID: "ses_m" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].messageID, "msg-123");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("a file with no sidecar returns messageID null", async () => {
  const root = await makeOutbox();
  try {
    await mkdir(join(root, "ses_x"));
    await writeFile(join(root, "ses_x", "plain.txt"), "x");
    const listed = await listOutbox(root, { sessionID: "ses_x" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].messageID, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sidecars never appear as their own rows in listOutbox", async () => {
  const root = await makeOutbox();
  try {
    await mkdir(join(root, "ses_s"));
    await writeFile(join(root, "ses_s", "doc.txt"), "y");
    await writeFile(join(root, "ses_s", "doc.txt.manta.json"), '{"messageID":"m-s"}');
    const listed = await listOutbox(root, { sessionID: "ses_s" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "doc.txt");
    assert.equal(listed[0].messageID, "m-s");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("regression: ttlHours 0 (never expire) survives a listOutbox round-trip", async () => {
  const root = await makeOutbox();
  const src = join(root, "..", "src-never.csv");
  await writeFile(src, "z\n");
  try {
    const res = await pushArtifact(src, "ses_t", { root, ttlHours: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.row.expiresAt, null, "row returned to tool says never expires");
    const listed = await listOutbox(root, { sessionID: "ses_t" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].expiresAt, null, "persisted via sidecar, not recomputed to 7d");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("expireArtifacts removes a sidecar with its file and still prunes the dir", async () => {
  const root = await makeOutbox();
  const ttl = 1000;
  try {
    await mkdir(join(root, "ses_e"));
    await writeFile(join(root, "ses_e", "old.txt"), "x");
    await writeFile(join(root, "ses_e", "old.txt.manta.json"), '{"messageID":"m-e"}');
    const now = Date.now();
    await touchMtime(join(root, "ses_e", "old.txt"), now - ttl - 1000);
    const removed = await expireArtifacts(root, { ttlMs: ttl, now });
    assert.equal(removed, 1);
    const remaining = await listOutbox(root, { sessionID: "ses_e" });
    assert.equal(remaining.length, 0, "file gone");
    const dirs = await readdir(root);
    assert.deepEqual(dirs, [], "session dir pruned");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a corrupt sidecar degrades to null rather than throwing", async () => {
  const root = await makeOutbox();
  try {
    await mkdir(join(root, "ses_c"));
    await writeFile(join(root, "ses_c", "bad.txt"), "x");
    await writeFile(join(root, "ses_c", "bad.txt.manta.json"), "{not json");
    const listed = await listOutbox(root, { sessionID: "ses_c" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "bad.txt");
    assert.equal(listed[0].messageID, null);
    assert.equal(typeof listed[0].expiresAt, "number", "falls back to default TTL");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pushArtifact ignores a blank/absent messageID (no empty sidecar written)", async () => {
  const root = await makeOutbox();
  const src = join(root, "..", "src-blank.csv");
  await writeFile(src, "b\n");
  try {
    const res = await pushArtifact(src, "ses_b", { root, messageID: "   " });
    assert.equal(res.ok, true);
    assert.equal(res.row.messageID, null);
    const listed = await listOutbox(root, { sessionID: "ses_b" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].messageID, null);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("pushArtifact with media:true tags the sidecar; listOutbox exposes media true", async () => {
  const root = await makeOutbox();
  const src = join(root, "..", "src-media.png");
  await writeFile(src, "img\n");
  try {
    const res = await pushArtifact(src, "ses_m", { root, media: true, messageID: "msg-media" });
    assert.equal(res.ok, true);
    assert.equal(res.row.media, true, "row returned to tool carries the tag");
    const listed = await listOutbox(root, { sessionID: "ses_m" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].media, true, "persisted tag survives listOutbox round-trip");
    assert.equal(listed[0].messageID, "msg-media", "messageID still present alongside the tag");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("pushArtifact without media:true exposes media false", async () => {
  const root = await makeOutbox();
  const src = join(root, "..", "src-plain.png");
  await writeFile(src, "img\n");
  try {
    const res = await pushArtifact(src, "ses_p", { root });
    assert.equal(res.ok, true);
    assert.equal(res.row.media, false, "ordinary push is untagged");
    const listed = await listOutbox(root, { sessionID: "ses_p" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].media, false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("scanner publishes NO agentFile event for a media-tagged row", async () => {
  const root = await makeOutbox();
  const bus = fakeBus();
  const src = join(root, "..", "img-media.png");
  await writeFile(src, "img\n");
  try {
    await pushArtifact(src, "ses_m", { root, media: true, messageID: "m1" });
    const { tick } = createOutboxScanner(bus, root);
    await tick();
    await tick();
    assert.equal(fileEvents(bus).length, 0, "media file never announced");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("scanner announces an untagged row alongside a media-tagged one", async () => {
  const root = await makeOutbox();
  const bus = fakeBus();
  const srcMedia = join(root, "..", "img-a.png");
  const srcPlain = join(root, "..", "doc-b.pdf");
  await writeFile(srcMedia, "img\n");
  await writeFile(srcPlain, "pdf\n");
  try {
    await pushArtifact(srcMedia, "ses_m", { root, media: true, messageID: "m1" });
    await pushArtifact(srcPlain, "ses_p", { root, announce: true });
    const { tick } = createOutboxScanner(bus, root);
    await tick();
    const evs = fileEvents(bus);
    assert.equal(evs.length, 1, "only the untagged file is announced");
    assert.equal(evs[0].payload.name, "doc-b.pdf");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(srcMedia, { force: true });
    await rm(srcPlain, { force: true });
  }
});

// ----------------------------------------------------------------------------
// Announce only requested files, once, across restarts
// ----------------------------------------------------------------------------

test("scanner: a push without notify is never announced", async () => {
  const root = await makeOutbox();
  const src = join(root, "..", `quiet-${Date.now()}.md`);
  await writeFile(src, "x");
  const bus = fakeBus();
  try {
    await pushArtifact(src, "ses_q", { root });
    const { tick } = createOutboxScanner(bus, root);
    await tick();
    assert.equal(fileEvents(bus).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("scanner: a requested push is announced once, and not again after a restart", async () => {
  const root = await makeOutbox();
  const src = join(root, "..", `asked-${Date.now()}.csv`);
  await writeFile(src, "a,b");
  try {
    await pushArtifact(src, "ses_r", { root, announce: true });
    const bus1 = fakeBus();
    await createOutboxScanner(bus1, root).tick();
    assert.equal(fileEvents(bus1).length, 1);
    // A fresh scanner = a server restart (empty in-memory seen-set).
    const bus2 = fakeBus();
    await createOutboxScanner(bus2, root).tick();
    assert.equal(fileEvents(bus2).length, 0, "not re-announced after restart");
    // Re-pushing the same name is a new artifact and is announced again.
    await pushArtifact(src, "ses_r", { root, announce: true });
    await createOutboxScanner(bus2, root).tick();
    assert.equal(fileEvents(bus2).length, 1, "a fresh push announces again");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(src, { force: true });
  }
});

test("pushArtifact refuses a session name that isn't a plain folder name, and writes nothing", async () => {
  const base = await makeOutbox();
  try {
    const root = join(base, "outbox");
    await writeFile(join(base, "src.txt"), "x");
    for (const sessionID of ["..", ".", "a/b", "../up", "a\\b", "a\0b"]) {
      const out = await pushArtifact(join(base, "src.txt"), sessionID, { root });
      assert.equal(out.ok, false, JSON.stringify(sessionID));
    }
    assert.deepEqual(await readdir(base), ["src.txt"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
