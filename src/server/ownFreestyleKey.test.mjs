// The user's own Freestyle key: the secret's copy the coordinator reads, and what Manta says about it in its chat.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOwnFreestyleKey } from "./ownFreestyleKey.mjs";

const DAY = 86_400_000;
const KEY = "MARKER-key-one";
const OTHER = "MARKER-key-two";
const CONNECTED = "Your Freestyle account is connected. New tasks can run there.";
const ADVICE = "Use a Freestyle account made only for Manta: agents on this server can read this key, and it opens every machine in the account.";
const UNREACHABLE = "Your Freestyle key works, but machines can't reach this server, so tasks still run here.";
const REFUSED = "Freestyle refused this key, so tasks run on this server.";
const FULL = "Your Freestyle account is at its limit, so new tasks run on this server for now.";

const secret = (value, more = {}) => ({ key: "MANTA_FREESTYLE_KEY", value, scope: "shared", ...more });

function world(t, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-own-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = { t: Date.now(), secrets: [], settings: { enabled: true }, address: "https://box.example", answer: "ok", checked: [], posts: [], logs: [], records: [], chat: true, timers: [] };
  w.keyFile = join(dir, "server", "freestyle-key");
  w.stateFile = join(dir, "notices.json");
  w.machinesFile = join(dir, "coordinator-machines.json");
  w.boot = () => {
    w.own = createOwnFreestyleKey({
      loadSecrets: () => w.secrets,
      keyFile: w.keyFile,
      stateFile: w.stateFile,
      machinesFile: w.machinesFile,
      settings: () => w.settings,
      publicUrl: () => w.address,
      checkKey: async (key) => (w.checked.push(key), w.answer),
      records: async () => w.records,
      post: async (text) => (w.chat ? (w.posts.push(text), true) : false),
      now: () => w.t,
      log: (m) => w.logs.push(m),
      setTimer: (fn) => (w.timers.push(fn), { unref() {} }),
      clearTimer: () => w.timers.pop(),
      ...over,
    });
  };
  w.save = async (value) => {
    w.secrets = value === null ? [] : [secret(value)];
    await w.own.sync();
  };
  /** What Manta was told to say since the last look: the quoted lines of each post. */
  w.said = () => w.posts.splice(0).map((p) => p.split("\n").filter((l) => l.startsWith("> ")).map((l) => l.slice(2)).join(" "));
  w.boot();
  return w;
}

test("no key: no file, no timer, nothing said", async (t) => {
  const w = world(t);
  await w.own.sync();
  assert.deepEqual([existsSync(w.keyFile), existsSync(w.stateFile), w.timers.length, w.posts.length, w.checked.length], [false, false, 0, 0, 0]);
});

test("a saved key is written for the coordinator in one step, owner-only, and announced with the advice", async (t) => {
  const w = world(t);
  await w.save(`  ${KEY}\n`);
  assert.equal(readFileSync(w.keyFile, "utf8"), KEY);
  assert.equal(statSync(w.keyFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(w.keyFile, "..")), ["freestyle-key"]);
  assert.deepEqual(w.said(), [`${CONNECTED} ${ADVICE}`]);
  assert.equal(w.timers.length, 1);
});

test("a temporary file left behind with open permissions does not pass them on", async (t) => {
  const w = world(t);
  mkdirSync(join(w.keyFile, ".."), { recursive: true });
  writeFileSync(`${w.keyFile}.tmp`, "half", { mode: 0o644 });
  await w.save(KEY);
  assert.equal(statSync(w.keyFile).mode & 0o777, 0o600);
});

test("only the exact name, saved for everything, counts", async (t) => {
  const w = world(t);
  w.secrets = [secret(KEY, { scope: "project", project: "p" }), secret(KEY, { scope: "session", sessionID: "s" }), { key: "FREESTYLE_API_KEY", value: KEY, scope: "shared" }];
  await w.own.sync();
  assert.deepEqual([existsSync(w.keyFile), w.posts.length], [false, 0]);
});

test("deleting the key deletes the copy and the one in use, and stops the timer", async (t) => {
  const w = world(t);
  await w.save(KEY);
  writeFileSync(`${w.keyFile}.used`, KEY);
  await w.save(null);
  assert.deepEqual([existsSync(w.keyFile), existsSync(`${w.keyFile}.used`), w.timers.length], [false, false, 0]);
});

test("a secrets store that can't be read deletes nothing", async (t) => {
  let broken = false;
  const w = world(t, { loadSecrets: () => { if (broken) throw new Error(`bad ${KEY}`); return [secret(KEY)]; } });
  await w.own.sync();
  broken = true;
  await w.own.sync();
  assert.equal(readFileSync(w.keyFile, "utf8"), KEY);
  assert.equal(w.logs.length, 1);
  assert.ok(!w.logs[0].includes(KEY));
});

test("a hand-written keyFile: the files are not touched and nothing is said", async (t) => {
  const w = world(t);
  w.settings = { enabled: true, keyFile: "/somewhere" };
  mkdirSync(join(w.keyFile, ".."), { recursive: true });
  writeFileSync(w.keyFile, "by hand");
  await w.own.sync();
  await w.save(KEY);
  await w.own.refused("refused");
  assert.equal(readFileSync(w.keyFile, "utf8"), "by hand");
  assert.deepEqual([w.posts.length, w.checked.length], [0, 0]);
});

test("workers turned off in the file: nothing is said", async (t) => {
  const w = world(t);
  w.settings = { enabled: false };
  await w.save(KEY);
  await w.own.refused("full");
  assert.deepEqual([w.posts.length, w.checked.length], [0, 0]);
});

test("a server machines can't reach says so", async (t) => {
  const w = world(t);
  w.address = "";
  await w.save(KEY);
  assert.deepEqual(w.said(), [UNREACHABLE]);
});

test("a refused key says so; a replacement that is refused says so too", async (t) => {
  const w = world(t);
  await w.save(KEY);
  w.said();
  w.answer = "refused";
  await w.save(OTHER);
  assert.deepEqual(w.said(), [REFUSED]);
});

test("a key that can't be checked is checked again later", async (t) => {
  const w = world(t);
  w.answer = "unknown";
  await w.save(KEY);
  assert.deepEqual(w.said(), []);
  w.answer = "ok";
  await w.timers[0]();
  assert.deepEqual(w.said(), [`${CONNECTED} ${ADVICE}`]);
});

test("each message at most once a day, also over a restart", async (t) => {
  const w = world(t);
  await w.save(KEY);
  await w.own.refused("full");
  await w.own.refused("refused");
  assert.deepEqual(w.said(), [`${CONNECTED} ${ADVICE}`, FULL, REFUSED]);
  w.boot();
  await w.own.sync();
  await w.save(OTHER);
  await w.own.refused("full");
  await w.own.refused("refused");
  assert.deepEqual(w.said(), []);
  w.t += DAY;
  await w.own.sync();
  assert.deepEqual(w.said(), [], "what was dropped is not said later");
  await w.own.refused("full");
  assert.deepEqual(w.said(), [FULL]);
});

test("with no chat of Manta's yet the message waits, over a restart, and is said once", async (t) => {
  const w = world(t);
  w.chat = false;
  await w.save(KEY);
  w.boot();
  w.chat = true;
  await w.own.sync();
  await w.own.sync();
  assert.deepEqual(w.said(), [`${CONNECTED} ${ADVICE}`]);
});

test("a message still waiting is not said once the key is gone", async (t) => {
  const w = world(t);
  w.chat = false;
  await w.save(KEY);
  await w.save(null);
  w.chat = true;
  await w.own.sync();
  // nor with the next key, while that one can't be checked yet
  w.answer = "unknown";
  await w.save(OTHER);
  assert.deepEqual(w.said(), []);
});

test("a post that fails is tried again", async (t) => {
  let fail = true;
  const posts = [];
  const w = world(t, { post: async (text) => { if (fail) throw new Error("opencode is down"); posts.push(text); return true; } });
  await w.save(KEY);
  fail = false;
  await w.own.sync();
  assert.equal(posts.length, 1);
});

test("a post that throws after being accepted is retried under the same id, and \"already there\" counts as said", async (t) => {
  const ids = [];
  const w = world(t, { post: async (_text, id) => {
    ids.push(id);
    if (ids.length === 1) throw new Error("the answer was lost");
    if (ids.length === 2) throw Object.assign(new Error("already there"), { status: 409 });
    return true;
  } });
  await w.save(KEY);
  w.boot();
  await w.own.sync();
  await w.own.sync();
  assert.equal(ids.length, 2);
  assert.match(ids[0], /^msg_/);
  assert.equal(ids[1], ids[0]);
  w.t += DAY;
  await w.own.refused("full");
  assert.notEqual(ids[2], ids[0], "another message has its own id");
});

test("the note about unsaved work is retried under the same id", async (t) => {
  const ids = [];
  let fail = false;
  const w = world(t, { post: async (_text, id) => { ids.push(id); if (fail) throw new Error("the answer was lost"); return true; } });
  await w.save(KEY);
  writeFileSync(join(w.machinesFile, "..", "coordinator-machines.aaaaaaaa.json"), JSON.stringify({ machines: { "j1:1": { runKey: "j1:1", keep: true, deleteAt: w.t + DAY } } }));
  fail = true;
  await w.own.sync();
  w.boot();
  fail = false;
  await w.own.sync();
  assert.equal(ids.length, 3);
  assert.match(ids[1], /^msg_/);
  assert.equal(ids[2], ids[1]);
});

test("unsaved work left in the old account is named with its task and date, once", async (t) => {
  const w = world(t);
  await w.save(KEY);
  w.said();
  const deleteAt = Date.parse("2027-01-02T10:00:00Z");
  w.t = deleteAt - 5 * DAY;
  w.records = [{ title: "Fix the\nlogin", place: { key: "j1:2" } }, { name: "other", place: { key: "j2:1" } }];
  const rec = (runKey, more) => ({ runKey, state: "paused", keep: true, deleteAt, ...more });
  writeFileSync(w.machinesFile, JSON.stringify({ machines: {}, keyHash: "bbbbbbbb" }));
  const aside = join(w.machinesFile, "..", "coordinator-machines.aaaaaaaa.json");
  writeFileSync(aside, JSON.stringify({ machines: { "j1:1": rec("j1:1"), "j2:1": rec("j2:1", { keep: false }) } }));
  await w.own.sync();
  assert.deepEqual(w.said(), ["The old Freestyle account still has unsaved work of Fix the login, until 2027-01-02. Manta can't reach it with the new key."]);
  w.t += DAY;
  await w.own.sync();
  assert.deepEqual(w.said(), []);
});

test("unsaved work whose machine has expired is not mentioned", async (t) => {
  const w = world(t);
  await w.save(KEY);
  w.said();
  writeFileSync(join(w.machinesFile, "..", "coordinator-machines.aaaaaaaa.json"), JSON.stringify({ machines: { "j1:1": { runKey: "j1:1", keep: true, deleteAt: w.t - 1 } } }));
  await w.own.sync();
  assert.deepEqual(w.said(), []);
});

test("the key is in no message, log or state file", async (t) => {
  const w = world(t, { checkKey: async () => { throw new Error(`boom ${KEY}`); } });
  await w.save(KEY);
  await w.own.refused("full");
  const everything = [...w.posts, ...w.logs, readFileSync(w.stateFile, "utf8")].join("\n");
  assert.ok(!everything.includes(KEY));
});
