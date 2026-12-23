import { test } from "node:test";
import assert from "node:assert/strict";
import { meteredRows } from "./metered.mjs";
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
  assert.deepEqual(names(meteredRows({ models: [model("openrouter", "o")], snapshots })), ["openrouter · o"]);
});
