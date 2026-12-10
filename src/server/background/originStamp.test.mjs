import test from "node:test";
import assert from "node:assert/strict";
import { stampPromptOrigins, STAMPED_ORIGINS } from "./originStamp.mjs";

const user = (id) => ({ info: { id, role: "user" }, parts: [] });
const asst = (id) => ({ info: { id, role: "assistant" }, parts: [] });

test("a user message recorded with a background origin gets info.origin {kind, label}; people's own messages and unknowns are untouched", () => {
  const records = { m1: { origin: "schedule" }, m2: { origin: "user" }, m3: { origin: "webhook" }, m4: { origin: "unknown" }, m5: { origin: "routine" }, m6: { origin: "background-ask" }, m7: null };
  const msgs = [user("m1"), user("m2"), user("m3"), user("m4"), user("m5"), user("m6"), user("m7"), user("m8")];
  const out = stampPromptOrigins(msgs, (id) => records[id] ?? null);
  assert.deepEqual(out[0].info.origin, { kind: "schedule", label: "Scheduled check-in" });
  assert.deepEqual(out[2].info.origin, { kind: "webhook", label: "Webhook" });
  assert.deepEqual(out[5].info.origin, { kind: "background-ask", label: "Background check" });
  for (const i of [1, 3, 4, 6, 7]) assert.equal("origin" in out[i].info, false, `message ${i + 1}`);
  assert.equal(msgs[0].info.origin, undefined, "the input is never mutated");
});

test("assistant messages are never stamped, and with nothing to stamp the same array comes back", () => {
  const msgs = [asst("m1"), user("m2")];
  assert.equal(stampPromptOrigins(msgs, () => ({ origin: "user" })), msgs);
  assert.equal(stampPromptOrigins(msgs, () => null), msgs);
  assert.equal(stampPromptOrigins([asst("m1")], () => ({ origin: "schedule" }))[0].info.origin, undefined);
});

test("a lookup that throws never hides or breaks a message; no lookup function is a no-op", () => {
  const msgs = [user("m1")];
  assert.equal(stampPromptOrigins(msgs, () => { throw new Error("db"); }), msgs);
  assert.equal(stampPromptOrigins(msgs, null), msgs);
  assert.equal(stampPromptOrigins(null, () => null), null);
});

test("the stamped origins are exactly the contract's (tracker included)", () => {
  assert.deepEqual([...STAMPED_ORIGINS], ["schedule", "webhook", "plugin", "peer", "tracker", "background-ask"]);
});
