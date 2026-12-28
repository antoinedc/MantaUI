// The box's real composition (createArtifactWork), with the box's readers stubbed at its edge: opencode, the registry, the outbox, the page registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { input, openFixture } from "./artifactFixture.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createArtifactWork, createSessionPlacer } from "./wiring.mjs";

const DAY = 86_400_000;
const file = (name = "a.csv", sessionID = "ses_new") => ({ name, path: `/ob/${sessionID}/${name}`, size: 3, sessionID, mtime: Date.now() - DAY, expiresAt: null, announce: false });

function workFor(fx, over = {}) {
  const calls = { read: 0 };
  const deps = {
    store: fx.store, getMessage: async () => null, isUserAuthored: () => false,
    readSession: async () => { calls.read++; return { state: "found", session: { directory: "/home/dev/projects/envie" } }; },
    ready: async () => {}, identify: async () => ({ slug: "envie" }),
    publish: () => {}, listFiles: async () => [file()], loadPages: () => [], pageUrl: () => "https://box.test/p/", timeoutMs: 50, chatTimeoutMs: 50, ...over,
  };
  return { work: createArtifactWork(deps), calls };
}

test("a session lookup that can't answer makes the backfill wait and ask again; it never finishes early", async () => {
  const fx = openFixture();
  try {
    let state = "unknown";
    const { work } = workFor(fx, { readSession: async () => (state === "unknown" ? { state: "unknown" } : { state: "found", session: { directory: "/x" } }) });
    const first = await work.backfill();
    assert.equal(first.status, "deferred");
    assert.equal(work.book.meta.get("artifact_backfill"), null, "not marked done");
    assert.equal(work.book.all({}).rows.length, 0);
    state = "found";
    const second = await work.backfill();
    assert.equal(second.status, "done");
    assert.equal(work.book.all({}).rows.length, 1, "the artifact is there once the session could be placed");
    assert.equal(work.book.all({}).rows[0].project, "envie");
  } finally { fx.close(); }
});

test("the same for a registry that isn't up yet, and for an opencode that never answers", async () => {
  const fx = openFixture();
  try {
    let up = false;
    const { work } = workFor(fx, { identify: async () => { if (!up) throw new Error("the project registry isn't ready yet"); return { slug: "envie" }; } });
    assert.equal((await work.backfill()).status, "deferred");
    up = true;
    assert.equal((await work.backfill()).status, "done");
  } finally { fx.close(); }
  const fx2 = openFixture();
  try {
    let hang = true;
    const { work } = workFor(fx2, { readSession: (sid, { signal } = {}) => (hang ? new Promise((_, rej) => signal?.addEventListener("abort", () => rej(new Error("aborted")))) : Promise.resolve({ state: "found", session: { directory: "/x" } })) });
    const t = Date.now();
    assert.equal((await work.backfill()).status, "deferred");
    assert.ok(Date.now() - t < 1500, "it gave up after the timeout, not after opencode answered");
    hang = false;
    assert.equal((await work.backfill()).status, "done");
  } finally { fx2.close(); }
});

test("a session that is gone, or whose folder is no project, is a real 'no project': counted, and the backfill is done", async () => {
  const fx = openFixture();
  try {
    const { work } = workFor(fx, { readSession: async () => ({ state: "missing" }) });
    const out = await work.backfill();
    assert.equal(out.status, "done");
    assert.deepEqual(out.skipped, { noProject: 1, existing: 0 });
  } finally { fx.close(); }
  const place = createSessionPlacer({ readSession: async () => ({ state: "found", session: { directory: "/tmp/nowhere" } }), identify: async () => null });
  assert.equal(await place("s"), null);
  await assert.rejects(createSessionPlacer({ readSession: async () => ({ state: "found", session: { directory: "/x" } }), identify: async () => { throw new Error("registry"); } })("s"), /registry/);
});

test("the live recorder reads opencode with a timeout: a message that never comes still records the artifact", async () => {
  const fx = openFixture();
  try {
    fx.attempt({ session: "ses_req", project: "envie" });
    const { work } = workFor(fx, { getMessage: () => new Promise(() => {}) });
    const t = Date.now();
    const out = await work.recorder.file({ sessionID: "ses_req", messageID: "m", callID: "c", row: { ...file("r.csv", "ses_req"), path: "/ob/ses_req/r.csv" } });
    assert.ok(Date.now() - t < 1500);
    assert.equal(out.row.ready, true, "tied to a request, so Ready without the message");
  } finally { fx.close(); }
});

test("W6 the composition carries the deliver writer always, and the PR artifacts only when the forge question and the run source are given", () => {
  const fx = openFixture();
  try {
    assert.equal(typeof workFor(fx).work.deliver, "function");
    assert.equal(workFor(fx).work.pulls, null);
    const full = workFor(fx, { findOpenPull: async () => ({ ok: true, pr: null }), findPull: async () => ({ ok: true, pr: null }), mergeLevel: async () => "auto", endedRuns: async () => [] }).work;
    assert.equal(typeof full.pulls.onRunEnded, "function");
    assert.equal(typeof full.pulls.catchUp, "function");
    assert.equal(typeof full.pulls.settleReady, "function");
  } finally { fx.close(); }
});

for (const [merge, leaves] of [["auto", true], ["ask", false]]) {
  test(`at start with merge = ${merge}, PR rows already Ready ${leaves ? "leave Ready, not marked seen" : "stay as they are"}; delivered links are unaffected`, async () => {
    const fx = openFixture();
    try {
      const itemId = fx.addItem();
      const url = "https://github.com/acme/app/pull/12";
      const old = fx.book.record(input({ itemId, kind: "link", source: "pull-request", payload: { url, pr: { number: 12, state: "open" } } })).row;
      const delivered = fx.book.record(input({ kind: "link", source: "deliver", payload: { url } })).row;
      const { work } = workFor(fx, { findOpenPull: async () => ({ ok: true, pr: null }), findPull: async () => ({ ok: true, pr: null }), endedRuns: async () => [], mergeLevel: async () => merge });
      assert.equal(work.book.ready().counts.total, 2, "composing the box touches nothing: the setting decides, in the pass");
      await work.pulls.settleReady();
      assert.deepEqual(work.book.ready().rows.map((r) => r.id).sort(), (leaves ? [delivered.id] : [old.id, delivered.id]).sort());
      assert.deepEqual(work.book.ofItem(itemId), [{ ...old, ready: !leaves }], "still in Artifacts, not seen");
    } finally { fx.close(); }
  });
}

// A loaded box (several seconds per opencode read): the box's real limits on a mocked clock. Nothing here injects a limit.
const loaded = (ms) => () => new Promise((resolve) => setTimeout(resolve, ms));
const realTimeout = setTimeout; // taken before any test mocks it
/** Advance the mocked clock until `promise` settles; returns it and the mocked time it took. Each step leaves real time for the disk. */
async function onClock(t, promise) {
  let done = false, elapsed = 0;
  const settled = promise.finally(() => { done = true; });
  settled.catch(() => {});
  while (!done && elapsed < 120_000) {
    await new Promise((resolve) => realTimeout(resolve, 5));
    if (done) break;
    t.mock.timers.tick(250);
    elapsed += 250;
  }
  assert.ok(done, "it settled within two minutes");
  return { settled, elapsed };
}

function deliveringWork(fx, { read, message = async () => null }) {
  const folder = join(fx.dir, "work"); mkdirSync(folder);
  writeFileSync(join(folder, "a.csv"), "a,b");
  const args = { kind: "file", title: "Numbers", path: "a.csv" };
  const ids = { sessionID: "ses_new", messageID: "m", callID: "c" };
  const pushed = [];
  const { work } = workFor(fx, {
    timeoutMs: undefined, chatTimeoutMs: undefined, getMessage: message,
    readSession: async (sid, o) => { await read(sid, o); return { state: "found", session: { directory: folder } }; },
    listMessages: async () => [{ info: { id: "m", role: "assistant", sessionID: "ses_new" }, parts: [{ type: "tool", tool: "deliver", callID: "c", state: { status: "running", input: args } }] }],
    pushFile: async (path) => { pushed.push(path); return { ok: true, row: { name: "a.csv", path: "/ob/a.csv", size: 3, expiresAt: null } }; },
  });
  return { work, pushed, call: () => work.deliver({ ...args, ...ids }) };
}

test("a loaded box: deliver waits out reads that take several seconds, and the delivery is saved", async (t) => {
  const fx = openFixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const slow = loaded(5000);
    const { work, call } = deliveringWork(fx, { read: slow, message: async () => { await slow(); return null; } });
    const { settled } = await onClock(t, call());
    const out = await settled;
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.deepEqual(work.book.all({}).rows.map((r) => [r.project, r.title]), [["envie", "Numbers"]]);
  } finally { t.mock.timers.reset(); fx.close(); }
});

test("a loaded box: a sent file and a served page are still recorded", async (t) => {
  const fx = openFixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const slow = loaded(5000);
    const { work } = workFor(fx, { timeoutMs: undefined, chatTimeoutMs: undefined, readSession: async () => { await slow(); return { state: "found", session: { directory: "/x" } }; } });
    await (await onClock(t, work.recorder.file({ sessionID: "ses_new", messageID: "m", callID: "c", row: { ...file(), path: "/ob/a.csv" } }))).settled;
    await (await onClock(t, work.recorder.page({ sessionID: "ses_new", messageID: "m", callID: "d", filePath: "/nope.html", result: { url: "https://box.test/p/x", subdomain: "x", expiresAt: null } }))).settled;
    assert.deepEqual(work.book.all({}).rows.map((r) => r.source).sort(), ["send_file", "serve_page"]);
  } finally { t.mock.timers.reset(); fx.close(); }
});

test("a lookup that never answers ends deliver with a clear error within the tool's time, and saves nothing", async (t) => {
  const fx = openFixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { work, pushed, call } = deliveringWork(fx, { read: () => new Promise(() => {}) });
    const { settled, elapsed } = await onClock(t, call());
    const out = await settled;
    assert.equal(out.status, 503);
    assert.match(out.body.error, /nothing was delivered/);
    assert.ok(elapsed <= 60_000, `gave up after ${elapsed} ms`);
    assert.deepEqual([work.book.all({}).rows.length, pushed.length], [0, 0]);
  } finally { t.mock.timers.reset(); fx.close(); }
});

test("something on screen placing a conversation still gives up after 2 seconds", async (t) => {
  const fx = openFixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { work } = workFor(fx, { timeoutMs: undefined, chatTimeoutMs: undefined, readSession: () => new Promise(() => {}) });
    const { settled, elapsed } = await onClock(t, work.projectOfSession("ses_new"));
    await assert.rejects(settled, /placing a session timed out after 2000 ms/);
    assert.ok(elapsed <= 2250, `gave up after ${elapsed} ms`);
  } finally { t.mock.timers.reset(); fx.close(); }
});
