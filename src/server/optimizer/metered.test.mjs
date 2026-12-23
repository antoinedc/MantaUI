import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { meteredRows } from "./metered.mjs";
import { readDescriptor } from "../../shared/accountDescriptor.mjs";
const openrouter = JSON.parse(readFileSync(new URL("../accountDescriptors/openrouter.json", import.meta.url), "utf8"));
const model = (providerID, id) => ({ providerID, id, cost: { input: 2, output: 10 } });

// The poller's snapshot shape: the reader's name plus the provider ids it covers.
const snap = (provider, providerIDs, extra = {}) => ({
  provider,
  providerIDs,
  kind: "subscription",
  windows: [{ kind: "weekly", label: "7d", pct: 10 }],
  ...extra,
});

const names = (rows) => rows.map((r) => r.name);

test("models of every provider id a plan reader covers are not listed as pay-per-token", () => {
  const models = [
    model("anthropic", "a"),
    model("openai", "b"),
    model("kimi-for-coding", "k"),
    model("mistral", "m"),
  ];
  const rows = meteredRows({ models, snapshots: [
    snap("claude", ["anthropic"]),
    snap("codex", ["openai"]),
    snap("kimi", ["kimi-for-coding"]),
  ] });
  assert.deepEqual(names(rows), ["mistral · m"]);
});

test("a plan whose windows are all out of force still covers its models", () => {
  const snapshots = [snap("claude", ["anthropic"], { windows: [{ kind: "session", label: "5h", pct: 0, active: false }] })];
  assert.deepEqual(meteredRows({ models: [model("anthropic", "a")], snapshots }), []);
});

test("a balance-only account (no window) keeps its pay-per-token rows", () => {
  const snapshots = [{ provider: "openrouter", providerIDs: ["openrouter"], kind: "credit", windows: [], balance: 0 }];
  const rows = meteredRows({ models: [model("openrouter", "o")], snapshots });
  assert.deepEqual(names(rows), ["openrouter · o"]);
  assert.equal(rows[0].role, "pay-per-token endpoint · credit account");
});

test("a credit account with credits bought is listed, marked, beside pay-per-token rows; plans stay out", () => {
  // The shipped OpenRouter reader's own snapshot once credits are bought: a credit account WITH a window.
  const funded = readDescriptor(openrouter, { data: { total_credits: 10, total_usage: 2 } });
  assert.equal(funded.windows.length, 1);
  const rows = meteredRows({
    models: [model("openrouter", "o"), model("mistral", "m"), model("openai", "b")],
    // A plan that also reports a credit balance (codex) is still a plan.
    snapshots: [funded, snap("codex", ["openai"], { balance: 5 })],
  });
  assert.deepEqual(rows.map((r) => [r.name, r.role]), [
    ["openrouter · o", "pay-per-token endpoint · credit account"],
    ["mistral · m", "pay-per-token endpoint"],
  ]);
});

test("an account with a balance but no window, not declared credit, is listed unmarked", () => {
  const snapshots = [snap("codex", ["openai"], { windows: [], balance: 5 })];
  const rows = meteredRows({ models: [model("openai", "b")], snapshots });
  assert.deepEqual(rows.map((r) => [r.name, r.role]), [["openai · b", "pay-per-token endpoint"]]);
});

test("only the eight most expensive are listed, most expensive first", () => {
  // Each model's price grows with its number; given out of order.
  const models = [3, 9, 1, 7, 5, 2, 8, 4, 6].map((n) => ({
    providerID: "mistral",
    id: `m${n}`,
    cost: { input: n, output: n },
  }));
  assert.deepEqual(
    names(meteredRows({ models })),
    [9, 8, 7, 6, 5, 4, 3, 2].map((n) => `mistral · m${n}`),
  );
});
