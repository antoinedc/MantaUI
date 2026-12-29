// quotaPressure.mjs — pure deficit-queue / eco math (Optimizer
// P2.3, BET-1345). Typed for the renderer/TS consumer; the implementation is
// the shared .mjs.

export const MIN_TOKENS_PER_PCT_SAMPLE: number;
export const ECO_THRESHOLDS: number[];

export interface SeedDeficitInput {
  pct?: number;
  startedAt?: number;
  resetsAt?: number;
  now?: number;
}
export function seedDeficit(input?: SeedDeficitInput): number;

export interface AdvanceDeficitInput {
  prev?: number;
  pct?: number;
  prevPct?: number;
  resetsAt?: number;
  now?: number;
  prevNow?: number;
}
export function advanceDeficit(input?: AdvanceDeficitInput): number;

export function ecoLevel(maxDeficit: number): 0 | 1 | 2 | 3;
