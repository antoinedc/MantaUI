import { test } from "node:test";
import assert from "node:assert/strict";
import { WIRE_ORIGIN_KINDS, stampPromptOrigins } from "./promptOriginWire.mjs";

const user = (id) => ({ info: { id, role: "user" }, parts: [{ type: "text", text: id }] });
const asst = (id) => ({ info: { id, role: "assistant" }, parts: [] });

test("the wire kinds are every recorded origin except a person's own, unknown and settled (a message Manta sent in the user's place is drawn as before)", () => {
  assert.deepEqual([...WIRE_ORIGIN_KINDS], ["schedule", "webhook", "peer", "job", "routine", "plugin", "tracker"]);
});

test("each background kind is stamped as {kind, ref}; the input is not mutated", () => {
  const msgs = [user("m_s"), user("m_w"), user("m_p"), user("m_x"), user("m_t"), user("m_r"), user("m_j")];
  const recs = new Map([
    ["m_s", { origin: "schedule", sourceRef: "job_1" }],
    ["m_w", { origin: "webhook", sourceRef: "hook_1" }],
    ["m_p", { origin: "peer", sourceRef: "ses_sender" }],
    ["m_x", { origin: "plugin", sourceRef: "cap_1" }],
    ["m_t", { origin: "tracker", sourceRef: "itm_1" }],
    ["m_r", { origin: "routine", sourceRef: "rt_1" }],
    ["m_j", { origin: "job", sourceRef: null }],
  ]);
  const out = stampPromptOrigins(msgs, (ids) => new Map(ids.filter((i) => recs.has(i)).map((i) => [i, recs.get(i)])));
  assert.deepEqual(out.map((m) => m.info.origin), [
    { kind: "schedule", ref: "job_1" },
    { kind: "webhook", ref: "hook_1" },
    { kind: "peer", ref: "ses_sender" },
    { kind: "plugin", ref: "cap_1" },
    { kind: "tracker", ref: "itm_1" },
    { kind: "routine", ref: "rt_1" },
    { kind: "job" },
  ]);
  assert.equal(msgs[0].info.origin, undefined, "the input is untouched");
  assert.equal(out[0].parts, msgs[0].parts, "parts are shared, not copied");
});

test("a person's message, an unknown or unrecorded sender and every assistant message carry no origin; nothing matched = the same array", () => {
  const msgs = [user("m_u"), user("m_unknown"), user("m_old"), asst("m_a")];
  const recs = new Map([["m_u", { origin: "user", sourceRef: null }], ["m_unknown", { origin: "unknown", sourceRef: null }], ["m_a", { origin: "schedule", sourceRef: "job_1" }]]);
  const asked = [];
  const out = stampPromptOrigins(msgs, (ids) => (asked.push(ids), recs));
  assert.equal(out, msgs);
  assert.deepEqual(asked, [["m_u", "m_unknown", "m_old"]], "only user messages are looked up, in one call");
});

test("no lookup, an empty list, or a lookup that throws leaves the messages as they were", () => {
  const msgs = [user("m_1")];
  assert.equal(stampPromptOrigins(msgs, null), msgs);
  assert.deepEqual(stampPromptOrigins([], () => new Map()), []);
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(stampPromptOrigins(msgs, () => { throw new Error("db locked"); }), msgs);
  } finally {
    console.warn = warn;
  }
});

test("an unreadable reference is left off", () => {
  const out = stampPromptOrigins([user("m_1")], () => new Map([["m_1", { origin: "schedule", sourceRef: null }]]));
  assert.deepEqual(out[0].info.origin, { kind: "schedule" });
});
