// Shared helpers for the reducer tests and the simulation. Not part of the package API.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validate } from "./frames.mjs";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/frames.valid.json", import.meta.url), "utf8"));
export const OFFER_PARAMS = fixtures.offer.body.params;
export const GIT = fixtures["job.result"].body.git;

/** Every frame a reducer emits must pass `validate` (as a draft). Returns the effects for chaining. */
export function checkEffects(effects) {
  for (const e of effects) {
    if (e.send) {
      const r = validate(e.send, { draft: true });
      assert.equal(r.ok, true, `reducer emitted an invalid frame ${JSON.stringify(e.send)}: ${r.error}`);
      assert.equal(r.unknown, undefined, `reducer emitted unknown type ${e.send.type}`);
    }
  }
  return effects;
}

/** Run one event through a reducer, checking emitted frames. */
export function stepWith(reduce) {
  return (state, event) => {
    const out = reduce(state, event);
    checkEffects(out.effects);
    return out;
  };
}

export const frame = (type, body) => ({ kind: "frame", frame: { v: 1, type, body } });
export const sends = (effects) => effects.filter((e) => e.send).map((e) => e.send);
export const without = (effects, key) => effects.filter((e) => !(key in e));
export const only = (effects, key) => effects.filter((e) => key in e).map((e) => e[key]);
