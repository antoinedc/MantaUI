// hiddenWorkModel.mjs — which model does one of Manta's hidden jobs (checks, grading, notes, curation), following the user's
// own provider order (spec 2026-12-29-no-auto-model §5). Pure: the same input gives the same answer. No I/O, no clock, no
// provider NAME.

import { tierRank } from "../shared/modelGuide.mjs";

/** A task class's tier → the strength the wire contract names. */
export const STRENGTH = Object.freeze({ nano: "light", mid: "standard", deep: "strong" });
const NEED_RANK = Object.freeze({ nano: 0, mid: 1, deep: 2 });
/** A model's known context has to hold the job's budget with this much room. */
const CONTEXT_ROOM = 1.25;

const PLAN_LIMIT = "plan usage limit reached";
// A model the guide doesn't know counts as light.
const rankOf = (c) => (c.tier ? tierRank(c.tier) : 0);
const fits = (c, budget) => !budget || (typeof c.context === "number" && c.context >= CONTEXT_ROOM * budget);

/** Why a provider can or can't run anything now, from its ticked models. */
export function providerState(rows) {
  if (rows.length === 0) return "no-model";
  if (rows.some((r) => r.usable)) return "ready";
  if (rows.some((r) => r.atLimit)) return "at-limit";
  if (rows.some((r) => r.reason === "account unauthorized")) return "signed-out";
  if (rows.some((r) => r.reason === "account out-of-credit")) return "no-credit";
  return "unavailable";
}

/**
 * @typedef {{ key: string, providerID: string, modelID: string, tier: string|null, context: number|null, writesText: boolean,
 *   usable: boolean, atLimit: boolean, reason: string|null, price: number|null }} HiddenCandidate
 *   `candidates` are the models the user ticked for background work; `price` is the blended list price.
 *
 * @param {object} a
 * @param {HiddenCandidate[]} a.candidates
 * @param {string[]} a.order  connected provider ids, in effective order
 * @param {{ tier: string, contextBudget?: number, strict?: boolean }} a.need
 * @param {string[]} [a.exclude]  "provider/model" keys that must not be picked (failover, the model being checked)
 */
export function chooseHiddenModel({ candidates, order, need, exclude = [] }) {
  const excluded = new Set(exclude);
  const position = (id) => {
    const i = order.indexOf(id);
    return i < 0 ? order.length : i;
  };
  // Lowest sufficient strength, then the user's order; inside a provider: known before unknown, cheapest (unpriced last), id.
  // (The first two keys are the whole "right size before order" decision.)
  const compare = (a, b) =>
    rankOf(a) - rankOf(b) ||
    position(a.providerID) - position(b.providerID) ||
    Number(!a.tier) - Number(!b.tier) ||
    (a.price ?? Infinity) - (b.price ?? Infinity) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  const needRank = NEED_RANK[need.tier];
  const able = candidates.filter((c) => c.writesText && fits(c, need.contextBudget) && !excluded.has(c.key));
  const runnable = able.filter((c) => c.usable);
  const best = (floor) => runnable.filter((c) => rankOf(c) >= floor).sort(compare)[0] ?? null;
  // A class that isn't strict may go one strength lower when nothing is strong enough.
  const floor = need.strict || needRank === 0 ? needRank : needRank - 1;
  const chosen = best(needRank) ?? best(floor);

  const passedOver = order.slice(0, chosen ? position(chosen.providerID) : order.length).map((providerID) => {
    const ticked = candidates.filter((c) => c.providerID === providerID && c.writesText);
    const state = providerState(ticked);
    if (state !== "ready") return { providerID, reason: state };
    const wanted = chosen ? Math.min(needRank, rankOf(chosen)) : floor;
    const strong = ticked.filter((c) => rankOf(c) >= wanted);
    if (strong.length === 0) return { providerID, reason: "not-strong-enough" };
    // Its models that would have won, had they been able to run this job: what held them back is the reason.
    const wouldWin = chosen && rankOf(chosen) >= needRank ? strong.filter((c) => rankOf(c) <= rankOf(chosen)) : strong;
    if (wouldWin.length === 0) return { providerID, reason: "only-stronger" };
    const held = providerState(wouldWin);
    return { providerID, reason: held === "ready" ? "context" : held };
  });

  if (chosen) return { model: chosen, weaker: rankOf(chosen) < needRank, passedOver };

  // Nothing: did health or limits remove every candidate, or was there never one?
  const down = able.filter((c) => !c.usable && rankOf(c) >= floor);
  return {
    model: null,
    weaker: false,
    passedOver,
    refusal: down.length
      ? {
          code: "no-healthy-endpoint",
          excluded: down.filter((c) => c.reason !== PLAN_LIMIT).map((c) => c.key),
          healthOnly: down.every((c) => c.reason !== PLAN_LIMIT),
        }
      : { code: "no-qualifying-model" },
  };
}
