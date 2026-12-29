// streamInterp.mjs — the box-side interpreter (BET-551 / §17).
//
// The box is the single interpreter of the opencode session stream. This
// module consumes each raw OpenCode V2 event (`{id, type, data}` from
// `GET /api/event`) and derives the interpreted events — the stream FRAMES — that
// are published on the EXISTING in-process bus (events.mjs). The frame
// vocabulary and every payload shape are unchanged by the V2 cutover (spec K2):
// clients cannot tell which opencode generation produced them.
//
// Dependency-injected (publish, now, timers, shell reader) so it is pure and
// testable and never touches a live box. State is per opencode session id.
//
// V2 → frame mapping (see docs/superpowers/specs/2026-10-16-opencode-v2-cutover.md):
//   session.execution.started            running(true)
//   session.execution.succeeded          running(false), turnComplete
//   session.execution.failed             sessionError, running(false), turnComplete
//   session.execution.interrupted        aborted, running(false), turnComplete
//   session.retry.scheduled              retry (cleared by the next step / turn edge)
//   session.text.delta / reasoning.delta flush (V2 deltas are phrase-level: no buffering)
//   session.step.started                 messageChanged (the step's message now exists)
//   session.step.ended                   stepEnded, truncation?, context, cache, messageChanged
//   session.tool.input.started / .called toolStarted (+ todos for todo_write)
//   session.tool.progress                subagent (child session) | live shell polling
//   session.tool.success / .failed       toolOutput tail, toolEnded, toolBoundary, subagent?, planMode?
//   session.created {parentID}           childSession (published under the PARENT)
//   session.agent.selected               planMode
//   session.compaction.started/delta/ended   compaction; transcriptStale once the compaction's execution settles
//   form.created (kind question) / .replied / .cancelled   questions + attention
//   permission.asked / .replied          permissions + attention
//   session.inbox.delivered              messageChanged (the user message now exists) + inbox
//   session.inbox.enqueued / .cancelled / .delivery.changed   inbox (the pending-user-message list, K3)
// `session.usage.updated` is CUMULATIVE for the session, so context/cache come
// from the per-step `session.step.ended` tokens instead (the size of the last
// request, which is what the context bar means).

import { splitAttachedFiles, splitNoteFile } from "../shared/attachedFiles.mjs";
import { effectiveCacheTtl, isPauseGap } from "../shared/cacheTtlPolicy.mjs";
import {
  classifyFinish,
  describeTruncation,
  selectCacheTtlMs,
  computeStaleCache,
  isTerminalTodo,
  allTodosTerminal,
  selectActiveTodos,
  selectVisibleTodos,
  applyQuestionEvent,
  applyPermissionEvent,
  extractSubagentInfo,
  humanizeProviderError,
  compactionFirstLine,
  describeRetry,
  describeSessionError,
} from "../shared/streamInterpretation.mjs";
import { isPlanAgent } from "../shared/planMode.mjs";
import {
  errorFromV2,
  isQuestionForm,
  normalizeToolInput,
  permissionFromV2,
  questionFromForm,
  toolNameFromV2,
  toolOutputText,
  toolTitle, isBackgroundSubagent } from "../shared/opencodeV2.mjs";
import { createSeenIdFilter } from "./seenIds.mjs";
import { activityTarget, activityTimeoutMs } from "./jobLiveness.mjs";
import { createRunLedger } from "./runLedger.mjs";
import { isHiddenTool } from "./hiddenAsk.mjs";
import { isDelegateTool, isHandoffToolPart, isAgentChangeToolPart } from "./transcriptRuns.mjs";
import { buildContextPayload } from "./sessionContext.mjs";
import { randomUUID } from "node:crypto";

// How many sessions' conversation-or-not answers are remembered (oldest dropped; an answer is cheap to ask again).
const MAX_CONVERSATION_KINDS = 2000;
// At most this many session reads for that question are in flight at once.
const MAX_KIND_LOOKUPS = 4;

// At most one `messageChanged` frame per (session, message) per this window,
// with the trailing edge guaranteed (a change that lands inside the window is
// announced when the window closes, never dropped).
export const MESSAGE_CHANGED_COALESCE_MS = 100;

/** Reads in a row that find no such shell before its tail stops. */
const SHELL_GONE_READS = 5;

// Per-tool cap for the live tool-output tail (server half, BET-745). Once a
// single tool has streamed this many characters to the device, further output
// is dropped for that tool and a single "...truncated" marker is emitted so an
// endless bash can't balloon the device stream or box memory.
const MAX_TOOL_OUTPUT_CHARS = 20_000;

// How often a running shell's output is read (V2 pushes no per-chunk event): the first reads fast, so a short command streams as it
// runs, then slower (box load 2026-12-29: a silent command was read four times a second for as long as it ran).
export const SHELL_POLL_MS = 250;
const SHELL_FAST_READS = 4;
const SHELL_POLL_ACTIVE_MS = 1_000;
/** After a read that found nothing new, and once the display cap is reached. */
const SHELL_POLL_QUIET_MS = 3_000;

// Bounds of the in-flight streamed-text store (`inFlightText`).
export const IN_FLIGHT_MAX_CHARS = 200_000; // per part
export const IN_FLIGHT_MAX_SESSIONS = 64;
const ENDED_TOOLS_KEPT = 500; // per session, see releaseEndedTool

// ---------------------------------------------------------------------------
// The pending-user-message list (K2/K3) — pure core.
//
// The interpreter owns the list; clients never build it from raw events. An
// inbox item is surfaced only when it is a `user` item (synthetic / compaction /
// move entries are never shown). Ops are the three things an inbox event can do.
// ---------------------------------------------------------------------------

/** `Session.Inbox.User` (GET) or an `enqueued` event's `data.item` → the K2 item, else null (not something the user sent). */
export function inboxItemFromV2(raw, { id, created } = {}) {
  if (!raw || typeof raw !== "object" || raw.type !== "user") return null;
  if (raw.payload?.metadata?.askManta) return null; // Manta's words in a side chat: not the user's to edit or cancel
  const itemId = typeof id === "string" && id ? id : raw.id;
  if (typeof itemId !== "string" || !itemId) return null;
  const createdAt = Number.isFinite(raw.time?.created) ? raw.time.created : Number.isFinite(created) ? created : 0;
  const sent = splitAttachedFiles(raw.payload?.text);
  const carried = splitNoteFile(Array.isArray(raw.payload?.files) ? raw.payload.files : []);
  return {
    id: itemId,
    text: sent.text,
    // V2's default when omitted is steer.
    delivery: raw.delivery === "queue" ? "queue" : "steer",
    createdAt,
    attachmentCount: carried.files.length + carried.saved.length + sent.files.length,
  };
}

/** An inbox event → `{op:"add", item} | {op:"remove", id} | {op:"delivery", id, delivery}`, or null when it changes nothing we show. */
export function inboxOpFromEvent(evt) {
  const d = evt?.data ?? {};
  const id = d.inboxID;
  if (typeof id !== "string" || !id) return null;
  switch (evt.type) {
    case "session.inbox.enqueued": {
      const item = inboxItemFromV2(d.item, { id, created: evt.created });
      return item ? { op: "add", item } : null;
    }
    case "session.inbox.delivered":
    case "session.inbox.cancelled":
      return { op: "remove", id };
    case "session.inbox.delivery.changed":
      return d.delivery === "steer" || d.delivery === "queue" ? { op: "delivery", id, delivery: d.delivery } : null;
    default:
      return null;
  }
}

/** Apply one op. Idempotent: an `add` of a present id, a `remove` of an absent one, and a repeated `delivery` are no-ops (`changed:false`). */
export function applyInboxOp(items, op) {
  switch (op.op) {
    case "add":
      return items.some((i) => i.id === op.item.id) ? { items, changed: false } : { items: [...items, op.item], changed: true };
    case "remove":
      return items.some((i) => i.id === op.id) ? { items: items.filter((i) => i.id !== op.id), changed: true } : { items, changed: false };
    case "delivery": {
      const cur = items.find((i) => i.id === op.id);
      if (!cur || cur.delivery === op.delivery) return { items, changed: false };
      return { items: items.map((i) => (i.id === op.id ? { ...i, delivery: op.delivery } : i)), changed: true };
    }
    default:
      return { items, changed: false };
  }
}

// How long a cancel waits for V2 to confirm (an event) after the DELETE returns.
export const INBOX_CANCEL_WAIT_MS = 3000;

function newSessionState() {
  return {
    tools: new Map(),          // toolID -> { idx, callID, v2Name, name, input, status, sent, truncated, ended, messageID, childSessionId?, shellID? }
    childSessionIds: new Set(),
    liveChildStatus: new Map(), // child session id -> "running" | "idle"
    questions: [],             // QuestionLike[]
    permissions: [],           // PermissionLike[] (pending permission requests)
    lastCompleted: null,
    lastStepStart: null,       // epoch ms of the latest step start (one step = one model request); the cache lifetime's pause rule
    paused: false,             // two step starts were more than 5 minutes apart: a background session then carries the 1h cache
    cachedTokens: 0,
    running: false,
    runningSince: null,        // epoch ms when the running turn started (idle->busy edge)
    runningType: null,         // "busy" | "retry" | null; preserved for the connect-time snapshot replay
    todos: null,               // last todo_write list ; null = not seen
    model: null,               // { providerID, modelID } of the latest step
    contextEmitted: null,      // { totalInput, limit, model } of the last context emit
    lastStepTokens: null,      // normalized tokens of the last step (re-emit on a model change)
    cacheEmitted: null,        // key of the last `cache` emit (dedup)
    retryActive: false,        // a non-null `retry` frame is outstanding
    attention: null,           // last `attention` kind emitted ("question"|"permission"|null)
    rev: 0,                    // bumped on every running / ask change, so a slow read can tell a newer event overtook it
    compacted: false,          // a compaction ended; the transcript goes stale when its execution settles
    // The pending-user-message list (K3). `known` only after a hydration; `rev`
    // survives a reset to unknown so a re-hydrated snapshot always outranks the old one.
    inbox: { known: false, items: [], rev: 0, hyd: null }, // hyd: { log: op[], valid: boolean, promise }
  };
}

const textOf = (x) => (typeof x === "string" ? x : "");

/**
 * Create a stream interpreter. `publish(env)` is the bus publisher (a thin
 * wrapper over events.mjs). `now()` returns epoch-ms. Returns `{ interpret,
 * getState, … }`.
 */
export function createStreamInterpreter({
  publish,
  now = () => Date.now(),
  contextLimitFor = () => null,
  // Resolves the cache TTL the USER chose ("5m" | "1h"), or null when they never did / it can't be read (non-fatal).
  // Injected like contextLimitFor so the interpreter stays pure/testable; production wires the stored choice. The device
  // stream predicts staleness against the same TTL the desktop SessionHeader pill reads, so the two pills agree.
  // With no choice the TTL depends on the session (see `isConversation`).
  readCacheTtl = async () => null,
  // Is this session a CONVERSATION (no parent, not Manta-internal)? Resolves true / false, or null when it can't be read.
  // Only asked while the user never chose a cache TTL: then a conversation's cache lives 1 hour and background work's
  // 5 minutes (src/shared/cacheTtlPolicy.mjs), so the stale-cache prediction has to know which this is. Production wires
  // `conversationKindOf(oc.readSession, sid)`; without it every session reads as 5 minutes, as before.
  isConversation = async () => null,
  // Reads a running shell's output from `cursor` on: `{ output, cursor }`. The
  // shell resource is scoped to the session's directory (`evt.location`).
  // null disables live shell tailing (the full output still arrives at the end).
  fetchShellOutput = null,
  shellPollMs = SHELL_POLL_MS,
  // Timer seam for the `messageChanged` trailing edge and the shell poller (the
  // interpreter is otherwise purely event-driven). Production uses real,
  // unref'd timers; tests inject a fake queue driven by the same fake clock.
  setTimer = (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimer = (h) => clearTimeout(h),
  // Reads a session's raw V2 inbox (`oc.listInbox`); null disables the `inbox`
  // frame (no hydration is possible, so the list stays unknown).
  listInbox = null,
  // `(sessionId) => item[]`: the messages waiting on the box for a handoff, listed after OpenCode's own.
  heldItems = () => [],
  // Minted once per manta-server process: a restarted server is "newer" to a client.
  epoch = randomUUID(),
  // A session a handoff has replaced: it no longer asks for the user by itself. Its open cards are still sent and answerable.
  isRetired = () => false,
  // Which model a session's context is measured against (WS11 D2): selected →
  // default → the last reply's model (sessionContext.mjs). The default answers
  // with the last-used model so a bare interpreter still emits a labelled context.
  resolveContextModel = ({ lastUsed }) =>
    lastUsed?.providerID && lastUsed?.modelID ? { ...lastUsed, basis: "last-used" } : null,
  // WS11 D11 — the run ledger's two reads (both optional; without them a delivery that cannot be classified at
  // enqueue time is treated as a boundary, provisionally):
  //   classifyDelivered({sessionId, messageID}) → "draws" | "transparent" | {cls, user}
  //   rebuildFromCanonical(sessionId)           → the canonical window to repair a provisional boundary from
  classifyDelivered = null,
  rebuildFromCanonical = null,
}) {
  const sessions = new Map();
  let revSeq = 0;
  const childParent = new Map(); // child session id -> parent session id
  // The activity tap (spec 2026-11-14 §A1): normalized, synchronous records for the job liveness engine.
  const activitySubscribers = new Set();
  let activeEvt = null; // the event `interpret` is handling right now (its `created` stamps the records)
  function emitActivity(rec) {
    if (activitySubscribers.size === 0) return;
    const out = { ...rec, at: typeof activeEvt?.created === "number" ? activeEvt.created : now() };
    for (const fn of activitySubscribers) {
      try {
        fn(out);
      } catch (e) {
        console.warn("[stream-interp] activity subscriber failed:", e?.message ?? e);
      }
    }
  }
  // `messageChanged` coalescing state, keyed by session + message.
  const changed = new Map(); // key -> { sid, messageID, lastAt, timer }
  // Reconnects can re-deliver an event; events carry a unique id, so remember a
  // bounded window of them (shared filter, also used by push.mjs).
  const seenEventIds = createSeenIdFilter();
  // Configured cache TTL resolved once, non-blocking. Fetching it is async I/O
  // (providers.readCacheTtl reads opencode's config) while `interpret` is
  // synchronous, so resolve it in the background and read the memoized label
  // here; "5m" stays the fallback until/unless a configured value lands.
  let cacheTtlLabel = null;
  // sid -> true | false (is a conversation), resolved once per session in the background and fixed for its life.
  const conversationKind = new Map();
  const conversationAsked = new Set();
  /** The TTL label this session's requests carry: the user's choice, else 1h for a conversation, 5m otherwise / not known yet. */
  function cacheTtlFor(sid) {
    const kind = cacheTtlLabel ? null : knownConversation(sid);
    return effectiveCacheTtl({ chosen: cacheTtlLabel, conversation: kind, paused: sessions.get(sid)?.paused === true });
  }
  function knownConversation(sid) {
    if (childParent.has(sid)) return false; // learned from `session.created {parentID}`
    if (conversationKind.has(sid)) return conversationKind.get(sid);
    if (!conversationAsked.has(sid)) {
      conversationAsked.add(sid);
      kindQueue.push(sid);
      pumpKindQueue();
    }
    return null;
  }
  // A connect snapshot can name hundreds of sessions at once: each is one read of opencode, so only a few run at a time.
  const kindQueue = [];
  let kindInFlight = 0;
  function pumpKindQueue() {
    while (kindInFlight < MAX_KIND_LOOKUPS && kindQueue.length > 0) {
      const sid = kindQueue.shift();
      kindInFlight++;
      void (async () => {
        let kind = null;
        try {
          kind = await isConversation(sid);
        } catch {
          /* non-fatal: stays unknown (5m) and is asked again at the next idle edge */
        }
        if (typeof kind === "boolean") {
          conversationKind.set(sid, kind);
          if (conversationKind.size > MAX_CONVERSATION_KINDS) conversationKind.delete(conversationKind.keys().next().value);
          const st = sessions.get(sid);
          if (st) emitCache(sid, st); // deduped: only a changed TTL reaches a client
        }
        conversationAsked.delete(sid);
        kindInFlight--;
        pumpKindQueue();
      })();
    }
  }
  void (async () => {
    try {
      const label = await readCacheTtl();
      if (typeof label === "string" && label.length > 0) cacheTtlLabel = label;
    } catch {
      /* non-fatal: fall back to the 5m default */
    }
  })();
  function state(sid) {
    if (!sessions.has(sid)) sessions.set(sid, newSessionState());
    return sessions.get(sid);
  }
  // Text still being streamed. V2's text/reasoning deltas are ephemeral (the transcript only gains the text at
  // `*.ended`), so a client that starts listening mid-segment is handed what was streamed so far (`inFlightText`).
  // sid -> Map(partID -> {messageID, partID, field, text}); Map order = creation order.
  const inFlight = new Map();
  function noteInFlight(sid, messageID, partID, field, chunk) {
    let parts = inFlight.get(sid);
    if (!parts) {
      if (inFlight.size >= IN_FLIGHT_MAX_SESSIONS) inFlight.delete(inFlight.keys().next().value);
      parts = new Map();
      inFlight.set(sid, parts);
    }
    let entry = parts.get(partID);
    if (!entry) {
      entry = { messageID, partID, field, text: "" };
      parts.set(partID, entry);
    }
    const room = IN_FLIGHT_MAX_CHARS - entry.text.length;
    if (room > 0) entry.text += chunk.length > room ? chunk.slice(0, room) : chunk;
  }
  function endInFlight(sid, partID) {
    const parts = inFlight.get(sid);
    if (!parts) return;
    parts.delete(partID);
    if (parts.size === 0) inFlight.delete(sid);
  }
  function emit(sid, sub, payload) {
    publish({ kind: "stream", sub, sessionId: sid, payload });
  }
  // The live run ledger (WS11 D11): the same rules as the canonical walk (transcriptRuns.mjs), in event order.
  const runLedger = createRunLedger({
    epoch,
    emit: (sid, frame) => emit(sid, "toolRuns", frame),
    now,
    setTimer,
    clearTimer,
    classifyDelivered,
    rebuildFromCanonical,
  });
  const LEDGER_OUTPUT_MAX = 4096;
  function ledgerTool(sid, tool) {
    if (!tool?.name || tool.name === "todo_write" || tool.name === "todowrite" || isHiddenTool(tool.name)) return;
    const part = {
      type: "tool",
      id: tool.idx,
      callID: tool.callID,
      messageID: tool.messageID ?? "",
      tool: tool.name,
      state: {
        status: tool.status,
        input: normalizeToolInput(tool.v2Name, tool.input),
        ...(tool.hint ? { title: tool.hint } : {}),
        ...(tool.output && isDelegateTool(tool.name) ? { output: tool.output } : {}),
      },
    };
    runLedger.onTool(sid, part, { childSessionId: tool.childSessionId, handoff: isHandoffToolPart(part) || isAgentChangeToolPart(part) });
  }

  // messageChanged: "the canonical copy of this message changed — refetch it".
  // Leading edge fires immediately; anything landing inside the next 100 ms is
  // folded into ONE trailing frame fired when the window closes, so the last
  // change is always announced and a chatty tool stream costs ~10 frames/s.
  function noteMessageChanged(sid, messageID) {
    if (typeof messageID !== "string" || messageID.length === 0) return;
    const key = `${sid}\u0000${messageID}`;
    let e = changed.get(key);
    if (!e) {
      e = { sid, messageID, lastAt: -Infinity, timer: null };
      changed.set(key, e);
    }
    if (e.timer != null) return; // the pending trailing frame will carry it
    const t = now();
    const wait = e.lastAt + MESSAGE_CHANGED_COALESCE_MS - t;
    if (wait <= 0) {
      e.lastAt = t;
      emit(sid, "messageChanged", { messageID });
      pruneChanged();
      return;
    }
    e.timer = setTimer(() => {
      e.timer = null;
      e.lastAt = now();
      emit(sid, "messageChanged", { messageID });
      pruneChanged();
    }, wait);
  }
  // Bound the map: an entry with no pending timer and an expired window carries
  // no information (the next change would fire on the leading edge anyway).
  function pruneChanged() {
    if (changed.size <= 256) return;
    const t = now();
    for (const [k, e] of changed) {
      if (e.timer == null && t - e.lastAt >= MESSAGE_CHANGED_COALESCE_MS) changed.delete(k);
    }
  }
  // Fire every pending trailing frame now (shutdown / end of a replay).
  function flushPending() {
    for (const e of changed.values()) {
      if (e.timer == null) continue;
      clearTimer(e.timer);
      e.timer = null;
      e.lastAt = now();
      emit(e.sid, "messageChanged", { messageID: e.messageID });
    }
  }
  function dispose() {
    for (const e of changed.values()) {
      if (e.timer != null) clearTimer(e.timer);
      e.timer = null;
    }
    changed.clear();
    inFlight.clear();
    for (const st of sessions.values()) for (const t of st.tools.values()) t.poll?.stop();
  }

  // The one "the turn is blocked on the user" badge: a pending question wins
  // over a pending permission (same precedence as peers.mjs), null when neither
  // is pending. Emitted on change only.
  const attentionOf = (sid, st) => (isRetired(sid) ? null : st.questions.length > 0 ? "question" : st.permissions.length > 0 ? "permission" : null);

  function emitAttention(sid, st) {
    st.rev = ++revSeq;
    const kind = attentionOf(sid, st);
    if (kind === st.attention) return;
    st.attention = kind;
    emit(sid, "attention", { kind });
  }

  // Clear an outstanding retry banner (new step / turn edge).
  function clearRetry(sid, st) {
    if (!st.retryActive) return;
    st.retryActive = false;
    emit(sid, "retry", null);
  }

  // Recompute the cached-prefix size from a usage payload and publish the
  // staleness verdict for a session. The `|| st.cachedTokens` fallback is
  // deliberate: a usage payload with no cache buckets (0 + 0) means "this event
  // carries no cache information", not "the cache is now empty".
  function emitCacheStaleness(sid, st, tokens, nowMs) {
    st.cachedTokens =
      (tokens?.cache?.read ?? 0) + (tokens?.cache?.write ?? 0) || st.cachedTokens;
    emitCache(sid, st, nowMs);
  }

  // The `cache` frame for a session. Emitted at step end (running, so `staleAt` is
  // null) AND at the running->false edge, which is the emit that carries the
  // instant the cache goes cold. Deduped on what a client would see change.
  function emitCache(sid, st, nowMs = now()) {
    if (st.lastCompleted == null) return;
    const payload = computeStaleCache({
      lastCompleted: st.lastCompleted,
      now: nowMs,
      ttlMs: selectCacheTtlMs(cacheTtlFor(sid)),
      cachedTokens: st.cachedTokens,
      running: st.running,
    });
    const key = `${payload.staleAt}|${payload.isStale}|${payload.ttlMs}|${payload.staleTokens}|${payload.lastCompleted}`;
    if (st.cacheEmitted === key) return;
    st.cacheEmitted = key;
    emit(sid, "cache", payload);
  }

  // The `context` frame, measured against the session's SELECTED model (WS11 D2).
  function emitContext(sid, st) {
    const tokens = st.lastStepTokens;
    if (!tokens) return;
    const totalInput = (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);
    if (totalInput <= 0) return;
    const resolved = resolveContextModel({ sessionId: sid, lastUsed: st.model });
    const limit = resolved ? contextLimitFor(resolved.providerID, resolved.modelID) : null;
    const modelKey = resolved ? `${resolved.providerID}/${resolved.modelID}/${resolved.basis}` : "";
    const prev = st.contextEmitted;
    if (prev && prev.totalInput === totalInput && prev.limit === limit && prev.model === modelKey) return;
    st.contextEmitted = { totalInput, limit, model: modelKey };
    emit(sid, "context", buildContextPayload(tokens, resolved, limit));
  }

  // The single place `running` changes. Stamps the idle->busy EDGE only, so a
  // mid-turn status re-emit cannot restart the clock.
  function setRunning(st, running) {
    st.rev = ++revSeq;
    if (running && !st.running) st.runningSince = now();
    if (!running) st.runningSince = null;
    st.running = running;
  }

  function emitRunning(sid, st, running) {
    setRunning(st, running);
    st.runningType = running ? "busy" : null;
    emit(sid, "running", { running, type: running ? "busy" : "idle", since: st.runningSince });
    if (!running) emitCache(sid, st);
  }

  function emitTurnComplete(sid, st, complete) {
    if (complete) inFlight.delete(sid);
    setRunning(st, st.running && !complete);
    emit(sid, "turnComplete", { complete, running: st.running, since: st.runningSince });
    runLedger.onTurnComplete(sid, complete);
    if (complete) emitCache(sid, st);
  }

  // ---- tool frames ---------------------------------------------------------
  //
  // toolStarted { sessionId, idx, callID, toolName, toolPresentationHint?, status }
  // toolOutput  { sessionId, idx, text }            (an incremental chunk, never the full output)
  // toolEnded   { sessionId, idx, ok, truncated? }
  // `idx` is the tool id (the part id the transcript mapper gives the same tool),
  // identical on started/output/ended, so a duplicate is a no-op.

  // The card header text (command / path / pattern …) is only known once the
  // tool's input is; `toolPresentationHint` carries it, same as the transcript
  // part's `state.title`.
  function announceTool(sid, tool, status) {
    if (isHiddenTool(tool.name)) return; // no chat shows it: none of its frames goes out
    emit(sid, "toolStarted", {
      sessionId: sid,
      idx: tool.idx,
      callID: tool.callID,
      toolName: tool.name,
      toolPresentationHint: tool.hint ?? null,
      status,
    });
  }

  function ensureTool(sid, st, d, directory) {
    const id = String(d.id ?? "");
    if (!id) return null;
    let tool = st.tools.get(id);
    if (!tool) {
      const v2Name = typeof d.name === "string" ? d.name : "";
      tool = {
        idx: id,
        callID: id,
        v2Name,
        name: toolNameFromV2(v2Name) || null,
        input: {},
        status: "pending",
        sent: 0,
        truncated: false,
        ended: false,
        messageID: d.assistantMessageID ?? null,
        started: false,
      };
      st.tools.set(id, tool);
    }
    if (!tool.v2Name && typeof d.name === "string") {
      tool.v2Name = d.name;
      tool.name = toolNameFromV2(d.name);
    }
    if (!tool.started && tool.name) {
      tool.started = true;
      tool.hint = toolTitle(tool.v2Name, d.input, { directory }) ?? null;
      announceTool(sid, tool, "pending");
    }
    return tool;
  }

  // Deliver `text` as incremental tool output, honouring the per-tool cap.
  function emitToolText(sid, tool, text) {
    if (!text || isHiddenTool(tool.name)) return;
    if (tool.truncated) {
      tool.sent += text.length; // cap already hit: advance silently
      return;
    }
    const room = MAX_TOOL_OUTPUT_CHARS - tool.sent;
    if (text.length > room) {
      const kept = text.slice(0, Math.max(0, room));
      tool.sent += kept.length;
      tool.truncated = true;
      emit(sid, "toolOutput", { sessionId: sid, idx: tool.idx, text: kept + "… [output truncated]" });
    } else {
      tool.sent += text.length;
      emit(sid, "toolOutput", { sessionId: sid, idx: tool.idx, text });
    }
  }

  function stopShellPoll(tool) {
    tool.poll?.stop();
    tool.poll = null;
  }

  // V2 pushes no per-chunk shell event: tail the shell resource by cursor.
  function startShellPoll(sid, tool, shellID, directory) {
    if (!fetchShellOutput || tool.poll || !shellID) return;
    let stopped = false;
    let timer = null;
    let cursor = 0;
    let gone = 0;
    let reads = 0;
    const tick = async () => {
      if (stopped) return;
      let gotOutput = false;
      reads += 1;
      try {
        const r = await fetchShellOutput({ shellID, cursor, directory, sessionId: sid });
        // null: opencode doesn't know the shell (a restart killed it, and no event ends it here). A few in a row, and it is not coming back.
        gone = r === null ? gone + 1 : 0;
        if (gone >= SHELL_GONE_READS) stopped = true;
        if (!stopped && r && typeof r.output === "string" && r.output.length > 0) {
          gotOutput = true;
          cursor = Number.isFinite(r.cursor) ? r.cursor : cursor + Buffer.byteLength(r.output);
          // liveness sees every new byte, whatever the display cap does with it
          emitActivity({ type: "toolOutput", sessionId: sid, callID: tool.callID, bytes: Buffer.byteLength(r.output) });
          emitToolText(sid, tool, r.output);
        }
      } catch {
        /* the shell may already be gone — the final output still arrives with the tool result */
      }
      if (stopped) return;
      const slow = gotOutput && !tool.truncated ? SHELL_POLL_ACTIVE_MS : SHELL_POLL_QUIET_MS;
      timer = setTimer(tick, reads < SHELL_FAST_READS ? shellPollMs : slow);
    };
    timer = setTimer(tick, shellPollMs);
    tool.poll = {
      stop() {
        stopped = true;
        if (timer != null) clearTimer(timer);
      },
    };
  }

  function subagentFrame(sid, st, tool, status, output) {
    const input = normalizeToolInput("subagent", tool.input);
    const info = extractSubagentInfo({
      type: "tool",
      tool: "task",
      state: {
        status,
        input,
        metadata: { sessionId: tool.childSessionId, background: isBackgroundSubagent(input, tool.metadata) },
        ...(output != null ? { output } : {}),
        title: typeof input.description === "string" ? input.description : undefined,
      },
    });
    if (!info) return;
    let running = 0;
    for (const t of st.tools.values()) {
      if (t.name !== "task" || !t.childSessionId) continue;
      const live = st.liveChildStatus.get(t.childSessionId);
      if ((live ?? (t.ended ? "idle" : "running")) === "running") running++;
    }
    emit(sid, "subagent", { ...info, runningCount: running });
  }

  function emitTodos(sid, st, list) {
    st.todos = Array.isArray(list) ? list : null;
    const active = selectActiveTodos(st.todos, null, false);
    emitActivity({ type: "todos", sessionId: sid, items: active ?? [] });
    emit(sid, "todos", {
      active,
      visible: active ? selectVisibleTodos(active) : null,
      allTerminal: active ? allTodosTerminal(active) : false,
      anyTerminal: active ? active.some(isTerminalTodo) : false,
    });
  }

  function finishTool(sid, st, d, ok) {
    const tool = ensureTool(sid, st, d);
    if (!tool) return;
    stopShellPoll(tool);
    if (d.metadata) tool.metadata = d.metadata;
    if (ok) {
      const output = toolOutputText(tool.v2Name, d.content);
      if (output.length > tool.sent && !tool.truncated) emitToolText(sid, tool, output.slice(tool.sent));
      if (tool.name === "task" && tool.childSessionId) {
        st.liveChildStatus.set(tool.childSessionId, "idle");
        tool.ended = true;
        subagentFrame(sid, st, tool, "completed", output);
      }
    } else if (tool.name === "task" && tool.childSessionId) {
      st.liveChildStatus.set(tool.childSessionId, "idle");
      tool.ended = true;
      subagentFrame(sid, st, tool, "error", null);
    }
    tool.status = ok ? "completed" : "error";
    tool.ended = true;
    emitActivity({ type: "toolEnded", sessionId: sid, callID: tool.callID, name: tool.name, input: tool.input });
    if (ok && isDelegateTool(tool.name)) {
      const out = toolOutputText(tool.v2Name, d.content);
      if (out) tool.output = out.length > LEDGER_OUTPUT_MAX ? out.slice(0, LEDGER_OUTPUT_MAX) : out;
    }
    if (isHiddenTool(tool.name)) {
      noteMessageChanged(sid, d.assistantMessageID ?? tool.messageID);
      releaseEndedTool(st, tool);
      return;
    }
    ledgerTool(sid, tool);
    emit(sid, "toolEnded", { sessionId: sid, idx: tool.idx, ok, ...(tool.truncated ? { truncated: true } : {}) });
    emit(sid, "toolBoundary", {
      messageID: String(d.assistantMessageID ?? tool.messageID ?? ""),
      partID: tool.idx,
      callID: tool.callID,
      tool: String(tool.name ?? ""),
      status: ok ? "completed" : "error",
    });
    noteMessageChanged(sid, d.assistantMessageID ?? tool.messageID);
    releaseEndedTool(st, tool);
  }

  // A session lives as long as its window, and every tool call used to stay in `st.tools` with its whole input (a written
  // file, a diff, a script) for that whole time. Once a tool has ended the entry only has to dedupe a repeated event and
  // answer the subagent count, so the input and any output text are let go, and only a bounded tail of ended entries is kept.
  function releaseEndedTool(st, tool) {
    tool.input = {};
    delete tool.output;
    tool.hint = null; // the card header IS the command for a shell call: its last frame and ledger update are already out
    if (st.tools.size <= ENDED_TOOLS_KEPT) return;
    for (const [id, t] of st.tools) {
      if (st.tools.size <= ENDED_TOOLS_KEPT) break;
      if (t.ended && !t.poll) st.tools.delete(id);
    }
  }

  // ---- the pending-user-message list (K3) ---------------------------------------
  //
  // Server algorithm: a session's list is `unknown` or `known`. It becomes known
  // ONLY by hydration (`listInbox`). While a hydration is in flight, inbox events
  // are logged in arrival order; when the GET returns, the log is replayed over
  // it (idempotently) and the result is emitted with rev+1. A disconnect
  // invalidates an in-flight hydration (the reconnect resync re-hydrates).
  const inboxSnapshot = (sid, st) => {
    const listed = new Set(st.inbox.items.map((i) => i.id));
    const items = [...st.inbox.items, ...heldItems(sid).filter((i) => !listed.has(i.id))];
    return { epoch, rev: st.inbox.rev, items: items.map((i) => ({ ...i })) };
  };
  function emitInbox(sid, st) {
    emit(sid, "inbox", inboxSnapshot(sid, st));
  }

  // The waiting messages changed: a higher rev, so clients take the new list.
  function heldChanged(sid) {
    const st = state(sid);
    st.inbox.rev++;
    if (st.inbox.known) emitInbox(sid, st);
    else hydrateInbox(sid).catch(() => {}); // the hydration emits; a failure leaves the list unknown, as for any inbox event
  }

  // Authoritative-evidence waiters for an inbox action's outcome (cancel, N1
  // delivery change): the first event a waiter accepts decides it. A waiter is
  // `{ accept(type, data) -> result | null, result, wake }`.
  const outcomeWaiters = new Map(); // `${sid}\u0000${id}` -> Set<waiter>
  const acceptCancelEvent = (type) =>
    type === "session.inbox.cancelled" ? "cancelled" : type === "session.inbox.delivered" ? "delivered" : null;
  const acceptDeliveryEvent = (want) => (type, data) =>
    type === "session.inbox.delivered" ? "delivered" : type === "session.inbox.delivery.changed" && data?.delivery === want ? "changed" : null;
  function noteInboxOutcome(sid, id, type, data) {
    const set = outcomeWaiters.get(`${sid}\u0000${id}`);
    if (!set) return;
    for (const w of set) {
      if (w.result) continue;
      const result = w.accept(type, data);
      if (!result) continue;
      w.result = result;
      w.wake?.();
    }
  }

  function startInboxHydration(sid, st) {
    const hyd = { log: [], valid: true, promise: null };
    st.inbox.hyd = hyd;
    hyd.promise = (async () => {
      let raw;
      try {
        raw = await listInbox(sid);
      } catch (e) {
        if (st.inbox.hyd === hyd) st.inbox.hyd = null;
        throw e;
      }
      if (!hyd.valid || st.inbox.hyd !== hyd || sessions.get(sid) !== st) {
        throw new Error("inbox hydration invalidated (event stream reconnected or session removed)");
      }
      let items = (Array.isArray(raw) ? raw : []).map((r) => inboxItemFromV2(r)).filter(Boolean);
      for (const op of hyd.log) items = applyInboxOp(items, op).items;
      st.inbox.items = items;
      st.inbox.known = true;
      st.inbox.hyd = null;
      st.inbox.rev++;
      emitInbox(sid, st);
    })();
    hyd.promise.catch(() => {}); // an event-triggered hydration has no awaiter; a failure just leaves the list unknown
    return hyd.promise;
  }

  // The shared hydration promise for a session (starting one if needed).
  function hydrateInbox(sid) {
    if (typeof listInbox !== "function") return Promise.reject(new Error("inbox is not available on this box"));
    const st = state(sid);
    if (st.inbox.known) return Promise.resolve();
    return st.inbox.hyd?.promise ?? startInboxHydration(sid, st);
  }

  function onInboxEvent(sid, st, evt) {
    const id = evt.data?.inboxID;
    if (
      typeof id === "string" &&
      (evt.type === "session.inbox.cancelled" || evt.type === "session.inbox.delivered" || evt.type === "session.inbox.delivery.changed")
    ) {
      noteInboxOutcome(sid, id, evt.type, evt.data);
    }
    const op = inboxOpFromEvent(evt);
    if (!op) return;
    const ib = st.inbox;
    if (ib.known) {
      const r = applyInboxOp(ib.items, op);
      if (!r.changed) return;
      ib.items = r.items;
      ib.rev++;
      emitInbox(sid, st);
      return;
    }
    if (typeof listInbox !== "function") return;
    if (!ib.hyd) startInboxHydration(sid, st);
    ib.hyd.log.push(op);
  }

  async function getInbox(sid) {
    await hydrateInbox(sid);
    return inboxSnapshot(sid, state(sid));
  }

  // Cancel one pending item and decide the outcome from authoritative evidence
  // ONLY. V2's DELETE is a 204 no-op for an item that is no longer pending, so
  // "absent afterwards" proves nothing: `cancelled` iff we observe
  // `session.inbox.cancelled` for the id; `delivered` iff we observe
  // `.delivered` or the message exists; otherwise `unknown`.
  async function cancelInbox(sid, id, { deleteItem, getMessage, waitMs = INBOX_CANCEL_WAIT_MS }) {
    const snap = await getInbox(sid);
    const before = snap.items.find((i) => i.id === id);
    const w = await runInboxAction(sid, id, acceptCancelEvent, { act: deleteItem, getMessage, waitMs });
    if (w.result === "cancelled") return { outcome: "cancelled", ...(before ? { item: before } : {}) };
    return { outcome: w.result ?? "unknown" };
  }

  // N1: switch a pending item between steer and queue. `changed` iff we observe
  // `session.inbox.delivery.changed` carrying the requested delivery (an event
  // for the other delivery proves nothing); `delivered` iff `.delivered` or the
  // message exists; else `unknown`. A refused PATCH (4xx) can never be
  // `changed`: only the message lookup can still decide, and there is nothing to
  // wait for. Measured on V2 2.0.30 (c1-smoke [9i]): for an id that is no longer
  // pending — already delivered OR never existed — and for an item already at
  // the requested delivery, the PATCH answers 409 ConflictError "Pending input
  // cannot change to <delivery>", not 404 (so a no-op change is `unknown`). Any other failure (5xx, network)
  // may have been applied, so it waits for evidence like a success does.
  async function setInboxDelivery(sid, id, delivery, { patchItem, getMessage, waitMs = INBOX_CANCEL_WAIT_MS }) {
    await hydrateInbox(sid);
    const w = await runInboxAction(sid, id, acceptDeliveryEvent(delivery), {
      act: patchItem,
      getMessage,
      waitMs,
      tolerate: (e) => (e?.status >= 400 && e?.status < 500 ? { wait: false } : { wait: true }),
    });
    return { outcome: w.result ?? "unknown" };
  }

  // Register a waiter BEFORE the action (an event that lands while the request
  // is in flight must not be lost), run it, then look for evidence: an event
  // already seen, else the message itself, else wait up to `waitMs`.
  async function runInboxAction(sid, id, accept, { act, getMessage, waitMs, tolerate }) {
    const key = `${sid}\u0000${id}`;
    const w = { accept, result: null, wake: null };
    if (!outcomeWaiters.has(key)) outcomeWaiters.set(key, new Set());
    outcomeWaiters.get(key).add(w);
    try {
      let wait = true;
      try {
        await act();
      } catch (e) {
        if (!tolerate) throw e;
        wait = tolerate(e).wait;
      }
      if (!w.result) {
        let found = null;
        try {
          found = await getMessage();
        } catch {
          /* not proof either way */
        }
        if (!w.result && found) w.result = "delivered";
      }
      if (!w.result && wait && waitMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimer(resolve, waitMs);
          w.wake = () => {
            clearTimer(timer);
            resolve();
          };
          if (w.result) w.wake();
        });
      }
    } finally {
      const set = outcomeWaiters.get(key);
      set?.delete(w);
      if (set?.size === 0) outcomeWaiters.delete(key);
    }
    return w;
  }

  // The event stream dropped: an in-flight hydration may have missed events.
  // Discard it — the session stays unknown and the reconnect resync re-hydrates.
  function inboxDisconnected() {
    for (const st of sessions.values()) {
      if (!st.inbox.hyd) continue;
      st.inbox.hyd.valid = false;
      st.inbox.hyd = null;
    }
  }

  // Back to `unknown` (rev kept, so the next snapshot outranks the old one) and re-read.
  function resyncInbox(sid) {
    const st = sessions.get(sid);
    if (!st) return Promise.resolve();
    if (st.inbox.hyd) st.inbox.hyd.valid = false;
    st.inbox.hyd = null;
    st.inbox.known = false;
    st.inbox.items = [];
    return hydrateInbox(sid).catch(() => {});
  }

  function interpret(evt) {
    const prev = activeEvt;
    activeEvt = evt;
    try {
      interpretOne(evt);
    } finally {
      activeEvt = prev;
    }
  }

  function interpretOne(evt) {
    if (!evt || typeof evt !== "object" || typeof evt.type !== "string") return;
    const d = evt.data && typeof evt.data === "object" ? evt.data : {};
    // V2 stamps `data.sessionID` on every session-scoped event; a form carries
    // it inside `data.form`; a shell names its session in `info.metadata`.
    const sid = d.sessionID ?? d.form?.sessionID ?? d.info?.metadata?.sessionID;
    if (typeof sid !== "string" || sid.length === 0) return; // no session to interpret for
    if (seenEventIds.seen(evt.id)) return;

    const st = state(sid);
    switch (evt.type) {
      case "session.execution.started": {
        inFlight.delete(sid);
        clearRetry(sid, st);
        emitRunning(sid, st, true);
        return;
      }
      case "session.execution.succeeded": {
        clearRetry(sid, st);
        emitRunning(sid, st, false);
        emitTurnComplete(sid, st, true);
        // The compaction rewrote the timeline: tell clients to refetch it, but
        // only once its execution settles — a client shows the "compacted"
        // confirmation for the `ended` frame first, and an immediate stale
        // frame would wipe that card in the same render.
        if (st.compacted) {
          st.compacted = false;
          emit(sid, "transcriptStale", {});
        }
        return;
      }
      case "session.execution.failed": {
        clearRetry(sid, st);
        const err = errorFromV2(d.error);
        const message = textOf(err?.data?.message) || "The turn failed.";
        // Unwrap a provider rejection body down to the human sentence so the
        // native iOS transcript notice shows the same clean text desktop does
        // (BET-1131). Lossless — unrecognised messages pass through unchanged.
        // `rawMessage` (additive, only when unwrapping changed the text) lets
        // the desktop keep classifying credential failures against the original.
        const human = humanizeProviderError(message);
        emit(sid, "sessionError", {
          name: err?.name ?? null,
          message: human,
          ...(human !== message ? { rawMessage: message } : {}),
          // WS02 (SF-3): the sentence + reconnect target, classified against the
          // provider of the session's current model.
          display: describeSessionError(
            { name: err?.name ?? null, message: human, rawMessage: message },
            st.model?.providerID ?? null,
          ),
        });
        emitRunning(sid, st, false);
        emitTurnComplete(sid, st, true);
        return;
      }
      case "session.execution.interrupted": {
        // An interrupt is a control outcome, not an error: no banner on iOS, and
        // the desktop shows its "aborted" notice unless it issued the abort itself.
        clearRetry(sid, st);
        emit(sid, "aborted", {});
        emitRunning(sid, st, false);
        emitTurnComplete(sid, st, true);
        for (const t of st.tools.values()) stopShellPoll(t);
        return;
      }
      case "session.retry.scheduled": {
        // The provider is being retried (rate limit, overload, seat limit). The
        // matching `null` follows on the next step / turn edge.
        st.retryActive = true;
        st.runningType = "retry";
        const retryAttempt = typeof d.attempt === "number" ? d.attempt : 0;
        const retryMessage = textOf(d.error?.message);
        emit(sid, "retry", {
          attempt: retryAttempt,
          message: retryMessage,
          ...(typeof d.at === "number" ? { next: d.at } : {}),
          // WS02 (SF-1): the box writes the card's copy.
          ...describeRetry({ attempt: retryAttempt, message: retryMessage, action: null }),
        });
        return;
      }
      case "session.step.started": {
        const startedAt = typeof evt.created === "number" ? evt.created : now();
        if (isPauseGap(st.lastStepStart, startedAt)) {
          st.paused = true;
          emitCache(sid, st); // the prediction may now read 1h (deduped: nothing is sent when it did not change)
        }
        st.lastStepStart = startedAt;
        clearRetry(sid, st);
        if (d.model?.providerID && d.model?.id) st.model = { providerID: d.model.providerID, modelID: d.model.id };
        if (st.runningType === "retry") st.runningType = "busy";
        noteMessageChanged(sid, d.assistantMessageID);
        return;
      }
      case "session.inbox.delivered": {
        // The user's message id IS the inbox id; it joins the timeline now.
        onInboxEvent(sid, st, evt);
        runLedger.onDelivered(sid, d.inboxID, d.inboxID);
        noteMessageChanged(sid, d.inboxID);
        return;
      }
      case "session.inbox.enqueued":
      case "session.inbox.cancelled":
      case "session.inbox.delivery.changed": {
        if (evt.type === "session.inbox.enqueued") runLedger.onEnqueued(d.inboxID, d.item);
        onInboxEvent(sid, st, evt);
        return;
      }
      case "session.text.started":
      case "session.text.ended":
      case "session.reasoning.started":
      case "session.reasoning.ended": {
        if (evt.type.endsWith(".ended") && d.assistantMessageID) {
          const field = evt.type === "session.reasoning.ended" ? "reasoning" : "text";
          endInFlight(sid, `${d.assistantMessageID}:${field}:${d.ordinal ?? 0}`);
        }
        noteMessageChanged(sid, d.assistantMessageID);
        return;
      }
      case "session.text.delta":
      case "session.reasoning.delta": {
        const reasoning = evt.type === "session.reasoning.delta";
        emitActivity({ type: "content", sessionId: sid });
        const messageID = d.assistantMessageID;
        const chunk = textOf(d.delta);
        if (!messageID || !chunk) return;
        const field = reasoning ? "reasoning" : "text";
        // V2 deltas are phrase-level already, so they are forwarded as they
        // arrive; the part id is the one the transcript mapper gives the block.
        const partID = `${messageID}:${field}:${d.ordinal ?? 0}`;
        noteInFlight(sid, messageID, partID, field, chunk);
        emit(sid, "flush", { messageID, partID, field, text: chunk });
        (reasoning ? runLedger.onReasoning : runLedger.onText)(sid, { partID, messageID, text: chunk });
        return;
      }
      case "session.tool.input.started": {
        const tool = ensureTool(sid, st, d);
        ledgerTool(sid, tool);
        noteMessageChanged(sid, d.assistantMessageID);
        return;
      }
      case "session.tool.called": {
        const directory = evt.location?.directory;
        const tool = ensureTool(sid, st, d, directory);
        if (!tool) return;
        tool.input = d.input && typeof d.input === "object" ? d.input : {};
        tool.status = "running";
        // The tool was announced (pending, no hint) when its input began to
        // stream; now the input is complete, re-announce it with the hint. The
        // client upserts by idx and no output has arrived yet.
        const hint = toolTitle(tool.v2Name, tool.input, { directory }) ?? null;
        if (hint && hint !== tool.hint) {
          tool.hint = hint;
          announceTool(sid, tool, "running");
        }
        emitActivity({
          type: "toolStarted",
          sessionId: sid,
          callID: tool.callID,
          name: tool.name,
          target: activityTarget(tool.name, tool.input),
          timeoutMs: activityTimeoutMs(tool.name, tool.input),
        });
        if (tool.name === "todo_write" || tool.name === "todowrite") emitTodos(sid, st, tool.input.todos);
        ledgerTool(sid, tool);
        noteMessageChanged(sid, d.assistantMessageID);
        return;
      }
      case "session.tool.progress": {
        const tool = ensureTool(sid, st, d);
        if (!tool) return;
        emitActivity({ type: "toolProgress", sessionId: sid, callID: tool.callID });
        const md = d.metadata ?? {};
        tool.metadata = md;
        if (typeof md.shellID === "string") {
          tool.shellID = md.shellID;
          startShellPoll(sid, tool, md.shellID, evt.location?.directory);
        }
        if (typeof md.sessionID === "string") {
          // A subagent: the parent learns its child's session id here.
          tool.childSessionId = md.sessionID;
          emitActivity({ type: "child", sessionId: sid, childSessionId: md.sessionID, parentSessionId: sid });
          st.childSessionIds.add(md.sessionID);
          if (!st.liveChildStatus.has(md.sessionID)) st.liveChildStatus.set(md.sessionID, "running");
          subagentFrame(sid, st, tool, "running", null);
        }
        ledgerTool(sid, tool);
        noteMessageChanged(sid, d.assistantMessageID);
        return;
      }
      case "session.tool.success": {
        finishTool(sid, st, d, true);
        return;
      }
      case "session.tool.failed": {
        finishTool(sid, st, d, false);
        return;
      }
      case "session.step.ended": {
        const tokens = d.tokens ?? {};
        const mid = String(d.assistantMessageID ?? "");
        emitActivity({ type: "content", sessionId: sid });
        emitActivity({
          type: "step",
          sessionId: sid,
          eventId: typeof evt.id === "string" ? evt.id : null,
          tokens: {
            input: Number(tokens.input) || 0,
            output: Number(tokens.output) || 0,
            reasoning: Number(tokens.reasoning) || 0,
            cacheRead: Number(tokens.cache?.read) || 0,
            cacheWrite: Number(tokens.cache?.write) || 0,
          },
          cost: typeof d.cost === "number" && Number.isFinite(d.cost) ? d.cost : null,
        });
        st.lastCompleted = typeof evt.created === "number" ? evt.created : now();
        emit(sid, "stepEnded", {
          messageID: mid,
          // All zeros when the event carried no usage.
          tokens: {
            input: Number(tokens.input) || 0,
            output: Number(tokens.output) || 0,
            reasoning: Number(tokens.reasoning) || 0,
            cache: { read: Number(tokens.cache?.read) || 0, write: Number(tokens.cache?.write) || 0 },
          },
          ...(typeof d.cost === "number" && Number.isFinite(d.cost) ? { cost: d.cost } : {}),
          ...(typeof (d.rawFinish ?? d.finish) === "string" ? { finish: d.rawFinish ?? d.finish } : {}),
        });
        const lastIsTool = d.finish === "tool-calls";
        const kind = classifyFinish(d.rawFinish ?? d.finish ?? null, { lastPartIsToolUse: lastIsTool });
        if (kind) {
          emit(sid, "truncation", {
            kind,
            label: describeTruncation(kind).label,
            // The same {kind, label, hint} the canonical `view.truncation` carries (WS11 D8): no client keeps `describe`.
            hint: describeTruncation(kind).hint,
            messageID: mid || undefined,
          });
        }
        const totalInput = (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);
        if (totalInput > 0) {
          st.lastStepTokens = tokens;
          emitContext(sid, st);
          emitCacheStaleness(sid, st, tokens, now());
        }
        noteMessageChanged(sid, mid);
        return;
      }
      case "session.created": {
        // A child (subagent) session announces itself; the frame is published
        // under the PARENT's id — the session a viewer is looking at.
        const parentId = d.parentID;
        if (typeof parentId === "string" && parentId.length > 0) {
          childParent.set(sid, parentId);
          emitActivity({ type: "child", sessionId: sid, childSessionId: sid, parentSessionId: parentId });
          state(parentId).childSessionIds.add(sid);
          emit(parentId, "childSession", { childSessionId: sid, parentSessionId: parentId });
        }
        if (d.model?.providerID && d.model?.id) st.model = { providerID: d.model.providerID, modelID: d.model.id };
        return;
      }
      case "session.deleted": {
        const own = sessions.get(sid);
        if (own) for (const t of own.tools.values()) stopShellPoll(t);
        sessions.delete(sid);
        inFlight.delete(sid);
        runLedger.onDeleted(sid);
        childParent.delete(sid);
        return;
      }
      case "session.agent.selected": {
        // Plan mode IS the `plan` agent (V2 keeps the agent on the session).
        emit(sid, "planMode", { on: isPlanAgent(d.agent) });
        return;
      }
      case "session.model.selected": {
        if (d.model?.providerID && d.model?.id) st.model = { providerID: d.model.providerID, modelID: d.model.id };
        return;
      }
      case "form.created": {
        if (!isQuestionForm(d.form)) return;
        // The form is the V2 spelling of the question tool: re-shape it to the
        // QuestionRequest the card renders (the form id stays the reply key).
        st.questions = applyQuestionEvent(st.questions, "question.asked", questionFromForm(d.form), sid);
        // attention first: the `questions` frame stays the LAST one for the event.
        emitAttention(sid, st);
        emit(sid, "questions", { questions: st.questions });
        return;
      }
      case "form.replied":
      case "form.cancelled": {
        st.questions = applyQuestionEvent(
          st.questions,
          evt.type === "form.replied" ? "question.replied" : "question.rejected",
          { sessionID: sid, requestID: d.id },
          sid,
        );
        emitAttention(sid, st);
        emit(sid, "questions", { questions: st.questions });
        return;
      }
      // Permissions get the identical treatment to questions: they ride the
      // interpreted stream as a `permissions` frame. Trust-mode note: the pump
      // interprets `permission.asked` only when the user actually has to act on
      // it (see permissionAskPump.mjs), so a trust-mode ask never flashes a card.
      case "permission.asked": {
        st.permissions = applyPermissionEvent(st.permissions, "permission.asked", permissionFromV2(d), sid);
        emitAttention(sid, st);
        emit(sid, "permissions", { permissions: st.permissions });
        return;
      }
      case "permission.replied": {
        st.permissions = applyPermissionEvent(st.permissions, "permission.replied", { requestID: d.requestID }, sid);
        emitAttention(sid, st);
        emit(sid, "permissions", { permissions: st.permissions });
        return;
      }
      case "session.compaction.started": {
        st.compactionText = textOf(d.text);
        emit(sid, "compaction", { phase: "started", text: "", ...(d.reason != null ? { reason: String(d.reason) } : {}) });
        return;
      }
      case "session.compaction.delta": {
        const piece = textOf(d.text);
        st.compactionText = (st.compactionText ?? "") + piece;
        emit(sid, "compaction", { phase: "delta", text: piece });
        return;
      }
      case "session.compaction.ended": {
        // WS02 (SF-2): the box takes the first line of what the compaction streamed.
        emit(sid, "compaction", { phase: "ended", firstLine: compactionFirstLine(st.compactionText ?? "") });
        st.compactionText = "";
        st.compacted = true;
        runLedger.onCompacted(sid);
        return;
      }
      case "session.compacted": {
        st.compacted = false;
        emit(sid, "transcriptStale", {});
        return;
      }
      default:
        return;
    }
  }

  // After an event-stream reconnect (V2 has no replay) re-sync one session from
  // what the server reports NOW: `running` (is the turn still going?), pending
  // permission/question requests, and a `transcriptStale` so clients refetch.
  function resync(sid, { running, permissions, questions } = {}) {
    const st = sessions.get(sid);
    if (!st) return;
    // A delivery still being classified resolves NOW, before any resync frame is emitted.
    runLedger.onReconnect(sid);
    if (running === false && st.running) {
      clearRetry(sid, st);
      emitRunning(sid, st, false);
      emitTurnComplete(sid, st, true);
    } else if (running === true && !st.running) {
      emitRunning(sid, st, true);
    }
    if (Array.isArray(permissions)) {
      st.permissions = [];
      for (const p of permissions) st.permissions = applyPermissionEvent(st.permissions, "permission.asked", p, sid);
      emitAttention(sid, st);
      emit(sid, "permissions", { permissions: st.permissions });
    }
    if (Array.isArray(questions)) {
      st.questions = [];
      for (const q of questions) st.questions = applyQuestionEvent(st.questions, "question.asked", q, sid);
      emitAttention(sid, st);
      emit(sid, "questions", { questions: st.questions });
    }
    emit(sid, "transcriptStale", {});
  }

  // Bring one session in line with what opencode reports NOW (the periodic reconcile / first-connect seed), publishing
  // ONLY the differences through the same emit paths as live events. `expectRev` (from `revOf` before the read) makes
  // it a no-op when an event for the session landed while the read was in flight — the stream is fresher than a read.
  // `onlyDrop` (the turn-end re-read) removes asks opencode no longer reports and never adds or starts anything.
  // `adopt(kind, item)` vets an ask this interpreter does not hold yet (return false = ignore it for now).
  // Questions go first so `attention` settles on the strongest kind in one frame. Never emits `transcriptStale` unless
  // the running state changed.
  function reconcile(sid, { running, permissions, questions, expectRev, onlyDrop = false, adopt } = {}) {
    let st = sessions.get(sid);
    if (expectRev !== undefined && (st ? st.rev : -1) !== expectRev) return { changed: false, stale: true };
    const wantsState = running === true || (Array.isArray(permissions) && permissions.length > 0) || (Array.isArray(questions) && questions.length > 0);
    if (!st) {
      if (onlyDrop || !wantsState) return { changed: false, stale: false };
      st = state(sid);
      st.rev = ++revSeq;
    }
    let changed = false;
    let runningChanged = false;
    if (!onlyDrop) {
      if (running === false && st.running) {
        clearRetry(sid, st);
        emitRunning(sid, st, false);
        emitTurnComplete(sid, st, true);
        changed = runningChanged = true;
      } else if (running === true && !st.running) {
        emitRunning(sid, st, true);
        changed = runningChanged = true;
      }
    }
    const merge = (held, read, apply, kind) => {
      const next = [];
      const heldIds = new Set(held.map((x) => x.id));
      for (const item of read) {
        const folded = apply([], item);
        const id = folded[0]?.id;
        if (id === undefined) continue;
        if (heldIds.has(id)) next.push(held.find((x) => x.id === id));
        else if (!onlyDrop && (adopt ? adopt(kind, item) !== false : true)) next.push(folded[0]);
      }
      return next;
    };
    const sameIds = (a, b) => a.length === b.length && a.every((x) => b.some((y) => y.id === x.id));
    if (Array.isArray(questions)) {
      const next = merge(st.questions, questions, (prev, q) => applyQuestionEvent(prev, "question.asked", q, sid), "question");
      if (!sameIds(st.questions, next)) {
        st.questions = next;
        emitAttention(sid, st);
        emit(sid, "questions", { questions: st.questions });
        changed = true;
      }
    }
    if (Array.isArray(permissions)) {
      const next = merge(st.permissions, permissions, (prev, p) => applyPermissionEvent(prev, "permission.asked", p, sid), "permission");
      if (!sameIds(st.permissions, next)) {
        st.permissions = next;
        emitAttention(sid, st);
        emit(sid, "permissions", { permissions: st.permissions });
        changed = true;
      }
    }
    if (runningChanged) emit(sid, "transcriptStale", {});
    return { changed, stale: false };
  }

  return {
    interpret,
    reconcile,
    /** The session's change counter (-1 = unknown to the interpreter): read BEFORE a slow read, pass as `expectRev`. */
    revOf: (sid) => (sessions.has(sid) ? sessions.get(sid).rev : -1),
    /** Subscribe to the activity tap (spec 2026-11-14 §A1): `fn(record)` is called synchronously. Returns the unsubscribe. */
    onActivity(fn) {
      if (typeof fn !== "function") return () => {};
      activitySubscribers.add(fn);
      return () => activitySubscribers.delete(fn);
    },
    resync,
    flushPending,
    dispose,
    // The K3 pending-user-message list.
    epoch,
    getInbox,
    heldChanged,
    cancelInbox,
    setInboxDelivery,
    hydrateInbox,
    resyncInbox,
    inboxDisconnected,
    // A correlated slash-command user message (K6) — published as `commandExecuted`.
    emitCommandExecuted(sid, { messageID, name, arguments: args }) {
      emit(sid, "commandExecuted", { messageID, name, arguments: args ?? "" });
    },
    getState: (sid) => sessions.get(sid),
    /** Text streamed so far for the session's still-open text/reasoning parts, in creation order (a copy). */
    inFlightText: (sid) => [...(inFlight.get(sid)?.values() ?? [])].map((p) => ({ ...p })),
    knownSessionIds: () => [...sessions.keys()],
    /** `sid` has just been replaced: take its mark down. */
    retireAttention(sid) {
      const st = sessions.get(sid);
      if (st) emitAttention(sid, st);
    },
    // Replay current edge-only state for the bus's connect-time snapshot
    // (BET-913 + BET-916 + BET-922). These frames are emitted only on an EDGE —
    // their current value is never re-sent on its own — so a client that
    // (re)connects mid-state never sees them: `questions` / `permissions`
    // frames fire only as `form.*` / `permission.*` events arrive, and the
    // running set below is reconstructed live. A fresh /events subscription
    // therefore recovers the still-pending interactive cards too. Each is
    // replayed with exactly the same envelope the live path emits, so a
    // reconnecting client needs no change.
    //
    // The COMPLETE set of currently-running sessions is replayed to every new
    // /events subscriber as ONE authoritative `runningSet` frame (BET-922). The
    // set is always exactly one frame, index 0, even when the list is empty:
    // "nothing is running" is the correction a stale client needs. A session
    // absent from the set is NOT running.
    //
    // Replayed independently of one another and of `st.running`: a pending
    // question/permission blocks the turn but never sets `running`, so gating
    // on `running` would skip exactly the sessions that need the replay.
    snapshotState() {
      const running = [];
      for (const [sid, st] of sessions) {
        if (st.running && st.runningSince != null) {
          running.push({ sessionId: sid, since: st.runningSince, type: st.runningType ?? null });
        }
      }
      // `epoch` identifies this interpreter process: clients keep the run values of the LATEST connection's epoch only.
      const out = [{ kind: "runningSet", payload: { sessions: running, epoch } }];
      for (const [sid, st] of sessions) {
        // Same precedence as the live `attention` frame (question over
        // permission) so a reconnecting sidebar shows the badge.
        const attention = attentionOf(sid, st);
        if (attention) {
          out.push({ kind: "stream", sub: "attention", sessionId: sid, payload: { kind: attention } });
        }
        if (st.questions.length > 0) {
          out.push({ kind: "stream", sub: "questions", sessionId: sid, payload: { questions: st.questions } });
        }
        if (st.permissions.length > 0) {
          out.push({ kind: "stream", sub: "permissions", sessionId: sid, payload: { permissions: st.permissions } });
        }
        // The idle-edge `cache` (carries `staleAt`) and the current `context`, so a
        // client that connects mid-idle does not wait for the next turn.
        if (st.lastCompleted != null) {
          out.push({
            kind: "stream", sub: "cache", sessionId: sid,
            payload: computeStaleCache({
              lastCompleted: st.lastCompleted,
              now: now(),
              ttlMs: selectCacheTtlMs(cacheTtlFor(sid)),
              cachedTokens: st.cachedTokens,
              running: st.running,
            }),
          });
        }
        if (st.lastStepTokens) {
          const resolved = resolveContextModel({ sessionId: sid, lastUsed: st.model });
          const limit = resolved ? contextLimitFor(resolved.providerID, resolved.modelID) : null;
          out.push({ kind: "stream", sub: "context", sessionId: sid, payload: buildContextPayload(st.lastStepTokens, resolved, limit) });
        }
      }
      out.push(...runLedger.snapshotFrames());
      return out;
    },
    /** The configured cache TTL changed (`config:update`): re-emit every cache frame. */
    setCacheTtlLabel(label) {
      cacheTtlLabel = typeof label === "string" && label.length > 0 ? label : null;
      for (const [sid, st] of sessions) emitCache(sid, st);
    },
    /** A session's selected model changed (`model-prefs:set`): re-measure its context. */
    reemitContext(sid) {
      const st = sessions.get(sid);
      if (st) emitContext(sid, st);
      // false = the interpreter has nothing to measure for this session (not seen since boot, or no step yet):
      // the caller measures it from the transcript instead.
      return Boolean(st?.lastStepTokens);
    },
    /** The default model changed (`config:update`): re-measure every known session. */
    reemitAllContext() {
      for (const [sid, st] of sessions) emitContext(sid, st);
    },
    // The live run ledger: `ledgerFor(sid)` is what `opencode:messages` / `opencode:message` stamp revisions from.
    ledgerFor: (sid) => runLedger.ledgerFor(sid),
    runLedger,
    sessions,
  };
}
