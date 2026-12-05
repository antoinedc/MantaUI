// modelCatalog.test.mjs — unit tests for the box-side model catalogue.
//
// Pure matching runs against a checked-in fixture (a trimmed subset of
// models.json), never the network. The I/O tests stub `fetchImpl` and point
// each controller at its own `cachePath` inside MANTA_STATE_HOME, so a fetch
// failure / cache-hit exercise writes nothing outside the sandbox.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sep } from "node:path";
import { stateHome, statePath } from "../shared/paths.mjs";
import {
  CACHE_PATH,
  normalize,
  normalizePayload,
  createModelIndex,
  createModelCatalogController,
  startModelCatalogPoller,
  lookupModel,
  matchModel,
  allModels,
  buildPriceMap,
  catalogContextLimit,
} from "./modelCatalog.mjs";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/modelCatalog.fixture.json", import.meta.url), "utf-8"),
);

// A minimal fetch stub: `ok`/`status` control the response contract, `json`
// the body. Enough for refresh() without a network connection.
function stubFetch({ ok = true, status = 200, body = FIXTURE } = {}) {
  return async () => ({ ok, status, json: async () => body });
}

function failingFetch(message = "boom") {
  return async () => {
    throw new Error(message);
  };
}

const ORNITH_SIZES = ["9B", "31B", "35B", "397B"];

// ---------------------------------------------------------------------------
// Pure matching — driven by the three real cases from the issue
// ---------------------------------------------------------------------------

test("matchModel resolves an opaque local id to its exact catalogue entry", () => {
  const index = createModelIndex(FIXTURE);
  const res = index.matchModel("qwen3.6-27b");
  assert.equal(res.kind, "exact");
  assert.equal(res.candidates.length, 1);
  assert.equal(res.candidates[0].id, "qwen/qwen3.6-27b");
});

test("catalogContextLimit: the context window of the one catalogue entry a model id matches; none when it is unknown or ambiguous", () => {
  const index = createModelIndex(FIXTURE);
  assert.equal(catalogContextLimit("qwen3.6-27b", index.matchModel), 131072, "an exact match gives the entry's own window");
  assert.equal(catalogContextLimit("chutes/Ornith-397B", index.matchModel), 262144, "a catalogue id too");
  assert.equal(catalogContextLimit("ornith", index.matchModel), null, "several sizes: never pick one");
  assert.equal(catalogContextLimit("default", index.matchModel), null, "unidentifiable");
  // no word in the id decides anything: a made-up id with a 'mini' / 'opus' in it is simply not listed
  for (const id of ["acme-mini-1", "acme-opus-9", "acme-flash"]) assert.equal(catalogContextLimit(id, index.matchModel), null, id);
  // a lookalike the matcher only infers ("probable") is not the catalogue entry: no window
  assert.equal(catalogContextLimit("x", () => ({ kind: "exact", confidence: "probable", candidates: [{ limit: { context: 200000 } }] })), null);
  assert.equal(catalogContextLimit("x", () => ({ kind: "exact", confidence: "certain", candidates: [{ limit: { context: 200000 } }] })), 200000);
  assert.equal(catalogContextLimit("", index.matchModel), null);
  assert.equal(catalogContextLimit(undefined, index.matchModel), null);
  // an entry with no usable window is no answer
  const odd = createModelIndex([{ id: "acme/odd-1", name: "Odd 1", family: "odd", limit: { context: 0 } }]);
  assert.equal(catalogContextLimit("acme/odd-1", odd.matchModel), null);
  // a matcher that fails is no answer either, never an exception
  assert.equal(catalogContextLimit("x", () => { throw new Error("boom"); }), null);
});

test("matchModel returns every same-family size rather than guessing (ambiguous)", () => {
  const index = createModelIndex(FIXTURE);
  const res = index.matchModel("ornith");
  assert.equal(res.kind, "ambiguous");
  const ids = res.candidates.map((e) => e.id).sort();
  assert.equal(ids.length, ORNITH_SIZES.length);
  for (const size of ORNITH_SIZES) {
    assert.ok(res.candidates.some((e) => e.name === `Ornith ${size}`), `missing Ornith ${size}`);
  }
  // Deliberately not collapsed to one candidate despite the size gap.
  assert.deepEqual(
    res.candidates.map((e) => e.family),
    Array(ORNITH_SIZES.length).fill("ornith"),
  );
});

test("matchModel reports none for a meaningless identifier", () => {
  const index = createModelIndex(FIXTURE);
  assert.deepEqual(index.matchModel("default"), { kind: "none", candidates: [] });
  // An unmatchable id behaves the same as the unsupported-catalogue case.
  assert.deepEqual(index.matchModel("not-a-real-model"), { kind: "none", candidates: [] });
});

test("matchModel is case-insensitive and normalises separators", () => {
  const index = createModelIndex(FIXTURE);
  assert.equal(index.matchModel("Qwen3.6-27B").kind, "exact");
  assert.equal(index.matchModel("qwen3-6_27b").kind, "exact");
  assert.equal(index.matchModel("qwen3.6 27b").kind, "exact");
  assert.equal(index.matchModel("ORNITH").kind, "ambiguous");
});

test("lookupModel finds a catalogue id, exact and normalised", () => {
  const index = createModelIndex(FIXTURE);
  assert.equal(index.lookupModel("minimax/MiniMax-M3")?.id, "minimax/MiniMax-M3");
  // Case/separator differences still resolve to the same entry.
  assert.equal(index.lookupModel("Minimax/minimax-m3")?.id, "minimax/MiniMax-M3");
  assert.equal(index.lookupModel("deepseek/deepseek-chat")?.id, "deepseek/deepseek-chat");
  assert.equal(index.lookupModel("does/not-exist"), null);
});

test("allModels returns the full catalogue and does not hand out the internal list", () => {
  const index = createModelIndex(FIXTURE);
  const all = index.allModels();
  assert.equal(all.length, FIXTURE.length);
  all.push({ id: "mutated" });
  assert.equal(index.allModels().length, FIXTURE.length, "mutation must not leak");
});

test("normalize collapses separators and case", () => {
  assert.equal(normalize("Qwen3.6-27B"), "qwen3-6-27b");
  assert.equal(normalize("qwen3.6_27b"), "qwen3-6-27b");
  // The `/` separator is preserved (BET-1303 5.1) so the vendor/model boundary
  // survives — this behaviour was the bug the old flattening encoded.
  assert.equal(normalize("minimax/MiniMax-M3"), "minimax/minimax-m3");
  assert.equal(normalize(" default "), "default");
});

test("normalizePayload accepts both the array and the id-keyed-object shape", () => {
  assert.equal(normalizePayload(FIXTURE).length, FIXTURE.length);
  const asObject = Object.fromEntries(FIXTURE.map((e) => [e.id, e]));
  const fromObject = normalizePayload(asObject);
  assert.equal(fromObject.length, FIXTURE.length);
  assert.ok(fromObject.every((e) => typeof e.id === "string"));
  // Preserves the id when the object value already carries one.
  assert.equal(normalizePayload({ "x/y": { ...FIXTURE[0], id: "override/id" } })[0].id, "override/id");
  // Garbage → empty, never throws.
  assert.deepEqual(normalizePayload(null), []);
  assert.deepEqual(normalizePayload("nope"), []);
});

// ---------------------------------------------------------------------------
// BET-1367: the price map (buildPriceMap) and its merge in refresh()
// ---------------------------------------------------------------------------

// A fetch stub that serves the catalogue from `catBody` and the price ledger
// from `priceBody` (differentiated by the api.json URL), so a merge test can
// drive each fetch independently without a network connection.
function stagedFetch({ catBody = FIXTURE, priceBody, priceOk = true } = {}) {
  return async (url) => {
    if (String(url).includes("api.json")) {
      return { ok: priceOk, status: priceOk ? 200 : 500, json: async () => priceBody };
    }
    return { ok: true, status: 200, json: async () => catBody };
  };
}

// Mirrors the REAL api.json shape: per-model fields live under `cost`, and the
// models object keys are INCONSISTENT across providers — `deepseek`/`qwen` use
// bare keys (`deepseek-chat`), `nvidia` uses qualified keys (`nvidia/…`), and
// resellers key THE SAME model under a cross-provider id (`deepseek/…` under a
// non-deepseek section). Neither cost placement nor key convention can be
// assumed, and the first-party rate must always win.
const PRICE_PAYLOAD = {
  qwen: {
    models: {
      "qwen3.6-27b": { cost: { input: 0.002, output: 0.006, cache_read: 0.001, cache_write: 0.00125 } },
    },
  },
  anthropic: {
    models: {
      "claude-opus-4-5": { cost: { input: 3, output: 15 } },
    },
  },
  deepseek: {
    models: {
      "deepseek-chat": { cost: { input: 0.4, output: 1.3 } },
    },
  },
  nvidia: {
    models: {
      // Qualified key under its own provider → used as-is.
      "nvidia/nemotron-3-ultra-550b-a55b": { cost: { input: 0.5, output: 2.2 } },
      // Qualified under a DIFFERENT provider (deepseek-ai) → reseller, skipped.
      "deepseek-ai/deepseek-v4-pro": { cost: { input: 1.0, output: 2.5 } },
    },
  },
  min: {
    models: {
      "neg-rate": { cost: { input: -1, output: 2 } }, // negative → undefined, never 0
      "non-num": { cost: { input: "x", output: 1 } },
      "tiered": { cost: { input: 2 }, tiers: { "1k": { input: 0.1 } }, context_over_200k: { input: 0.1 } },
    },
  },
};

test("buildPriceMap prices each entry's own first-party id (bare → prefixed, own-qualified → as-is, cross → skipped)", () => {
  const map = buildPriceMap(PRICE_PAYLOAD, new Set([
    "qwen/qwen3.6-27b", // bare object key → provider-prefixed
    "anthropic/claude-opus-4-5", // bare object key → provider-prefixed
    "deepseek/deepseek-chat", // bare object key → provider-prefixed
    "nvidia/nemotron-3-ultra-550b-a55b", // already its own provider's id
  ]));
  assert.deepEqual(map.get("qwen/qwen3.6-27b"), {
    input: 0.002,
    output: 0.006,
    cacheRead: 0.001,
    cacheWrite: 0.00125,
  });
  assert.deepEqual(map.get("anthropic/claude-opus-4-5"), { input: 3, output: 15 });
  assert.deepEqual(map.get("deepseek/deepseek-chat"), { input: 0.4, output: 1.3 });
  assert.deepEqual(map.get("nvidia/nemotron-3-ultra-550b-a55b"), { input: 0.5, output: 2.2 });
  // A cross-provider-qualified key never attaches any price.
  assert.equal(map.has("deepseek-ai/deepseek-v4-pro"), false);
  assert.equal(map.has("nvidia/deepseek-ai/deepseek-v4-pro"), false);
  // A knownId with no matching provider/model is simply absent.
  assert.equal(map.has("minimax/MiniMax-M3"), false);
});

test("buildPriceMap never lets a reseller's qualified key overwrite the first-party reference", () => {
  // The BET-1367 contamination case, with the real cited numbers: deepseek's
  // own page quotes `deepseek-v4-pro` at 0.435/0.87, but `novita-ai` (and many
  // resellers) also key `deepseek/deepseek-v4-pro` at 1.6/3.2. The landed
  // reference must be the FIRST-PARTY rate, never the reseller's — that is the
  // circularity the router's guard exists to prevent.
  const resellerPayload = {
    deepseek: {
      models: { "deepseek-v4-pro": { cost: { input: 0.435, output: 0.87, cache_read: 0.003625 } } },
    },
    "novita-ai": {
      models: { "deepseek/deepseek-v4-pro": { cost: { input: 1.6, output: 3.2 } } },
    },
  };
  const map = buildPriceMap(resellerPayload, new Set(["deepseek/deepseek-v4-pro"]));
  assert.deepEqual(map.get("deepseek/deepseek-v4-pro"), {
    input: 0.435,
    output: 0.87,
    cacheRead: 0.003625,
  });
  assert.equal(map.has("novita-ai/deepseek/deepseek-v4-pro"), false);
});

test("buildPriceMap drops tiers/context and maps unknown rates to undefined (never 0)", () => {
  const map = buildPriceMap(PRICE_PAYLOAD, new Set(["min/neg-rate", "min/non-num", "min/tiered"]));
  // Negative and non-numeric rates become undefined and are omitted, never 0.
  assert.deepEqual(map.get("min/neg-rate"), { output: 2 });
  assert.deepEqual(map.get("min/non-num"), { output: 1 });
  // tiers / context_over_200k rates are deliberately dropped.
  assert.deepEqual(map.get("min/tiered"), { input: 2 });
});

test("buildPriceMap empty payload yields an empty map", () => {
  assert.equal(buildPriceMap({}, new Set(["a/b"])).size, 0);
  assert.equal(buildPriceMap(null, new Set(["a/b"])).size, 0);
  assert.equal(buildPriceMap({ qwen: { models: {} } }, new Set(["qwen/x"])).size, 0);
});

test("refresh merges catalogue prices and never drops/re-keys entries", async () => {
  const cachePath = statePath("model-catalog.test-priced.json");
  const ctl = createModelCatalogController({
    fetchImpl: stagedFetch({ priceBody: PRICE_PAYLOAD }),
    cachePath,
  });
  const res = await ctl.refresh();
  assert.equal(res.ok, true);
  assert.equal(res.size, FIXTURE.length);
  // The qwen entry picked up its cost; ids and count are unchanged.
  const pricedEntry = ctl.lookupModel("qwen/qwen3.6-27b");
  assert.deepEqual(pricedEntry.cost, { input: 0.002, output: 0.006, cacheRead: 0.001, cacheWrite: 0.00125 });
  assert.equal(ctl.allModels().length, FIXTURE.length);
  assert.equal(ctl.lookupModel("minimax/MiniMax-M3").cost, undefined);
});

test("refresh does not overwrite an entry that already has a cost", async () => {
  const catBody = FIXTURE.map((e) =>
    e.id === "qwen/qwen3.6-27b" ? { ...e, cost: { input: 9, output: 9 } } : e,
  );
  const cachePath = statePath("model-catalog.test-preexisting.json");
  const ctl = createModelCatalogController({
    fetchImpl: stagedFetch({ catBody, priceBody: PRICE_PAYLOAD }),
    cachePath,
  });
  const res = await ctl.refresh();
  assert.equal(res.ok, true);
  assert.deepEqual(ctl.lookupModel("qwen/qwen3.6-27b").cost, { input: 9, output: 9 });
});

test("a failing price fetch leaves entries byte-identical to the models.json result", async () => {
  const cachePath = statePath("model-catalog.test-pricefail.json");
  const ctl = createModelCatalogController({
    fetchImpl: stagedFetch({ priceBody: PRICE_PAYLOAD, priceOk: false }),
    cachePath,
  });
  const res = await ctl.refresh();
  assert.equal(res.ok, true);
  assert.equal(res.size, FIXTURE.length);
  // Deep equality against the pristine fixture — the price-fetch failure must
  // not touch a single entry (this is the regression that matters).
  assert.deepEqual(ctl.allModels(), FIXTURE);
});

// ---------------------------------------------------------------------------
// Sticky trims §3.3: the optimizer's SEPARATE price cache
// ---------------------------------------------------------------------------

const TIERED_PAYLOAD = {
  openai: {
    models: {
      "gpt-6-sol": {
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.2,
          cache_write: 2.5,
          tiers: [{ input: 4, output: 15, cache_read: 0.4, cache_write: 5, tier: { type: "context", size: 272000 } }],
          context_over_200k: { input: 4, output: 15, cache_read: 0.4, cache_write: 5 },
        },
      },
    },
  },
  openrouter: {
    models: { "deepseek/deepseek-v4-flash": { cost: { input: 0.091, output: 0.182, cache_read: 0.0182 } } },
  },
};

test("a successful refresh also writes the raw provider-keyed cost records to the price cache (fetchedAt = now)", async () => {
  const cachePath = statePath("model-catalog.test-pc-ok.json");
  const pricesPath = statePath("model-prices.test-ok.json");
  const ctl = createModelCatalogController({
    fetchImpl: stagedFetch({ priceBody: TIERED_PAYLOAD }),
    cachePath,
    pricesPath,
    now: () => 1_700_000_123_456,
  });
  assert.equal((await ctl.refresh()).ok, true);
  const doc = JSON.parse(readFileSync(pricesPath, "utf-8"));
  assert.equal(doc.version, 1);
  assert.equal(doc.fetchedAt, 1_700_000_123_456);
  // tiers + context_over_200k survive, keyed exactly as api.json keys them
  assert.equal(doc.providers.openai["gpt-6-sol"].tiers[0].tier.size, 272000);
  assert.deepEqual(doc.providers.openai["gpt-6-sol"].context_over_200k.input, 4);
  assert.ok(doc.providers.openrouter["deepseek/deepseek-v4-flash"]);
  // routing behaviour is unchanged (the existing buildPriceMap merge still ran)
  assert.equal(ctl.allModels().length, FIXTURE.length);
});

test("price-cache fetchedAt advances only on a SUCCESSFUL validated api.json fetch", async () => {
  const pricesPath = statePath("model-prices.test-advance.json");
  let t = 1_000;
  const mk = (extra) =>
    createModelCatalogController({
      cachePath: statePath("model-catalog.test-pc-adv.json"),
      pricesPath,
      now: () => t,
      ...extra,
    });
  await mk({ fetchImpl: stagedFetch({ priceBody: TIERED_PAYLOAD }) }).refresh();
  assert.equal(JSON.parse(readFileSync(pricesPath, "utf-8")).fetchedAt, 1_000);

  t = 2_000;
  // HTTP failure on api.json → file (and its age) untouched
  await mk({ fetchImpl: stagedFetch({ priceBody: TIERED_PAYLOAD, priceOk: false }) }).refresh();
  assert.equal(JSON.parse(readFileSync(pricesPath, "utf-8")).fetchedAt, 1_000);

  // 200 but garbage (not an api.json shape) → not "validated" → untouched
  for (const bad of [[], "nope", {}, { a: { models: {} } }, null]) {
    await mk({ fetchImpl: stagedFetch({ priceBody: bad }) }).refresh();
    assert.equal(JSON.parse(readFileSync(pricesPath, "utf-8")).fetchedAt, 1_000, JSON.stringify(bad));
  }

  // models.json itself failing → the whole refresh fails; price cache untouched
  await mk({ fetchImpl: failingFetch() }).refresh();
  assert.equal(JSON.parse(readFileSync(pricesPath, "utf-8")).fetchedAt, 1_000);

  t = 3_000;
  await mk({ fetchImpl: stagedFetch({ priceBody: TIERED_PAYLOAD }) }).refresh();
  assert.equal(JSON.parse(readFileSync(pricesPath, "utf-8")).fetchedAt, 3_000);
});

test("a price-cache write failure never fails the catalogue refresh", async () => {
  const ctl = createModelCatalogController({
    fetchImpl: stagedFetch({ priceBody: TIERED_PAYLOAD }),
    cachePath: statePath("model-catalog.test-pc-wfail.json"),
    pricesPath: "/dev/null/cannot/write/here.json",
  });
  const res = await ctl.refresh();
  assert.equal(res.ok, true);
  assert.equal(res.size, FIXTURE.length);
});

// ---------------------------------------------------------------------------
// I/O: refresh → cache → degrade
// ---------------------------------------------------------------------------

test("a successful refresh serves the catalogue and writes a cache copy", async () => {
  const cachePath = statePath("model-catalog.test-success.json");
  const ctl = createModelCatalogController({ fetchImpl: stubFetch(), cachePath });
  const res = await ctl.refresh();
  assert.equal(res.ok, true);
  assert.equal(res.size, FIXTURE.length);
  assert.equal(ctl.status().supported, true);
  assert.equal(ctl.matchModel("ornith").kind, "ambiguous");
  // The last-good copy is on disk for the next boot.
  const onDisk = JSON.parse(readFileSync(cachePath, "utf-8"));
  assert.equal(onDisk.length, FIXTURE.length);
});

test("onRefreshed fires after a successful refresh only, and a throwing listener never fails the refresh", async () => {
  let fired = 0;
  const ok = createModelCatalogController({ fetchImpl: stubFetch(), cachePath: statePath("model-catalog.test-onrefreshed.json"), onRefreshed: () => { fired++; throw new Error("listener"); } });
  assert.equal((await ok.refresh()).ok, true);
  assert.equal(fired, 1);
  const bad = createModelCatalogController({ fetchImpl: failingFetch(), cachePath: statePath("model-catalog.test-onrefreshed-bad.json"), onRefreshed: () => { fired++; } });
  assert.equal((await bad.refresh()).ok, false);
  assert.equal(fired, 1);
});

test("a failed fetch degrades to the last good cached copy", async () => {
  const cachePath = statePath("model-catalog.test-cache.json");
  // Seed the cache the way a prior successful boot would have.
  const { writeJsonAtomic } = await import("./jsonStore.mjs");
  await writeJsonAtomic(cachePath, JSON.stringify(FIXTURE), { mode: 0o600 });

  const ctl = createModelCatalogController({ fetchImpl: failingFetch(), cachePath });
  assert.equal(ctl.status().supported, true, "cache is served before any refresh");
  const res = await ctl.refresh();
  assert.equal(res.ok, false);
  // The cache is intact and the matcher still answers.
  assert.equal(ctl.status().supported, true);
  assert.equal(ctl.matchModel("qwen3.6-27b").kind, "exact");
  assert.equal(ctl.matchModel("ornith").kind, "ambiguous");
});

test("no cache + failed fetch → { supported:false }, never throws", async () => {
  const cachePath = statePath("model-catalog.test-none.json"); // does not exist
  const ctl = createModelCatalogController({ fetchImpl: failingFetch(), cachePath });
  assert.equal(ctl.status().supported, false);
  const res = await ctl.refresh();
  assert.equal(res.ok, false);
  assert.equal(ctl.status().supported, false);
  assert.deepEqual(ctl.allModels(), []);
  assert.deepEqual(ctl.matchModel("anything"), { kind: "none", candidates: [] });
});

test("a failed refresh never blanks a catalogue already held in memory", async () => {
  const cachePath = statePath("model-catalog.test-blank.json");
  const ok = createModelCatalogController({ fetchImpl: stubFetch(), cachePath });
  await ok.refresh();
  assert.equal(ok.status().supported, true);
  // Flip the catalogue's source to a failing fetch on the SAME cache path:
  // the in-memory catalogue must survive a later failed refresh.
  const ctl = createModelCatalogController({ fetchImpl: failingFetch(), cachePath });
  assert.equal(ctl.status().supported, true, "booted from the on-disk copy");
  const res = await ctl.refresh();
  assert.equal(res.ok, false);
  assert.equal(ctl.status().supported, true, "failed refresh keeps the good copy");
  assert.equal(ctl.matchModel("ornith").kind, "ambiguous");
});

test("a poller refresh is visible through the module-level allModels() — ONE catalogue (BET-1272)", async () => {
  // Regression: startModelCatalogPoller used to build a SECOND, unrelated
  // controller, so the module-level allModels() (which `opencode:model-catalog`
  // reads) never saw a refresh on a first boot that predated the cache file —
  // the box reported `{supported:false}` while the cache on disk held hundreds
  // of entries. The poller must start the module's OWN singleton, so a fresh
  // fetch on the box must be visible through the module-level API.
  const realFetch = globalThis.fetch;
  globalThis.fetch = stubFetch();
  const poller = startModelCatalogPoller();
  try {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (allModels().length === FIXTURE.length) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(
      allModels().length,
      FIXTURE.length,
      "module-level allModels must reflect the poller's refresh",
    );
    assert.equal(matchModel("qwen3.6-27b").kind, "exact");
    assert.equal(lookupModel("minimax/MiniMax-M3")?.id, "minimax/MiniMax-M3");
  } finally {
    poller.stop();
    globalThis.fetch = realFetch;
  }
});

// ---------------------------------------------------------------------------
// Sandbox canary — the cache path must resolve INSIDE MANTA_STATE_HOME
// ---------------------------------------------------------------------------

test("the catalogue cache path resolves inside the state sandbox", () => {
  const sandbox = process.env.MANTA_STATE_HOME;
  assert.ok(sandbox && sandbox.trim() !== "", "MANTA_STATE_HOME must be set");
  assert.equal(stateHome(), sandbox);
  assert.ok(
    CACHE_PATH.startsWith(sandbox + sep),
    `cache path resolved to ${CACHE_PATH}, outside the sandbox ${sandbox}`,
  );
  assert.ok(statePath("model-catalog.json").startsWith(sandbox + sep));
});
