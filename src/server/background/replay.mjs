// background/replay.mjs — the offline candidate replay (spec 2026-12-13 §5), pure: it takes what a read-only extractor froze
// in memory (prompt origins, the lead's turns, tool calls, session facts, the job and routine stores), runs the REAL background
// engine over a reconstructed timeline with an injected clock, an in-memory store and a fake admission (no stores, network,
// tools or model), and says what the candidate would have done and what it would have cost.
//
// Nothing here guesses what a person would have wanted. An input the candidate skips earns CREDIT only when every one of these is
// reconstructed from the records, and otherwise keeps its recorded price AND its lead turn:
//   led          who led the conversation then (the rules of agents.classify, applied to the records of that moment)
//   generation   the schedule_create call that made the job (its cron, its creation time), and the ticks that explain the input
//   cancellation a completed, affirmative schedule_cancel of that very job, inside an earlier turn of the same conversation
//   claim        the REAL engine, fed the ticks, the busy intervals of that conversation and the cancellation, cancelled it
//                (still waiting, or never ticked) — under both ends of the 30 s poll jitter
//   attribution  the span is complete, priced, ended cleanly, and did nothing but list schedules or cancel THAT job again
//   dependency   nothing it would have created is needed by anything the candidate still delivers
//   cache        the next turn's cache read does not turn into a cold write because the skipped turn is gone (priced; negative
//                savings are charged, not floored)
// Reports carry ordinals and numbers only: no text, no ids, no hashes of text.

import { cronMatches, minuteKey } from "../schedule.mjs";
import { createWorld } from "./testWorld.mjs";

export const POLL_JITTER_MS = [0, 29_999]; // the schedule poller ticks every 30 s: the instant inside a due minute is unknown
export const IDLE_SLACK_MS = [0, -2_000]; // the busy intervals come from message times: the chat may have gone idle up to 2 s earlier than recorded
/** The claim must come out the same under every combination of the two uncertainties; the first (no slack, earliest firing) is the base run. */
export const VARIANTS = POLL_JITTER_MS.flatMap((jitterMs) => IDLE_SLACK_MS.map((slackMs) => ({ jitterMs, slackMs })));
export const CACHE_TTL_MS = 5 * 60_000; // the shorter cache TTL (worst case); 1 h is reported as sensitivity
export const CACHE_TTL_LONG_MS = 60 * 60_000;
export const MAX_TICK_WINDOW_MS = 3 * 24 * 3600_000;
export const TEXT_LIMIT_CHARS = 400; // a credited span may only have said a short "nothing to do"
export const RECOVERY_SCENARIOS = ["refusal", "lost", "swallow", "concurrent", "restart", "crash"];

/** Spans that end at one of these are a clean end of the lead's work on that prompt. */
export const CLEAN_ENDS = new Set(["idle", "user", "synthetic"]);

const ZERO = () => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
const round = (x) => Math.round(x * 1e7) / 1e7;

// ---------------------------------------------------------------------------------------------------------------- led

/**
 * Who led this conversation at `ev.at`? The rules of agents.classify, applied to the records of that moment. `unknown` is never
 * guessed into `led`: the candidate passes such a conversation through the existing path and earns no credit there.
 * ctx: { jobs: [{childSessionID, createdAt, startedAt, finishedAt}], routines: [{id, sessionID, endedAt}]|null, lead: {slug, present, root} }
 */
export function reconstructLed(ev, ctx) {
  const s = ev.session;
  if (!s?.found) return { kind: "unknown", rule: "no-session-record" };
  if (!ctx.lead?.present) return { kind: "unknown", rule: "no-lead" };
  if (ctx.lead.since != null && ev.at < ctx.lead.since) return { kind: "unknown", rule: "lead-not-yet-created" };
  if (s.internal) {
    if (!s.runId) return { kind: "not-led", rule: "internal" };
    if (!ctx.routines) return { kind: "unknown", rule: "routines-unreadable" };
    const run = ctx.routines.find((r) => r.id === s.runId);
    if (!run || run.sessionID !== ev.sessionId) return { kind: "unknown", rule: "routine-run-not-in-store" };
    if (run.endedAt == null || run.endedAt > ev.at) return { kind: "not-led", rule: "routine-run-live" };
  }
  const jobs = (ctx.jobs ?? []).filter((j) => j.childSessionID === ev.sessionId);
  if (jobs.length > 0) {
    const live = jobs.some((j) => (j.startedAt ?? j.createdAt ?? 0) <= ev.at && (j.finishedAt == null || j.finishedAt > ev.at));
    if (live) return { kind: "not-led", rule: "task-live" };
  } else if (s.parentId) {
    // a child session with no job record: a subagent, or a job's session whose record was pruned after it ended. Not decidable.
    return { kind: "unknown", rule: "child-session-no-job-record" };
  }
  const root = ctx.lead.root ? ctx.lead.root.replace(/\/+$/, "") : null;
  const dir = String(s.directory ?? "").replace(/\/+$/, "");
  if (root && (dir === root || dir.startsWith(`${root}/`))) {
    const owner = dir.slice(root.length + 1).split("/")[0];
    if (owner !== ctx.lead.slug) return { kind: "not-led", rule: "agent-own-conversation" };
  }
  return { kind: "led", rule: s.parentId ? "ended-task-session" : s.internal ? "ended-routine-run" : "ordinary-chat" };
}

// ---------------------------------------------------------------------------------------------------------- schedule facts

/** The schedule_create and schedule_cancel calls the extraction found, reduced to what the replay decides on. */
export function scheduleFacts(calls) {
  const creates = new Map();
  const duplicated = new Set();
  const cancels = [];
  for (const c of calls) {
    if (c.status !== "completed") continue;
    if (c.name === "schedule_create") {
      const id = /Job id ([0-9a-f]+)/.exec(c.said ?? "")?.[1];
      if (!id) continue;
      if (creates.has(id)) duplicated.add(id);
      creates.set(id, { id, sessionId: c.sessionId, seq: c.seq, cron: typeof c.input?.cron === "string" ? c.input.cron : null, recurring: /Scheduled recurring/.test(c.said ?? ""), createdAt: c.ranAt ?? c.createdAt ?? null, label: c.input?.label ?? null, prompt: c.input?.prompt ?? null });
    } else if (c.name === "schedule_cancel") {
      const id = c.input?.id;
      cancels.push({ sessionId: c.sessionId, jobId: typeof id === "string" ? id : null, seq: c.seq, at: c.completedAt ?? c.ranAt ?? null, affirmative: typeof id === "string" && (c.said ?? "").includes(`Cancelled scheduled task ${id}`) });
    }
  }
  for (const id of duplicated) creates.delete(id); // an id that was "created" twice cannot name one generation
  return { creates, cancels, duplicated };
}

/**
 * Which cancellation calls count: completed and affirmative, and sitting inside the turn of an EARLIER schedule prompt of the same
 * conversation whose source reference is the cancelled id. `at` is when the tool call completed (the latest instant the cancellation committed).
 */
export function verifyCancellations(events, calls) {
  const out = [];
  for (const c of calls) {
    if (!c.affirmative || c.at == null) {
      out.push({ ...c, valid: false, why: "not an affirmative, completed cancellation" });
      continue;
    }
    const turn = events.find((e) => e.origin === "schedule" && e.sessionId === c.sessionId && e.sourceRef === c.jobId && e.found && e.seq <= c.seq && c.seq <= (e.span?.endSeq ?? e.seq));
    out.push(turn ? { ...c, valid: true, turnN: turn.n, turnText: turn.text } : { ...c, valid: false, why: "not inside a schedule turn of that job" });
  }
  return out;
}

/**
 * The firings that explain one delivered prompt: every cron minute after the minute of the job's previous delivery, up to the
 * minute of this delivery (a firing is in the minute of the delivery it caused, or earlier when that delivery had to wait). Which
 * instant inside a due minute the 30 s poller fired at is unknown: `jitterMs` is that offset, and a firing never comes after the
 * delivery it caused.
 */
export function ticksOf({ gen, prevAt, at, jitterMs }) {
  if (!gen?.cron) return { ok: false, why: "no-create-call" };
  if (typeof gen.createdAt !== "number") return { ok: false, why: "no-creation-time" };
  if (at - prevAt > MAX_TICK_WINDOW_MS) return { ok: false, why: "window-too-long" };
  const out = [];
  const minuteOf = (t) => Math.floor(t / 60_000) * 60_000;
  for (let m = minuteOf(prevAt) + 60_000; m <= minuteOf(at); m += 60_000) {
    const t = Math.min(m + jitterMs, at);
    if (t <= gen.createdAt) continue;
    if (cronMatches(gen.cron, new Date(m))) out.push({ t, minute: minuteKey(new Date(m)) });
  }
  if (!gen.recurring) out.length = Math.min(out.length, 1);
  return out.length > 0 ? { ok: true, ticks: out } : { ok: false, why: "no-cron-match-in-window" };
}

/** Per event: its generation (from the create call), the previous delivery of the same job, and why that could not be built. */
export function reconstructSchedules(events, facts) {
  const out = new Map();
  const lastAt = new Map();
  for (const e of events) {
    if (e.origin !== "schedule") continue;
    const c = facts.creates.get(e.sourceRef);
    const gen = c && c.sessionId === e.sessionId && c.cron && typeof c.createdAt === "number" ? { id: c.id, createdAt: c.createdAt, cron: c.cron, recurring: c.recurring, seq: c.seq } : null;
    const prevAt = lastAt.get(e.sourceRef) ?? gen?.createdAt ?? 0;
    out.set(e.n, { gen, prevAt, why: gen ? null : c ? "create-in-another-conversation" : "no-create-call" });
    lastAt.set(e.sourceRef, e.at);
  }
  return out;
}

// ----------------------------------------------------------------------------------------------------------------- busy

/**
 * One interval per input the conversation received: from the input to the end of the work that answered it. Inputs that follow each
 * other with no idle marker between them (a queued input starts the moment the turn before it ends) abut, so the chat is never
 * "idle" in the gap; the last input of a run ends at the idle marker.
 */
export function inputIntervals(timeline, slackMs = 0) {
  const out = [];
  for (let i = 0; i < timeline.length; i++) {
    const r = timeline[i];
    if (r.type !== "user" && r.type !== "synthetic") continue;
    let end = r.createdAt;
    let next = null;
    for (let j = i + 1; j < timeline.length; j++) {
      const q = timeline[j];
      if (q.type === "user" || q.type === "synthetic") {
        next = q;
        break;
      }
      if (q.type === "assistant" && q.doneAt != null) end = Math.max(end, q.doneAt);
      if (q.type === "idle") {
        end = Math.max(end, q.createdAt);
        break;
      }
    }
    if (next && !timeline.slice(i + 1).some((q) => q.type === "idle" && q.seq < next.seq)) end = Math.max(end, next.createdAt);
    out.push({ seq: r.seq, start: r.createdAt, end: Math.max(r.createdAt, end + slackMs) });
  }
  return out;
}

const within = (iv, t) => iv.some((x) => x.start < t && t < x.end); // an input that starts at this very instant has not made the chat busy yet

// -------------------------------------------------------------------------------------------------------------- candidate

const isSpanClean = (span) => !!span && span.complete && !span.unpriced && CLEAN_ENDS.has(span.endType) && (span.endType === "idle" || span.endMsgAt == null || span.endMsgAt >= span.endAt);

/**
 * Run the candidate. `ctx`: { events, led: Map(n→{kind}), recs: Map(n→{gen,prevAt}), cancelAt: Map(jobId→{createdAt,at}), timelines: Map(sid→rows) }.
 * `scenario`: "none" | "refusal" | "lost" | "swallow" | "concurrent" | "restart" (faults injected at the admission boundary).
 */
export async function runCandidate(ctx, { jitterMs = 0, slackMs = 0, scenario = "none", skipped = new Set() } = {}) {
  const evs = ctx.events.filter((e) => e.found);
  // The conversation's busy intervals are the HISTORICAL ones (history is the witness of when the lead was working), minus the
  // turns of inputs the candidate itself skipped (those turns would not have happened).
  // Under injected faults a delivery happens when the candidate manages it, not when history says: then every replayed event's own turn leaves
  // the recorded intervals and is opened (dynamically, for as long as it really ran) when its message lands.
  const skippedSeqs = new Map();
  for (const e of evs) if (skipped.has(e.n) || scenario !== "none") skippedSeqs.set(e.sessionId, (skippedSeqs.get(e.sessionId) ?? new Set()).add(e.seq));
  const masks = new Map();
  for (const [sid, tl] of ctx.timelines) masks.set(sid, inputIntervals(tl, slackMs).filter((iv) => !skippedSeqs.get(sid)?.has(iv.seq)));
  const dynamic = new Map(); // faulted scenarios only: conversation → turns the candidate's own deliveries opened

  let w = createWorld({ start: 0, topics: false, idPrefix: "a" });
  const eventOfReceipt = new Map();
  const openTurn = (world, rec) => {
    const row = world.store.byMessageId(rec.messageID);
    const e = row ? eventOfReceipt.get(row.id) : null;
    const len = e?.span?.complete ? Math.max(0, e.span.endAt - (e.createdAt ?? e.at)) : 0;
    if (!e || len <= 0) return;
    if (!dynamic.has(rec.sessionId)) dynamic.set(rec.sessionId, []);
    dynamic.get(rec.sessionId).push({ start: world.clock.t, end: world.clock.t + len });
    push({ t: world.clock.t + len, order: 2, kind: "wake", sid: rec.sessionId });
  };
  let generation = 0;
  const shared = { kinds: w.kinds, transcript: w.transcript, inbox: w.inbox, busy: w.busy, gone: w.gone, replacedBy: w.replacedBy, replaces: w.replaces, held: w.held, access: w.access, topicOf: w.topicOf };
  const seenIds = new Set();
  const sendLog = [];
  const installFaults = (world) => {
    world.sendFault = (rec) => {
      const first = !seenIds.has(rec.messageID);
      const k = first ? seenIds.size : -1;
      if (first) seenIds.add(rec.messageID);
      const landedBefore = world.transcript.get(rec.sessionId)?.has(rec.messageID) === true;
      sendLog.push({ t: world.clock.t, sessionId: rec.sessionId, messageID: rec.messageID, landedBefore });
      let fault;
      if (first) {
        if (scenario === "refusal") fault = k % 3 === 0 ? { status: 400 } : k % 5 === 0 ? "throw" : undefined;
        else if (scenario === "lost" || scenario === "crash") fault = k % 3 === 0 ? "lost" : undefined;
        else if (scenario === "swallow") fault = k % 3 === 0 ? "swallow" : undefined;
      }
      if (scenario !== "none" && !landedBefore && (fault === undefined || fault === "lost")) openTurn(world, rec);
      return fault;
    };
  };
  installFaults(w);
  for (const e of evs) w.kinds.set(e.sessionId, ctx.led.get(e.n)?.kind === "led" ? "led" : "not-led");

  const items = [];
  function push(it) {
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].t < it.t || (items[mid].t === it.t && items[mid].order <= it.order)) lo = mid + 1;
      else hi = mid;
    }
    items.splice(lo, 0, it);
  };
  const timingByEvent = new Map();
  for (const e of evs) {
    if (ctx.led.get(e.n)?.kind !== "led") {
      push({ t: e.at, order: 0, kind: "legacy", e });
      continue;
    }
    const rec = ctx.recs.get(e.n);
    // the input reached the chat no later than its own message exists: the firing (and an input's arrival) cannot come after that
    const limit = Math.min(e.at, e.createdAt ?? e.at);
    const tk = e.origin === "schedule" && rec?.gen ? ticksOf({ gen: rec.gen, prevAt: rec.prevAt, at: limit, jitterMs }) : { ok: false, why: rec?.why ?? "not-a-schedule" };
    timingByEvent.set(e.n, tk.ok ? { explained: true, ticks: tk.ticks.length } : { explained: false, why: tk.why });
    if (tk.ok) {
      for (const [i, t] of tk.ticks.entries()) {
        push({ t: t.t, order: 0, kind: "accept", e, tick: i, env: { sessionId: e.sessionId, origin: "schedule", sourceRef: e.sourceRef, eventKey: `${rec.gen.id}:${rec.gen.createdAt}:${t.minute}`, text: e.text ?? `event ${e.n}`, schedule: { id: rec.gen.id, createdAt: rec.gen.createdAt, minute: t.minute, recurring: rec.gen.recurring } } });
      }
    } else {
      const env = { sessionId: e.sessionId, origin: e.origin, sourceRef: e.sourceRef ?? null, eventKey: e.messageId, text: e.text ?? `event ${e.n}` };
      if (e.origin === "tracker" || e.origin === "job") env.messageID = e.messageId;
      if (e.origin === "job") env.synthetic = { id: e.messageId, text: e.text ?? `event ${e.n}`, metadata: { manta: { jobId: e.sourceRef } } };
      push({ t: limit, order: 0, kind: "accept", e, tick: 0, env });
    }
  }
  const gensWithEvents = new Set([...ctx.recs.values()].filter((r) => r.gen).map((r) => r.gen.id));
  // a cancellation is a tool call of one of the lead's turns: if the candidate does not run that turn, the call never happens
  for (const [jobId, c] of ctx.cancelAt) if (gensWithEvents.has(jobId) && !skipped.has(c.turnN)) push({ t: c.at, order: 1, kind: "cancel", jobId, createdAt: c.createdAt });
  for (const [sid, ivs] of masks) for (const iv of ivs) push({ t: iv.end, order: 2, kind: "wake", sid });

  const receiptsOfEvent = new Map();
  const busyAtAccept = new Map(); // receipt id → was the chat working (per the recorded intervals) when the firing came in
  const legacy = new Set();
  const refreshBusy = (t) => {
    for (const sid of new Set([...masks.keys(), ...dynamic.keys()])) {
      const busy = within(masks.get(sid) ?? [], t) || within(dynamic.get(sid) ?? [], t);
      if (busy) w.busy.add(sid);
      else w.busy.delete(sid);
    }
  };
  const drainAll = async () => {
    for (const root of w.store.pendingChains()) {
      if (scenario === "concurrent") await Promise.all([w.engine.drainChain(root), w.engine.drainChain(root)]);
      else await w.engine.drainChain(root);
    }
  };
  const futureDue = () => {
    let due = null;
    for (const root of w.store.pendingChains()) {
      const head = w.store.headOf(root);
      if (head && head.due_at > w.clock.t && (due == null || head.due_at < due)) due = head.due_at;
    }
    return due;
  };
  const restart = async () => {
    const old = w;
    old.engine.stop();
    generation++;
    w = createWorld({ store: old.store, start: old.clock.t, topics: false, idPrefix: `r${generation}` });
    w.clock.t = old.clock.t;
    Object.assign(w, shared);
    installFaults(w);
    await w.engine.start();
  };

  let processed = 0;
  let lastSweep = 0;
  const step = async (t) => {
    if (t > w.clock.t) w.clock.t = t;
    refreshBusy(w.clock.t);
  };
  const finishStep = async () => {
    await drainAll();
    if (w.clock.t - lastSweep >= 30_000) {
      lastSweep = w.clock.t;
      await w.engine.sweep();
    }
  };
  for (;;) {
    const due = futureDue();
    const next = items[0];
    if (!next && due == null) break;
    if (due != null && (!next || due < next.t)) {
      await step(due);
      await finishStep();
      continue;
    }
    items.shift();
    await step(next.t);
    if (next.kind === "legacy") legacy.add(next.e.n);
    else if (next.kind === "accept") {
      const calls = scenario === "concurrent" ? [w.engine.accept(next.env), w.engine.accept(next.env)] : [w.engine.accept(next.env)];
      const rs = await Promise.all(calls);
      const r = rs[0];
      if (r.ok) {
        if (!receiptsOfEvent.has(next.e.n)) receiptsOfEvent.set(next.e.n, []);
        const list = receiptsOfEvent.get(next.e.n);
        if (!list.includes(r.id)) list.push(r.id);
        if (!busyAtAccept.has(r.id)) busyAtAccept.set(r.id, w.busy.has(next.e.sessionId));
        eventOfReceipt.set(r.id, next.e);
      } else receiptsOfEvent.set(next.e.n, [...(receiptsOfEvent.get(next.e.n) ?? []), `refused:${r.code}`]);
    } else if (next.kind === "cancel") w.engine.cancelSchedule({ jobId: next.jobId, createdAt: next.createdAt });
    await finishStep();
    processed++;
    if (scenario === "restart" && processed % 11 === 0) await restart();
    if (scenario === "crash") await restart(); // the process dies after every step: whatever was claimed or sent but not settled is found again by its id
  }
  // settle: nothing new arrives; let retries, leases and the one-hour failure run their course
  w.busy.clear();
  for (let guard = 0; guard < 4000; guard++) {
    await drainAll();
    await w.engine.sweep();
    if (w.store.pendingChains().length === 0) break;
    const due = futureDue();
    w.clock.t = due != null ? due : w.clock.t + 60_000;
  }

  const receiptOrd = new Map();
  const outcomes = new Map();
  for (const e of evs) {
    const ids = receiptsOfEvent.get(e.n) ?? [];
    const rows = ids.map((id) => (id.startsWith("refused:") ? { id, state: id } : w.store.get(id)));
    for (const r of rows) if (!receiptOrd.has(r.id)) receiptOrd.set(r.id, receiptOrd.size + 1);
    let outcome;
    if (legacy.has(e.n)) outcome = "legacy";
    else if (rows.length === 0) outcome = "none";
    else if (rows.some((r) => r.state === "posted")) outcome = "posted";
    else if (rows.every((r) => r.state === "cancelled")) outcome = "cancelled";
    else if (rows.every((r) => r.state === "cancelled" || r.state === "folded")) outcome = "folded";
    else outcome = rows.find((r) => r.state !== "posted")?.state ?? "none";
    outcomes.set(e.n, {
      outcome,
      timing: timingByEvent.get(e.n) ?? null,
      receipts: rows.map((r) => ({ ord: receiptOrd.get(r.id), state: r.state, reason: r.reason ?? null, leaderOrd: r.leader_id ? (receiptOrd.get(r.leader_id) ?? null) : null, at: r.created_at ?? null, settledAt: r.settled_at ?? null })),
    });
  }
  const states = {};
  const all = [];
  for (const ids of receiptsOfEvent.values()) for (const id of ids) if (!id.startsWith("refused:")) all.push(w.store.get(id));
  const ledger = admissionLedger({ evs, legacy, receiptsOfEvent, store: w.store, receiptOrd, busyAtAccept, sentIds: new Set(sendLog.map((s) => s.messageID)) });
  for (const r of all) states[r.state] = (states[r.state] ?? 0) + 1;
  const distinct = new Set(sendLog.map((s) => s.messageID));
  const extra = sendLog.filter((s) => s.landedBefore);
  const refused = [...receiptsOfEvent.values()].flat().filter((id) => id.startsWith("refused:")).length;
  return {
    outcomes,
    states,
    dangling: all.filter((r) => r.state === "waiting" || r.state === "sending").length,
    sends: sendLog.length,
    distinctMessageIds: distinct.size,
    retries: sendLog.length - distinct.size,
    extraAdmissions: extra.map((s) => ({ messageID: s.messageID })),
    duplicateAdmittedIds: extra.length,
    refused,
    restarts: generation,
    legacy: legacy.size,
    failedVisible: all.filter((r) => r.state === "failed").length,
    // a leader's folded members and a posted leader are one delivery: every accepted input must end in exactly one terminal state
    accepted: all.length,
    ledger,
    eventOfMessage: (id) => {
      const row = w.store.byMessageId(id);
      return row ? eventOfReceipt.get(row.id) : null;
    },
  };
}

// ------------------------------------------------------------------------------------------------------- admission ledger

/**
 * The model admissions of ONE candidate run, built from the receipts alone (never from the historical totals): every posted LEADER is one
 * model turn (a folded member rides on its leader's message and is none; a retry re-sends the SAME message id and is none), and each is
 * attributed to the historical delivery whose firing produced it. History admitted exactly one turn for each delivery, so a delivery with k
 * posted leaders has k − 1 extra admissions, each of which is either a firing history coalesced into that delivery (the chat was busy when it
 * came in) or one nothing in the records explains (the chat was idle). Anything that cannot be resolved is listed in `unresolved`.
 */
export function admissionLedger({ evs, legacy, receiptsOfEvent, store, receiptOrd, busyAtAccept, sentIds }) {
  const byEvent = new Map();
  const unresolved = [];
  const rowOf = new Map();
  for (const ids of receiptsOfEvent.values()) for (const id of ids) if (!id.startsWith("refused:")) rowOf.set(id, store.get(id));
  const postedIds = new Set();
  const seenMessage = new Set();
  let postedLeaders = 0;
  let foldedMembers = 0;
  for (const e of evs) {
    const entry = { posted: [], folded: 0, cancelled: 0, failed: 0, legacy: legacy.has(e.n) };
    byEvent.set(e.n, entry);
    if (entry.legacy) continue;
    const ids = receiptsOfEvent.get(e.n) ?? [];
    if (ids.length === 0) unresolved.push({ n: e.n, why: "the input was never accepted" });
    for (const id of ids) {
      if (id.startsWith("refused:")) {
        unresolved.push({ n: e.n, why: `intake refused (${id.slice(8)})` });
        continue;
      }
      const r = rowOf.get(id);
      if (r.state === "posted") {
        if (!r.message_id) unresolved.push({ n: e.n, why: "posted with no confirmed message id" });
        else if (seenMessage.has(r.message_id)) unresolved.push({ n: e.n, why: "two receipts posted under one message id" });
        else {
          seenMessage.add(r.message_id);
          postedIds.add(r.message_id);
        }
        entry.posted.push({ ord: receiptOrd.get(id), at: r.created_at ?? null, acceptedBusy: busyAtAccept.get(id) === true });
        postedLeaders++;
      } else if (r.state === "folded") {
        if (rowOf.get(r.leader_id)?.state !== "posted") unresolved.push({ n: e.n, why: "folded under a leader that was not posted" });
        entry.folded++;
        foldedMembers++;
      } else if (r.state === "cancelled") entry.cancelled++;
      else if (r.state === "failed") entry.failed++;
      else unresolved.push({ n: e.n, why: `receipt left ${r.state}` });
    }
  }
  const messageIdsNotPosted = [...sentIds].filter((id) => !postedIds.has(id)).length;
  return { byEvent, unresolved, postedLeaders, foldedMembers, messageIdsNotPosted };
}

// ----------------------------------------------------------------------------------------------------------------- rates

/** The price per token each model was actually charged: a least-squares fit of the recorded cost on its four token buckets. */
export function fitRates(rows) {
  const byModel = new Map();
  for (const r of rows) {
    if (!r.model || r.cost == null) continue;
    if (!byModel.has(r.model)) byModel.set(r.model, []);
    byModel.get(r.model).push(r);
  }
  const out = new Map();
  const keys = ["input", "output", "cacheRead", "cacheWrite"];
  for (const [model, rs] of byModel) {
    if (rs.length < 12) continue;
    const A = keys.map(() => keys.map(() => 0));
    const b = keys.map(() => 0);
    for (const r of rs) {
      const x = keys.map((k) => r.tokens[k] / 1e6);
      for (let i = 0; i < 4; i++) {
        b[i] += x[i] * r.cost;
        for (let j = 0; j < 4; j++) A[i][j] += x[i] * x[j];
      }
    }
    for (let i = 0; i < 4; i++) A[i][i] += 1e-9;
    const sol = solve(A, b);
    if (!sol) continue;
    const rate = Object.fromEntries(keys.map((k, i) => [k, sol[i]])); // price per million tokens
    let err = 0;
    let n = 0;
    for (const r of rs) {
      if (r.cost < 0.01) continue;
      const pred = keys.reduce((a, k) => a + rate[k] * (r.tokens[k] / 1e6), 0);
      err += Math.abs(pred - r.cost) / r.cost;
      n++;
    }
    const meanRelErr = n > 0 ? err / n : 1;
    const sane = keys.every((k) => rate[k] >= -1e-6) && rate.cacheWrite > rate.cacheRead;
    out.set(model, { ...rate, n: rs.length, meanRelErr, ok: sane && meanRelErr < 0.08 });
  }
  return out;
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/**
 * What the skipped turns do to the NEXT turn's prompt cache. A turn that was the only thing keeping the cache warm leaves the
 * next step to re-write its whole prefix (price of a cache write instead of a cache read). Exact from the recorded times and token
 * counts; priced with the fitted rates; an unpriceable penalty blocks the credit (`blocked`).
 * `skipped`: Map(eventN → {sessionId, seq, endSeq}) of every turn the candidate does not run.
 */
export function cacheEffects({ skipped, timelines, rates, ttlMs }) {
  const penalty = new Map();
  const bySession = new Map();
  for (const [n, s] of skipped) bySession.set(s.sessionId, [...(bySession.get(s.sessionId) ?? []), { n, ...s }]);
  for (const [sid, list] of bySession) {
    const rows = (timelines.get(sid) ?? []).filter((r) => r.type === "assistant" && r.doneAt != null);
    const removed = (r) => list.some((s) => r.seq > s.seq && r.seq <= s.endSeq);
    let prevOrig = null;
    let prevRemaining = null;
    let blame = null;
    for (const r of rows) {
      if (removed(r)) {
        blame = list.find((s) => r.seq > s.seq && r.seq <= s.endSeq).n;
        prevOrig = r;
        continue;
      }
      if (prevOrig && prevRemaining && prevOrig !== prevRemaining) {
        const origGap = r.createdAt - prevOrig.doneAt;
        const newGap = r.createdAt - prevRemaining.doneAt;
        if (origGap <= ttlMs && newGap > ttlMs && blame != null) {
          const rate = rates.get(r.model);
          const cur = penalty.get(blame) ?? { cost: 0, steps: 0, blocked: false };
          if (!rate?.ok) cur.blocked = true;
          else cur.cost += (r.tokens.cacheRead / 1e6) * (rate.cacheWrite - rate.cacheRead);
          cur.steps += 1;
          penalty.set(blame, cur);
        }
      }
      prevOrig = r;
      prevRemaining = r;
      blame = null;
    }
  }
  return penalty;
}

// ------------------------------------------------------------------------------------------------------------ owed work

const FIXED_TOOLS = new Set(["schedule_list", "schedule_cancel", "schedule_create", "agent_handoff", "handoff", "shell"]);

/**
 * What a skipped span DID, in a fixed vocabulary, and whether anything it did is preserved elsewhere (a replacement schedule the
 * cancelling turn created for the same work). Nothing but counts leaves this function.
 */
export function traceOwed(e, cancellingTurn) {
  const calls = e.span?.calls ?? [];
  const k = { listed: 0, cancelledSelf: 0, cancelledOther: 0, created: 0, handoffsStarted: 0, handoffsRefused: 0, conversationHandoffs: 0, shell: 0, otherTools: 0 };
  const repl = (cancellingTurn?.span?.calls ?? []).filter((c) => c.name === "schedule_create" && c.status === "completed");
  let duplicateCreates = 0;
  let handoffsInReplacement = 0;
  for (const c of calls) {
    if (c.name === "schedule_list") k.listed++;
    else if (c.name === "schedule_cancel") (c.input?.id === e.sourceRef ? (k.cancelledSelf++, 0) : (k.cancelledOther++, 0));
    else if (c.name === "schedule_create") {
      k.created++;
      if (repl.some((r) => r.input?.cron === c.input?.cron && r.input?.label === c.input?.label)) duplicateCreates++;
    } else if (c.name === "agent_handoff") {
      if (/^Handed to/.test(c.said ?? "")) {
        k.handoffsStarted++;
        const refs = [...String(c.input?.title ?? "").matchAll(/#\d+/g)].map((m) => m[0]);
        if (refs.length > 0 && repl.some((r) => refs.every((x) => String(r.input?.prompt ?? "").includes(x)))) handoffsInReplacement++;
      } else k.handoffsRefused++;
    } else if (c.name === "handoff") k.conversationHandoffs++;
    else if (c.name === "shell") k.shell++;
    else if (!FIXED_TOOLS.has(c.name)) k.otherTools++;
  }
  const inert = k.created + k.cancelledOther + k.handoffsStarted + k.conversationHandoffs + k.shell + k.otherTools === 0;
  // What became of the work it did: nothing (inert), or every handoff it started and every schedule it created was ALREADY queued in a replacement
  // schedule of the cancelling turn (the work runs there, later, in a turn of its own: the price is kept), or it cannot be shown (shell commands,
  // a schedule it cancelled that keeps firing, anything else).
  const movesToReplacement = !inert && k.shell === 0 && k.otherTools === 0 && k.cancelledOther === 0 && k.handoffsStarted + k.created > 0 && handoffsInReplacement === k.handoffsStarted && duplicateCreates === k.created;
  const movesWithOtherEffects = !inert && !movesToReplacement && k.shell === 0 && k.otherTools === 0 && k.handoffsStarted + k.created > 0 && handoffsInReplacement === k.handoffsStarted && duplicateCreates === k.created;
  const verdict = inert ? "inert" : movesToReplacement ? "work-moves-to-replacement" : movesWithOtherEffects ? "work-moves-to-replacement-and-changes-other-schedules" : "unproven";
  return { ...k, replacementCreatedByCancellingTurn: repl.length, duplicateCreates, handoffsInReplacement, inert, verdict, textChars: sum(e.span?.texts ?? [], (t) => t.length) };
}

// ------------------------------------------------------------------------------------- replacement firings after skipped cancellations

/**
 * A turn the candidate skips never makes the tool calls it made. When one of them cancelled ANOTHER schedule, that schedule stays live in the
 * candidate and keeps firing: admissions history never had (history cancelled it). Bounded from the records only, per schedule J whose
 * cancellation sits in a skipped span:
 *   covered    an earlier cancellation of J by a turn the candidate DOES run already ended it: nothing is added
 *   bounded    a later cancellation of J by a turn the candidate runs ends it there
 *   open-ended nothing in the records ends it: it runs to the end of the corpus (`horizon`), and the gate calls that an unbounded effect
 * Each firing is every cron minute after J's last recorded delivery (a delivery after the cancellation is already an event of its own) and is
 * charged at the mean recorded price of J's own deliveries; a schedule with no recorded delivery, or whose create call was not found, is
 * unpriced. `skipped`: Set of event numbers the candidate skips under ANY of the timing variants.
 */
export function replacementEffects({ events, facts, skipped, horizon, cutoff = Infinity }) {
  const inSkipped = (c) => events.some((e) => skipped.has(e.n) && e.sessionId === c.sessionId && e.seq < c.seq && c.seq <= (e.span?.endSeq ?? e.seq));
  const live = facts.cancels.filter((c) => c.affirmative && c.at != null);
  const out = new Map();
  const first = new Map(); // job id → the earliest cancellation of it that sits in a skipped span, with the span's event
  for (const e of events) {
    if (!skipped.has(e.n) || !e.found) continue;
    for (const c of live) {
      if (c.sessionId !== e.sessionId || !(e.seq < c.seq && c.seq <= (e.span?.endSeq ?? e.seq))) continue;
      const cur = first.get(c.jobId);
      if (!cur || c.at < cur.c.at) first.set(c.jobId, { c, e });
    }
  }
  let jobOrd = 0;
  for (const [jobId, { c, e }] of first) {
    jobOrd++;
    const entry = out.get(e.n) ?? { firings: 0, tail: 0, cost: 0, costTail: 0, unpriced: false, openEnded: false, effects: [] };
    out.set(e.n, entry);
    const effect = { job: `j${jobOrd}`, bound: "covered", firings: 0, tail: 0, perFiring: null };
    entry.effects.push(effect);
    if (live.some((c2) => c2 !== c && c2.jobId === jobId && c2.at <= c.at && !inSkipped(c2))) continue;
    const gen = facts.creates.get(jobId);
    const delivered = events.filter((x) => x.found && x.origin === "schedule" && x.sourceRef === jobId);
    const costs = delivered.map((x) => x.span?.cost ?? 0).filter((x) => x > 0);
    effect.perFiring = costs.length > 0 ? costs.reduce((p, q) => p + q, 0) / costs.length : null;
    const later = live.filter((c2) => c2.jobId === jobId && c2.at > c.at && !inSkipped(c2)).reduce((m, c2) => (m == null || c2.at < m ? c2.at : m), null);
    effect.bound = later != null ? "bounded" : gen?.recurring === false ? "one-shot" : "open-ended";
    if (!gen?.cron) {
      effect.bound = "open-ended";
      effect.unknownSchedule = true;
      entry.unpriced = true;
      entry.openEnded = true;
      continue;
    }
    const last = delivered.reduce((m, x) => Math.max(m, x.at), c.at);
    const end = later ?? horizon;
    let n = 0;
    let tail = 0;
    for (let m = Math.floor(Math.max(last, c.at) / 60_000) * 60_000 + 60_000; m <= end && n + tail < 200_000; m += 60_000) {
      if (m <= gen.createdAt || !cronMatches(gen.cron, new Date(m))) continue;
      if (m > cutoff) tail++;
      else n++;
      if (gen.recurring === false) break; // a one-shot fires once
    }
    if (gen.recurring === false && delivered.some((x) => x.at >= gen.createdAt)) {
      n = 0;
      tail = 0;
    }
    effect.firings = n;
    effect.tail = tail;
    if (effect.bound === "open-ended") entry.openEnded = true;
    if (n + tail > 0 && effect.perFiring == null) entry.unpriced = true;
    entry.firings += n;
    entry.tail += tail;
    entry.cost += n * (effect.perFiring ?? 0);
    entry.costTail += tail * (effect.perFiring ?? 0);
  }
  return out;
}

// --------------------------------------------------------------------------------------------------------------- analysis

/**
 * The whole replay. `x` is what the extractor returned. Pure apart from the engine run itself (in memory).
 */
/** Everything the candidate run needs, reconstructed from the extraction: facts, cancellations, led status, generations. */
export function buildContext(x) {
  const events = x.events;
  const facts = scheduleFacts(x.scheduleCalls);
  const cancels = verifyCancellations(events, facts.cancels);
  const ledCtx = { jobs: x.jobs, routines: x.routines, lead: x.lead };
  const led = new Map(events.map((e) => [e.n, reconstructLed(e, ledCtx)]));
  const recs = reconstructSchedules(events, facts);
  const cancelAt = new Map();
  for (const c of cancels) {
    if (!c.valid) continue;
    const g = facts.creates.get(c.jobId);
    if (!g || g.sessionId !== c.sessionId || typeof g.createdAt !== "number") continue;
    const cur = cancelAt.get(c.jobId);
    if (!cur || c.at < cur.at) cancelAt.set(c.jobId, { at: c.at, createdAt: g.createdAt, turnN: c.turnN });
  }
  return { events, facts, cancels, led, recs, cancelAt, timelines: x.timelines };
}

/**
 * The whole replay. `x` is what the extractor returned. Pure apart from the engine run itself (in memory).
 */
export async function analyze(x, { ttlMs = CACHE_TTL_MS } = {}) {
  const ctx = buildContext(x);
  const { events, facts, cancels, led, recs } = ctx;
  // The turns the candidate skips leave the conversation's busy intervals, which can change what else was still waiting: run to a fixed point.
  const toFixedPoint = async ({ jitterMs, slackMs }) => {
    let skipped = new Set();
    const history = [];
    for (let i = 0; i < 6; i++) {
      const run = await runCandidate(ctx, { jitterMs, slackMs, skipped });
      const next = new Set([...run.outcomes].filter(([, o]) => o.outcome === "cancelled").map(([n]) => n));
      history.push(next);
      if (next.size === skipped.size && [...next].every((n) => skipped.has(n))) return Object.assign(run, { skipped, converged: true, flipped: new Set() });
      skipped = next;
    }
    // no fixed point: whatever still flips between rounds is circular (its own turn decides whether it was skipped) and earns nothing
    const last = history.slice(-4);
    const flipped = new Set();
    for (const n of new Set(last.flatMap((h) => [...h]))) if (!last.every((h) => h.has(n))) flipped.add(n);
    return Object.assign(await runCandidate(ctx, { jitterMs, slackMs, skipped }), { skipped, converged: false, flipped });
  };
  const base = [];
  for (const v of VARIANTS) base.push(await toFixedPoint(v));
  const scenarios = {};
  const scenarioErrors = {};
  for (const s of RECOVERY_SCENARIOS) {
    try {
      scenarios[s] = await runCandidate(ctx, { jitterMs: 0, scenario: s, skipped: base[0].skipped });
    } catch (e) {
      scenarioErrors[s] = String(e?.message ?? e).slice(0, 120); // a scenario that cannot run fails the gate (nothing is assumed)
    }
  }

  const rates = fitRates(x.rateRows);
  const byN = new Map(events.map((e) => [e.n, e]));
  const outcomeOf = (run, n) => run.outcomes.get(n)?.outcome ?? "none";
  const cancelledSet = new Set(events.filter((e) => e.found && outcomeOf(base[0], e.n) === "cancelled").map((e) => e.n));
  const skippedSpans = new Map([...cancelledSet].map((n) => [n, { sessionId: byN.get(n).sessionId, seq: byN.get(n).seq, endSeq: byN.get(n).span?.endSeq ?? byN.get(n).seq }]));

  const unstable = new Set(base.flatMap((b) => [...b.flipped]));
  // per-event proofs
  const rows = [];
  const candidates = new Map();
  for (const e of events) {
    const o0 = outcomeOf(base[0], e.n);
    const variantOutcomes = base.map((b) => outcomeOf(b, e.n));
    const allCancelled = variantOutcomes.every((o) => o === "cancelled");
    const l = led.get(e.n);
    const rec = recs.get(e.n) ?? null;
    const timing = base[0].outcomes.get(e.n)?.timing ?? null;
    const changed = e.found && variantOutcomes.some((o) => o === "cancelled" || o === "folded");
    const row = {
      n: e.n,
      origin: e.origin,
      sessionOrd: e.sessionOrd,
      window: e.window,
      found: e.found,
      led: l.kind,
      ledRule: l.rule,
      generation: e.origin === "schedule" ? (rec?.gen ? "reconstructed" : (rec?.why ?? "none")) : "n/a",
      ticksExplain: e.origin === "schedule" ? (timing?.explained ? timing.ticks : (timing?.why ?? "n/a")) : "n/a",
      outcome: o0,
      variantsCancelled: variantOutcomes.filter((o) => o === "cancelled").length,
      variants: variantOutcomes.length,
      beforeCost: e.found ? (e.span?.cost ?? null) : null,
      beforeTurns: e.found ? 1 : 0,
      tokens: e.span?.tokens ?? ZERO(),
      models: e.span?.models ?? [],
      endType: e.span?.endType ?? null,
      steps: e.span?.assistantTurns ?? null,
      tools: e.span?.tools ?? [],
      receipts: base[0].outcomes.get(e.n)?.receipts ?? [],
      changed,
      proofs: null,
      credited: false,
      notCreditedBecause: [],
      trace: null,
      cacheCharge: 0,
      cancelAfterS: null,
      tickAfterCancel: null,
      cancelBeforeIdleS: null,
    };
    if (changed) {
      const why = [];
      const cancelCall = cancels.find((c) => c.valid && c.jobId === e.sourceRef && c.sessionId === e.sessionId && c.at <= e.at);
      const cancellingTurn = cancelCall ? byN.get(cancelCall.turnN) : null;
      const trace = traceOwed(e, cancellingTurn);
      row.trace = trace;
      row.cancelAfterS = cancelCall ? Math.round((e.at - cancelCall.at) / 1000) : null;
      const firstReceiptAt = base[0].outcomes.get(e.n)?.receipts?.[0]?.at ?? null;
      row.tickAfterCancel = cancelCall && firstReceiptAt != null ? firstReceiptAt > cancelCall.at : null;
      const createSpan = rec?.gen ? [...skippedSpans].find(([n, s]) => s.sessionId === e.sessionId && s.seq <= rec.gen.seq && rec.gen.seq <= s.endSeq && n !== e.n) : null;
      // how long before the chat went idle (when the receipt would have been claimed) the cancellation committed; null when the job fired after the cancellation
      row.cancelBeforeIdleS = cancelCall && cancellingTurn?.span?.endAt != null && row.tickAfterCancel === false ? Math.round((cancellingTurn.span.endAt - cancelCall.at) / 1000) : null;
      const proofs = {
        led: l.kind === "led",
        generation: !!rec?.gen,
        timingExplained: !!timing?.explained,
        cancellationVerified: !!cancelCall,
        claimCancelled: allCancelled && !unstable.has(e.n) && !unstable.has(cancelCall?.turnN),

        spanClean: isSpanClean(e.span),
        spanCancelsOnlyThisJob: (e.span?.calls ?? []).every((c) => c.name !== "schedule_cancel" || c.input?.id === e.sourceRef),
        spanInert: trace.inert && (e.span?.calls ?? []).every((c) => c.name === "schedule_list" || c.name === "schedule_cancel"),
        shortText: trace.textChars <= TEXT_LIMIT_CHARS,
        textIdentical: !!cancelCall && cancelCall.turnText === e.text,
        noDependency: !createSpan,
      };
      row.proofs = proofs;
      if (!proofs.led) why.push(`conversation-led-${l.kind}`);
      if (!proofs.generation) why.push("generation-not-reconstructed");
      if (!proofs.timingExplained) why.push("firing-time-not-explained");
      if (!proofs.cancellationVerified) why.push("cancellation-not-verified");
      if (!proofs.claimCancelled) why.push(variantOutcomes.includes("folded") ? "folded-not-cancelled" : "claim-timing-not-stable");
      if (!proofs.spanClean) why.push("span-not-clean");
      if (!proofs.spanCancelsOnlyThisJob) why.push("span-cancels-another-schedule");
      if (!proofs.spanInert) why.push(trace.created + trace.cancelledOther + trace.handoffsStarted + trace.conversationHandoffs + trace.shell + trace.otherTools > 0 ? "owed-work" : "span-not-inert");
      if (!proofs.shortText) why.push("long-user-visible-text");
      if (!proofs.textIdentical) why.push("text-differs-from-cancelling-turn");
      if (!proofs.noDependency) why.push("depends-on-a-skipped-span");
      row.notCreditedBecause = why;
      if (why.length === 0) candidates.set(e.n, row);
    }
    rows.push(row);
  }

  // overlap: two candidate spans of one conversation that touch each other are not credited
  const spans = [...candidates.values()].map((r) => ({ r, e: byN.get(r.n) }));
  for (const a of spans) for (const b of spans) if (a !== b && a.e.sessionId === b.e.sessionId && a.e.span.startAt < b.e.span.endAt && b.e.span.startAt < a.e.span.endAt) a.r.notCreditedBecause.push("overlaps-another-skipped-span");

  // The ledger: every posted leader of every run is a model admission, reconciled against the one turn history admitted for that delivery.
  // The worst run decides per delivery (an upper bound under every timing variant and every injected fault).
  const allRuns = [...base.map((b, i) => [`base${i}`, b]), ...Object.entries(scenarios)];
  const unresolved = allRuns.flatMap(([name, run]) => run.ledger.unresolved.map((u) => ({ run: name, ...u })));
  const horizon = Math.max(0, ...events.map((e) => e.at));
  const cutoff = x.cutoff ?? Infinity;
  const skippedAny = new Set(base.flatMap((b) => [...b.outcomes].filter(([, o]) => o.outcome === "cancelled").map(([n]) => n)));
  const replacements = replacementEffects({ events, facts, skipped: skippedAny, horizon, cutoff });
  for (const r of rows) {
    const e = byN.get(r.n);
    const perRun = allRuns.map(([name, run]) => ({ name, entry: run.ledger.byEvent.get(r.n) })).filter((q) => q.entry && !q.entry.legacy);
    const worst = perRun.reduce((m, q) => (q.entry.posted.length > (m?.entry.posted.length ?? -1) ? q : m), null);
    r.postedLeaders = base[0].ledger.byEvent.get(r.n)?.posted.length ?? 0;
    r.foldedMembers = base[0].ledger.byEvent.get(r.n)?.folded ?? 0;
    r.worstPostedLeaders = worst?.entry.posted.length ?? r.postedLeaders;
    r.extraAdmissions = r.found ? Math.max(0, r.worstPostedLeaders - 1) : 0;
    // the first posted leader is the delivery history shows; the others are the extra firings: busy ones history coalesced, idle ones nothing explains
    const extras = r.extraAdmissions > 0 ? worst.entry.posted.slice().sort((p, q) => p.at - q.at).slice(0, -1) : [];
    r.extraKinds = { busy: extras.filter((q) => q.acceptedBusy).length, idle: extras.filter((q) => !q.acceptedBusy).length };
    r.extraUnpriced = r.extraAdmissions > 0 && !(r.beforeCost > 0);
    r.extraCharge = r.extraAdmissions > 0 && r.beforeCost > 0 ? round(r.extraAdmissions * r.beforeCost) : 0;
    const rp = replacements.get(r.n);
    r.replacementFirings = rp?.firings ?? 0;
    r.replacementTail = rp?.tail ?? 0;
    r.replacementCharge = round(rp?.cost ?? 0);
    r.replacementTailCharge = round(rp?.costTail ?? 0);
    r.replacementUnpriced = rp?.unpriced === true;
    r.replacementOpenEnded = rp?.openEnded === true;
    r.replacementEffects = rp?.effects ?? [];
    if (e?.window === "recent") {
      r.replacementFirings += r.replacementTail;
      r.replacementCharge = round(r.replacementCharge + r.replacementTailCharge);
      r.replacementTail = 0;
      r.replacementTailCharge = 0;
    }
  }

  // What the PROVEN skips do to the next step's prompt cache. A skip we cannot vouch for is charged as if its turn still ran (its price and its
  // turn: the work it may have owed is paid for), so it changes no cache either. A proven skip is charged its re-write whether or not it nets a saving.
  const provenSpans = new Map([...candidates.keys()].filter((n) => rows.find((r) => r.n === n).notCreditedBecause.length === 0).map((n) => [n, skippedSpans.get(n)]));
  const cache5 = cacheEffects({ skipped: provenSpans, timelines: x.timelines, rates, ttlMs });
  const cache60 = cacheEffects({ skipped: provenSpans, timelines: x.timelines, rates, ttlMs: CACHE_TTL_LONG_MS });
  for (const r of rows) {
    const p = provenSpans.has(r.n) ? cache5.get(r.n) : null;
    if (p?.blocked) r.notCreditedBecause.push("cache-effect-unpriced");
    else if (provenSpans.has(r.n) && !(r.beforeCost > 0)) r.notCreditedBecause.push("unpriced-span");
    r.credited = r.changed && r.notCreditedBecause.length === 0;
    r.cacheCharge = r.credited ? (p?.cost ?? 0) : 0;
    r.cacheColdSteps = r.credited ? (p?.steps ?? 0) : 0;
    r.cacheCharge60 = r.credited ? (cache60.get(r.n)?.cost ?? 0) : 0;
    r.example = r.credited && r.beforeCost >= 5 * (r.cacheCharge + r.extraCharge + r.replacementCharge);
    r.afterCost = !r.found ? null : (r.credited ? r.cacheCharge : (r.beforeCost ?? 0)) + r.extraCharge + r.replacementCharge;
    r.afterTurns = r.found ? (r.credited ? 0 : 1) + r.extraAdmissions + r.replacementFirings : 0;
  }

  // recovery under injected faults: retries, extra model admissions, charged at the recorded price of the turn they would duplicate
  const recovery = {};
  for (const [name, run] of Object.entries(scenarios)) {
    const extra = run.extraAdmissions.map((a) => run.eventOfMessage(a.messageID)).filter(Boolean);
    const unpriced = extra.filter((e) => !(e.span?.cost > 0)).length;
    recovery[name] = {
      accepted: run.accepted,
      sends: run.sends,
      distinctMessageIds: run.distinctMessageIds,
      retries: run.retries,
      extraAdmissions: run.extraAdmissions.length,
      refusedAtIntake: run.refused,
      restarts: run.restarts,
      dangling: run.dangling,
      failedVisible: run.failedVisible,
      states: run.states,
      maxSettleS: Math.round(Math.max(0, ...[...run.outcomes.values()].flatMap((o) => o.receipts.filter((r) => r.settledAt != null && r.at != null).map((r) => (r.settledAt - r.at) / 1000)))),
      charge: round(sum(extra, (e) => e.span?.cost ?? 0)),
      unpricedExtra: unpriced,
    };
  }
  const baseStats = base.map((b) => ({ accepted: b.accepted, sends: b.sends, retries: b.retries, extraAdmissions: b.extraAdmissions.length, dangling: b.dangling, duplicateAdmittedIds: b.duplicateAdmittedIds, states: b.states, legacy: b.legacy, failedVisible: b.failedVisible }));

  // totals
  const finalize = (rs, tail = { cost: 0, turns: 0 }) => {
    const comparable = rs.filter((r) => r.found);
    const credited = comparable.filter((r) => r.credited);
    const afterCost = sum(comparable, (r) => r.afterCost ?? 0) + tail.cost;
    return {
      events: rs.length,
      delivered: comparable.length,
      missing: rs.length - comparable.length,
      beforeCost: round(sum(comparable, (r) => r.beforeCost ?? 0)),
      afterCost: round(afterCost),
      beforeTurns: comparable.length,
      afterTurns: sum(comparable, (r) => r.afterTurns) + tail.turns,
      extraAdmissions: sum(comparable, (r) => r.extraAdmissions),
      extraAdmissionCharge: round(sum(comparable, (r) => r.extraCharge)),
      replacementFirings: sum(comparable, (r) => r.replacementFirings),
      replacementCharge: round(sum(comparable, (r) => r.replacementCharge)),
      replacementTailFirings: tail.turns,
      replacementTailCharge: round(tail.cost),
      changed: comparable.filter((r) => r.changed).length,
      credited: credited.length,
      examples: comparable.filter((r) => r.example).length,
      creditedGrossSaving: round(sum(credited, (r) => r.beforeCost ?? 0)),
      creditedCacheCharge: round(sum(credited, (r) => r.cacheCharge ?? 0)),
      creditedSaving: round(sum(credited, (r) => (r.beforeCost ?? 0) - (r.cacheCharge ?? 0) - (r.extraCharge ?? 0) - (r.replacementCharge ?? 0))),
      changedNotCredited: comparable.filter((r) => r.changed && !r.credited).length,
      changedNotCreditedCost: round(sum(comparable.filter((r) => r.changed && !r.credited), (r) => r.beforeCost ?? 0)),
      unpriced: comparable.filter((r) => r.beforeCost == null).length,
    };
  };
  const origins = [...new Set(rows.map((r) => r.origin))].sort();
  // Firings of a schedule the candidate keeps alive that fall AFTER the pinned cutoff belong to the latest window, not to the pinned corpus.
  const tailOf = (rs) => ({ cost: sum(rs.filter((r) => r.window === "pinned" && r.found), (r) => r.replacementTailCharge), turns: sum(rs.filter((r) => r.window === "pinned" && r.found), (r) => r.replacementTail) });
  const view = (pred, withTail = false) => {
    const rs = rows.filter(pred);
    const tail = withTail ? tailOf(rows) : undefined;
    return { overall: finalize(rs, tail), byOrigin: Object.fromEntries(origins.map((o) => [o, finalize(rs.filter((r) => r.origin === o), withTail ? tailOf(rows.filter((r) => r.origin === o)) : undefined)]).filter(([, v]) => v.events > 0)) };
  };
  const pinned = view((r) => r.window === "pinned");
  const recent = view((r) => r.window === "recent", true);
  return {
    rows,
    pinned,
    recent,
    all: view(() => true, true),
    base: baseStats,
    admissions: buildAdmissions({ rows, allRuns, unresolved }),
    recovery,
    scenarioErrors,
    rates: Object.fromEntries([...rates].map(([m, r]) => [m, { n: r.n, ok: r.ok, meanRelErr: round(r.meanRelErr), perMillion: { input: round(r.input), output: round(r.output), cacheRead: round(r.cacheRead), cacheWrite: round(r.cacheWrite) } }])),
    cache: { ttlMs, longTtlMs: CACHE_TTL_LONG_MS, provenSkips: provenSpans.size, engineSkips: skippedSpans.size, coldSteps5m: sum([...cache5.values()], (p) => p.steps), charge5m: round(sum([...cache5.values()], (p) => p.cost)), charge60m: round(sum([...cache60.values()], (p) => p.cost)) },
    cancellations: { calls: facts.cancels.length, verified: cancels.filter((c) => c.valid).length, distinctGenerations: new Set(cancels.filter((c) => c.valid).map((c) => `${c.sessionId}|${c.jobId}`)).size, createsFound: facts.creates.size },
    cancelledByEngine: cancelledSet.size,
  };
}

/** The admission ledger as the report carries it: per run, per multi-post delivery, the totals charged, and what could not be resolved. */
function buildAdmissions({ rows, allRuns, unresolved }) {
  const runs = Object.fromEntries(
    allRuns.map(([name, run]) => [
      name,
      {
        accepted: run.accepted,
        sends: run.sends,
        distinctMessageIds: run.distinctMessageIds,
        retries: run.retries,
        postedLeaders: run.ledger.postedLeaders,
        foldedMembers: run.ledger.foldedMembers,
        messageIdsNotPosted: run.ledger.messageIdsNotPosted,
        extraAdmissions: sum([...run.ledger.byEvent.values()], (en) => (en.legacy ? 0 : Math.max(0, en.posted.length - 1))),
        extraCharge: round(sum(rows.filter((r) => r.found), (r) => { const en = run.ledger.byEvent.get(r.n); return en && !en.legacy && r.beforeCost > 0 ? Math.max(0, en.posted.length - 1) * r.beforeCost : 0; })),
        unresolved: run.ledger.unresolved.length,
      },
    ]),
  );
  const found = rows.filter((r) => r.found);
  const multi = found
    .filter((r) => r.postedLeaders > 1 || r.worstPostedLeaders > 1)
    .map((r) => ({
      n: r.n,
      window: r.window,
      session: `s${r.sessionOrd}`,
      firingsExplainingIt: r.ticksExplain,
      postsBase: r.postedLeaders,
      postsWorstRun: r.worstPostedLeaders,
      foldedMembers: r.foldedMembers,
      explained: { historicalDelivery: 1, coalescedByOldPathNowSeparate: r.extraKinds.busy, unexplainedIdleFiring: r.extraKinds.idle, folds: r.foldedMembers, retries: 0 },
      recordedCost: r.beforeCost,
      extraAdmissions: r.extraAdmissions,
      charged: r.extraCharge,
    }));
  return {
    runs,
    multiPostRows: multi,
    totals: {
      extraAdmissions: sum(found, (r) => r.extraAdmissions),
      extraCharge: round(sum(found, (r) => r.extraCharge)),
      unpricedExtra: found.filter((r) => r.extraUnpriced).length,
      replacementFirings: sum(found, (r) => r.replacementFirings + r.replacementTail),
      replacementCharge: round(sum(found, (r) => r.replacementCharge + r.replacementTailCharge)),
      replacementUnpriced: found.filter((r) => r.replacementUnpriced).length,
      replacementOpenEnded: found.filter((r) => r.replacementOpenEnded).length,
    },
    replacement: found.filter((r) => r.replacementEffects.length > 0).map((r) => ({ n: r.n, window: r.window, effects: r.replacementEffects.map((f) => ({ ...f, perFiring: f.perFiring == null ? null : round(f.perFiring) })) })),
    unresolved,
  };
}

// -------------------------------------------------------------------------------------------------------------------- gate

/**
 * Every condition of spec §5's first two bullets, as checks that each name what they measured. Fails closed: a check that cannot be
 * evaluated is a failed check. Nothing here is a threshold the replay can tune: the numbers come from `analyze`.
 */
export function evaluateGate(report, { coverage, partial }) {
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok: !!ok, detail });
  const p = report.pinned.overall;
  const r = report.recent.overall;
  const worstRecovery = Math.max(0, ...Object.values(report.recovery).map((s) => s.charge));
  const examples = report.rows.filter((x) => x.example);
  add("extraction-complete", partial === false, `partial=${partial}`);
  add("coverage-reported", !!coverage && coverage.promptOriginRows > 0, `events=${coverage?.events}`);
  const totalAfter = round(p.afterCost + worstRecovery);
  add("admission-ledger-reconciled", report.admissions.unresolved.length === 0, report.admissions.unresolved.length === 0 ? `every posted leader of every run (${Object.keys(report.admissions.runs).length} runs) is a distinct message id matched to one historical delivery; folded members all point at a posted leader` : `${report.admissions.unresolved.length} unresolved (e.g. ${JSON.stringify(report.admissions.unresolved[0])})`);
  add("no-unpriced-admission", report.admissions.totals.unpricedExtra === 0 && report.admissions.totals.replacementUnpriced === 0, `unpriced extra admissions ${report.admissions.totals.unpricedExtra}, unpriced replacement schedules ${report.admissions.totals.replacementUnpriced}`);
  add("no-unbounded-replacement-effects", report.admissions.totals.replacementOpenEnded === 0, `${report.admissions.totals.replacementOpenEnded} skipped cancellation(s) leave another schedule live with nothing in the records to end it (charged: ${report.admissions.totals.replacementFirings} firings, ${report.admissions.totals.replacementCharge})`);
  add("strictly-lower-cost", p.beforeCost > 0 && totalAfter < p.beforeCost, `before ${p.beforeCost} → after ${totalAfter} (net credited saving ${p.creditedSaving}; charged in "after": ${p.extraAdmissions} extra admissions ${p.extraAdmissionCharge}, ${p.replacementFirings} replacement firings ${p.replacementCharge}; worst-scenario recovery charge ${round(worstRecovery)})`);
  add("fewer-lead-turns", p.afterTurns < p.beforeTurns, `${p.beforeTurns} → ${p.afterTurns}`);
  add("five-real-examples", examples.length >= 5, `${examples.length} individually proven (needs 5)`);
  const ROUTING_COST = 0; // there is no routing model: nothing is spent before the lead's own turn
  const lowSaving = examples.filter((x) => !(x.beforeCost >= 5 * (ROUTING_COST + (x.cacheCharge ?? 0) + (x.extraCharge ?? 0) + (x.replacementCharge ?? 0)))); // recovery is charged to the totals, per scenario
  add("each-example-at-least-5x-its-charges", examples.length > 0 && lowSaving.length === 0, `routing 0 + recovery charge 0 + cache, extra-admission and replacement charges each; ${lowSaving.length} below 5×`);
  const ordinary = report.rows.filter((x) => x.origin === "schedule" && x.found && !x.changed);
  add("ordinary-repeats-still-run", ordinary.length > 0 && ordinary.every((x) => x.outcome === "posted" || x.outcome === "legacy"), `${ordinary.length} schedule firings of uncancelled or later-than-claim jobs are delivered unchanged`);
  add("every-changed-event-has-a-full-proof-record", report.rows.filter((x) => x.changed).every((x) => x.proofs && Array.isArray(x.notCreditedBecause)), "proofs recorded for all changed events");
  add("no-unpriced-credit", report.rows.filter((x) => x.credited).every((x) => x.beforeCost > 0), "every credited span priced");
  add("latest-window-complete-and-reported", !!report.recent && r.events >= 0 && r.afterCost <= r.beforeCost + 1e-9, `events ${r.events}, cost ${r.beforeCost} → ${r.afterCost}, turns ${r.beforeTurns} → ${r.afterTurns}`);
  add("latest-window-no-regression", r.afterTurns <= r.beforeTurns && r.afterCost <= r.beforeCost + 1e-9, `after ≤ before in the latest window`);
  const scenariosOk = RECOVERY_SCENARIOS.every((s) => report.recovery[s]) && Object.keys(report.scenarioErrors ?? {}).length === 0;
  add("recovery-measured-in-every-scenario", scenariosOk, scenariosOk ? RECOVERY_SCENARIOS.join(", ") : `missing: ${RECOVERY_SCENARIOS.filter((s) => !report.recovery[s]).join(", ")}`);
  add("recovery-every-accepted-input-ends-in-one-terminal-state", Object.values(report.recovery).every((s) => Object.values(s.states).reduce((a, b) => a + b, 0) === s.accepted && !s.states.waiting && !s.states.sending), "posted + folded + cancelled + failed = accepted, per scenario");
  add("recovery-no-unpriced-extra-admission", Object.values(report.recovery).every((s) => s.unpricedExtra === 0), "every extra admission priced");
  add("recovery-nothing-dangling", Object.values(report.recovery).every((s) => s.dangling === 0), "no waiting/sending receipt after the drain");
  add("no-duplicate-admitted-ids", report.base.every((b) => b.duplicateAdmittedIds === 0 && b.dangling === 0), "base runs");
  add("cache-effect-bounded", report.cache.coldSteps5m >= 0 && examples.every((x) => x.cacheCharge != null), `5m charge ${report.cache.charge5m}, 1h charge ${report.cache.charge60m}`);
  return { pass: checks.every((c) => c.ok), checks };
}

// ------------------------------------------------------------------------------------------------------------------ report

const BG_ORIGINS = ["schedule", "routine", "peer", "webhook", "plugin", "tracker", "job"];

/** The anonymized report: ordinals, flags and numbers only. Never any text, id, hash of text or timestamp. */
export function buildReport(x, a, { cutoff, includeRecent }) {
  const rows = a.rows;
  const countBy = (xs, f) => xs.reduce((m, r) => ((m[f(r)] = (m[f(r)] ?? 0) + 1), m), {});
  const missing = rows.filter((r) => !r.found);
  const delivered = rows.filter((r) => r.found);
  const origins = new Set(rows.map((r) => r.origin));
  const examples = rows.filter((r) => r.example).map((r) => ({
    n: r.n,
    origin: r.origin,
    session: `s${r.sessionOrd}`,
    window: r.window,
    proofs: r.proofs,
    cancelAfterS: r.cancelAfterS,
    firingAfterCancel: r.tickAfterCancel,
    cancelBeforeIdleS: r.cancelBeforeIdleS,
    selfRecancelsThatAnsweredCancelled: r.trace?.cancelledSelf ?? 0,
    spanSteps: r.steps,
    spanTools: r.tools,
    userVisibleTextChars: r.trace?.textChars ?? 0,
    recordedCost: r.beforeCost,
    cacheRewriteCharge: r.cacheCharge,
    netSaving: round(r.beforeCost - r.cacheCharge),
    routingModelCost: 0,
    savingOverCharges: r.cacheCharge > 0 ? round(r.beforeCost / r.cacheCharge) : "no charge",
    tokens: r.tokens,
    models: r.models,
  }));
  return {
    cutoff,
    includeRecent,
    extractedMs: x.extractedMs,
    partial: x.partial,
    coverage: {
      promptOriginRows: x.originRows,
      events: rows.length,
      missingInHistory: missing.length,
      jobsInStore: x.jobsSeen,
      jobsMissingInHistory: x.jobsMissing,
      jobsMissingInHistoryPinned: x.jobsMissingPinned,
      scheduleCalls: a.cancellations,
      conversationsLed: countBy(rows, (r) => `${r.led}:${r.ledRule}`),
      scheduleGeneration: countBy(rows.filter((r) => r.origin === "schedule"), (r) => (r.generation === "reconstructed" ? "reconstructed" : r.generation)),
      engineCancelled: a.cancelledByEngine,
    },
    strata: {
      comparable: [...origins].filter((o) => delivered.some((r) => r.origin === o)).sort(),
      notAvailable: { trackerPromptsNotInHistory: missing.filter((r) => r.origin === "tracker").length, taskResultsNotInHistory: x.jobsMissing, taskResultsNotInHistoryPinned: x.jobsMissingPinned },
      zeroHistory: BG_ORIGINS.filter((o) => !origins.has(o)),
    },
    pinned: a.pinned,
    latest: a.recent,
    all: a.all,
    examples,
    changed: rows.filter((r) => r.changed).map((r) => ({ n: r.n, origin: r.origin, session: `s${r.sessionOrd}`, window: r.window, engineCancelledInVariants: `${r.variantsCancelled}/${r.variants}`, cancelAfterS: r.cancelAfterS, firingAfterCancel: r.tickAfterCancel, recordedCost: r.beforeCost, credited: r.credited, example: r.example, notCreditedBecause: r.notCreditedBecause, proofs: r.proofs, owed: r.trace, cacheRewriteCharge: r.cacheCharge, charged: r.credited ? "net saving" : "price and lead turn kept (the work it did is paid for)" })),
    previousFive: {
      identifiable: false,
      note: "The hidden-worker replay of phase 4a printed five price-gated examples without ids (a webhook, a peer message, a plugin job, two schedule check-ins). They cannot be matched to a row of this history. Every one of those kinds is delivered to the lead unchanged here; none is skipped or credited.",
      deliveredUnchangedHere: Object.fromEntries(["webhook", "peer", "plugin", "schedule"].map((o) => [o, delivered.filter((r) => r.origin === o && !r.changed).length])),
    },
    admissions: a.admissions,
    recovery: a.recovery,
    scenarioErrors: a.scenarioErrors,
    baseVariants: a.base,
    cache: a.cache,
    rates: a.rates,
    assumptions: [
      "Led status is reconstructed with the rules of agents.classify from the records of that moment (session row, internal marker, routine run, job record, agents folder); a conversation whose facts are pruned is unknown and passes through the existing path with no credit.",
      "A firing is in the minute of the delivery it caused or earlier; the instant inside a due minute (30 s poll) and the chat's idle boundary (2 s) are varied, and a skip counts only if the engine cancels it in all four variants.",
      "The chat's busy intervals are the recorded ones, minus the turns the candidate itself skips; the cancel call exists only if the turn that made it runs.",
      "A skip that cannot be vouched for is charged as if its turn still ran (price and lead turn): the work it did is paid for, not lost; where that work is queued in a replacement schedule, the trace says so.",
      `The prompt cache is assumed to expire after ${a.cache.ttlMs / 60000} minutes (the shorter TTL); a ${a.cache.longTtlMs / 60000} minute TTL is reported as sensitivity. Re-write prices are fitted from this history's own recorded costs.`,
      "Recovery scenarios inject faults at the admission boundary of the same timeline; an extra model admission is a send of an id that had already landed.",
    ],
  };
}

const csvCell = (v) => (typeof v === "string" ? JSON.stringify(v) : (v ?? ""));

export function eventsCsv(a) {
  const head = "n,origin,session,window,led,led_rule,generation,firings_explaining_it,engine_outcome,variants_cancelled,receipts,leader_receipt,receipt_states,receipt_reasons,credited,example,not_credited_because,owed_verdict,cancel_after_s,firing_after_cancel,before_cost,after_cost,cache_charge,before_turns,after_turns,retries,extra_turns,posted_leaders,folded_members,extra_admissions,extra_busy_coalesced,extra_idle_unexplained,extra_charge,replacement_firings,replacement_charge,replacement_open_ended,steps,input,output,reasoning,cache_read,cache_write,models,end,tools";
  const body = a.rows.map((r) =>
    [
      r.n,
      r.origin,
      `s${r.sessionOrd}`,
      r.window,
      r.led,
      r.ledRule,
      r.generation,
      r.ticksExplain,
      r.found ? r.outcome : "missing",
      `${r.variantsCancelled}/${r.variants}`,
      r.receipts.map((x) => `r${x.ord}`).join("|"),
      [...new Set(r.receipts.map((x) => x.leaderOrd).filter(Boolean))].map((o) => `r${o}`).join("|"),
      r.receipts.map((x) => x.state).join("|"),
      r.receipts.map((x) => x.reason ?? "").join("|"),
      r.credited,
      r.example,
      r.notCreditedBecause.join("+"),
      r.trace?.verdict ?? "",
      r.cancelAfterS ?? "",
      r.tickAfterCancel ?? "",
      r.beforeCost ?? "",
      r.afterCost ?? "",
      r.cacheCharge ? round(r.cacheCharge) : 0,
      r.beforeTurns,
      r.afterTurns ?? 0,
      0,
      r.found ? r.extraAdmissions + r.replacementFirings + r.replacementTail : 0,
      r.postedLeaders,
      r.foldedMembers,
      r.extraAdmissions,
      r.extraKinds.busy,
      r.extraKinds.idle,
      r.extraCharge ? round(r.extraCharge) : 0,
      r.replacementFirings + r.replacementTail,
      r.replacementCharge || r.replacementTailCharge ? round(r.replacementCharge + r.replacementTailCharge) : 0,
      r.replacementOpenEnded,
      r.steps ?? "",
      r.tokens.input,
      r.tokens.output,
      r.tokens.reasoning,
      r.tokens.cacheRead,
      r.tokens.cacheWrite,
      r.models.join("|"),
      r.endType ?? "",
      r.tools.join("|"),
    ]
      .map(csvCell)
      .join(","),
  );
  return [head, ...body].join("\n") + "\n";
}

export function recoveryCsv(a) {
  const head = "scenario,accepted,sends,distinct_message_ids,retries,extra_model_admissions,extra_admission_charge,unpriced_extra,restarts,dangling,failed_visible,max_settle_s,posted,folded,cancelled,failed";
  const body = Object.entries(a.recovery).map(([name, s]) => [name, s.accepted, s.sends, s.distinctMessageIds, s.retries, s.extraAdmissions, s.charge, s.unpricedExtra, s.restarts, s.dangling, s.failedVisible, s.maxSettleS, s.states.posted ?? 0, s.states.folded ?? 0, s.states.cancelled ?? 0, s.states.failed ?? 0].join(","));
  return [head, ...body].join("\n") + "\n";
}
