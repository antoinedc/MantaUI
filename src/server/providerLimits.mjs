// providerLimits.mjs — one shared fact: is this provider's plan at its limit, and until when?
// (spec docs/superpowers/specs/2026-12-17-unattended-work-reliability.md §4.L)
//
// `limitOf(providerID, seatId?, modelID?)` → `{ limited, resetsAt, source, provider, label }` is fed by:
//   (a) the usage poller's windows (a fresh, active window at 100 % that applies to the model),
//   (b) every failed turn classified as a plan limit (`noteFailure`), including a first-call refusal that no step event ever preceded,
//   (c) the reset time the refusal body itself carries (`resets_at`, `resets_in_seconds`, the Codex reset headers).
//
// It INFORMS, it never chooses: nothing here picks or swaps a model. The tracker uses it to stop relaunching into a wall whose reset time is known
// and to tell the project's lead chat; the lead decides what to do.
//
// In memory only (not a store): the poller rebuilds the picture at boot. A refusal entry stops counting at its reset time (the next call then tests
// it again and records a new one if the wall is still up), when a fresher poller reading is below 100 %, or when a call on the provider succeeds.
//
// Pure + dependency-injected. Tests: providerLimits.test.mjs.

import { classifyLimitSignal, isMeterExemptModel } from "./usageStopper.mjs";
import { windowAppliesToModel } from "../shared/seatChoice.mjs";

/** The name a person reads for each usage adapter (the usage engine's own ids are `claude`, `codex`, `kimi`, `opencode-go`). */
export const PROVIDER_LABELS = Object.freeze({ claude: "Claude", codex: "Codex", kimi: "Kimi", "opencode-go": "OpenCode Go" });
/** A poller reading older than this says nothing about now (the poller carries a reading forward at most 30 minutes). */
export const POLLER_FRESH_MS = 30 * 60_000;
/** A reset time further away than this is a mis-parse, not a plan. */
const MAX_AHEAD_MS = 400 * 24 * 3_600_000;

const asMs = (n) => (n < 1e11 ? n * 1000 : n); // a reset in epoch seconds or milliseconds

function bodyOf(error) {
  for (const b of [error?.data?.responseBody, error?.response?.body]) if (typeof b === "string" && b) return b;
  return null;
}

/**
 * The reset time (epoch ms) a provider's refusal names, or null: `resets_at` / `resets_in_seconds` in the JSON body (Codex nests them under
 * `error`), else the Codex reset headers it echoes. A time that is not in the future, or absurdly far, is not trusted.
 * @param {object} error  the failed turn's error (`{ data: { responseBody } }` or `{ response: { body } }`)
 * @param {number} now
 * @returns {number|null}
 */
export function parseResetsAt(error, now) {
  const raw = bodyOf(error);
  if (!raw) return null;
  let body;
  try { body = JSON.parse(raw); } catch { return null; }
  const inner = body?.error && typeof body.error === "object" ? body.error : {};
  const headers = body?.headers && typeof body.headers === "object" ? body.headers : {};
  const candidates = [
    Number(inner.resets_at ?? body?.resets_at),
    Number(headers["X-Codex-Primary-Reset-At"]),
    Number.isFinite(Number(inner.resets_in_seconds ?? body?.resets_in_seconds)) ? now + Number(inner.resets_in_seconds ?? body?.resets_in_seconds) * 1000 : NaN,
    Number.isFinite(Number(headers["X-Codex-Primary-Reset-After-Seconds"])) ? now + Number(headers["X-Codex-Primary-Reset-After-Seconds"]) * 1000 : NaN,
  ];
  for (const c of candidates) {
    if (!Number.isFinite(c) || c <= 0) continue;
    const ms = asMs(c);
    if (ms > now && ms < now + MAX_AHEAD_MS) return ms;
  }
  return null;
}

/**
 * @param {object} deps
 * @param {(adapterId: string, seatId: string|null) => ({ windows: object[], fetchedAt: number }|null|undefined)} [deps.windowsOf]  the poller's latest reading of a provider (aggregate), or of one seat
 * @param {(providerID: string) => string|null} deps.adapterForProviderID  opencode provider id → usage adapter id
 * @param {() => number} [deps.now]
 */
export function createProviderLimits({ windowsOf = () => null, adapterForProviderID, now = () => Date.now() } = {}) {
  if (typeof adapterForProviderID !== "function") throw new Error("createProviderLimits: adapterForProviderID is required");
  /** adapter id → { resetsAt, at, seatId } of the latest refusal that named a reset time */
  const entries = new Map();

  const adapterOf = (id) => (typeof id === "string" && id ? (PROVIDER_LABELS[id] ? id : adapterForProviderID(id)) : null);

  /** What the poller says: `{ limited:true, resetsAt }`, `{ limited:false, fetchedAt }` for a fresh reading under the limit, or null when it says nothing. */
  function meter(adapter, seatId, modelID) {
    let snap;
    try { snap = windowsOf(adapter, seatId ?? null); } catch { snap = null; }
    if (!snap || !Array.isArray(snap.windows) || !Number.isFinite(snap.fetchedAt) || now() - snap.fetchedAt > POLLER_FRESH_MS) return null;
    const hot = snap.windows.filter((w) => w && w.active !== false && w.stale !== true && Number.isFinite(w.pct) && w.pct >= 100 && windowAppliesToModel(w, modelID ?? null));
    if (!hot.length) return { limited: false, fetchedAt: snap.fetchedAt };
    const resets = hot.map((w) => w.resetsAt).filter((r) => Number.isFinite(r));
    const resetsAt = resets.length ? Math.max(...resets) : null;
    // the window that holds the plan up until the reset (session / weekly / monthly), so a caller can tell a 5-hour pause from a week's
    const window = hot.find((w) => w.resetsAt === resetsAt)?.kind ?? null;
    return resetsAt != null && resetsAt > now() ? { limited: true, resetsAt, window } : null; // at 100 % with no future reset time: nothing to wait until
  }

  const result = (adapter, resetsAt, source, window = null) => ({ limited: true, provider: adapter, label: PROVIDER_LABELS[adapter] ?? adapter, resetsAt, source, window });

  /**
   * Is this provider's plan at its limit right now? `seatId` reads that seat's own meter; `modelID` lets a model-scoped window apply only to its model.
   * @returns {{ limited: false, roomAt?: number } | { limited: true, provider: string, label: string, resetsAt: number, source: "refusal"|"meter", window: "session"|"weekly"|"monthly"|null }}
   */
  function limitOf(providerID, seatId = null, modelID = null) {
    const adapter = adapterOf(providerID);
    if (!adapter) return { limited: false };
    if (isMeterExemptModel(adapter, modelID)) return { limited: false }; // a model the plan's meter says nothing about (a free model keeps working at the cap)
    const m = meter(adapter, seatId, modelID);
    const entry = entries.get(adapter);
    if (entry) {
      if (entry.resetsAt <= now()) entries.delete(adapter); // the wall's own reset time passed: the next call tests it again
      else if (m && !m.limited && m.fetchedAt > entry.at) entries.delete(adapter); // a reading taken after the refusal says the plan has room
    }
    const live = entries.get(adapter);
    if (live) return result(adapter, live.resetsAt, "refusal", live.window ?? null);
    if (m?.limited) return result(adapter, m.resetsAt, "meter", m.window ?? null);
    // `roomAt`: a fresh poller reading says the plan has room (taken at that time). No reading is not room: it says nothing.
    return m && !m.limited ? { limited: false, roomAt: m.fetchedAt } : { limited: false };
  }

  /**
   * A failed turn: when it is a plan limit AND a reset time is known (named by the refusal, else by the poller's window at 100 %), it is recorded.
   * Without a reset time nothing is recorded: the caller's own retry rules stand (a mis-parse must never freeze a healthy provider).
   * @returns {ReturnType<typeof limitOf>|null} the recorded limit, or null
   */
  function noteFailure({ providerID, adapterId, errorName, errorMessage, error, seatId = null, modelID = null } = {}) {
    const adapter = adapterOf(adapterId ?? providerID);
    if (!adapter || isMeterExemptModel(adapter, modelID)) return null;
    if (!classifyLimitSignal({ provider: adapter, errorName, errorMessage, error })) return null;
    const t = now();
    const m = meter(adapter, seatId, modelID);
    const resetsAt = parseResetsAt(error, t) ?? (m?.limited ? m.resetsAt : null);
    if (resetsAt == null) return null;
    const window = m?.limited && m.resetsAt === resetsAt ? m.window ?? null : null; // (a reset time the refusal named itself says nothing of which window it is)
    entries.set(adapter, { resetsAt, at: t, seatId, window });
    return result(adapter, resetsAt, "refusal", window);
  }

  /** A call on this provider went through: the wall is not up. */
  function noteSuccess(providerID) {
    const adapter = adapterOf(providerID);
    if (adapter) entries.delete(adapter);
  }

  /** `limitOf` for a model named `provider/model` (an agent's pin, a job's model). */
  function limitOfModel(model) {
    if (typeof model !== "string" || !model.includes("/")) return { limited: false };
    const cut = model.indexOf("/");
    return limitOf(model.slice(0, cut), null, model.slice(cut + 1));
  }

  /**
   * The limit that explains a failed task: its provider is limited AND its own error reads as a plan limit (so a stall or an auth failure on a
   * limited provider is never blamed on the plan). Null otherwise.
   */
  function limitOfJob(job) {
    if (job?.status !== "failed" || typeof job.model !== "string" || !job.model.includes("/")) return null;
    const cut = job.model.indexOf("/");
    const adapter = adapterOf(job.model.slice(0, cut));
    if (!adapter || !classifyLimitSignal({ provider: adapter, errorMessage: job.error })) return null;
    const l = limitOf(adapter, null, job.model.slice(cut + 1));
    return l.limited ? l : null;
  }

  return { limitOf, noteFailure, noteSuccess, limitOfModel, limitOfJob };
}

/** "Mon 21 Dec 23:02", in the box's own time zone (the box follows the desktop's, see boxTimeZone.mjs). */
export function formatResetTime(ms, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.hour}:${parts.minute}`;
}
