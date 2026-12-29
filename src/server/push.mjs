// push.mjs — native (APNs) push for the iOS client, fanned out via the hosted
// gateway (BET-181, BET-199, BET-201).
//
// Notifications by judgment (spec 2026-12-26-notify-by-judgment): the chat decides (`notify` → `fireNotify` / `fireCard`). The box pings on its
// own only what no chat can judge (§3.6), through src/server/work/pings.mjs for a decision: from the opencode event stream only
//   - permission.asked / question.asked  → a frozen turn (the first of a project pings at once; follow-ups are grouped by pings.mjs).
// "Claude is done" (session.idle) and per-session errors never ping. Reminders and the other automatic senders go through `fireNotify`.
//
// BET-559: the Web Push (VAPID) leg that served the retired mobile PWA was
// removed along with the PWA itself. This file is APNs-only now.
//
// The box no longer holds APNs credentials (the .p8 lives on the hosted
// gateway, see src/gateway/apns.mjs, BET-199); this file owns the box-side
// device-token store (APNS_TOKENS_PATH / addApnsToken / removeApnsToken) and
// fans every registered token out to the gateway via POST ${GATEWAY_BASE}/push
// (BET-201). Same routing decisions, same suppression. 410 / BadDeviceToken /
// Unregistered prune the token (the gateway classifies and reports; this file
// owns the prune side-effect). A stale or rotated token never makes a
// successful delivery without first being re-registered by the app.
//
// State persists under ~/.manta/ alongside config.json:
//   apns-tokens.json — array of { token, registeredAt } objects (kind:"apns")
//
// The pure classifier `classifyPushEvent` is exported for unit tests; the
// stateful glue (busy-set tracking, focus, subscription IO, actual send)
// lives in firePush / the fan-out helpers.

import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { planPageUrl } from "../shared/planMode.mjs";
import { publicBaseUrl } from "./gatewayRegister.mjs";
import * as tmux from "./tmux.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { loadJobsShared as loadJobs } from "./delegate.mjs"; // read-only lookups: the shared snapshot
import { createSeenIdFilter } from "./seenIds.mjs";
import { isPlanExitQuestion } from "./questionsDecorator.mjs";
import { createPings, decisionTitle } from "./work/pings.mjs";

const DIR = statePath();
const APNS_TOKENS_PATH = join(DIR, "apns-tokens.json");

// (APNs signing + HTTP/2 lives in src/gateway/apns.mjs — BET-199. Boxes no
// longer hold the .p8; this file only orchestrates via the gateway.)

// VAPID `subject` must be a mailto: or https: URI identifying the sender.
const VAPID_SUBJECT = "mailto:app@mantaui.com";

// Atomic reads/writes route through jsonStore.mjs (single source of truth for
// the temp-file-then-rename dance). `writeJsonAtomic` takes already-serialized
// bytes and creates the parent dir, matching the old per-store copy.

// ---------------------------------------------------------------------------
// APNs device-token store (BET-181)
//
// Same persistence shape as the Web Push subscription store, but the entries
// are { kind:"apns", token, registeredAt } instead of PushSubscription JSON.
// The `kind` discriminator lets us fold both registries into a single
// unified-store migration later without a separate file; for now they live
// side-by-side. De-dupe on the `token` value (a token rotated by APNs or
// reinstalled by the user comes back as a new entry; old ones get pruned on
// 410).
// ---------------------------------------------------------------------------

async function loadApnsTokens(path = APNS_TOKENS_PATH) {
  const arr = readJsonSync(path, []);
  // An entry from before tokens were stored in lower case must still match a prune; its two spellings are one phone.
  const byToken = new Map((Array.isArray(arr) ? arr : []).filter((t) => typeof t?.token === "string").map((t) => [t.token.toLowerCase(), t]));
  return [...byToken].map(([token, t]) => ({ ...t, token }));
}

/**
 * Token-shape gate. MUST stay in sync with the gateway's `isHexToken`
 * (src/gateway/index.mjs): the gateway 400s the ENTIRE /push batch when ANY
 * token fails its check, so one bad stored token silences push for every
 * real device and — because pruning only runs on a 200 — the bad entry can
 * never self-heal. Concretely: the iOS Simulator "registers" 80-byte
 * (160-hex-char) pseudo-tokens that APNs cannot route; real APNs device
 * tokens are 32 bytes (64 hex chars) today, and Apple documents the length
 * may change — hence the same 1..128 bound the gateway enforces, not a
 * hardcoded 64.
 */
export function isValidApnsToken(t) {
  return typeof t === "string" && /^[0-9a-fA-F]{1,128}$/.test(t);
}

async function saveApnsTokens(tokens, path = APNS_TOKENS_PATH) {
  await writeJsonAtomic(path, JSON.stringify(tokens, null, 2));
}

/** Upsert a device token. De-dupes by token value; updates registeredAt.
 *  `store` injection (test-only) lets tests run against a tmpdir file
 *  instead of the production path. */
export async function addApnsToken(token, { store } = {}) {
  if (typeof token !== "string" || !token) {
    throw new Error("token must be a non-empty string");
  }
  if (!isValidApnsToken(token)) {
    // Reject at the single registration chokepoint (both the HTTP route and
    // the rpc channel funnel here) — see isValidApnsToken for why one bad
    // token in the store kills push for every device.
    throw new Error(
      `token rejected: not a 1-128 char hex APNs device token (len=${token.length}); ` +
        "simulator pseudo-tokens are not registrable",
    );
  }
  const path = store ?? APNS_TOKENS_PATH;
  // APNs tokens are hex; case is insignificant, so normalise to lowercase at
  // this single registration chokepoint — one phone can never occupy two
  // case-differing entries (which would receive every notification twice).
  const norm = token.toLowerCase();
  const tokens = await loadApnsTokens(path);
  const next = tokens.filter((t) => t.token !== norm);
  next.push({ kind: "apns", token: norm, registeredAt: Date.now() });
  await saveApnsTokens(next, path);
  return { ok: true, count: next.length };
}

/** Remove a token by value (used on 410 / BadDeviceToken / Unregistered).
 *  `store` injection (test-only) — see addApnsToken. */
export async function removeApnsToken(token, { store } = {}) {
  const path = store ?? APNS_TOKENS_PATH;
  if (!token) return { ok: true, count: (await loadApnsTokens(path)).length };
  const tokens = await loadApnsTokens(path);
  // Normalise the same way addApnsToken does, so a prune of an upper-case
  // spelling reported by the gateway still matches the stored (lowercased) entry.
  const key = typeof token === "string" ? token.toLowerCase() : token;
  const next = tokens.filter((t) => t.token !== key);
  if (next.length !== tokens.length) await saveApnsTokens(next, path);
  return { ok: true, count: next.length };
}

/** Test hook. */
export async function _loadApnsTokensForTest(store) {
  return loadApnsTokens(store ?? APNS_TOKENS_PATH);
}

// ---------------------------------------------------------------------------
// Focus state — single user, so a single { sessionId, visible } snapshot.
// The client reports it so the "done" push can be suppressed for the session
// the user is actively looking at. On background/close the client reports
// visible:false, which re-enables all "done" pushes.
// ---------------------------------------------------------------------------

let _focus = { sessionId: null, visible: false };

export function setFocus({ sessionId, visible }) {
  _focus = {
    sessionId: typeof sessionId === "string" ? sessionId : null,
    visible: !!visible,
  };
  return _focus;
}

export function getFocus() {
  return _focus;
}

// ---------------------------------------------------------------------------
// Desktop presence — raw observations (idle + lock) POSTed by the app every 30s
// forever; away/present/gone policy lives here (computeAwayAt + desktopState).
// ---------------------------------------------------------------------------

// No input anywhere for this long ⇒ the user left the desk. 10 min matches
// Discord's push "inactive timeout" ceiling / Slack's cursor default; long on
// purpose because waiting on a running turn without typing is normal in manta.
export const IDLE_AWAY_MS = 10 * 60_000;
// Screen locked this long ⇒ user left. Locking is PROOF, so far shorter than
// idle (Slack: 1 min lock vs 10 min idle).
export const LOCK_AWAY_MS = 5 * 60_000;
// No heartbeat this long ⇒ app not running (quit/crash/sleep). Comfortably
// above the desktop's 30s heartbeat interval.
export const PRESENCE_TTL_MS = 90_000;

let _desktop = { lastSeen: 0, idleSeconds: 0, lockedSeconds: null, awayAt: Infinity, project: null };
const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/**
 * Record a presence heartbeat; detect "the user came back"; recompute awayAt. `project` is the slug of the project the person's window shows
 * right now (null: none, or the window isn't the one in front); a malformed value reads as none.
 */
export function setDesktopPresence({ idleSeconds, lockedSeconds, project } = {}, now = Date.now()) {
  // Coerce defensively (a malformed body must never throw or poison the record).
  const idle =
    typeof idleSeconds === "number" && Number.isFinite(idleSeconds) && idleSeconds >= 0
      ? idleSeconds
      : 0;
  const locked =
    typeof lockedSeconds === "number" &&
    Number.isFinite(lockedSeconds) &&
    lockedSeconds >= 0
      ? lockedSeconds
      : null;

  // A LOWER idleSeconds than last = new input since last beat = the user came
  // back (skip on first beat, lastSeen 0); cancel parked mobile pushes.
  if (now > 0 && _desktop.lastSeen !== 0 && idle < _desktop.idleSeconds) {
    cancelAllDeferredMobile();
  }

  _desktop = {
    lastSeen: now, idleSeconds: idle, lockedSeconds: locked, awayAt: computeAwayAt({ lastSeen: now, idleSeconds: idle, lockedSeconds: locked }),
    project: typeof project === "string" && PROJECT_SLUG_RE.test(project) ? project : null,
  };
  return _desktop;
}

/** Input within this long ago counts as "looking": a project left on screen while the person is away from the keyboard is not being looked at. */
export const LOOKING_IDLE_MS = 2 * 60_000;

/**
 * Is the person looking at this project? The desk is present (not away, not gone), its beacon says that project is on screen, and there was input in the last
 * LOOKING_IDLE_MS (idle as of the beat, plus the time since) with the screen not locked. A ping for it waits (S3): the card, the row and the task are already in
 * front of them. Not looking, it goes out.
 */
export function isViewingProject(project, now = Date.now()) {
  if (typeof project !== "string" || project === "" || desktopState(_desktop, now) !== "present" || _desktop.project !== project) return false;
  if (_desktop.lockedSeconds != null) return false;
  return _desktop.idleSeconds * 1000 + Math.max(0, now - _desktop.lastSeen) < LOOKING_IDLE_MS;
}

export function getDesktopPresence() {
  return _desktop;
}
/** The epoch-ms instant at which this desktop is "away". Two conditions, ONE
 * answer (min): whichever trips first wins, so a machine that locks after 2 min
 * crosses at lock+5min and idle+10min never fires separately. Infinity when
 * neither can trip (never in practice — the idle candidate is always finite).
 */
export function computeAwayAt({ lastSeen, idleSeconds, lockedSeconds }) {
  const byIdle = lastSeen + Math.max(0, IDLE_AWAY_MS - idleSeconds * 1000);
  const byLock =
    lockedSeconds == null
      ? Infinity
      : lastSeen + Math.max(0, LOCK_AWAY_MS - lockedSeconds * 1000);
  return Math.min(byIdle, byLock);
}

/**
 * Three states (replaces the old visible/stale pair): "gone" = no heartbeat in
 * TTL (app not running); "away" = running but past awayAt; "present" = running
 * and the user is at the machine.
 */
export function desktopState(desktop, now = Date.now()) {
  if (!desktop || now - (desktop.lastSeen ?? 0) > PRESENCE_TTL_MS) return "gone";
  return now >= (desktop.awayAt ?? Infinity) ? "away" : "present";
}

// ---------------------------------------------------------------------------
// Cross-device router (the single arbiter — see docs/manta-tools-notify.md)
//
// Every notification (automatic opencode event OR an AI `notify` call) runs
// through `routeNotification`, which decides — knowing BOTH device presences —
// whether it goes to desktop, mobile, both, or escalates desktop→mobile. This
// is what guarantees "no duplicates": one place sees everything.
// ---------------------------------------------------------------------------

/**
 * Notification tier (Slack/Discord parity):
 *  - "blocking": an urgent notify → reaches every device immediately, never
 *    delayed or escalation-gated.
 *  - "informational": the box's own decision ping and a normal notify.
 * @param {{kind?: string, urgent?: boolean}} payload
 */
export function notifTier(payload) {
  return (payload?.kind === "notify" || payload?.kind === "decision") && payload?.urgent ? "blocking" : "informational";
}

/**
 * Pure routing for one notification. `deferMobile` (= park for the ticker) is
 * how the phone gets at most one delivery per notif, delayed not added. Desktop
 * "viewing S" is client-side; mobile's is server-side via `focus*` (can't un-send).
 */
export function routeNotification(payload, presence, now = Date.now()) {
  const tier = notifTier(payload);
  const desktop = presence?.desktop;
  const state = desktopState(desktop, now);
  const mobileViewingThis =
    !!presence?.focusVisible &&
    !!presence?.focusSessionId &&
    presence.focusSessionId === payload?.sessionId;

  if (tier === "blocking") {
    // Both devices, now; user has confirmed this branch — do not change it.
    return { desktop: true, mobileNow: !mobileViewingThis, deferMobile: false };
  }
  switch (state) {
    case "present": // at the desk → desktop now, park mobile until they leave
      return { desktop: true, mobileNow: false, deferMobile: !mobileViewingThis };
    case "away": // left the desk but Mac open → desktop now + mobile now
      return { desktop: true, mobileNow: !mobileViewingThis, deferMobile: false };
    case "gone":
    default: // desktop not running → mobile only
      return { desktop: false, mobileNow: !mobileViewingThis, deferMobile: false };
  }
}

// ---------------------------------------------------------------------------
// Event classification (pure) + dispatch (stateful)
// ---------------------------------------------------------------------------

// MantaUI's notification body for the plan_exit approval, replacing opencode's
// raw "Plan at <derived .md path>…" text so no opencode path ever leaks to the
// user. The plan page URL (BET-992) is appended when the box is addressable.
const PLAN_READY_BODY =
  "Your plan is ready to review — open it, then approve or keep planning.";

/**
 * Decide whether an opencode event should produce a notification and, if so,
 * what it says. Pure — all state comes in via `ctx`.
 *
 * Only an ask that waits for the person produces one (S3): a permission or a question. A turn that ended, a session that errored and
 * every other event produce nothing.
 *
 * @param {{type?: string, properties?: any}} evt
 * @param {{ label?: string|null }} ctx
 * @returns {{ kind: string, title: string, body: string, sessionId: string|null, tag: string }|null}
 */
export function classifyPushEvent(evt, ctx) {
  const type = evt?.type;
  const props = evt?.properties ?? {};
  const sessionId = typeof props.sessionID === "string" ? props.sessionID : null;
  const tagBase = sessionId ?? "global";

  // Every notification's TITLE is the session's "workspace / session-name"
  // label (resolved from tmux by firePush) so the user can tell WHICH chat the
  // push is about at a glance. The kind-specific context moves to the body.
  // When the label can't be resolved (session not in tmux, lookup failed) we
  // fall back to the per-kind descriptive title via titleOr(fallback).
  const label = typeof ctx?.label === "string" && ctx.label ? ctx.label : null;
  const titleOr = (fallback) => label ?? fallback;

  switch (type) {
    case "permission.asked": {
      const requestId = typeof props.id === "string" ? props.id : null;
      const out = {
        kind: "permission",
        title: titleOr("Permission needed"),
        body: label
          ? "Permission needed — Claude wants to run a tool. Tap to review."
          : "Claude wants to run a tool. Tap to review.",
        sessionId,
        tag: `perm-${tagBase}`,
      };
      if (requestId) {
        out.requestId = requestId;
        // Static action set — permission replies are always these three, so the
        // client can pre-register them as a fixed notification category (unlike
        // question answers, whose titles vary per ask).
        out.actions = [
          { action: "allow-once", title: "Allow once" },
          { action: "allow-always", title: "Always allow" },
          { action: "deny", title: "Deny" },
        ];
      }
      return out;
    }
    case "question.asked": {
      // The event's properties IS the QuestionRequest: { id: que_…, sessionID,
      // questions: [{ question, header, options:[{label}], multiple?, custom? }] }.
      // Put the real question text in the body, and (for a single single-select
      // question) expose the options as notification actions so the user can
      // answer straight from the notification — iOS surfaces these on
      // long-press. `que_…` (properties.id) is the reply key.
      const qs = Array.isArray(props.questions) ? props.questions : [];
      const first = qs[0];
      const requestId = typeof props.id === "string" ? props.id : null;
      // Body shows the question text, prefixed with the header when we have a
      // label in the title (so the "what kind" cue isn't lost). Without a label
      // the title still carries the header (legacy "Claude: <header>" form).
      // opencode's plan_exit approval is MantaUI's "Plan ready" handoff: swap
      // the raw "Plan at <path>.md…" question for a clean line + the plan page
      // URL (BET-992) when the box is addressable. Everything else is unchanged.
      const isPlan = isPlanExitQuestion(first);
      let qBody = first?.question || "Claude needs your input to continue.";
      if (isPlan) {
        const url = planPageUrl(sessionId, publicBaseUrl());
        qBody = url ? `${PLAN_READY_BODY}\n\n${url}` : PLAN_READY_BODY;
      }
      const out = {
        kind: "question",
        title: titleOr(
          first?.header ? `Claude: ${first.header}` : "Claude has a question",
        ),
        body: isPlan
          ? qBody
          : label && first?.header
            ? `${first.header} — ${qBody}`
            : qBody,
        sessionId,
        tag: `question-${tagBase}`,
        requestId,
      };
      // Quick-reply only makes sense for ONE single-select, non-free-text
      // question. Multi-question / multi-select / custom fall back to "open the
      // app to answer" (body tap), but still show the question text.
      if (
        requestId &&
        qs.length === 1 &&
        first &&
        !first.multiple &&
        !first.custom &&
        Array.isArray(first.options) &&
        first.options.length > 0
      ) {
        const labels = first.options
          .map((o) => o?.label)
          .filter((l) => typeof l === "string" && l.length > 0);
        if (labels.length > 0) {
          // Index→label map so the SW can build the reply from the tapped
          // action ("ans:<i>"); platforms cap the visible count themselves.
          out.answers = labels;
          out.actions = labels
            .slice(0, 4)
            .map((label, i) => ({ action: `ans:${i}`, title: label }));
        }
      }
      return out;
    }
    default:
      return null;
  }
}

/**
 * Pure: should an ask's ping be dropped? When the session can't be resolved to a tmux chat window (null label): it is a SUBAGENT child (it inherited the
 * parent's directory, runs on the same scoped /event stream, but has no `@manta-session-id` of its own) or a stale orphan — there is no chat for the user to
 * land on, and the ping would be a nameless one that deep-links nowhere. A BACKGROUND JOB's own session is never dropped here: a permission/question there
 * means the job is BLOCKED and will sit forever until the user acts.
 *
 * @param {{kind?: string}|null} payload  classifyPushEvent result
 * @param {string|null} label             resolved "workspace / session-name", or null
 * @param {boolean}     isBackgroundJob   true when this session is a background job's own child
 * @returns {boolean}
 */
export function shouldSuppressNotification(payload, label, isBackgroundJob) {
  if (isBackgroundJob === true) return false;
  return !label && (payload?.kind === "permission" || payload?.kind === "question");
}

/**
 * Build the "workspace / session-name" notification title for an opencode
 * sessionID by scanning tmux projects (workspace = tmux session, session-name
 * = window name). Pure — takes the already-fetched projects list so it can be
 * unit-tested without a live tmux.
 *
 * @param {Array<{tmuxSession:string, windows:Array<{name:string, opencodeSessionId:string|null}>, tree?:object[]}>} projects
 * @param {string|null} sessionId
 * @returns {string|null} "workspace / session-name", or null if not found.
 */
export function buildSessionLabel(projects, sessionId) {
  if (!sessionId || !Array.isArray(projects)) return null;
  for (const proj of projects) {
    const wins = Array.isArray(proj?.windows) ? proj.windows : [];
    for (const w of wins) {
      if (w?.opencodeSessionId === sessionId) {
        const workspace = proj.tmuxSession || "";
        const name = w.name || "";
        if (workspace && name) return `${workspace} / ${name}`;
        return workspace || name || null;
      }
    }
  }
  // Only after checking ALL windows: a stamped window always wins over a tree fallback.
  for (const proj of projects) {
    for (const root of proj?.tree ?? []) {
      const pending = [root];
      while (pending.length) {
        const node = pending.pop();
        if (node?.sessionId === sessionId) {
          const rootName = root.title || "Session";
          const name = node === root ? rootName : `${rootName} › ${node.title || "Session"}`;
          return proj.tmuxSession ? `${proj.tmuxSession} / ${name}` : name;
        }
        pending.push(...(node?.children ?? []));
      }
    }
  }
  return null;
}

let _sessionProjectsReader = null;

/** The status owner's annotated projects (including virtual rows); no second tree builder in push. */
export function setSessionProjectsReader(reader) {
  _sessionProjectsReader = typeof reader === "function" ? reader : null;
}

// Resolve a sessionID → "workspace / session-name" by querying live tmux, then the session tree.
// Best-effort: any failure returns null so the push falls back to generic copy.
async function resolveSessionLabel(sessionId) {
  if (!sessionId) return null;
  try {
    const projects = await tmux.listProjects();
    const windowLabel = buildSessionLabel(projects, sessionId);
    if (windowLabel) return windowLabel;
    return buildSessionLabel(await _sessionProjectsReader?.(), sessionId);
  } catch {
    return null;
  }
}

// Is this opencode session a background job's own child session? Such a job
// reports its outcome into the parent's transcript, so a done/error push for
// it is pure duplicate noise. Best-effort: any failure returns false, so a
// broken store degrades to today's behaviour (notify) rather than silence.
async function isBackgroundJobSession(sessionId) {
  if (!sessionId) return false;
  try {
    const jobs = await loadJobs();
    return jobs.some((j) => j.childSessionID === sessionId);
  } catch {
    return false;
  }
}

// De-dupes raw opencode events (each arrives on both streams) — see seenIds.mjs.
const _seenEvents = createSeenIdFilter();

// ---------------------------------------------------------------------------
// Desktop sink + deferred mobile delivery
// ---------------------------------------------------------------------------

let _desktopSink = null;

/** Inject the desktop notification sink (publishes to the bus). */
export function setDesktopSink(fn) {
  _desktopSink = typeof fn === "function" ? fn : null;
}

let _onSent = null; // told of every notification routed, for the count the `notify` tool reports

export function setSendRecorder(fn) {
  _onSent = typeof fn === "function" ? fn : null;
}

// Parked mobile-push deliveries keyed by tag (same-tag entry is overwritten).
const _deferredMobile = new Map();
/** Cancel every parked mobile delivery (user returned to the desk). */
export function cancelAllDeferredMobile() {
  _deferredMobile.clear();
}
/** Drop the parked delivery of one tag (that question was answered). */
export function cancelDeferredMobileForTag(tag) {
  for (const entry of _offered) if (entry.tag === tag) takeBackNews(entry);
  _deferredMobile.delete(tag);
}

/** An ask in a chat was answered: its parked PING goes. A notification a chat or the box chose to send is not one, and stays. */
function cancelDeferredPingsForSession(sessionId) {
  for (const [tag, entry] of _deferredMobile) {
    if (entry.sessionId === sessionId && tag.startsWith("decision-")) _deferredMobile.delete(tag);
  }
}

/** Test hook: tags with a parked mobile delivery. */
export function _deferredMobileTags() {
  return [..._deferredMobile.keys()];
}
/** Walk parked deliveries: deliver when away/gone; drop after 30 min; else leave. */
export async function flushDeferredMobile(now = Date.now()) {
  const STALE_DEFERRED_MS = 30 * 60_000;
  for (const [tag, entry] of [..._deferredMobile]) {
    const state = desktopState(_desktop, now);
    if (state === "away" || state === "gone") {
      _deferredMobile.delete(tag);
      await sendPush(entry.payload).catch((e) =>
        console.warn("[push] deferred send failed:", e?.message ?? e),
      );
    } else if (now - entry.deferredAt > STALE_DEFERRED_MS) {
      _deferredMobile.delete(tag);
    }
  }
}
/** 30s poller that flushes parked deliveries; started from index.mjs. */
export function startDeferredMobilePoller({ intervalMs = 30_000 } = {}) {
  let inFlight = false;
  const timer = setInterval(async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await flushDeferredMobile();
    } finally {
      inFlight = false;
    }
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

// ---------------------------------------------------------------------------
// News in a voice call (spec 2026-12-27-voice-mode-v1.md §7): a notification about to go out is offered to the call first, and isn't sent when
// it was fully heard there. Each one is said or sent by itself: only its own question being answered or withdrawn takes a waiting one back.
// ---------------------------------------------------------------------------

export const NEWS_SHUTDOWN_MS = 3000;

let _newsOffer = null; // (payload, { signal, project, madeUpTitle }) → null with no live call, else Promise<heard>
const _offered = new Set(); // { tag, abort, sessionId, ids: Set still open, any, withdrawn }
const _waitingSends = new Set(); // sends that wait for the call, until they have gone out

/** Inject the voice call's `offer`. */
export function setNewsOffer(fn) {
  _newsOffer = typeof fn === "function" ? fn : null;
}

function takeBackNews(entry) {
  _offered.delete(entry);
  entry.withdrawn = true;
  entry.abort.abort();
}

/** That ask is answered or gone. A ping of several goes only when all of them are. */
function withdrawNews(id, sessionId = null) {
  for (const entry of _offered) {
    if (!entry.ids.has(id) || (sessionId && entry.sessionId && entry.sessionId !== sessionId)) continue;
    entry.ids.delete(id);
    if (entry.any || entry.ids.size === 0) takeBackNews(entry);
  }
}

/** Offers the notification to a live call. Null: there is none, or it can't wait for speech (it is still said). */
function offerNews(payload, { madeUpTitle = false } = {}) {
  const abort = new AbortController();
  let told;
  try {
    told = _newsOffer?.(payload, { signal: abort.signal, project: () => resolveProject(payload.sessionId), madeUpTitle });
  } catch (e) {
    console.warn("[push] couldn't offer a notification to the call:", e?.message ?? e);
  }
  if (!told) return null;
  // a box ping of several decisions: how many of them are no chat's (`cards`), and so can all be told apart and can wait
  const group = payload.tag.startsWith("decision-") && payload.title !== decisionTitle(payload.projectName, 1);
  const cards = payload.cards ?? [];
  const allCards = group && payload.title === decisionTitle(payload.projectName, cards.length);
  const ids = group ? (allCards ? cards : []) : [payload.card, ...cards, payload.requestId].filter(Boolean);
  const entry = { tag: payload.tag, abort, sessionId: payload.sessionId ?? null, ids: new Set(ids), any: !group, withdrawn: false };
  _offered.add(entry);
  const done = Promise.resolve(told)
    .catch((e) => {
      console.warn("[push] the call couldn't say a notification:", e?.message ?? e);
      return false;
    })
    .then((heard) => {
      _offered.delete(entry);
      return { heard, withdrawn: entry.withdrawn };
    });
  const atOnce = payload.urgent || payload.source === "frozen" || (group && !allCards);
  return atOnce ? null : done;
}

/** Sends a notification, after a live call has had its chance to say it. */
function dispatchNotification(payload, about) {
  const offered = offerNews(payload, about);
  if (!offered) return routeAndSend(payload);
  const send = offered.then(({ heard, withdrawn }) => {
    // (unreached to the box's pings, so that one that only looked answered can ping again)
    if (withdrawn) return { unreached: true, withdrawn: true };
    if (!heard) return routeAndSend(payload);
    console.log(`[push] not-sent reason=heard-in-call kind=${payload.kind} sid=${payload.sessionId}`);
    countSent();
    return { unreached: false };
  });
  _waitingSends.add(send);
  const gone = () => _waitingSends.delete(send);
  send.then(gone, gone);
  return send;
}

/**
 * At shutdown, after the call has ended: what it released goes out before `drain` closes the connections, for at most `maxMs`. Nothing
 * waiting: `drain` runs at once.
 */
export async function drainAfterNews(drain, { maxMs = NEWS_SHUTDOWN_MS } = {}) {
  if (_waitingSends.size) {
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, maxMs)));
    await Promise.race([Promise.allSettled([..._waitingSends]), late]);
    clearTimeout(timer);
  }
  return drain();
}

/** Fire routed legs: sink if desktop, sendPush now if mobileNow, else park it. */
async function routeAndSend(payload, now = Date.now()) {
  // A re-notify for the same tag supersedes any parked delivery.
  _deferredMobile.delete(payload.tag);

  const route = routeNotification(
    payload,
    {
      desktop: _desktop,
      focusSessionId: _focus.sessionId,
      focusVisible: _focus.visible,
    },
    now,
  );

  console.log(
    `[push] route kind=${payload.kind} sid=${payload.sessionId} ` +
      `source=${payload.source ?? "ping"} ` +
      (payload.cards ?? (payload.card ? [payload.card] : [])).map((c) => `card=${c} `).join("") +
      `→ desktop=${route.desktop} mobileNow=${route.mobileNow} ` +
      `deferMobile=${route.deferMobile}`,
  );

  // (an urgent push is routed to the desktop even when none is running: nobody gets that one)
  let desktopGot = false;
  if (route.desktop && _desktopSink) {
    try {
      _desktopSink(payload);
      desktopGot = desktopState(_desktop, now) !== "gone";
    } catch (e) {
      console.warn("[push] desktop sink failed:", e?.message ?? e);
    }
  }

  let phoneFailed = false;
  if (route.mobileNow) {
    phoneFailed = !(await sendPush(payload));
  } else if (route.deferMobile) {
    _deferredMobile.set(payload.tag, {
      payload,
      sessionId: payload.sessionId ?? null,
      deferredAt: now,
    });
  }

  // `unreached`: the phone was due now and couldn't be reached, and no desktop has it either. Such a notification isn't counted as gone out.
  const unreached = phoneFailed && !desktopGot;
  if (!unreached) countSent();
  return { unreached };
}

function countSent() {
  try {
    _onSent?.();
  } catch (e) {
    console.warn("[push] couldn't count the notification:", e?.message ?? e);
  }
}

// ---------------------------------------------------------------------------
// The box's decision ping (notify by judgment §3.6). The rules live in work/pings.mjs; this is the glue to the router: what decides a ping is `_pings`, what carries it
// to a device is `dispatchNotification`. It is "informational" (desktop first, the phone when away): the router picks the device.
// ---------------------------------------------------------------------------

let _projectOf = null; // sessionID → { slug, name } | null, injected by index.mjs (the registry lookup)
let _onPinged = null; // the decisions of a ping that went out
let _onAsked = null; // a permission or question was asked: a count read before it is out of date
let _onAnswered = null; // an ask in a chat was answered: what waits has moved

/** Inject what the pings need from the box: where a session works, what a request was called, the count behind the icon number (`badge`), where the number
 * sent is kept (`badgeStore`) and who to tell when an ask in a chat was raised (`asked`) or answered (`answered`). Any may be omitted. */
export function setPingSources({ projectOfSession, pinged, badge, badgeStore, answered, asked } = {}) {
  _onAsked = typeof asked === "function" ? asked : null;
  _readBadge = typeof badge === "function" ? badge : null;
  _badgeStore = badgeStore ?? null;
  _onAnswered = typeof answered === "function" ? answered : null;
  _projectOf = typeof projectOfSession === "function" ? projectOfSession : null;
  _onPinged = typeof pinged === "function" ? pinged : null;
}

// Best-effort: a session the box can't place (or one it couldn't ask about in time) is a decision of no project ("Manta needs you").
async function resolveProject(sessionId) {
  if (!sessionId || !_projectOf) return null;
  try {
    return (await _projectOf(sessionId)) ?? null;
  } catch (e) {
    console.warn("[push] couldn't place the session for its ping:", e?.message ?? e);
    return null;
  }
}

const _pings = createPings({
  send: (payload) => dispatchNotification(payload),
  viewing: (project) => isViewingProject(project),
  onSent: (items) => _onPinged?.(items),
  log: (line) => console.log(line),
});

/** A decision no chat can judge (a frozen turn, a question with no chat open). Idempotent per `id`. See `createPings`. */
export const pingDecision = (decision) => _pings.decision(decision);
/** That decision is answered, dismissed or settled: it will not ping. */
export const pingWithdraw = (id) => {
  _pings.withdraw(id);
  withdrawNews(id);
};
/** These are open again: a withdrawn one may ping. */
export const pingReopen = (ids) => _pings.reopen(ids);
/** A chat judges that one now: the box no longer holds it. */
export const pingRelease = (id) => _pings.release(id);
/** Test hook: how many decisions the box holds. */
export const _pingsHeld = () => _pings.held();

/**
 * AI-triggered notification — the manta-native `notify` opencode tool POSTs here
 * via POST /api/notify. Session-tied: carries the originating sessionID so it
 * deep-links + dedupes like every other push.
 *
 * `sessionID` is a real, load-bearing field — it travels to the phone and the
 * native app deep-links a tap to that session, so a caller must never pass a
 * synthetic id just to influence the notification-shade tag (BET-1465 review:
 * doing so opened a tap onto a session that doesn't exist). A caller with no
 * real session to attribute the notify to (e.g. a background suggestion)
 * should instead pass an explicit `tag` — this OVERRIDES the tag only; the
 * default `notify-${sessionID ?? "global"}` formula below is unchanged for
 * every existing caller that doesn't pass one.
 *
 * `routineRunId` (routines, spec §5.4) rides along into the desktop payload so a
 * click opens the Routines pane at that run. A routine notification passes NO
 * sessionID — its run session has no window, so a session deep link would be dead.
 *
 * @param {{message:string, title?:string, urgent?:boolean, sessionID?:string, tag?:string, routineRunId?:string}} args
 */
export async function fireNotify({ message, title, urgent, sessionID, tag, routineRunId, source } = {}) {
  const sid = typeof sessionID === "string" ? sessionID : null;
  const label = await resolveSessionLabel(sid);
  const payload = {
    kind: "notify",
    urgent: !!urgent,
    title: title || label || "Notification",
    body: typeof message === "string" ? message : "",
    sessionId: sid,
    tag: typeof tag === "string" && tag ? tag : `notify-${sid ?? "global"}`,
    ...(typeof routineRunId === "string" && routineRunId ? { routineRunId } : {}),
    ...(source ? { source } : {}),
  };
  const { unreached } = await dispatchNotification(payload, { madeUpTitle: !title });
  return { ok: true, ...(unreached ? { unreached } : {}) };
}

/**
 * A question a chat chose to notify (spec 2026-12-26-notify-by-judgment §3.1): the shape of today's question alert, built from its Needs-you
 * entry (`decisionEntries`), so both installed apps answer it from the notification as they do today.
 */
export async function fireCard({ entry, message, title, urgent, project = null, projectName = null, source }) {
  const name = projectName || "Manta";
  const { unreached, withdrawn } = await dispatchNotification({
    kind: "decision", title: title || decisionTitle(name, 1), body: message, urgent: !!urgent,
    sessionId: entry.sessionId ?? null, tag: `question-${entry.id}`, card: entry.id, project, projectName: name,
    target: { kind: "decision", key: entry.cardKey ?? null },
    ...(entry.extras ?? {}),
    ...(source ? { source } : {}),
  });
  return { ok: true, ...(unreached ? { unreached } : {}), ...(withdrawn ? { withdrawn } : {}) };
}

// ---------------------------------------------------------------------------
// The icon number (iPhone app spec C4): the desktop's Needs-you count. Every alert carries it; when it moves without one, a push with the number alone follows.
// ---------------------------------------------------------------------------

/** An alert doesn't wait longer than this for the count: it goes out without one. */
const BADGE_READ_MS = 3000;
let _readBadge = null; // () → the count now, injected by index.mjs
let _badgeStore = null; // { load, save }: the number the phones were last sent
let _lastCount = null; // the count at the last observation
let _badgeQueue = Promise.resolve();

async function currentBadge() {
  if (!_readBadge) return null;
  let timer;
  try {
    const n = await Promise.race([
      _readBadge(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the read took too long")), BADGE_READ_MS); }),
    ]);
    return Number.isInteger(n) && n >= 0 ? n : null;
  } catch (e) {
    console.warn("[push] couldn't count what waits for the icon number:", e?.message ?? e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Keep what the phones were sent. A store that can't be written is logged: the alert itself has gone. */
function noteBadgeSent(n, lowered = false) {
  try {
    _badgeStore?.save(n, lowered);
  } catch (e) {
    console.warn("[push] couldn't keep the icon number sent:", e?.message ?? e);
  }
}

/** Is a number above zero on the phones' icon, as far as the box knows? */
export function badgeShowing() {
  try {
    return (_badgeStore?.load() ?? 0) > 0 || _badgeStore?.lowered() === true;
  } catch {
    return true; // can't tell: look again
  }
}

/**
 * The count was read: when it moved (since the last reading, or against what the phones were sent), send the number alone. It makes no sound
 * and shows nothing; a number an alert already carried is not sent again.
 */
export function syncBadge(count) {
  const run = _badgeQueue.then(async () => {
    const before = _lastCount;
    _lastCount = count;
    const sent = _badgeStore?.load() ?? null;
    const fell = (before != null && count < before) || (sent != null && count < sent);
    const rose = sent != null ? count > sent : before != null && count > before;
    if (!fell && !rose) return;
    // (not sent: the store is as it was, so the next reading tries again)
    if (await sendApnsFanout({ badge: count })) noteBadgeSent(count, sent == null || count < sent);
  });
  _badgeQueue = run.catch((e) => console.warn("[push] couldn't send the icon number:", e?.message ?? e));
  return _badgeQueue;
}

async function sendPush(payload) {
  // APNs is now the ONLY delivery leg (BET-559 removed the Web Push/VAPID leg
  // along with the retired PWA). Fire it and surface failures as warnings so a
  // gateway/HTTP error never throws out of the notification path.
  // A lone permission ask keeps the kind the hosted gateway gives the iOS permission buttons to ("MANTA_PERMISSION"); everything else goes as it is.
  const badge = await currentBadge();
  const out = { ...payload, ...(payload.apnsKind ? { kind: payload.apnsKind } : {}), ...(badge != null ? { badge } : {}) };
  const outcome = {};
  try {
    const taken = await sendApnsFanout(out, { outcome });
    if (taken && badge != null) noteBadgeSent(badge);
    // (undefined: there is no phone to send to, which is no failure)
    return taken !== false && !outcome.refused;
  } catch (e) {
    console.warn("[push] apns fanout failed:", e?.message ?? e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// APNs native-push delivery leg (BET-181 → BET-199 → BET-201)
//
// APNs signing + HTTP/2 lives in src/gateway/apns.mjs (BET-199). Boxes no
// longer hold the .p8. This file owns the box-side device-token store
// (APNS_TOKENS_PATH / addApnsToken / removeApnsToken) and fans every
// registered token out to the hosted gateway via POST ${GATEWAY_BASE}/push
// (BET-201). The gateway is the SOLE APNs client; the box only orchestrates.
// Pruning is box-side (we own the token registry) — on a 200 from the gateway
// we walk the per-token results and call removeApnsToken for every
// `prune:true` entry.
// ---------------------------------------------------------------------------

// Gateway base URL. Env override only (no config key); "off" switches sending
// off, as it does registration (gatewayRegister.mjs).
export const GATEWAY_BASE = process.env.MANTA_GATEWAY_BASE || "https://gateway.mantaui.com";

// Box identity lives in ~/.manta/auth.json alongside box_token (see
// auth.mjs). We don't import auth.mjs here — it would create a cycle once
// BET-202 wires the registration module into index.mjs. Read just the two
// fields we need directly.
const AUTH_PATH = statePath("auth.json");

export async function readBoxGatewayIdentity() {
  const parsed = readJsonSync(statePath("auth.json"), null);
  if (!parsed) return null;
  const box_id = typeof parsed.box_id === "string" ? parsed.box_id : null;
  const gateway_token =
    typeof parsed.gateway_token === "string" ? parsed.gateway_token : null;
  if (!box_id || !gateway_token) return null;
  return { box_id, gateway_token };
}

// Test hooks — let unit tests inject fakes without touching globals.
let _fetchImpl = null;
let _loadApnsTokensOverride = null;
let _removeApnsTokenOverride = null;
let _gatewayBaseOverride = null;
let _readBoxGatewayIdentityOverride = null;

export function _setFanoutFakesForTest({
  fetchImpl,
  loadApnsTokens,
  removeApnsToken,
  gatewayBase,
  readBoxGatewayIdentity: readId,
} = {}) {
  if (fetchImpl !== undefined) _fetchImpl = fetchImpl;
  if (loadApnsTokens !== undefined) _loadApnsTokensOverride = loadApnsTokens;
  if (removeApnsToken !== undefined) _removeApnsTokenOverride = removeApnsToken;
  if (gatewayBase !== undefined) _gatewayBaseOverride = gatewayBase;
  if (readId !== undefined) _readBoxGatewayIdentityOverride = readId;
}

export function _resetFanoutFakesForTest() {
  _fetchImpl = null;
  _loadApnsTokensOverride = null;
  _removeApnsTokenOverride = null;
  _gatewayBaseOverride = null;
  _readBoxGatewayIdentityOverride = null;
}

/**
 * Fan APNs out via the hosted gateway. Reads the box's device-token store,
 * POSTs { box_id, tokens, payload } to ${GATEWAY_BASE}/push with a Bearer
 * token read from ~/.manta/auth.json, and prunes every `prune:true` entry
 * on a 200 response. Best-effort: any failure (network, non-2xx, missing
 * auth) is logged and dropped — push must never crash the event bus.
 *
 * @param {object} payload
 * @param {{ outcome?: { refused?: boolean } }} [opts] `outcome.refused` is set when the gateway took it and every live phone refused it
 * @returns {Promise<true|false|undefined>} true when the gateway took it, false when it couldn't be sent, undefined when there is no phone
 */
export async function sendApnsFanout(payload, opts = {}) {
  const base = _gatewayBaseOverride ?? GATEWAY_BASE;
  if (base === "off") return;

  // Read the device-token registry. If there are no tokens, nothing to do.
  const tokens = await (_loadApnsTokensOverride
    ? _loadApnsTokensOverride()
    : loadApnsTokens());
  if (!Array.isArray(tokens) || tokens.length === 0) return;
  const allValues = tokens.map((t) => t?.token).filter((t) => typeof t === "string");
  // Self-heal before sending: drop entries the gateway would reject (one invalid
  // token 400s the WHOLE batch) AND collapse case-insensitive duplicates (case is
  // insignificant, so a two-spelling store delivers twice) — same repair as the
  // invalid-token self-heal. `remove` is case-insensitive (see removeApnsToken).
  const pruneToken = _removeApnsTokenOverride ?? removeApnsToken;
  const survivors = new Set();
  const toPrune = [];
  for (const t of allValues) {
    if (!isValidApnsToken(t) || survivors.has(t.toLowerCase())) {
      toPrune.push(t);
    } else {
      survivors.add(t.toLowerCase());
    }
  }
  if (toPrune.length > 0) {
    for (const t of toPrune) {
      await pruneToken(t).catch(() => {});
    }
    console.warn(
      `[push] pruned ${toPrune.length} stored token(s): invalid or case-duplicate`,
    );
  }
  const tokenValues = [...survivors];
  if (tokenValues.length === 0) return;

  // Resolve the box identity + gateway_token from auth.json.
  const ident = await (_readBoxGatewayIdentityOverride
    ? _readBoxGatewayIdentityOverride()
    : readBoxGatewayIdentity());
  if (!ident) {
    console.warn(
      "[push] gateway send skipped: ~/.manta/auth.json missing box_id or gateway_token " +
        "(box has not yet registered with the gateway; BET-202 will start that on boot)",
    );
    return false;
  }
  const url = `${base}/push`;
  const doFetch = _fetchImpl ?? globalThis.fetch;

  let resp;
  try {
    resp = await doFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ident.gateway_token}`,
      },
      body: JSON.stringify({
        box_id: ident.box_id,
        tokens: tokenValues,
        payload,
      }),
    });
  } catch (e) {
    console.warn(
      `[push] gateway send failed: ${e?.message ?? e} (url=${url})`,
    );
    return false;
  }

  if (!resp || !resp.ok) {
    console.warn(
      `[push] gateway send failed: status=${resp?.status ?? "?"} url=${url}`,
    );
    return false;
  }

  // Walk per-token results; prune entries the gateway classified as dead.
  let results;
  try {
    const body = await resp.json();
    results = body?.results;
  } catch (e) {
    console.warn("[push] gateway send failed: malformed JSON:", e?.message ?? e);
    return false;
  }
  if (!Array.isArray(results)) return true;
  for (const r of results) {
    // Apple's word for a refusal (a newer gateway sends it). The token is never logged.
    if (r?.ok === false && typeof r.reason === "string") {
      const reason = typeof r.token === "string" && r.token ? r.reason.replaceAll(r.token, "…") : r.reason;
      console.warn(`[push] a device was refused: ${reason.slice(0, 100)}`);
    }
  }
  // every live phone refused: the gateway took it, but nobody gets it (a pruned token is a phone that is gone, not a failure)
  if (opts.outcome && results.every((r) => r?.ok === false) && results.some((r) => r.prune !== true)) opts.outcome.refused = true;
  const remove = _removeApnsTokenOverride ?? removeApnsToken;
  for (const r of results) {
    if (r?.prune === true && typeof r.token === "string") {
      await remove(r.token).catch(() => {});
    }
  }
  console.log(
    `[push] gateway ok count=${tokenValues.length} pruned=${
      results.filter((r) => r?.prune === true).length
    }`,
  );
  return true;
}

/**
 * Forward an opencode event to the push pipeline. Maintains the busy-set and
 * focus-aware suppression, then sends to all subscriptions. Best-effort: any
 * failure is logged, never thrown (the event bus must not break).
 *
 * NOTE: the caller must NOT invoke this for a permission.asked that was
 * auto-allowed by trust mode (there's nothing for the user to do).
 */
export async function firePush(evt) {
  try {
    // Each opencode event arrives on BOTH the global and scoped stream; drop one
    // already seen so one event = one notification (unless it has no id).
    if (_seenEvents.seen(evt?.id)) return;

    const type = evt?.type;
    const props = evt?.properties ?? {};
    const sid = typeof props.sessionID === "string" ? props.sessionID : null;

    // The ask was answered or refused: it is not a decision waiting any more, so it never pings (S3).
    if (
      type === "question.replied" ||
      type === "question.rejected" ||
      type === "permission.replied" ||
      type === "permission.rejected"
    ) {
      const askId = typeof props.requestID === "string" ? props.requestID : typeof props.id === "string" ? props.id : null;
      if (askId) {
        _pings.withdraw(askId, sid);
        withdrawNews(askId, sid);
      }
      if (sid) cancelDeferredPingsForSession(sid);
      _onAnswered?.();
      return;
    }
    // asked: whatever read the count before this is out of date, before the alert asks for it
    if (type === "permission.asked" || type === "question.asked") _onAsked?.();

    // Only the two asks can ping from the event stream; resolve the "workspace / session-name" label
    // (the tmux lookup is paid for these alone, never for the streaming firehose).
    if (type !== "permission.asked" && type !== "question.asked") return;
    const label = await resolveSessionLabel(sid);
    const isJob = await isBackgroundJobSession(sid);

    const payload = classifyPushEvent(evt, { label });
    if (!payload) return;

    // Suppress an unresolvable ask: no tmux window stamps this sessionID (label is
    // null), so it's a SUBAGENT child session (it inherited the parent's directory
    // and runs on the same scoped /event stream) or a stale orphan — NOT a chat the
    // user opened. Such a push deep-links to a sessionId the app can't find. The
    // desktop renderer hides subagent idles via its childSessionIds allowlist; the
    // server pump has no parent/child awareness, so the null-label test is our proxy.
    if (shouldSuppressNotification(payload, label, isJob)) {
      console.log(`[push] ${payload.kind} sid=${sid} suppressed=unresolvable-session (no tmux @manta-session-id → subagent/orphan)`);
      return;
    }

    // A decision: the project's first pings at once, follow-ups are grouped (pings.mjs); the ping is
    // routed across devices (desktop / mobile / escalation) by dispatchNotification.
    const placed = await resolveProject(sid);
    const workspace = typeof label === "string" ? label.split(" / ")[0] : "";
    const { requestId, actions, answers } = payload;
    const lonePermission = payload.kind === "permission" && requestId; // (counted with others it is a plain decision: no buttons)
    _pings.decision({
      id: requestId ?? `${payload.kind}:${sid}`,
      project: placed?.slug ?? null,
      projectName: placed?.name ?? (workspace || null),
      text: classifyPushEvent(evt, {})?.body, // (without the session label's "header — " prefix: the ping's title names the project)
      sessionId: sid,
      // a question still pending as a form is one the run is stopped on
      extras: { source: "frozen", ...(requestId ? { requestId } : {}), ...(actions ? { actions } : {}), ...(answers ? { answers } : {}), ...(lonePermission ? { apnsKind: "permission" } : {}), ...(payload.kind === "question" ? { timeSensitive: true } : {}) },
    });
  } catch (e) {
    console.warn("[push] firePush error:", e?.message ?? e);
  }
}

// Test hook.
export function _resetPushState() {
  cancelAllDeferredMobile();
  _newsOffer = null;
  _offered.clear();
  _waitingSends.clear();
  _desktopSink = null;
  _onSent = null;
  _sessionProjectsReader = null;
  _focus = { sessionId: null, visible: false };
  _desktop = { lastSeen: 0, idleSeconds: 0, lockedSeconds: null, awayAt: Infinity, project: null };
  _pings.stop();
  _projectOf = null;
  _onPinged = null;
  _readBadge = null;
  _badgeStore = null;
  _onAsked = null;
  _onAnswered = null;
  _lastCount = null;
  _badgeQueue = Promise.resolve();
}
