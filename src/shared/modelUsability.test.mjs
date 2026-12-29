// modelUsability.mjs — the builders of what `modelUsability` reads, and the plan's exhaustion check. (The health
// exclusions and the reset time are in src/server/backgroundModelRunner.usable.test.mjs.)

import { test } from "node:test";
import assert from "node:assert/strict";
import { modelUsability, applicableLiveWindows, accountsFromSnapshots, healthFor, endpointHealthFor } from "./modelUsability.mjs";

const session = { kind: "session", pct: 10 };
const weekly = { kind: "weekly", pct: 20 };
const fableCap = { kind: "weekly_scoped:fable", scope: "Fable", pct: 100 };
const modelsOnly = { kind: "weekly", pct: 50, models: ["opus"] };
const account = {
  kind: "subscription",
  windows: [session, weekly, fableCap, modelsOnly, { kind: "weekly", pct: 99, stale: true }, { kind: "weekly_scoped:x", scope: "Fable", pct: 5, active: false }],
};

test("applicableLiveWindows drops stale, inactive and other models' caps; reads modelID ?? id", () => {
  assert.deepEqual(applicableLiveWindows(account, { modelID: "claude-fable-5" }), [session, weekly, fableCap]);
  assert.deepEqual(applicableLiveWindows(account, { id: "claude-opus-5-5" }), [session, weekly, modelsOnly]);
  assert.deepEqual(applicableLiveWindows(account, { modelID: "claude-sonnet-5" }), [session, weekly]);
  assert.deepEqual(applicableLiveWindows(account, {}), [session, weekly]);
  assert.deepEqual(applicableLiveWindows(null, { id: "x" }), []);
});

const usable = (id, acct) => modelUsability({ providerID: "a", id }, { accounts: { a: acct } }, 0).usable;

test("a full model-scoped cap stops only the model it names", () => {
  const capped = { kind: "subscription", windows: [{ pct: 10 }, fableCap] };
  assert.equal(usable("claude-fable-5", capped), false);
  assert.equal(usable("claude-opus-5-5", capped), true);
});

test("an account flagged exhausted, or a credit balance at or below zero, takes no turn", () => {
  assert.equal(usable("m", { kind: "subscription", exhausted: true }), false);
  assert.equal(usable("m", { kind: "credit", balance: 0 }), false);
  assert.equal(usable("m", { kind: "credit", balance: -0.57 }), false);
  assert.equal(usable("m", { kind: "credit", balance: 0.01 }), true);
  assert.equal(usable("m", { kind: "credit" }), true);
});

test("accountsFromSnapshots maps each snapshot to all the providerIDs it covers", () => {
  const accounts = accountsFromSnapshots([
    { provider: "claude", providerIDs: ["anthropic"], balance: -2, overagePrice: 0.25, exhausted: true, windows: [{ pct: 90 }] },
    { provider: "codex", providerIDs: ["openai"], windows: [{ pct: 10 }] },
  ]);
  assert.deepEqual(accounts, {
    anthropic: { kind: "subscription", windows: [{ pct: 90 }], balance: -2, overagePrice: 0.25, exhausted: true },
    openai: { kind: "subscription", windows: [{ pct: 10 }] },
  });
});

test("accountsFromSnapshots reads the DECLARED account kind, never the balance inference (5e)", () => {
  // A subscription that also reports a credit balance (codex) must stay a
  // subscription — it must not be read as prepaid credit.
  const accounts = accountsFromSnapshots([
    { provider: "codex", providerIDs: ["openai"], kind: "subscription", balance: 14.2, windows: [{ pct: 20 }] },
    { provider: "openrouter", providerIDs: ["openrouter"], kind: "credit", balance: -0.07, windows: [] },
    { provider: "legacy", providerIDs: ["legacy"], balance: 5, windows: [] },
  ]);
  assert.equal(accounts.openai.kind, "subscription");
  assert.equal(accounts.openai.balance, 14.2);
  assert.equal(accounts.openrouter.kind, "credit");
  // No declared kind + balance-only → credit (the only safe inference).
  assert.equal(accounts.legacy.kind, "credit");
});

test("accountsFromSnapshots skips snapshots with no providerIDs and malformed rows", () => {
  assert.deepEqual(accountsFromSnapshots([{ provider: "x", balance: 1 }, null, "nope"]), {});
});

test("healthFor maps providerIDs through the state function, guarding a throwing reader", () => {
  let calls = 0;
  const health = healthFor(["anthropic", "openai", "bad", ""], (pid) => {
    calls += 1;
    if (pid === "bad") throw new Error("boom");
    return pid === "anthropic" ? "out-of-credit" : "ok";
  });
  assert.deepEqual(health, { anthropic: "out-of-credit", openai: "ok" });
  assert.ok(calls >= 3, "must still query the live providers");
});

test("endpointHealthFor keys states by endpointKey and guards a throwing snapshot reader", () => {
  const endpoints = [{ providerID: "a", id: "m1" }, { providerID: "b", id: "m2" }];
  const snap = () => ({ "a/m1": "dead", "b/m2": "unproven" });
  // The map carries the register's RESOLVED view (soft states included);
  // exclusion vs deprioritisation is `modelUsability`'s read of the state string.
  assert.deepEqual(endpointHealthFor(endpoints, snap), { "a/m1": "dead", "b/m2": "unproven" });
  assert.deepEqual(endpointHealthFor(endpoints, () => { throw new Error("boom"); }), {}, "a throwing reader degrades to permissive");
  assert.deepEqual(endpointHealthFor(endpoints, null), {}, "no reader wired → permissive");
});

test("healthFor is empty when no state reader is wired", () => {
  assert.deepEqual(healthFor(["anthropic"], null), {});
});
