import { describe, it, expect } from "vitest";
import {
  seedDeficit,
  advanceDeficit,
  ecoLevel,
  MIN_TOKENS_PER_PCT_SAMPLE,
  ECO_THRESHOLDS,
} from "./quotaPressure.mjs";

describe("seedDeficit — closed form at elapsed fractions", () => {
  // A 100-hour window from t=0 to t=100h.
  const SPAN = 100 * 60 * 60 * 1000;
  const startedAt = 0;
  const resetsAt = SPAN;

  it("0% elapsed, any pct -> deficit is that pct (nothing drained yet)", () => {
    // elapsed 0 → pct - 0 = pct.
    expect(seedDeficit({ pct: 30, startedAt, resetsAt, now: 0 })).toBeCloseTo(30, 6);
    expect(seedDeficit({ pct: 0, startedAt, resetsAt, now: 0 })).toBeCloseTo(0, 6);
  });

  it("50% elapsed -> pct - 50, clamped at 0", () => {
    const now = SPAN / 2;
    expect(seedDeficit({ pct: 80, startedAt, resetsAt, now })).toBeCloseTo(30, 6); // 80 - 50
    expect(seedDeficit({ pct: 40, startedAt, resetsAt, now })).toBeCloseTo(0, 6); // 40 - 50 → 0
  });

  it("100% elapsed -> pct - 100, clamped at 0", () => {
    const now = SPAN;
    expect(seedDeficit({ pct: 90, startedAt, resetsAt, now })).toBeCloseTo(0, 6); // 90 - 100 → 0
    expect(seedDeficit({ pct: 100, startedAt, resetsAt, now })).toBeCloseTo(0, 6); // exactly full → 0
  });

  it("unusable timestamps -> 0 (never guess a start time)", () => {
    expect(seedDeficit({ pct: 50, startedAt: undefined, resetsAt, now: 1 })).toBe(0);
    expect(seedDeficit({ pct: 50, startedAt, resetsAt: undefined, now: 1 })).toBe(0);
    expect(seedDeficit({ pct: 50, startedAt, resetsAt, now: undefined })).toBe(0);
    expect(seedDeficit({})).toBe(0);
  });
});

describe("advanceDeficit — the accumulator step", () => {
  it("accumulates over pace -> Q grows", () => {
    // Window resets 1000ms after prevNow. rate = (100-50)/1000 = 0.05/ms.
    // Over a 500ms step the drain is 25 pct-points; pct jumps 50→80 (delta 30).
    const Q = advanceDeficit({
      prev: 0,
      pct: 80,
      prevPct: 50,
      resetsAt: 1000 + 0, // prevNow=0 → resets in 1000ms
      now: 500,
      prevNow: 0,
    });
    expect(Q).toBeCloseTo(30 - 25, 6); // 5
  });

  it("under pace -> clamped at 0 (the discount regime never goes negative)", () => {
    // Same window; pct jumps 50→60 (delta 10) vs drain 25 → -15, clamped 0.
    const Q = advanceDeficit({
      prev: 0,
      pct: 60,
      prevPct: 50,
      resetsAt: 1000,
      now: 500,
      prevNow: 0,
    });
    expect(Q).toBe(0);
  });

  it("on pace (pct growth == drain) keeps Q constant", () => {
    // rate=(100-50)/1000=0.05/ms; over 500ms drain=25. pct 50→75 (delta 25).
    const Q = advanceDeficit({
      prev: 10,
      pct: 75,
      prevPct: 50,
      resetsAt: 1000,
      now: 500,
      prevNow: 0,
    });
    expect(Q).toBeCloseTo(10, 6);
  });

  it("clamps to [0, 100]", () => {
    const high = advanceDeficit({
      prev: 95,
      pct: 100,
      prevPct: 0,
      resetsAt: 1e9,
      now: 1,
      prevNow: 0,
    });
    expect(high).toBe(100);
    const low = advanceDeficit({ prev: 5, pct: 10, prevPct: 90, resetsAt: 10, now: 9, prevNow: 0 });
    expect(low).toBe(0);
  });
});

describe("ecoLevel — boundaries and monotonicity", () => {
  it("boundaries at exactly 10, 25, 40", () => {
    expect(ecoLevel(9)).toBe(0);
    expect(ecoLevel(10)).toBe(1);
    expect(ecoLevel(24)).toBe(1);
    expect(ecoLevel(25)).toBe(2);
    expect(ecoLevel(39)).toBe(2);
    expect(ecoLevel(40)).toBe(3);
    expect(ecoLevel(100)).toBe(3);
  });

  it("monotonic non-decreasing over a swept range", () => {
    let prev = -1;
    for (let d = 0; d <= 120; d += 0.5) {
      const lvl = ecoLevel(d);
      expect(lvl).toBeGreaterThanOrEqual(prev);
      prev = lvl;
    }
  });
});

describe("exports sanity", () => {
  it("the thresholds the chips and the budget read", () => {
    expect(MIN_TOKENS_PER_PCT_SAMPLE).toBe(5);
    expect(ECO_THRESHOLDS).toEqual([10, 25, 40]);
  });
});
