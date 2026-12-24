// The lock screen card (iPhone app spec C5 and the box half of C7): the card tokens the app registers, and when the box sends each card its overview through the
// gateway's /push-activity. Times here are milliseconds; `staleAt` and `dismissAt` on the wire are Unix seconds.
//
// Load rule: nothing is computed and no timer runs while no card is registered. Otherwise the overview is read when a change event says it may have moved, and
// for the heartbeat and the two ends. There is no polling.
import { createHash } from "node:crypto";
import { statePath } from "../shared/paths.mjs";
import { createMutex, readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { GATEWAY_BASE, isValidApnsToken, readBoxGatewayIdentity } from "./push.mjs";

export const MIN_GAP_MS = 15_000;
export const HEARTBEAT_MS = 10 * 60_000;
export const STALE_AFTER_S = 30 * 60;
/** iOS ends a card after 8 hours: the box ends it just before, so the last words are its own. */
export const END_AFTER_MS = (7 * 60 + 50) * 60_000;
export const FORGET_AFTER_MS = 8 * 60 * 60_000;
export const STOPPED_DISMISS_S = 4 * 60 * 60;
export const QUIET_END_MS = 15 * 60_000;
/** The gateway has no time limit on Apple's answer: the box has its own. */
export const SEND_TIMEOUT_MS = 20_000;
export const RETRY_MS = 60_000;
export const OLD_GATEWAY_RETRY_MS = 60 * 60_000;
/** The bus events that can move what Home shows. */
const CHANGE_KINDS = new Set(["work.changed", "taskQuestion", "agentChange", "agentFleet"]);
const ACTIVITY_ID_RE = /^[\x21-\x7e]{1,128}$/;
const INVALID = Object.freeze({ ok: false, code: "INVALID" });

/** What a card was sent, without the time it was read: `needs:ready:digest`, so the next send knows whether either number moved. */
function hashOf(state) {
  const { at: _at, ...rest } = state;
  return `${state.needs}:${state.ready}:${createHash("sha256").update(JSON.stringify(rest)).digest("hex")}`;
}

/**
 * @param {{ overview: () => Promise<{ overview: object, quiet: boolean }>, path?: string, now?: () => number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout,
 *   fetchImpl?: typeof fetch, gatewayBase?: string, identity?: () => Promise<{ box_id: string, gateway_token: string }|null>, sendTimeoutMs?: number,
 *   log?: (line: string) => void, warn?: (...a: any[]) => void }} deps
 */
export function createActivityPush({ overview, path = statePath("activity-tokens.json"), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  fetchImpl = (...a) => globalThis.fetch(...a), gatewayBase = GATEWAY_BASE, identity = readBoxGatewayIdentity, sendTimeoutMs = SEND_TIMEOUT_MS,
  log = (line) => console.log(line), warn = console.warn }) {
  const stored = readJsonSync(path, []);
  // `dirty`, `retryAt`, `failing`: what this process knows about a card, never stored
  let cards = (Array.isArray(stored) ? stored : [])
    .filter((c) => typeof c?.activityId === "string" && isValidApnsToken(c.token) && Number.isFinite(c.startedAt))
    .map((c) => ({ ...c, lastSentAt: Number.isFinite(c.lastSentAt) ? c.lastSentAt : 0, dirty: true, retryAt: 0 }));
  const sending = new Map(); // activityId → the send in flight (never two for one card)
  const mutex = createMutex();
  let timer = null;
  let looking = null; // the pass in progress
  let lookAgain = false;
  let readAt = -Infinity;
  let holdUntil = 0; // an old gateway, or no identity yet: nothing is sent before this
  let oldGatewayLogged = false;

  const toStored = ({ activityId, token, startedAt, lastSentAt, lastHash, quietSince }) => ({ activityId, token, startedAt, lastSentAt, lastHash, quietSince });
  const save = () => writeJsonAtomic(path, JSON.stringify(cards.map(toStored), null, 2), { mode: 0o600 });
  /** The box's own writes: a store that can't be written is said, and the cards go on from memory. */
  const persist = () => mutex.runExclusive(save).catch((e) => warn("[activity] couldn't keep the cards:", e?.message ?? e));
  const drop = (card) => {
    cards = cards.filter((c) => c !== card);
    return persist();
  };

  // -- when -------------------------------------------------------------------

  const earliest = (card) => Math.max(card.lastSentAt + MIN_GAP_MS, card.retryAt, holdUntil);
  function dueAt(card) {
    if (sending.has(card.activityId) || gatewayBase === "off") return card.startedAt + FORGET_AFTER_MS;
    let due = card.dirty
      ? (card.lastHash == null ? 0 : readAt + MIN_GAP_MS) // (events that change nothing cost at most one read in this long; a card never sent doesn't wait)
      : Math.min(card.lastSentAt + HEARTBEAT_MS, card.startedAt + END_AFTER_MS, (card.quietSince ?? Infinity) + QUIET_END_MS);
    due = Math.max(due, earliest(card));
    return Math.min(due, card.startedAt + FORGET_AFTER_MS);
  }

  function arm() {
    if (timer) clearTimer(timer);
    timer = null;
    if (!cards.length) return;
    const due = Math.min(...cards.map(dueAt));
    timer = setTimer(() => { timer = null; void look(); }, Math.max(0, due - now()));
    timer?.unref?.();
  }

  // -- one pass -----------------------------------------------------------------

  async function pass() {
    const old = cards.filter((c) => now() >= c.startedAt + FORGET_AFTER_MS);
    for (const card of old) await drop(card);
    const due = cards.filter((c) => now() >= dueAt(c)); // (a card with a send out is not due: dueAt)
    if (!due.length) return;
    readAt = now();
    const marked = due.map((c) => [c, c.dirty]);
    for (const c of due) c.dirty = false; // (an event during the read marks it again)
    let read;
    try {
      read = await overview();
    } catch (e) {
      warn("[activity] couldn't read the overview for the lock screen card:", e?.message ?? e);
      for (const [c, dirty] of marked) { c.dirty ||= dirty; c.retryAt = now() + RETRY_MS; }
      return;
    }
    let changed = false;
    for (const card of due) {
      if (!cards.includes(card)) continue; // ended or replaced while the overview was read
      const t = now();
      const quietSince = read.quiet ? (card.quietSince ?? t) : undefined;
      if (quietSince !== card.quietSince) { card.quietSince = quietSince; changed = true; }
      const stopped = t >= card.startedAt + END_AFTER_MS;
      const quietEnd = !stopped && read.quiet && t - quietSince >= QUIET_END_MS;
      const state = stopped ? { ...read.overview, stopped: true } : read.overview;
      const hash = hashOf(state);
      if (!stopped && !quietEnd && hash === card.lastHash && t < card.lastSentAt + HEARTBEAT_MS) continue;
      send(card, { state, hash, end: stopped ? STOPPED_DISMISS_S : quietEnd ? 0 : null });
    }
    if (changed) await persist();
  }

  function look() {
    if (looking) { lookAgain = true; return looking; }
    looking = (async () => {
      do { lookAgain = false; await pass(); } while (lookAgain);
    })()
      .catch((e) => warn("[activity] the lock screen card pass failed:", e?.message ?? e))
      .finally(() => { looking = null; arm(); });
    return looking;
  }

  // -- sending ----------------------------------------------------------------

  /** POST /push-activity, abandoned after `sendTimeoutMs` whether or not the fetch heeds the abort. */
  async function post(body, token) {
    const abort = new AbortController();
    let limit;
    const late = new Promise((_, reject) => {
      limit = setTimer(() => { abort.abort(); reject(new Error(`the gateway didn't answer within ${sendTimeoutMs / 1000} s`)); }, sendTimeoutMs);
    });
    try {
      return await Promise.race([
        (async () => {
          const resp = await fetchImpl(`${gatewayBase}/push-activity`, {
            method: "POST", signal: abort.signal,
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          });
          return { status: resp.status, results: resp.ok ? (await resp.json())?.results : null };
        })(),
        late,
      ]);
    } finally {
      clearTimer(limit);
    }
  }

  async function deliver(card, { state, hash, end }) {
    const ident = await identity();
    if (!ident) {
      warn("[activity] the box has no gateway identity yet: the lock screen card can't be updated");
      holdUntil = now() + RETRY_MS;
      card.dirty = true;
      return;
    }
    const to = card.token; // (registered again while the send is out, the card may have another by the time it lands)
    const sentAt = now();
    const seconds = Math.floor(sentAt / 1000);
    const [needs, ready] = (card.lastHash ?? "0:0:").split(":").map(Number);
    const answer = await post({
      box_id: ident.box_id, tokens: [to], event: end == null ? "update" : "end", state,
      priority: state.needs !== needs || state.ready !== ready ? 10 : 5,
      staleAt: seconds + STALE_AFTER_S,
      ...(end == null ? {} : { dismissAt: seconds + end }),
    }, ident.gateway_token);
    if (answer.status === 404) {
      if (!oldGatewayLogged) warn("[activity] this gateway has no /push-activity yet: the lock screen card isn't updated, and it is tried again every hour");
      oldGatewayLogged = true;
      holdUntil = now() + OLD_GATEWAY_RETRY_MS;
      card.dirty = true;
      return;
    }
    const result = answer.results?.[0];
    if (result?.prune === true) {
      if (card.token !== to) return;
      log("[activity] a card's token is no longer valid: forgotten");
      if (cards.includes(card)) await drop(card);
      return;
    }
    if (result?.ok !== true) {
      const reason = typeof result?.reason === "string" ? `: ${result.reason.replaceAll(to, "…").slice(0, 100)}` : "";
      throw new Error(`the gateway didn't take it (status ${answer.status}${reason})`);
    }
    oldGatewayLogged = false;
    card.failing = false;
    if (!cards.includes(card)) return; // ended or replaced while it was on the way
    card.lastSentAt = sentAt;
    if (card.token !== to) return persist(); // the new token hasn't had the state
    if (end != null) return drop(card);
    card.lastHash = hash;
    await persist();
  }

  function send(card, what) {
    const id = card.activityId;
    const flight = deliver(card, what)
      .catch((e) => {
        // tried every minute: only the first failure since the card last got through is logged
        if (!card.failing) warn("[activity] couldn't update the lock screen card:", String(e?.message ?? e).replaceAll(card.token, "…"));
        card.failing = true;
        card.retryAt = now() + RETRY_MS;
        card.dirty = true;
      })
      .finally(() => { sending.delete(id); arm(); });
    sending.set(id, flight);
  }

  return {
    /** Continue the cards registered before a restart. */
    start() {
      arm();
    },
    /** `push:register-activity`. A card registered again keeps when it was last sent; a new token is sent the current state. */
    async register({ activityId, token, startedAt } = {}) {
      if (!ACTIVITY_ID_RE.test(typeof activityId === "string" ? activityId : "") || !isValidApnsToken(token) || !Number.isFinite(startedAt) || startedAt <= now() - FORGET_AFTER_MS) return INVALID;
      const value = token.toLowerCase();
      await mutex.runExclusive(async () => {
        const had = cards.find((c) => c.activityId === activityId);
        // the same object for the same card: a send that is out records its time on it
        const card = had ?? { activityId, lastSentAt: 0, lastHash: null };
        const before = cards;
        const was = had && { ...had };
        Object.assign(card, { lastHash: card.token === value ? card.lastHash : null, token: value, startedAt: Math.min(startedAt, now()), dirty: true, retryAt: 0 });
        cards = [...cards.filter((c) => c !== had && c.token !== value), card];
        try {
          await save();
        } catch (e) {
          cards = before;
          if (was) Object.assign(had, was);
          throw e;
        }
      });
      arm();
      return { ok: true };
    },
    /** `push:end-activity`: the app ended the card (or the person swiped it away). */
    async end({ activityId } = {}) {
      if (typeof activityId !== "string" || !activityId) return INVALID;
      await mutex.runExclusive(async () => {
        const before = cards;
        cards = cards.filter((c) => c.activityId !== activityId);
        if (cards.length === before.length) return;
        try {
          await save();
        } catch (e) {
          cards = before;
          throw e;
        }
      });
      arm();
      return { ok: true };
    },
    /** A bus event: with no card registered it costs nothing. */
    observe(evt) {
      if (!cards.length || !CHANGE_KINDS.has(evt?.kind)) return;
      for (const c of cards) c.dirty = true;
      if (!looking) arm();
      else lookAgain = true;
    },
    /** Test hook: resolves when no pass and no send is under way. */
    async settled() {
      while (looking || sending.size) await Promise.all([looking, ...sending.values()]);
    },
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}
