// The hidden-work rule (spec 2026-12-29-no-auto-model §5 and §9 item 9), table-driven. Pure.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseHiddenModel, providerState } from "./hiddenWorkModel.mjs";

const m = (key, over = {}) => {
  const [providerID, modelID] = key.split("/");
  return { key, providerID, modelID, tier: "balanced", context: 200_000, writesText: true, usable: true, atLimit: false, reason: null, price: 1, ...over };
};
const limited = { usable: false, atLimit: true, reason: "plan usage limit reached" };
const signedOut = { usable: false, reason: "account unauthorized" };

const LIGHT = { tier: "nano", contextBudget: 8000 };
const STANDARD = { tier: "mid", contextBudget: 12000 };
const STRONG = { tier: "deep", contextBudget: 24000 };
const STRICT = { ...STRONG, strict: true };

const CASES = [
  {
    name: "among models of equal strength the user's order wins over price",
    candidates: [m("a/x", { price: 10 }), m("b/y", { price: 1 })],
    need: STANDARD,
    model: "a/x",
  },
  {
    name: "the first provider with a right-sized model wins, though a lower one is cheaper",
    candidates: [m("a/x", { price: 10 }), m("b/y", { price: 1 }), m("b/small", { tier: "fast" })],
    need: STANDARD,
    model: "a/x",
  },
  {
    name: "a provider that only has stronger models is passed over for one with the right size",
    candidates: [m("a/big", { tier: "deep" }), m("b/y")],
    need: STANDARD,
    model: "b/y",
    passedOver: [{ providerID: "a", reason: "only-stronger" }],
  },
  {
    name: "no provider has the right size: the smallest stronger strength, then the user's order",
    candidates: [m("a/deep", { tier: "deep" }), m("b/mid")],
    need: LIGHT,
    model: "b/mid",
    passedOver: [{ providerID: "a", reason: "only-stronger" }],
  },
  {
    name: "only stronger models exist: the job still runs, on the first provider in the order",
    candidates: [m("a/deep", { tier: "deep", price: 9 }), m("b/deep", { tier: "deep", price: 1 })],
    need: LIGHT,
    model: "a/deep",
  },
  {
    name: "its strong model is at the limit, a small one works: the reason is the limit",
    candidates: [m("a/deep", { tier: "deep", ...limited }), m("a/small", { tier: "fast" }), m("b/deep", { tier: "deep" })],
    need: STRONG,
    model: "b/deep",
    passedOver: [{ providerID: "a", reason: "at-limit" }],
  },
  {
    name: "its right-sized model is at the limit, a stronger one works: the reason is the limit",
    candidates: [m("a/mid", limited), m("a/deep", { tier: "deep" }), m("b/mid")],
    need: STANDARD,
    model: "b/mid",
    passedOver: [{ providerID: "a", reason: "at-limit" }],
  },
  {
    name: "its right-sized model can't hold the job, a stronger one can: the reason is the context",
    candidates: [m("a/mid", { context: null }), m("a/deep", { tier: "deep" }), m("b/mid")],
    need: STANDARD,
    model: "b/mid",
    passedOver: [{ providerID: "a", reason: "context" }],
  },
  {
    name: "standard work takes a standard model over a stronger one of the same provider",
    candidates: [m("a/deep", { tier: "deep", price: 0.1 }), m("a/mid", { price: 5 })],
    need: STANDARD,
    model: "a/mid",
  },
  {
    name: "inside a provider: the cheapest, unpriced last, then the id",
    candidates: [m("a/none", { price: null }), m("a/dear", { price: 3 }), m("a/c2", { price: 2 }), m("a/c1", { price: 2 })],
    need: STANDARD,
    model: "a/c1",
  },
  {
    name: "a model the guide doesn't know is light, after a known one of the same provider",
    candidates: [m("a/unknown", { tier: null, price: 0 }), m("a/known", { tier: "fast" })],
    need: LIGHT,
    model: "a/known",
  },
  {
    name: "an unknown model does light work",
    candidates: [m("a/unknown", { tier: null }), m("b/deep", { tier: "deep" })],
    need: LIGHT,
    model: "a/unknown",
  },
  {
    name: "an unknown model does no standard work while a standard one is there",
    candidates: [m("a/unknown", { tier: null }), m("b/mid")],
    need: STANDARD,
    model: "b/mid",
    passedOver: [{ providerID: "a", reason: "not-strong-enough" }],
  },
  {
    name: "at-limit and signed-out providers are passed over and named",
    candidates: [m("a/x", limited), m("b/y", signedOut), m("c/z")],
    order: ["a", "b", "nothing-ticked", "c"],
    need: STANDARD,
    model: "c/z",
    passedOver: [
      { providerID: "a", reason: "at-limit" },
      { providerID: "b", reason: "signed-out" },
      { providerID: "nothing-ticked", reason: "no-model" },
    ],
  },
  {
    name: "a context too small or unknown for the budget is passed over (1.25 × the budget)",
    candidates: [m("a/small", { context: 29_999 }), m("b/unknown", { context: null }), m("c/ok", { context: 30_000 })],
    need: { ...STRONG, tier: "mid" },
    model: "c/ok",
    passedOver: [
      { providerID: "a", reason: "context" },
      { providerID: "b", reason: "context" },
    ],
  },
  {
    name: "a model that writes no text never runs",
    candidates: [m("a/image", { writesText: false }), m("b/y")],
    need: STANDARD,
    model: "b/y",
    passedOver: [{ providerID: "a", reason: "no-model" }],
  },
  {
    name: "not strict: one strength lower, marked weaker",
    candidates: [m("a/small", { tier: "fast" }), m("b/mid")],
    need: STRONG,
    model: "b/mid",
    weaker: true,
    passedOver: [{ providerID: "a", reason: "not-strong-enough" }],
  },
  {
    name: "not strict: only one strength lower",
    candidates: [m("a/small", { tier: "fast" })],
    need: STRONG,
    refusal: "no-qualifying-model",
  },
  {
    name: "strict never goes weaker",
    candidates: [m("a/mid")],
    need: STRICT,
    refusal: "no-qualifying-model",
  },
  {
    name: "limits removed every candidate",
    candidates: [m("a/deep", { tier: "deep", ...limited })],
    need: STRICT,
    refusal: "no-healthy-endpoint",
  },
  {
    name: "an excluded model is not picked",
    candidates: [m("a/x"), m("b/y")],
    need: STANDARD,
    exclude: ["a/x"],
    model: "b/y",
  },
];

for (const c of CASES) {
  test(c.name, () => {
    const order = c.order ?? [...new Set(c.candidates.map((x) => x.providerID))];
    const input = { candidates: c.candidates, order, need: c.need, exclude: c.exclude };
    const out = chooseHiddenModel(input);
    assert.equal(out.model?.key ?? null, c.model ?? null);
    assert.equal(out.weaker, c.weaker === true);
    assert.equal(out.refusal?.code, c.refusal);
    if (c.passedOver) assert.deepEqual(out.passedOver, c.passedOver);
    assert.deepEqual(chooseHiddenModel(input), out, "same input, same answer");
    assert.deepEqual(chooseHiddenModel({ ...input, candidates: [...c.candidates].reverse() }).model?.key ?? null, c.model ?? null);
  });
}

test("a health refusal names what a probe may try, and says when health alone did it", () => {
  const out = chooseHiddenModel({
    candidates: [m("a/x", limited), m("b/y", { usable: false, reason: "endpoint dead" })],
    order: ["a", "b"],
    need: STANDARD,
  });
  assert.deepEqual(out.refusal, { code: "no-healthy-endpoint", excluded: ["b/y"], healthOnly: false });
});

test("providerState: the reason a provider can't run", () => {
  assert.equal(providerState([]), "no-model");
  assert.equal(providerState([m("a/x", limited), m("a/y")]), "ready");
  assert.equal(providerState([m("a/x", { usable: false, reason: "account out-of-credit" })]), "no-credit");
  assert.equal(providerState([m("a/x", { usable: false, reason: "endpoint dead" })]), "unavailable");
});
