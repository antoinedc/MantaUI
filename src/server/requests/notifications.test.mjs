import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequestNotifications } from "./notifications.mjs";
import { createRequestStore } from "./store.mjs";
import { createDeliveryJournal } from "./delivery.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

async function durableWorld(t) {
  const root = await mkdtemp(join(tmpdir(), "request-notify-race-")), path = join(root, "state.sqlite");
  let store, journal;
  const open = () => { store = createRequestStore({ path, now: () => 1 }); journal = createDeliveryJournal(store, path); };
  open();
  t.after(async () => { journal.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const enrollment = { sessionId: "lead", projectSlug: "pilot-1234567890" };
  store.enroll({ ...enrollment, enabled: true });
  const facts = ["A", "B"].map((name) => {
    store.reserveHuman({ sessionId: "lead", messageId: name, text: name, createdAt: 1 });
    store.delivered({ sessionId: "lead", messageId: name, origin: "user" });
    const [intent] = store.classify({ sessionId: "lead", messageId: name, intents: [{ kind: "new", title: name, span: { start: 0, end: 1, quote: name } }] });
    return { request: { projectSlug: enrollment.projectSlug, requestId: intent.requestId }, requestRevision: 1, targetId: `target_${name}`, verificationEvidenceId: `verified_${name}`, checkedAt: 1 };
  });
  const current = (request) => {
    const fact = facts.find((f) => f.request.requestId === request.requestId);
    return { ...fact, enabled: Boolean(store.enrollment("lead").enabled), verified: true, notifyPolicy: { enabled: true, sourceVerified: true, requestRevision: 1, targetId: fact.targetId, condition: "verified" } };
  };
  return {
    facts, engine: (options) => createRequestNotifications({ journal, current, ...options }),
    optOutAndBack() { store.enroll({ ...enrollment, enabled: false }); store.enroll({ ...enrollment, enabled: true }); },
    reopen() { journal.close(); store.close(); open(); },
  };
}

for (const outcome of ["accepted", "not_sent", "throw"]) test(`durable opt-out fences an unsent batch entry and a late ${outcome} transport result across restart`, async (t) => {
  const w = await durableWorld(t), [a, b] = w.facts, entered = deferred(), release = deferred(), sent = [];
  const send = async (event) => {
    sent.push(event.request.requestId);
    entered.resolve();
    await release.promise;
    if (outcome === "throw") throw new Error("synthetic late transport failure");
    return { state: outcome };
  };
  let engine = w.engine({ send });
  const first = engine.commit(a), second = engine.commit(b);
  const flushing = engine.flush();
  await entered.promise; // A has crossed transport; B has never been submitted.
  assert.deepEqual(sent, [a.request.requestId]);
  w.optOutAndBack(); // no intervening read/flush, same clock millisecond
  const suppressed = [engine.read(a), engine.read(b)];
  assert.deepEqual(suppressed.map((e) => e.state), ["suppressed", "suppressed"]);
  release.resolve(); await flushing;
  assert.deepEqual(sent, [a.request.requestId], "the stale batch must never submit B");
  assert.deepEqual([engine.read(a), engine.read(b)], suppressed, "the late result must not overwrite cancellation");
  w.reopen(); engine = w.engine({ send });
  await engine.flush();
  assert.deepEqual(sent, [a.request.requestId]);
  assert.equal(engine.commit(a).eventId, first.eventId); assert.equal(engine.commit(b).eventId, second.eventId);
  assert.deepEqual([engine.read(a), engine.read(b)], suppressed);
});

for (const outcome of ["accepted", "not_sent", "unknown"]) test(`durable suppression during a late ${outcome} receipt lookup cannot acknowledge or resubmit the cancelled event`, async (t) => {
  const w = await durableWorld(t), [a, b] = w.facts, entered = deferred(), release = deferred(), sent = [];
  const send = async (event) => { sent.push(event.request.requestId); throw new Error("synthetic lost receipt"); };
  let engine = w.engine({ send });
  engine.commit(a); await engine.flush(); // A is uncertain; B has not been queued yet.
  assert.deepEqual(sent, [a.request.requestId], "the first flush must attempt delivery before looking for a receipt");
  engine = w.engine({ send, lookup: async () => { entered.resolve(); await release.promise; return { state: outcome }; } });
  engine.commit(b);
  const flushing = engine.flush();
  const lookedUp = await Promise.race([entered.promise.then(() => true), flushing.then(() => false)]);
  assert.ok(lookedUp, "the flush must look up the uncertain receipt");
  w.optOutAndBack();
  const suppressed = [engine.read(a), engine.read(b)];
  release.resolve(); await flushing;
  assert.deepEqual(sent, [a.request.requestId]);
  assert.deepEqual([engine.read(a), engine.read(b)], suppressed);
  w.reopen(); engine = w.engine({ send }); await engine.flush();
  assert.deepEqual(sent, [a.request.requestId]);
  assert.deepEqual([engine.read(a), engine.read(b)], suppressed);
});

test("one logical completion event; lost acknowledgement stays unknown and is never blindly sent again", async () => {
  const rows = new Map();
  const journal = { get: (k, id) => rows.get(`${k}:${id}`), put: (k, id, d) => (rows.set(`${k}:${id}`, d), d), rows: (k) => [...rows].filter(([key]) => key.startsWith(`${k}:`)).map(([, d]) => d), transaction: (fn) => fn() };
  let enabled = true, sends = 0;
  const facts = { request: { projectSlug: "pilot-1234567890", requestId: "req_1" }, requestRevision: 1, targetId: "target_1", verificationEvidenceId: "ev_verified", checkedAt: 20 };
  const notifications = createRequestNotifications({ journal, current: () => ({ ...facts, enabled, verified: true, notifyPolicy: { enabled: true, requestRevision: 1, targetId: "target_1", condition: "verified", sourceVerified: true } }), send: async () => { sends++; throw new Error("ack lost"); } });
  const first = notifications.commit(facts);
  assert.equal(first.state, "pending");
  assert.equal(notifications.commit(facts).eventId, first.eventId);
  await notifications.flush(); await notifications.flush();
  assert.equal(sends, 1);
  assert.equal(notifications.read(facts).state, "send_unknown");
  enabled = false;
  assert.equal(notifications.commit({ ...facts, requestRevision: 2 }).state, "suppressed");
});

test("wrong target, missing positive consent and old revision cannot create a sendable event", () => {
  const journal = { get: () => null, put: (_k, _id, d) => d, transaction: (fn) => fn() };
  const facts = { request: { projectSlug: "pilot-1234567890", requestId: "req_1" }, requestRevision: 1, targetId: "target_1" };
  const current = () => ({ ...facts, enabled: true, verified: true, notifyPolicy: { enabled: true, requestRevision: 1, targetId: "another", condition: "verified", sourceVerified: true } });
  const notifications = createRequestNotifications({ journal, current });
  assert.equal(notifications.commit(facts).state, "suppressed");
});

test("a transient freshness gap holds the same pending completion until proof returns", async () => {
  const rows = new Map(); let verified = true, sends = 0;
  const journal = { get: (k, id) => rows.get(`${k}:${id}`), put: (k, id, d) => (rows.set(`${k}:${id}`, d), d), rows: (k) => [...rows].filter(([key]) => key.startsWith(`${k}:`)).map(([, d]) => d), transaction: (fn) => fn() };
  const facts = { request: { projectSlug: "pilot-1234567890", requestId: "req_1" }, requestRevision: 1, targetId: "target_1", verificationEvidenceId: "ev_verified", checkedAt: 20 };
  const notifications = createRequestNotifications({ journal, current: () => ({ ...facts, enabled: true, verified, notifyPolicy: { enabled: true, sourceVerified: true, requestRevision: 1, targetId: "target_1", condition: "verified" } }), send: async () => { sends++; return { state: "accepted" }; } });
  const original = notifications.commit(facts);
  verified = false; await notifications.flush();
  assert.equal(sends, 0); assert.equal(notifications.read(facts).state, "pending");
  verified = true; await notifications.flush();
  assert.equal(sends, 1); assert.equal(notifications.read(facts).eventId, original.eventId);
});
