// background/replay.mjs — the offline candidate replay (spec 2026-12-13 §5), pure: it takes events and cancellation calls
// that a read-only extractor froze in memory, runs the REAL background engine over them with an injected clock, an
// in-memory store and a fake admission (no stores, network, tools or model), and says what the candidate would have done.
//
// Nothing here knows how the extraction was made and nothing here reads private text out to a report: reports carry
// ordinals and numbers only.

import { createWorld } from "./testWorld.mjs";

/** Spans that end at one of these are a clean end of the lead's work on that prompt (anything else could continue into another input). */
export const CLEAN_ENDS = new Set(["idle", "user", "none"]);

/**
 * Tools whose use cannot be follow-up work that the skipped input owed: they only look at or cancel schedules. A span that did
 * anything else (a shell command, a handoff, a message, creating a schedule) is NOT credited even though the candidate skipped it:
 * "do not count savings from dropping required follow-up work".
 */
export const INERT_TOOLS = new Set(["schedule_list", "schedule_cancel"]);

const ZERO = () => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });

/**
 * Which cancellation calls count (spec §1): the call sits inside the turn of an EARLIER schedule prompt of the same session
 * whose source reference is the cancelled id. `events` are the extracted prompts, `calls` the completed, affirmative
 * `schedule_cancel` tool calls found in those sessions.
 */
export function verifyCancellations(events, calls) {
  const out = [];
  for (const c of calls) {
    const turn = events.find((e) => e.origin === "schedule" && e.sessionId === c.sessionId && e.sourceRef === c.jobId && e.found && e.seq <= c.seq && c.seq <= (e.span?.endSeq ?? e.seq));
    out.push(turn ? { ...c, valid: true, turnN: turn.n, turnText: turn.text } : { ...c, valid: false, why: "not inside a schedule turn of that job" });
  }
  return out;
}

/** Run the candidate over the timeline. Returns per-event outcomes plus the receipts' terminal accounting. */
export async function runCandidate(events, cancels, { notLedSessions = new Set() } = {}) {
  const w = createWorld({ start: 0, topics: false });
  for (const s of notLedSessions) w.kinds.set(s, "not-led");
  const items = [
    ...events.filter((e) => e.found).map((e) => ({ at: e.at, kind: "event", e })),
    ...cancels.filter((c) => c.valid).map((c) => ({ at: c.at, kind: "cancel", c })),
  ].sort((a, b) => a.at - b.at || (a.kind === "cancel" ? -1 : 1) - (b.kind === "cancel" ? -1 : 1));
  const receiptOf = new Map();
  for (const it of items) {
    w.clock.t = it.at;
    if (it.kind === "cancel") {
      w.engine.cancelSchedule({ jobId: it.c.jobId, createdAt: 1 });
      continue;
    }
    const e = it.e;
    const env = {
      sessionId: e.sessionId,
      origin: e.origin,
      sourceRef: e.sourceRef ?? null,
      eventKey: e.messageId,
      text: e.text ?? `event ${e.n}`,
      ...(e.origin === "schedule" ? { schedule: { id: e.sourceRef, createdAt: 1, minute: String(e.at), recurring: true }, eventKey: `${e.sourceRef}:1:${e.at}:${e.n}` } : {}),
      ...(e.origin === "tracker" || e.origin === "job" ? { messageID: e.messageId } : {}),
      ...(e.origin === "job" ? { synthetic: { id: e.messageId, text: e.text ?? `event ${e.n}`, metadata: { manta: { jobId: e.sourceRef } } } } : {}),
    };
    if (w.kinds.get(e.sessionId) === "not-led") {
      receiptOf.set(e.n, { state: "legacy" });
      continue;
    }
    const r = await w.engine.accept(env);
    if (r.ok) receiptOf.set(e.n, { id: r.id });
    else receiptOf.set(e.n, { state: `refused:${r.code}` });
    await w.engine.drainChain(w.store.get(r.id)?.chain_root ?? e.sessionId);
  }
  await w.pump();
  const outcome = new Map();
  for (const [n, r] of receiptOf) outcome.set(n, r.id ? w.store.get(r.id) : { state: r.state });
  const dangling = [...outcome.values()].filter((o) => o.state === "waiting" || o.state === "sending");
  const byState = {};
  for (const o of outcome.values()) byState[o.state] = (byState[o.state] ?? 0) + 1;
  return { outcome, byState, dangling: dangling.length, sends: w.sends.length, duplicateIds: w.sends.length - new Set(w.sends.map((s) => s.messageID)).size };
}

/**
 * Put the numbers together. An event is CREDITED only when the candidate cancelled it AND the extraction can vouch for the
 * attribution: its text is byte-identical to the turn that cancelled the schedule, its span is complete, priced and ended
 * cleanly, and it was not already coalesced by today's queue. Everything else that changed is listed, with the reason it was not credited.
 */
export function summarize(events, cancels, run) {
  const rows = [];
  const total = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
  for (const e of events) {
    const o = run.outcome.get(e.n);
    const span = e.span ?? null;
    const cancelledBy = o?.state === "cancelled" ? cancels.find((c) => c.valid && c.jobId === e.sourceRef && c.sessionId === e.sessionId && c.at < e.at) : null;
    const changed = o?.state === "cancelled";
    let credit = false;
    let why = null;
    if (changed) {
      if (!cancelledBy) why = "no verified cancellation before it";
      else if (cancelledBy.turnText !== e.text) why = "text differs from the cancelling turn's";
      else if (!span || !span.complete) why = "partial span";
      else if (span.unpriced) why = "unpriced span";
      else if (!CLEAN_ENDS.has(span.endType)) why = `span ends at a ${span.endType}, attribution ambiguous`;
      else if (span.tools.some((t) => !INERT_TOOLS.has(t))) why = `span acted (${span.tools.filter((t) => !INERT_TOOLS.has(t)).join("+")}): possible follow-up work`;
      else credit = true;
    }
    rows.push({
      n: e.n,
      origin: e.origin,
      sessionOrd: e.sessionOrd,
      at: e.at,
      found: e.found,
      window: e.window,
      led: e.led,
      beforeState: e.found ? "delivered" : "missing",
      afterState: o?.state === "cancelled" ? "cancelled" : o?.state === "legacy" ? "unchanged (not led)" : o?.state === "posted" || o?.state === "folded" ? "delivered" : (o?.state ?? "missing"),
      reason: changed ? (credit ? "schedule-cancelled" : `schedule-cancelled (not credited: ${why})`) : null,
      credited: credit,
      cancelAfterS: cancelledBy ? Math.round((e.at - cancelledBy.at) / 1000) : null,
      beforeCost: span?.cost ?? null,
      afterCost: credit ? 0 : (span?.cost ?? null), // only a CREDITED event drops out of the cost; a changed one we cannot vouch for keeps its recorded cost
      beforeTurns: e.found ? 1 : 0,
      afterTurns: e.found && !changed ? 1 : 0,
      assistantSteps: span?.assistantTurns ?? null,
      tokens: span?.tokens ?? ZERO(),
      models: span?.models ?? [],
      endType: span?.endType ?? null,
      tools: span?.tools ?? [],
      retries: 0,
      extraTurns: 0,
    });
  }
  const origins = [...new Set(rows.map((r) => r.origin))].sort();
  const sum = (rs) => ({
    events: rs.length,
    delivered: rs.filter((r) => r.found).length,
    beforeCost: total(rs, (r) => r.beforeCost ?? 0),
    afterCost: total(rs, (r) => r.afterCost ?? 0),
    beforeTurns: total(rs, (r) => r.beforeTurns),
    afterTurns: total(rs, (r) => r.afterTurns),
    changed: rs.filter((r) => r.reason).length,
    credited: rs.filter((r) => r.credited).length,
    creditedSaving: total(rs.filter((r) => r.credited), (r) => (r.beforeCost ?? 0) - (r.afterCost ?? 0)),
    grossSaving: total(rs.filter((r) => r.reason), (r) => r.beforeCost ?? 0),
    missing: rs.filter((r) => !r.found).length,
    unpriced: rs.filter((r) => r.found && r.beforeCost == null).length,
  });
  return { rows, byOrigin: Object.fromEntries(origins.map((o) => [o, sum(rows.filter((r) => r.origin === o))])), overall: sum(rows) };
}
