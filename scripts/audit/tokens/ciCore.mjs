// The two confidence intervals the shell-cap trial report needs (docs/reviews/2026-12-20-fix-design-shell-cap-verdict-measurement.md). Pure.

/** A small seeded generator (mulberry32): the same seed gives the same bootstrap, so a report can be re-run and compared. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const resampleMean = (a, rand) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[(rand() * a.length) | 0];
  return s / a.length;
};

/**
 * 95% bootstrap interval of the relative difference of means, `mean(on) / mean(off) - 1` (a fraction: -0.125 = 12.5% lower). `on` and `off` are
 * one number per unit (a job, a tracker item); each arm is resampled on its own. Returns `{ point, lo, hi }`, or null when an arm is empty or
 * the off mean is 0 (no ratio exists).
 */
export function bootstrapRelativeDiff(on, off, { iterations = 2000, seed = 1 } = {}) {
  if (!on.length || !off.length || mean(off) === 0) return null;
  const rand = rng(seed);
  const diffs = [];
  for (let i = 0; i < iterations; i++) {
    const o = resampleMean(off, rand);
    if (o === 0) continue;
    diffs.push(resampleMean(on, rand) / o - 1);
  }
  if (!diffs.length) return null;
  diffs.sort((x, y) => x - y);
  const at = (q) => diffs[Math.min(diffs.length - 1, Math.max(0, Math.floor(q * diffs.length)))];
  return { point: mean(on) / mean(off) - 1, lo: at(0.025), hi: at(0.975) };
}

const Z = 1.959964;

/** The Wilson score interval of `x` of `n` (95%): `{ p, lo, hi }`. */
export function wilson(x, n) {
  if (!n) return { p: 0, lo: 0, hi: 1 };
  const p = x / n;
  const d = 1 + (Z * Z) / n;
  const centre = (p + (Z * Z) / (2 * n)) / d;
  const half = (Z * Math.sqrt((p * (1 - p)) / n + (Z * Z) / (4 * n * n))) / d;
  return { p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half) };
}

/** Newcombe's 95% interval of the difference of two proportions `x1/n1 - x2/n2` (Wilson scores, no continuity correction): `{ diff, lo, hi }`, or null when an arm has no events. */
export function newcombeDiff(x1, n1, x2, n2) {
  if (!n1 || !n2) return null;
  const a = wilson(x1, n1);
  const b = wilson(x2, n2);
  const diff = a.p - b.p;
  return {
    diff,
    lo: diff - Math.sqrt((a.p - a.lo) ** 2 + (b.hi - b.p) ** 2),
    hi: diff + Math.sqrt((a.hi - a.p) ** 2 + (b.p - b.lo) ** 2),
  };
}
