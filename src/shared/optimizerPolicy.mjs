// optimizerPolicy.mjs — the Manta Optimizer's policy resolution (BET-1343).
// PURE: no node:* imports, no Date.now(), no I/O — everything arrives as an
// argument, so the resolution order is testable without a box. This module is
// the single source of truth for the optimizer's knobs; later stages (the
// masking transformer, lambda/pacing, compaction) read the policy it resolves.
//
// Resolution order, LAST WINS:
//   1. DEFAULT_POLICY
//   2. the global config (optimizerEnabled)
//   3. cacheTtlMs when a finite number is supplied (from the measured summary
//      TTL)

export const MASK_AFTER_TOOL_USES   = 12;
export const MIN_BATCH_TOKENS       = 20_000;
// Sticky-trims gate safety factor (spec §4.4, C3): a trim set only grows when
// the expected remaining requests cover its break-even by this multiple.
export const GATE_MARGIN            = 1.5;
export const PROTECT_TAIL_TOKENS    = 40_000;
export const PLACEHOLDER_ARGS_MAX   = 200;
export const POLICY_CACHE_MS        = 60_000;
// 2.6x the largest session ever recorded on the reference box (measured over
// opencode.db: 522 sessions, p50 85 parts, p90 359, p99 893, max 1544).
export const MAX_TRANSFORM_PARTS    = 4_000;
export const TRANSFORM_BUDGET_MS    = 25;

/** The fail-open policy: the optimizer is OFF until opted in. */
export const DEFAULT_POLICY = Object.freeze({
  enabled: false,
  maskAfterUses: MASK_AFTER_TOOL_USES,
  batchTokens: MIN_BATCH_TOKENS,
  margin: GATE_MARGIN,
  protectTailTokens: PROTECT_TAIL_TOKENS,
  placeholderFormat: "[manta: trimmed — re-run `{tool}` with {args} to see this again]",
  cacheTtlMs: 300_000,
  maxTransformParts: MAX_TRANSFORM_PARTS,
  transformBudgetMs: TRANSFORM_BUDGET_MS,
});

/**
 * PURE. Resolve the effective policy from defaults ← global config ← measured
 * cache TTL. Never returns null, never throws.
 */
export function resolvePolicy({ config, cacheTtlMs } = {}) {
  const policy = { ...DEFAULT_POLICY };
  // Strict: only the literal boolean true enables the optimizer.
  policy.enabled = config?.optimizerEnabled === true;
  if (typeof cacheTtlMs === "number" && Number.isFinite(cacheTtlMs) && cacheTtlMs > 0) {
    policy.cacheTtlMs = cacheTtlMs;
  }
  return policy;
}

/**
 * PURE. Pick the optimizer's cache TTL from the optimizer summary's `ttl`
 * slice: prefer the measured value when the measurement is conclusive, else
 * the configured value, else the 300_000ms default. This is the ONLY way a
 * policy's cacheTtlMs is derived server-side — the route never re-measures.
 */
export function optimizerCacheTtlMs(ttl) {
  if (
    ttl &&
    ttl.confidence === "measured" &&
    typeof ttl.measuredMs === "number" &&
    Number.isFinite(ttl.measuredMs) &&
    ttl.measuredMs > 0
  ) {
    return ttl.measuredMs;
  }
  if (
    ttl &&
    typeof ttl.configuredMs === "number" &&
    Number.isFinite(ttl.configuredMs) &&
    ttl.configuredMs > 0
  ) {
    return ttl.configuredMs;
  }
  return 300_000;
}
