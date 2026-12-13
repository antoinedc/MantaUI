import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./testWorld.mjs";
import { buildBackgroundChannels } from "./channels.mjs";
import { PAGE_SIZE } from "./store.mjs";

const SID = "ses_a";

async function seed(w, n, session = SID) {
  w.busy.add(session);
  const ids = [];
  for (let i = 0; i < n; i++) ids.push((await w.engine.accept({ sessionId: session, origin: "plugin", sourceRef: "s", eventKey: `k${i}`, text: `body ${i}` })).id);
  return ids;
}

test("list pages newest-first, 25 at a time, with an opaque cursor that is scoped to its query", async () => {
  const w = createWorld();
  const ids = await seed(w, 60);
  const p1 = await w.engine.list({ sessionId: SID });
  assert.equal(p1.ok, true);
  assert.equal(p1.items.length, PAGE_SIZE);
  assert.deepEqual(p1.items.map((i) => i.id), ids.slice(-25).reverse());
  assert.equal(typeof p1.next, "string");
  const p2 = await w.engine.list({ sessionId: SID, before: p1.next });
  assert.equal(p2.items.length, 25);
  assert.equal(p2.items[0].id, ids[34]);
  const p3 = await w.engine.list({ sessionId: SID, before: p2.next });
  assert.equal(p3.items.length, 10);
  assert.equal(p3.next, null);
  const all = [...p1.items, ...p2.items, ...p3.items].map((i) => i.id);
  assert.equal(new Set(all).size, 60, "no duplicates across pages");
  // a cursor from another scope, garbage, or a non-string is INVALID
  await seed(w, 1, "ses_b");
  assert.deepEqual(await w.engine.list({ sessionId: "ses_b", before: p1.next }), { ok: false, code: "INVALID" });
  assert.deepEqual(await w.engine.list({ sessionId: SID, before: "nope" }), { ok: false, code: "INVALID" });
  assert.deepEqual(await w.engine.list({ sessionId: SID, before: 7 }), { ok: false, code: "INVALID" });
});

test("the Receipt wire shape is exactly the contract; a cancelled one has null messageId and leaderId", async () => {
  const w = createWorld();
  w.busy.add(SID);
  await w.engine.accept({ sessionId: SID, origin: "schedule", sourceRef: "j1", eventKey: "e", text: "t", schedule: { id: "j1", createdAt: 1, minute: "m", recurring: true } });
  w.engine.cancelSchedule({ jobId: "j1", createdAt: 1 });
  const { items } = await w.engine.list({ sessionId: SID });
  assert.deepEqual(Object.keys(items[0]).sort(), ["at", "id", "leaderId", "messageId", "origin", "project", "reason", "state", "topicId"]);
  assert.equal(items[0].state, "cancelled");
  assert.equal(items[0].reason, "schedule-cancelled");
  assert.equal(items[0].messageId, null);
  assert.equal(items[0].leaderId, null);
  assert.equal(typeof items[0].at, "number");
});

test("failed counts the whole scope, not the page", async () => {
  const w = createWorld({ failAfterMs: 1000 });
  w.busy.add(SID);
  for (let i = 0; i < 30; i++) await w.engine.accept({ sessionId: SID, origin: "plugin", eventKey: `k${i}`, text: `b${i}` });
  w.advance(2000);
  await w.engine.sweep();
  const r = await w.engine.list({ sessionId: SID });
  assert.equal(r.items.length, 25);
  assert.equal(r.failed, 30);
});

test("detail: the full original text for an id in scope; a foreign id, another chat's id and a bad id are refused", async () => {
  const w = createWorld();
  const [a] = await seed(w, 1, SID);
  const [b] = await seed(w, 1, "ses_b");
  assert.deepEqual(await w.engine.detail({ sessionId: SID, id: a }), { ok: true, text: "body 0" });
  assert.deepEqual(await w.engine.detail({ sessionId: SID, id: b }), { ok: false, code: "NOT_FOUND" });
  assert.deepEqual(await w.engine.detail({ sessionId: SID, id: "nope" }), { ok: false, code: "NOT_FOUND" });
  assert.deepEqual(await w.engine.detail({ sessionId: SID, id: "" }), { ok: false, code: "INVALID" });
  assert.deepEqual(await w.engine.detail({ sessionId: null, id: a }), { ok: false, code: "NOT_FOUND" }, "an ordinary receipt is not an orphan failure");
});

test("a session without access is NOT_FOUND, one that cannot be read is UNAVAILABLE, and a missing sessionId is INVALID", async () => {
  const w = createWorld();
  w.access.set("ses_x", "no");
  w.access.set("ses_y", "unknown");
  assert.deepEqual(await w.engine.list({ sessionId: "ses_x" }), { ok: false, code: "NOT_FOUND" });
  assert.deepEqual(await w.engine.list({ sessionId: "ses_y" }), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await w.engine.list({}), { ok: false, code: "INVALID" });
});

test("the RPC channels return the union, never throw, and refuse malformed input", async () => {
  const w = createWorld();
  const [a] = await seed(w, 1);
  const ch = buildBackgroundChannels(w.engine);
  assert.deepEqual(Object.keys(ch).sort(), ["background:detail", "background:list"]);
  const list = await ch["background:list"]({ sessionId: SID });
  assert.equal(list.ok, true);
  assert.deepEqual(Object.keys(list).sort(), ["failed", "items", "next", "ok"]);
  assert.deepEqual(await ch["background:detail"]({ sessionId: SID, id: a }), { ok: true, text: "body 0" });
  assert.deepEqual(await ch["background:list"](undefined), { ok: false, code: "INVALID" });
  assert.deepEqual(await ch["background:list"]({ sessionId: 5 }), { ok: false, code: "INVALID" });
  assert.deepEqual(await ch["background:list"]({ sessionId: null }), { ok: true, items: [], next: null, failed: 0 });
  w.store.close();
  assert.deepEqual(await ch["background:list"]({ sessionId: SID }), { ok: false, code: "UNAVAILABLE" });
  assert.deepEqual(await buildBackgroundChannels(null)["background:list"]({ sessionId: SID }), { ok: false, code: "UNAVAILABLE" });
});

test("a hint is published after commit to the current scope, with no body, and orphans publish to null", async () => {
  const w = createWorld();
  w.gone.add("ses_dead");
  await w.engine.accept({ sessionId: SID, origin: "peer", eventKey: "k", text: "t" });
  await w.engine.drainChain(SID);
  assert.ok(w.published.every((e) => e.kind === "background.changed" && Object.keys(e.payload).join() === "sessionId"));
  assert.ok(w.published.some((e) => e.payload.sessionId === SID));
  w.published.length = 0;
  await w.engine.accept({ sessionId: "ses_dead", origin: "plugin", sourceRef: "c", eventKey: "c", text: "t" });
  await w.engine.drainChain("ses_dead");
  assert.ok(w.published.some((e) => e.payload.sessionId === null), "an orphan failure invalidates the orphan scope");
});

test("a whole erased conversation purges its receipts; a close, a compaction or a handoff does not", async () => {
  const w = createWorld();
  w.busy.add(SID);
  await w.engine.accept({ sessionId: SID, origin: "peer", eventKey: "k", text: "t" });
  w.engine.observeEvent({ type: "session.deleted", properties: { info: { id: SID }, sessionID: SID } });
  await new Promise((r) => setImmediate(r));
  assert.equal(w.store.stats(0).receipts, 1, "still reachable: the session exists");
  w.access.set(SID, "no");
  w.engine.observeEvent({ type: "session.deleted", properties: { sessionID: SID } });
  await new Promise((r) => setImmediate(r));
  assert.equal(w.store.stats(0).receipts, 0);
});

test("100x volume: a list page and a drain step stay indexed (no whole-store work per event)", async () => {
  const w = createWorld();
  w.busy.add("ses_v");
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 2000; i++) await w.engine.accept({ sessionId: "ses_v", origin: "plugin", eventKey: `p${i}`, text: `x${i}` });
  const per = Number(process.hrtime.bigint() - t0) / 1e6 / 2000;
  assert.ok(per < 25, `accept took ${per.toFixed(2)} ms on average`);
  const t1 = process.hrtime.bigint();
  const page = await w.engine.list({ sessionId: "ses_v" });
  const listMs = Number(process.hrtime.bigint() - t1) / 1e6;
  assert.equal(page.items.length, 25);
  assert.ok(listMs < 100, `a page of a 2000-row chain took ${listMs.toFixed(1)} ms`);
});
