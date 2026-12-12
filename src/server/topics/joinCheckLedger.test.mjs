import { test } from "node:test";
import assert from "node:assert/strict";
import { createJoinCheck } from "./wiring.mjs";
import { MODEL_CAPS } from "./modelPass.mjs";

const NOW = Date.UTC(2026, 11, 12, 9, 0, 0);
const memStore = () => {
  const days = new Map();
  return {
    days,
    modelUsage: (day) => ({ calls: days.get(day)?.calls ?? 0 }),
    addModelUsage: (day, u) => days.set(day, { calls: (days.get(day)?.calls ?? 0) + u.calls, inTokens: u.inTokens, outTokens: u.outTokens }),
  };
};

test("a join check books one call in the topics' daily ledger and returns the model's text", async () => {
  const store = memStore();
  const seen = [];
  const check = createJoinCheck({ store, now: () => NOW, oneShot: async (a) => (seen.push(a), { text: "new", inTokens: 120, outTokens: 1 }) });
  const signal = new AbortController().signal;
  assert.equal(await check({ instruction: "q", sessionId: "ses_a", signal }), "new");
  assert.deepEqual(seen, [{ instruction: "q", sessionId: "ses_a", signal }]);
  assert.deepEqual(store.days.get("2026-12-12"), { calls: 1, inTokens: 120, outTokens: 1 });
});

test("over the daily call cap the check refuses without asking the model; a failed call is not booked", async () => {
  const store = memStore();
  store.days.set("2026-12-12", { calls: MODEL_CAPS.callsPerDay });
  let asked = 0;
  const check = createJoinCheck({ store, now: () => NOW, oneShot: async () => (asked++, { text: "new", inTokens: 1, outTokens: 1 }) });
  await assert.rejects(check({ instruction: "q", sessionId: null }), /calls per day/);
  assert.equal(asked, 0);
  const store2 = memStore();
  const failing = createJoinCheck({ store: store2, now: () => NOW, oneShot: async () => { throw new Error("background budget"); } });
  await assert.rejects(failing({ instruction: "q", sessionId: null }), /background budget/);
  assert.equal(store2.days.size, 0);
});
