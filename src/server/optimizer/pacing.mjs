// optimizer/pacing.mjs — the pacing controller's stateful core (Optimizer
// P2.3, BET-1345).
//
// The SHARED, deterministic math (deficit queue, eco) lives in
// src/shared/quotaPressure.mjs. THIS module is the stateful observation +
// persistence half: it observes the usage poller's publish point, accumulates a
// deficit queue per quota window, and serves each window's "pressure" to the
// dashboard's chips and the background budget.
//
// Pure logic + injected I/O, mirroring createCounterfactualStore: `load` /
// `save` persist `{ windows: { "<provider>:<kind>": {...} } }` via the shared
// jsonStore atomic writer (wired in index.mjs), `now` is the injected clock,
// and `ledgerTokens` is the injected MEASURED token total per providerID
// (src/server/modelLedger.mjs providerTokenTotals). Tokens are never assumed:
// a null token read means NO measured tokens-per-pct (fail-open).
//
// NB — the persisted window entry carries a few fields beyond the deficit
// queue itself (providerIDs, tokensAtMark/pctAtMark, startedAt): observation
// state needed to compute tokens-per-pct against a mark, not extra knobs.

import {
  seedDeficit,
  advanceDeficit,
  ecoLevel,
  MIN_TOKENS_PER_PCT_SAMPLE,
} from "../../shared/quotaPressure.mjs";

// A window reset boundary, matching forecast.mjs (RESET_DELTA).
const RESET_DELTA = -10;
const SAVE_DEBOUNCE_MS = 30_000;
// Bounded retained per-hour rate samples per window — enough for the ≥8
// confidence gate plus slack, without unbounded growth over a 28-day history.
const TOKEN_TTL_MS = 60_000;

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const num = (v) => (isNum(v) ? v : 0);

// Both the reset and cold-start branches re-seed a window's accumulator from
// the closed form (never assume Q = 0). Shared so the two paths stay in lockstep.
function seedWindow({ pctNum, startedAt, resetsAt, at, tokens, providerIDs }) {
  return {
    deficit: seedDeficit({ pct: pctNum, startedAt, resetsAt, now: at }),
    pct: pctNum,
    at,
    tokensAtMark: tokens,
    pctAtMark: pctNum,
    providerIDs,
    ...(startedAt != null ? { startedAt } : {}),
    ...(resetsAt != null ? { resetsAt } : {}),
  };
}

function normalizeState(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const windows = {};
  for (const [key, win] of Object.entries(s.windows ?? {})) {
    if (!win || typeof win !== "object") continue;
    windows[key] = {
      deficit: num(win.deficit),
      pct: num(win.pct),
      at: num(win.at),
      tokensAtMark: win.tokensAtMark, // keep possible null
      pctAtMark: num(win.pctAtMark),
      providerIDs: Array.isArray(win.providerIDs) ? win.providerIDs.filter((p) => typeof p === "string") : [],
      ...(win.startedAt != null ? { startedAt: num(win.startedAt) } : {}),
      ...(win.resetsAt != null ? { resetsAt: num(win.resetsAt) } : {}),
    };
  }
  return { windows };
}

/**
 * PURE. The measured tokens-per-pct for one window: the tokens this window's
 * providers consumed since the mark, divided by the pct movement since the
 * mark. Returns `null` when the denominator is below
 * MIN_TOKENS_PER_PCT_SAMPLE (5 pct-points) or when the numerator isn't a
 * positive measured number — a `null` here means NO pacing pressure at all
 * (fail-open, never a guess).
 *
 * @param {string} key the "<provider>:<kind>" window key
 * @param {object} args
 * @param {number|null} args.ledgerTokensSince current cumulative token total for
 *   the window's providerIDs (from the injected ledger reader)
 * @param {object} args.state the persisted pacing state ({ windows })
 * @returns {number|null}
 */
export function tokensPerPct(key, { ledgerTokensSince, state } = {}) {
  const win = state?.windows?.[key];
  if (!win) return null;
  const deltaPct = num(win.pct) - num(win.pctAtMark);
  if (!(deltaPct >= MIN_TOKENS_PER_PCT_SAMPLE)) return null;
  if (!isNum(ledgerTokensSince) || !isNum(win.tokensAtMark)) return null;
  const tokensSinceMark = ledgerTokensSince - win.tokensAtMark;
  if (!(tokensSinceMark > 0)) return null;
  return tokensSinceMark / deltaPct;
}

/**
 * The pacing state. Injected I/O: `load()` returns the persisted
 * `{ windows }` (or {}), `save(state)` persists it atomically, `now` is the
 * clock (number or zero-arg fn). `ledgerTokens` is an async loader returning
 * `{ byProvider: { "<providerID>": total } }` or null, memoised behind a short
 * TTL so its readers don't hammer the DB.
 *
 * Returns { observe, tokensPerPct, snapshot, pressureWindows }:
 *   observe(snapshots) — one window at a time: reset-detect, seed or advance,
 *     refresh the tokens mark, then persist debounced 30s on ONE unref'd timer.
 */
export function createPacingState({ load, save, now, ledgerTokens, tokenTtlMs = TOKEN_TTL_MS } = {}) {
  let state = null;
  let saveTimer = null;
  let tokenCache = null; // { at, byProvider }

  const nowMs = () => (typeof now === "function" ? num(now()) : num(now ?? Date.now()));

  async function ensureLoaded() {
    if (!state && typeof load === "function") state = normalizeState(await load());
    return state ?? (state = { windows: {} });
  }

  async function tokenTotals() {
    if (typeof ledgerTokens !== "function") return null;
    const t = nowMs();
    if (tokenCache && t - tokenCache.at < tokenTtlMs) return tokenCache.byProvider;
    let map = null;
    try {
      const res = await ledgerTokens();
      map = res && typeof res === "object" && res.byProvider ? res.byProvider : null;
    } catch {
      map = null;
    }
    tokenCache = { at: t, byProvider: map ?? {} };
    return tokenCache.byProvider;
  }

  async function sumTokens(providerIDs) {
    const totals = await tokenTotals();
    if (!totals) return null;
    let sum = 0;
    for (const p of Array.isArray(providerIDs) ? providerIDs : []) sum += totals[p] ?? 0;
    return sum;
  }

  function scheduleSave() {
    if (saveTimer || typeof save !== "function") return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (!state) return;
      save(state).catch((e) => console.warn("[pacing] save failed:", e?.message ?? e));
    }, SAVE_DEBOUNCE_MS);
    saveTimer?.unref?.();
  }

  async function observeWindow(s, key, { pct, startedAt, resetsAt, at, providerIDs }) {
    const pctNum = isNum(pct) ? pct : 0;
    const prev = s.windows[key];
    const hasPrev = prev && isNum(prev.pct);
    const tokens = await sumTokens(providerIDs);

    // Window RESET: pct dropped back to ~0 (the same -10 boundary rule
    // forecast.mjs uses). Discard the accumulator and re-seed from the closed
    // form so a box that restarts / a window that turns over does not carry a
    // stale queue.
    if (hasPrev && pctNum < prev.pct + RESET_DELTA) {
      s.windows[key] = seedWindow({ pctNum, startedAt, resetsAt, at, tokens, providerIDs });
      return;
    }

    // First sight of this window: seed from the closed form (never assume
    // Q = 0 on a cold start).
    if (!hasPrev) {
      s.windows[key] = seedWindow({ pctNum, startedAt, resetsAt, at, tokens, providerIDs });
      return;
    }

    // Advance the accumulator: Q += (pct growth) - drain over the interval.
    const deficit = advanceDeficit({
      prev: prev.deficit,
      pct: pctNum,
      prevPct: prev.pct,
      resetsAt,
      now: at,
      prevNow: prev.at,
    });
    s.windows[key] = {
      deficit,
      pct: pctNum,
      at,
      tokensAtMark: tokens,
      pctAtMark: pctNum,
      providerIDs,
      ...(startedAt != null ? { startedAt } : {}),
      ...(resetsAt != null ? { resetsAt } : {}),
    };
  }

  async function observe(snapshots) {
    if (!Array.isArray(snapshots) || snapshots.length === 0) return;
    const s = await ensureLoaded();
    const t = nowMs();
    for (const snap of snapshots) {
      const providerIDs = Array.isArray(snap.providerIDs) ? snap.providerIDs.slice() : [];
      for (const w of snap.windows ?? []) {
        if (!w || typeof w !== "object" || w.active === false) continue;
        await observeWindow(s, `${snap.provider}:${w.kind}`, {
          pct: w.pct,
          startedAt: w.startedAt,
          resetsAt: w.resetsAt,
          at: isNum(snap.fetchedAt) ? snap.fetchedAt : t,
          providerIDs,
        });
      }
    }
    scheduleSave();
  }

  async function snapshot() {
    return ensureLoaded();
  }

  // BET-1347: per-window pressure for the dashboard's pressure chips —
  // `{ "<provider>:<kind>": { deficit, ecoLevel, tokensPerPct } }`. `tokensPerPct`
  // is the measured signal (null → no pressure signal yet → the neutral chip).
  async function pressureWindows() {
    const s = await ensureLoaded();
    const out = {};
    for (const [key, win] of Object.entries(s.windows ?? {})) {
      if (!win || typeof win !== "object") continue;
      const deficit = num(win.deficit);
      const tokens = await sumTokens(Array.isArray(win.providerIDs) ? win.providerIDs : []);
      out[key] = {
        deficit,
        ecoLevel: ecoLevel(deficit),
        tokensPerPct: tokensPerPct(key, { ledgerTokensSince: tokens, state: s }),
      };
    }
    return out;
  }

  return { observe, tokensPerPct, snapshot, pressureWindows };
}
