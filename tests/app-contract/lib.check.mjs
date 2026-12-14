// lib.check.mjs — the suite's own machinery, no server: normalisation never deletes a field, schemas catch a retyped / removed field,
// compare reports a readable diff for a deliberate shape change.

import assert from "node:assert/strict";
import { test } from "node:test";
import { compareStep } from "./lib/compare.mjs";
import { diffJson } from "./lib/diff.mjs";
import { keyOf, summarizeEvents, compareEvents } from "./lib/events.mjs";
import { createNormalizer } from "./lib/normalize.mjs";
import { inferSchema, validateAgainst } from "./lib/schema.mjs";

const norm = () => createNormalizer({ root: "/tmp/manta-contract-AbC", token: "f".repeat(32), boxId: "0".repeat(32), hostname: "somebox" });

test("normalise: volatile values become typed placeholders, no field is dropped", () => {
  const n = norm();
  const input = { id: "ses_abc123", at: 1797276241656, path: "/tmp/manta-contract-AbC/home/x", port: "127.0.0.1:41233", token: "f".repeat(32), nested: [{ job: "b9844584", time: { created: 1797276241656 } }], keep: 5 };
  const out = n.value(input);
  assert.deepEqual(Object.keys(out).sort(), Object.keys(input).sort());
  assert.equal(out.id, "<ses:1>");
  assert.equal(out.at, "<ts>");
  assert.equal(out.path, "<ROOT>/home/x");
  assert.equal(out.port, "127.0.0.1:<port>");
  assert.equal(out.token, "<box_token>");
  assert.equal(out.nested[0].time.created, "<ts>");
  assert.equal(out.keep, 5);
});

test("normalise: the same id gets the same placeholder, different ids different ones; aliases name fixture entities", () => {
  const n = norm();
  const a = n.value({ x: "ses_aaa", y: "ses_bbb", z: "ses_aaa" });
  assert.deepEqual(a, { x: "<ses:1>", y: "<ses:2>", z: "<ses:1>" });
  n.alias("ses", "ses_ccc", "alpha/Chat one");
  assert.equal(n.value("see ses_ccc here"), "see <ses:alpha/Chat one> here");
});

test("schema: a removed or retyped field fails with a readable message; an extra field is allowed", () => {
  const schema = inferSchema({ ok: true, items: [{ id: "a", n: 1 }] });
  assert.deepEqual(validateAgainst(schema, { ok: true, items: [{ id: "b", n: 2, more: 1 }], extra: 1 }), []);
  assert.match(validateAgainst(schema, { ok: true, items: [{ id: "b" }] }).join("\n"), /missing field "n"/);
  assert.match(validateAgainst(schema, { ok: "yes", items: [] }).join("\n"), /expected boolean, got string/);
});

test("schema: a field that was null when recorded accepts a value on replay; a typed field stays typed", () => {
  const schema = inferSchema({ live: null, n: 1 });
  assert.deepEqual(validateAgainst(schema, { live: { a: 1 }, n: 2 }), []);
  assert.match(validateAgainst(schema, { live: null, n: "x" }).join("\n"), /expected number/);
  assert.match(validateAgainst(schema, { n: 1 }).join("\n"), /missing field "live"/);
});

test("compare: a deliberate shape change in one response gives a clear diff", () => {
  const rec = { n: 0, name: "tmux:list", surface: "rpc:tmux:list", mode: "exact", response: { status: 200, body: { result: [{ tmuxSession: "alpha", windows: [{ index: 0, name: "Chat one" }] }] } } };
  const actual = { n: 0, name: "tmux:list", surface: "rpc:tmux:list", response: { status: 200, body: { result: [{ tmuxSession: "alpha", windows: [{ index: "0", title: "Chat one" }] }] } } };
  const problems = compareStep(rec, actual).join("\n");
  assert.match(problems, /\.result\[0\]\.windows\[0\]\.index/);
  assert.match(problems, /recorded: 0/);
  assert.match(problems, /actual:   "0"/);
  assert.match(problems, /\.name/);
  assert.deepEqual(diffJson({ a: 1 }, { a: 1 }), []);
});

test("events: chain order is compared exactly, extra keys are allowed, a missing key or a changed payload shape fails", () => {
  const frames = [
    { kind: "runningSet", payload: { sessions: [], epoch: "e" } },
    { kind: "stream", sub: "running", sessionId: "s", payload: { running: true } },
    { kind: "stream", sub: "flush", sessionId: "s", payload: { text: "hi" } },
    { kind: "stream", sub: "turnComplete", sessionId: "s", payload: {} },
  ];
  const rec = summarizeEvents(frames).value;
  assert.deepEqual(rec.chain, ["runningSet", "stream/running", "stream/flush", "stream/turnComplete"]);
  const same = summarizeEvents([...frames, { kind: "status", payload: [] }]);
  assert.deepEqual(compareEvents(rec, same.value, same.samples), []);
  const swapped = summarizeEvents([frames[0], frames[2], frames[1], frames[3]]);
  assert.match(compareEvents(rec, swapped.value, swapped.samples).join("\n"), /event order/);
  const missing = summarizeEvents(frames.slice(0, 3));
  assert.match(compareEvents(rec, missing.value, missing.samples).join("\n"), /no longer sent: stream\/turnComplete/);
  const retyped = summarizeEvents(frames.map((f) => (f.sub === "flush" ? { ...f, payload: { text: 5 } } : f)));
  assert.match(compareEvents(rec, retyped.value, retyped.samples).join("\n"), /payload of stream\/flush changed shape/);
  assert.equal(keyOf({ kind: "opencode", payload: { type: "x" } }), "opencode");
});
