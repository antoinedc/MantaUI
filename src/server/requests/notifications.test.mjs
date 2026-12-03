import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequestNotifications } from "./notifications.mjs";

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
