import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SAVED_NAME, createSecretFiles } from "./secretFilesRoute.mjs";

async function setUp(t, over = {}) {
  const hidden = await mkdtemp(join(tmpdir(), "secret-files-"));
  t.after(() => rm(hidden, { recursive: true, force: true }));
  const box = { list: "1", clock: 0, asks: 0, own: ["S", "K"], checked: true, lines: [] };
  const access = {
    lockFiles: async (sid) => {
      box.asks += 1;
      await box.gate;
      return box.checked ? { checked: true, shared: ["S"], files: [...box.own].reverse().concat(sid) } : { checked: false, shared: ["S"], files: ["S"] };
    },
  };
  box.answer = createSecretFiles({ access, hidden, stamp: () => box.list, now: () => box.clock, log: (l) => box.lines.push(l), ...over });
  box.file = join(hidden, SAVED_NAME);
  box.saved = async () => JSON.parse(await readFile(box.file, "utf8"));
  return box;
}

test("an answer is reused until the secrets list changes, and a newly saved secret is in the very next one", async (t) => {
  const b = await setUp(t);
  await b.answer({ sessionID: "a" });
  await b.answer({ sessionID: "a" });
  assert.equal(b.asks, 1);
  b.own = ["S", "K", "NEW"];
  b.list = "2";
  assert.deepEqual(await b.answer({ sessionID: "a" }), { checked: true, files: ["K", "NEW", "S", "a"] });
  assert.equal(b.asks, 2);
});

test("an answer older than a minute is given at once and checked again behind", async (t) => {
  const b = await setUp(t);
  await b.answer({ sessionID: "a" });
  b.own = ["S"];
  b.clock = 60_000;
  assert.deepEqual((await b.answer({ sessionID: "a" })).files, ["K", "S", "a"]);
  await new Promise((resolve) => setImmediate(resolve)); // the check behind
  assert.deepEqual((await b.answer({ sessionID: "a" })).files, ["S", "a"]);
  assert.equal(b.asks, 2);
});

test("an answer nobody waited for is kept, and two commands at once ask once", async (t) => {
  const b = await setUp(t);
  let open;
  b.gate = new Promise((resolve) => (open = resolve));
  const gaveUp = b.answer({ sessionID: "a" });
  const second = b.answer({ sessionID: "a" });
  open();
  await Promise.all([gaveUp, second]);
  await b.answer({ sessionID: "a" });
  assert.equal(b.asks, 1);
});

test("the saved copy is written only when that conversation's answer changes, bounded, and never an unchecked one", async (t) => {
  const b = await setUp(t);
  await b.answer({ sessionID: "a" });
  await b.answer({ sessionID: "b" });
  const written = (await stat(b.file)).ino;
  b.list = "2";
  await b.answer({ sessionID: "a" });
  assert.equal((await stat(b.file)).ino, written);
  b.checked = false;
  assert.deepEqual(await b.answer({ sessionID: "lost" }), { checked: false, files: ["S"] });
  assert.deepEqual(await b.saved(), { shared: ["S"], sessions: { a: ["K", "S", "a"], b: ["K", "S", "b"] } });
  b.checked = true;
  for (let i = 0; i < 500; i += 1) await b.answer({ sessionID: `n${i}` });
  const after = await b.saved();
  assert.equal(Object.keys(after.sessions).length, 500);
  assert.equal(after.sessions.a, undefined);
});

test("the log says the lock is on at the first request, once", async (t) => {
  const b = await setUp(t);
  assert.deepEqual(b.lines, []);
  await b.answer({ sessionID: "a" });
  await b.answer({ sessionID: "b" });
  assert.equal(b.lines.length, 1);
  assert.match(b.lines[0], /^\[secrets-lock\] on:/);
});
