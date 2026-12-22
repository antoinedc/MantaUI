// The box's real composition (createArtifactWork), with the box's readers stubbed at its edge: opencode, the registry, the outbox, the page registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { input, openFixture } from "./artifactFixture.mjs";
import { createArtifactWork, createSessionPlacer } from "./wiring.mjs";

const DAY = 86_400_000;
const file = (name = "a.csv", sessionID = "ses_new") => ({ name, path: `/ob/${sessionID}/${name}`, size: 3, sessionID, mtime: Date.now() - DAY, expiresAt: null, announce: false });

function workFor(fx, over = {}) {
  const calls = { read: 0 };
  const deps = {
    store: fx.store, getMessage: async () => null, isUserAuthored: () => false,
    readSession: async () => { calls.read++; return { state: "found", session: { directory: "/home/dev/projects/envie" } }; },
    ready: async () => {}, identify: async () => ({ slug: "envie" }),
    publish: () => {}, listFiles: async () => [file()], loadPages: () => [], pageUrl: () => "https://box.test/p/", timeoutMs: 50, ...over,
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
    const full = workFor(fx, { findOpenPull: async () => ({ ok: true, pr: null }), endedRuns: async () => [] }).work;
    assert.equal(typeof full.pulls.onRunEnded, "function");
    assert.equal(typeof full.pulls.catchUp, "function");
  } finally { fx.close(); }
});

test("on first boot, legacy PR rows leave Ready as seen without a forge lookup or affecting delivered links", () => {
  const fx = openFixture();
  try {
    const itemId = fx.addItem();
    const url = "https://github.com/acme/app/pull/12";
    const legacy = ["open", "merged", "closed"].map((state) => fx.book.record(input({
      itemId, kind: "link", source: "pull-request", payload: { url, pr: { state } },
    })).row);
    const delivered = fx.book.record(input({ kind: "link", source: "deliver", payload: { url } })).row;
    assert.equal(fx.book.ready().counts.total, 4);

    const { work } = workFor(fx); // No forge configured, and the old rows need not have run records.
    assert.deepEqual(work.book.ready(), { rows: [delivered], counts: { byProject: { envie: 1 }, total: 1 } });
    const saved = work.book.all({ projects: ["envie"] }).rows.filter((row) => row.source === "pull-request");
    assert.equal(saved.length, legacy.length);
    for (const before of legacy) {
      const after = saved.find((row) => row.id === before.id);
      assert.ok(after?.seenAt > 0);
      assert.deepEqual(after, { ...before, ready: false, seenAt: after.seenAt });
    }
    assert.deepEqual(work.book.ofItem(itemId), saved);
    const seenAgain = [];
    const reread = workFor(fx, { onArtifactSeen: (row) => seenAgain.push(row.id) }).work.book;
    assert.deepEqual(reread.ofItem(itemId), saved);
    assert.deepEqual(seenAgain, []);
  } finally { fx.close(); }
});
