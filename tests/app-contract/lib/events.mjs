// events.mjs — what the suite records about an /events (or /pty) stream, and how it is compared.
//
// An /events stream is noisy: the same frame repeats, unrelated frames interleave, opencode's own events carry ids and clocks. The
// contract the apps depend on is narrower, so a stream is reduced to:
//   chain     the order in which the frames the apps' state machines are ORDER-sensitive about FIRST appear (CHAIN below);
//             compared exactly
//   present   every key (kind, `stream/<sub>`) that appeared; the recording's keys must ALL appear again (extra keys are allowed)
//   opencode  the sorted set of raw `opencode/<type>` events that appeared (same ⊆ rule)
//   shapes    per key, the JSON schema (types + required keys, extra keys allowed) of the payload — validated against what the
//             replay saw; the frame ENVELOPE (kind / sub / sessionId) is part of it
// A case that cares about a VALUE in a payload (the streamed text, a tool's output) asserts it with ctx.expect.

import { inferSchema, mergeSchemas, nullable, validateAgainst } from "./schema.mjs";

/** The order-sensitive frames, in the order a turn must produce them. */
export const CHAIN = [
  "runningSet",
  "stream/running",
  "stream/toolStarted",
  "stream/toolOutput",
  "stream/toolEnded",
  "stream/questions",
  "stream/flush",
  "stream/turnComplete",
];

export const keyOf = (f) => {
  if (!f || typeof f !== "object") return "(unparsed)";
  if (f.kind === "stream") return `stream/${f.sub}`;
  if (f.kind === "opencode") return "opencode";
  return String(f.kind ?? f.type ?? "(no kind)");
};

/** Frames kept for comparison: everything but heartbeats (liveness noise). */
const noise = new Set(["heartbeat", "(unparsed)"]);

/** The frame as a client receives it (envelope + payload), with binary frames described by their size only. */
const shapeSource = (f) => ({ kind: f.kind, ...(f.sub !== undefined ? { sub: f.sub } : {}), ...(f.sessionId !== undefined ? { sessionId: typeof f.sessionId } : {}), ...(f.payload !== undefined ? { payload: f.payload } : {}) });

/** Reduce raw frames to the recorded summary + the in-memory samples used for shape validation on replay. */
export function summarizeEvents(frames, { chain = CHAIN, only = null } = {}) {
  const present = new Set();
  const order = [];
  const types = new Set();
  const shapes = {};
  const samples = {};
  for (const f of frames) {
    const k = keyOf(f);
    if (noise.has(k)) continue;
    if (only && !only(k, f)) continue;
    present.add(k);
    if (chain.includes(k) && !order.includes(k)) order.push(k);
    if (k === "opencode") types.add(String(f.payload?.type ?? "?"));
    const key = k === "opencode" ? `opencode/${f.payload?.type}` : k;
    const sch = inferSchema(shapeSource(f));
    shapes[key] = mergeSchemas(shapes[key], sch);
    (samples[key] ??= []).push(shapeSource(f));
  }
  for (const k of Object.keys(shapes)) shapes[k] = nullable(shapes[k]);
  const value = { chain: order, present: [...present].sort(), opencode: [...types].sort(), shapes };
  return { value, samples };
}

/** Compare a replayed summary with the recorded one. @returns {string[]} problems */
export function compareEvents(recorded, actual, samples) {
  const out = [];
  if (JSON.stringify(recorded.chain) !== JSON.stringify(actual.chain)) out.push(`event order: recorded ${recorded.chain.join(" → ")}\n      actual   ${actual.chain.join(" → ")}`);
  const missing = recorded.present.filter((k) => !actual.present.includes(k));
  if (missing.length) out.push(`events no longer sent: ${missing.join(", ")}`);
  const missingTypes = recorded.opencode.filter((t) => !actual.opencode.includes(t));
  if (missingTypes.length) out.push(`raw opencode events no longer relayed: ${missingTypes.join(", ")}`);
  for (const [key, schema] of Object.entries(recorded.shapes)) {
    for (const sample of samples[key] ?? []) {
      const errs = validateAgainst(schema, sample);
      if (errs.length) {
        out.push(`payload of ${key} changed shape:\n        ${errs.join("\n        ")}`);
        break;
      }
    }
  }
  return out;
}
