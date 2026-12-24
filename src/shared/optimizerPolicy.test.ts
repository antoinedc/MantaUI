import { describe, it, expect } from "vitest";
import {
  DEFAULT_POLICY,
  GATE_MARGIN,
  resolvePolicy,
  optimizerCacheTtlMs,
} from "./optimizerPolicy.mjs";

describe("DEFAULT_POLICY", () => {
  it("is fail-open (enabled: false)", () => {
    expect(DEFAULT_POLICY.enabled).toBe(false);
  });

  it("carries the sticky-trims gate defaults: margin 1.5, batchTokens 20 000 (C3)", () => {
    expect(DEFAULT_POLICY.margin).toBe(1.5);
    expect(GATE_MARGIN).toBe(1.5);
    expect(DEFAULT_POLICY.batchTokens).toBe(20_000);
  });
});

describe("resolvePolicy — a box with no tuned settings", () => {
  // Literal values, not the module's constants: a changed default must fail here.
  const untuned = {
    enabled: false,
    maskAfterUses: 12,
    batchTokens: 20_000,
    margin: 1.5,
    protectTailTokens: 40_000,
    placeholderFormat: "[manta: trimmed — re-run `{tool}` with {args} to see this again]",
    cacheTtlMs: 300_000,
    maxTransformParts: 4_000,
    transformBudgetMs: 25,
  };

  it("resolves exactly these values, with the switch off and on", () => {
    expect(resolvePolicy({ config: {} })).toStrictEqual(untuned);
    expect(resolvePolicy({ config: { optimizerEnabled: true } })).toStrictEqual({ ...untuned, enabled: true });
  });
});

describe("resolvePolicy — margin (C3)", () => {
  it("is always present and defaults to 1.5, enabled or not", () => {
    expect(resolvePolicy({ config: {} }).margin).toBe(1.5);
    expect(resolvePolicy({ config: { optimizerEnabled: true } }).margin).toBe(1.5);
    expect(resolvePolicy().margin).toBe(1.5);
  });

});

describe("resolvePolicy — global config", () => {
  it("optimizerEnabled: true → enabled:true", () => {
    const p = resolvePolicy({ config: { optimizerEnabled: true } });
    expect(p.enabled).toBe(true);
  });

  it("strict: 'true', 1, and undefined → enabled:false", () => {
    expect(resolvePolicy({ config: { optimizerEnabled: "true" } }).enabled).toBe(false);
    expect(resolvePolicy({ config: { optimizerEnabled: 1 } }).enabled).toBe(false);
    expect(resolvePolicy({ config: {} }).enabled).toBe(false);
    expect(resolvePolicy({ config: undefined }).enabled).toBe(false);
  });
});

describe("resolvePolicy — cacheTtlMs", () => {
  it("cacheTtlMs supplied → used", () => {
    const p = resolvePolicy({ config: {}, cacheTtlMs: 123_456 });
    expect(p.cacheTtlMs).toBe(123_456);
  });

  it("cacheTtlMs absent → 300_000 default", () => {
    const p = resolvePolicy({ config: {} });
    expect(p.cacheTtlMs).toBe(300_000);
  });

  it("an invalid cacheTtlMs is ignored", () => {
    expect(resolvePolicy({ config: {}, cacheTtlMs: 0 }).cacheTtlMs).toBe(300_000);
    expect(resolvePolicy({ config: {}, cacheTtlMs: -5 }).cacheTtlMs).toBe(300_000);
  });
});

describe("resolvePolicy — never returns null / never throws", () => {
  it("nil inputs resolve to a full default policy", () => {
    const p = resolvePolicy();
    expect(p).toMatchObject(DEFAULT_POLICY);
  });
});

describe("optimizerCacheTtlMs (TTL-preference helper)", () => {
  it("prefers measuredMs when confidence is 'measured'", () => {
    expect(optimizerCacheTtlMs({ confidence: "measured", measuredMs: 61_000, configuredMs: null })).toBe(61_000);
  });

  it("falls back to configuredMs when confidence is not 'measured'", () => {
    expect(optimizerCacheTtlMs({ confidence: "low", measuredMs: 61_000, configuredMs: 300_000 })).toBe(300_000);
    expect(optimizerCacheTtlMs({ confidence: "measured", configuredMs: 300_000 })).toBe(300_000);
    expect(optimizerCacheTtlMs({ confidence: "low", measuredMs: 61_000, configuredMs: 180_000 })).toBe(180_000);
  });

  it("defaults to 300_000 with no usable ttl", () => {
    expect(optimizerCacheTtlMs(undefined)).toBe(300_000);
    expect(optimizerCacheTtlMs(null)).toBe(300_000);
    expect(optimizerCacheTtlMs({})).toBe(300_000);
  });

  it("ignores a non-positive measured value even when confidence is measured", () => {
    expect(optimizerCacheTtlMs({ confidence: "measured", measuredMs: 0, configuredMs: 180_000 })).toBe(180_000);
  });
});
