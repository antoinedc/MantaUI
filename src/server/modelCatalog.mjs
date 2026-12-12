// modelCatalog.mjs — cache the provider-agnostic model catalogue on the box.
//
// BET-1241 (Automatic Manta Routing, stage 5). models.dev is opencode's own
// internal catalogue — the model list Manta already receives via `/provider`
// IS that data — but opencode exposes only the per-provider view. The
// provider-agnostic view (`https://models.dev/models.json`) answers "what *is*
// this model, wherever it is served", which is what makes an opaque provider
// alias resolvable. This module fetches and caches that view so the decision
// core can answer three questions without touching the network:
//
//   • lookupModel(catalogId) — is this exact catalogue id present?
//   • matchModel(localModelId) — which catalogue entries could this opaque
//     local id be? (exact / ambiguous / none)
//   • allModels() — the full set, for modelQuality's percentile ranking.
//
// Split deliberately: the pure matching lives in `createModelIndex` (no I/O,
// unit-testable with a fixture); `createModelCatalogController` owns the
// fetch → cache → degrade dance. The degradation contract matches the sibling
// measurement modules (modelLedger.mjs, messageSearch.mjs): a missing or
// failing catalogue NEVER throws and NEVER blanks a working cache — it serves
// the last good copy, or reports `{ supported:false }` when there has never
// been one. An absent catalogue means models are unidentifiable, which the
// eligibility gate already handles honestly; it must not fail a routing
// decision.
//
// CACHE PATH — `statePath("model-catalog.json")` resolves through
// `stateHome()`, so the test sandbox (`MANTA_STATE_HOME`) redirects writes
// away from the live box. Never build a path with `join(homedir(), …)`
// directly (see AGENTS.md "THE SUITE RUNS ON A LIVE BOX").

import { statePath } from "../shared/paths.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { startPoller } from "./startPoller.mjs";
import { PRICES_PATH, extractPriceRecords, buildPriceCache } from "./optimizer/prices.mjs";
// The pure matching code lives in shared so the renderer's identity block and
// the server's routing core share ONE matcher (see shared/modelCatalog.mjs).
// Re-exporting keeps this module's public API (and its tests) unchanged, and
// the local import is what the controller below calls.
import { createModelIndex } from "../shared/modelCatalog.mjs";
export { normalize, entryHandles, createModelIndex } from "../shared/modelCatalog.mjs";

// The provider-agnostic view of models.dev. The per-provider view is already
// consumed indirectly via opencode's `/provider`; this one is not.
export const CATALOG_URL = "https://models.dev/models.json";

// The provider-keyed view of models.dev. Fetched ONLY for its per-model
// `cost`, which the provider-agnostic models.json does not carry. The
// entries themselves still come from CATALOG_URL — this is a merge, never a
// source swap, because the entry ids/handles drive identity resolution.
export const CATALOG_PRICE_URL = "https://models.dev/api.json";

// Cache last-good copy to state – `statePath` lands inside the box's state
// dir (or the test sandbox when MANTA_STATE_HOME is set).
export const CACHE_PATH = statePath("model-catalog.json");

// Refresh cadence. The catalogue is opencode's own, changes rarely, and is a
// large-ish download (hundreds of models), so we poll slowly and fall back to
// the cached copy between refreshes. startPoller gives us the immediate first
// tick, the inFlight re-entrancy guard and `timer.unref()` for free.
const DEFAULT_POLL_MS = 6 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Coercing the raw network payload to a list of entries
// ---------------------------------------------------------------------------

// models.json ships as either an array of entries (each with an `id`) or an
// object keyed by catalogue id. Handle both so an upstream format change
// doesn't silently empty the catalogue.
export function normalizePayload(payload) {
  if (Array.isArray(payload)) {
    return payload.filter(
      (e) => e !== null && typeof e === "object",
    );
  }
  if (payload !== null && typeof payload === "object") {
    return Object.entries(payload)
      .map(([id, v]) =>
        v !== null && typeof v === "object"
          ? { ...v, id: typeof v.id === "string" && v.id !== "" ? v.id : id }
          : null,
      )
      .filter((e) => e !== null);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Price map (BET-1367): models.dev api.json per-model cost, keyed by catalogue id
// ---------------------------------------------------------------------------

/**
 * PURE. Build a `Map<"<provider>/<model>", {input, output, cacheRead, cacheWrite}>`
 * price map from the models.dev api.json payload, restricted to the ids in
 * `knownIds`. Each model's `cost` object's snake-cased fields
 * (`input`/`output`/`cache_read`/`cache_write`) are canonicalised to the same
 * camel shape opencode's `_normalizePrice` produces; a value that is not a
 * finite number >= 0 becomes `undefined`, NEVER 0 (unknown and free are
 * different). Upstream `tiers` / `context_over_200k` / audio / reasoning rates
 * are deliberately DROPPED — context-tiered pricing is not modelled anywhere in
 * this codebase and a partial model would be worse than none. Each entry may
 * price ONLY its own first-party catalogue id: a bare object key is prefixed
 * with its own provider (`deepseek-v4-pro` → `deepseek/deepseek-v4-pro`), a key
 * already qualified under its own provider is used as-is (`nvidia/…`), and a
 * key qualified under a DIFFERENT provider — a reseller keying
 * `deepseek/…` — is SKIPPED so an arbitrary reseller can never overwrite the
 * real owner's authoritative rate.
 */
export function buildPriceMap(payload, knownIds) {
  const known = knownIds instanceof Set ? knownIds : new Set([]);
  const prices = new Map();
  const norm = (v) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
  for (const [providerId, provider] of Object.entries(payload ?? {})) {
    const models = provider && typeof provider === "object" ? provider.models : null;
    if (!models || typeof models !== "object") continue;
    const prefix = `${providerId}/`;
    for (const [modelKey, m] of Object.entries(models)) {
      if (m === null || typeof m !== "object") continue;
      const cost = m.cost && typeof m.cost === "object" ? m.cost : null;
      if (!cost) continue;
      const input = norm(cost.input);
      const output = norm(cost.output);
      const cacheRead = norm(cost.cache_read);
      const cacheWrite = norm(cost.cache_write);
      if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
        continue;
      }
      // Each entry may price ONLY its own first-party catalogue id. api.json
      // object keys are inconsistent: some are bare (`deepseek-v4-pro` under
      // `deepseek`), some qualified under their own provider (`nvidia/…` under
      // `nvidia`), and many are qualified under a DIFFERENT provider (a
      // reseller keying `deepseek/deepseek-v4-pro`). The authoritative
      // reference is the first-party rate — so a cross-provider key is SKIPPED,
      // never used to price another provider's catalogue id (that overwrites
      // the real owner's rate with an arbitrary reseller's).
      let key;
      if (modelKey.startsWith(prefix)) {
        key = modelKey; // already this provider's qualified id
      } else if (modelKey.includes("/")) {
        continue; // qualified under a different provider → reseller, skip
      } else {
        key = `${providerId}/${modelKey}`;
      }
      if (!known.has(key)) continue;
      prices.set(key, {
        ...(input !== undefined ? { input } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(cacheRead !== undefined ? { cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      });
    }
  }
  return prices;
}

// ---------------------------------------------------------------------------
// I/O: fetch → cache → degrade
// ---------------------------------------------------------------------------

/**
 * Build a model-catalogue controller: loads the last-good copy from `cachePath`
 * (empty when there is none), can `refresh()` from the network, and exposes the
 * matcher against the current catalogue.
 *
 * Degradation (never throws, never blanks a working cache):
 *   • fetch fails but a cache exists (in-memory or on disk) → serve the cache;
 *   • no cache AND fetch fails → `{ supported:false }` (empty catalogue), which
 *     `matchModel` reports as `{ kind:"none" }` and `allModels` as `[]`.
 *
 * @param {object} [opts]
 * @param {typeof globalThis.fetch} [opts.fetchImpl]
 * @param {string} [opts.cachePath] defaults to `CACHE_PATH`
 * @param {string} [opts.pricesPath] optimizer price cache; defaults to `PRICES_PATH`
 * @param {number|(() => number)} [opts.now] clock for the price cache's fetchedAt
 * @param {number} [opts.intervalMs]
 * @param {() => void} [opts.onRefreshed] called after each SUCCESSFUL refresh (never throws into it)
 */
export function createModelCatalogController({
  fetchImpl,
  cachePath = CACHE_PATH,
  pricesPath = PRICES_PATH,
  now,
  intervalMs = DEFAULT_POLL_MS,
  onRefreshed,
} = {}) {
  const nowMs = () => (typeof now === "function" ? now() : (now ?? Date.now()));
  const cached = readJsonSync(cachePath, null);
  let catalog = createModelIndex(normalizePayload(cached));

  // Never throws: a failed price-cache write is logged and skipped so it can
  // never fail the catalogue refresh it rides on.
  async function persistPriceCache(apiPayload) {
    try {
      const records = extractPriceRecords(apiPayload);
      if (!records) return;
      await writeJsonAtomic(
        pricesPath,
        JSON.stringify(buildPriceCache(records, nowMs())),
        { mode: 0o600 },
      );
    } catch (e) {
      console.warn("[model-catalog] price cache write skipped:", e?.message ?? e);
    }
  }

  async function refresh() {
    const doFetch = fetchImpl ?? globalThis.fetch;
    try {
      const res = await doFetch(CATALOG_URL);
      if (!res || !res.ok) {
        throw new Error(`model catalog fetch failed: ${res?.status ?? "no response"}`);
      }
      const payload = await res.json();
      const next = normalizePayload(payload);
      if (next.length === 0) throw new Error("model catalog empty");
      // BET-1367: merge the per-model cost from the provider-keyed api.json
      // into the catalogue. Non-fatal: a failed price fetch leaves the entries
      // exactly as models.json served them (today's behaviour), never blanks a
      // working catalogue. The merge is additive only — an entry that already
      // has a `cost` is never overwritten, and no entry is dropped or re-keyed.
      let priced = next;
      try {
        const pRes = await doFetch(CATALOG_PRICE_URL);
        if (pRes && pRes.ok) {
          const apiPayload = await pRes.json();
          const prices = buildPriceMap(apiPayload, new Set(next.map((e) => e.id)));
          if (prices.size > 0) {
            priced = next.map((e) =>
              prices.has(e.id) && !e.cost ? { ...e, cost: prices.get(e.id) } : e,
            );
          }
          // Sticky-trims §3.3: ALSO persist the raw provider-keyed cost records
          // (tiers / context_over_200k / 1h write included) to the optimizer's
          // SEPARATE, versioned price cache. Only a successful, validated
          // api.json fetch advances `fetchedAt`; a failed/garbled one leaves the
          // previous file (and its age) untouched. The routing catalogue above is
          // unaffected either way.
          await persistPriceCache(apiPayload);
        }
      } catch (e) {
        console.warn("[model-catalog] price merge skipped:", e?.message ?? e);
      }
      catalog = createModelIndex(priced);
      await writeJsonAtomic(cachePath, JSON.stringify(priced), { mode: 0o600 });
      try {
        onRefreshed?.();
      } catch (e) {
        console.warn("[model-catalog] refresh listener failed:", e?.message ?? e);
      }
      return { ok: true, size: priced.length };
    } catch (e) {
      return { ok: false, error: e?.message ?? String(e) };
    }
  }

  return {
    refresh,
    start() {
      return startPoller(refresh, { intervalMs, label: "modelCatalog" });
    },
    lookupModel: (id) => catalog.lookupModel(id),
    matchModel: (id, endpointFacts) => catalog.matchModel(id, endpointFacts),
    allModels: () => catalog.allModels(),
    status: () => ({ supported: catalog.size > 0, size: catalog.size }),
  };
}

// The box's own singleton. There is exactly ONE catalogue on the box;
// `opencode:model-catalog` and the module-level lookup/match/allModels read
// it, and `startModelCatalogPoller` is what keeps IT fresh. (It used to build
// a second, unrelated controller — the BET-1272 defect that left the singleton
// empty forever on a first boot that predated the cache file, so the RPC
// reported `{supported:false}` while the cache on disk held hundreds of
// entries.) Before the poller starts the matcher reflects whatever is cached
// on disk at import; a never-populated box reports `{supported:false}` — safe,
// honest, non-blocking.
const _refreshListeners = new Set();
const boxCatalog = createModelCatalogController({
  onRefreshed: () => {
    for (const fn of [..._refreshListeners]) {
      try {
        fn();
      } catch (e) {
        console.warn("[model-catalog] refresh listener failed:", e?.message ?? e);
      }
    }
  },
});

/** Subscribe to "the box catalogue was refreshed" (a new catalogue can change a model's rating / price); returns the unsubscribe. */
export function onModelCatalogRefreshed(fn) {
  _refreshListeners.add(fn);
  return () => _refreshListeners.delete(fn);
}

/**
 * Load the box's model catalogue and keep it fresh. Starts the module-level
 * singleton and returns handles onto it. Reuses `startPoller.mjs` (immediate
 * first tick, inFlight guard, `timer.unref()`). Returns `{ stop }` plus the
 * same lookup/match/allModels/status as the controller, so a caller can read
 * the catalogue through one object while the module-level
 * `lookupModel`/`matchModel`/`allModels` stay in sync — they all read
 * `boxCatalog`.
 */
export function startModelCatalogPoller(opts = {}) {
  void opts;
  const handle = boxCatalog.start();
  return {
    stop: handle.stop,
    refresh: boxCatalog.refresh,
    lookupModel: boxCatalog.lookupModel,
    matchModel: boxCatalog.matchModel,
    allModels: boxCatalog.allModels,
    status: boxCatalog.status,
  };
}

export function lookupModel(catalogId) {
  return boxCatalog.lookupModel(catalogId);
}

export function matchModel(localModelId, endpointFacts) {
  return boxCatalog.matchModel(localModelId, endpointFacts);
}

export function allModels() {
  return boxCatalog.allModels();
}

/**
 * The context window (tokens) of the ONE catalogue entry a local model id matches, else null: an unknown, ambiguous or
 * unidentifiable id, an entry with no usable window, or a matcher that fails all answer null (a window is never guessed from
 * words in the id). `match` is a `matchModel` (the box catalogue's by default).
 */
export function catalogContextLimit(localModelId, match = matchModel) {
  if (typeof localModelId !== "string" || localModelId === "") return null;
  let found;
  try {
    found = match(localModelId);
  } catch {
    return null;
  }
  const ctx = found?.kind === "exact" && found.confidence !== "probable" ? found.candidates?.[0]?.limit?.context : null;
  return typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0 ? ctx : null;
}
