import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, buildContext, buildReport, cacheEffects, evaluateGate, eventsCsv, fitRates, inputIntervals, reconstructLed, recoveryCsv, runCandidate, scheduleFacts, ticksOf, traceOwed, verifyCancellations } from "./replay.mjs";

// Synthetic fixtures only: nothing from a real box. T0 is a multiple of 5 minutes, so "*/5 * * * *" fires at T0 + k·300 s in any time zone.
const T0 = 1_800_000_000_000;
const S = 1000;
let seed = 7;
const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n) + 1;
const RATES = Array.from({ length: 40 }, () => {
  const t = { input: rnd(5000), output: rnd(900), cacheRead: rnd(900_000), cacheWrite: rnd(60_000) };
  return { model: "m", cost: (t.input * 4 + t.output * 20 + t.cacheRead * 0.2 + t.cacheWrite * 5) / 1e6, tokens: t };
});
const tok = (o = {}) => ({ input: 10, output: 10, reasoning: 0, cacheRead: 1000, cacheWrite: 100, ...o });

const row = (seq, type, createdAt, doneAt = null, extra = {}) => ({ seq, type, createdAt, doneAt, cost: null, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, model: type === "assistant" ? "m" : null, ...extra });
const span = (over = {}) => ({ cost: 0.5, tokens: tok(), assistantTurns: 1, models: ["m"], tools: ["schedule_list"], calls: [{ seq: 0, name: "schedule_list", status: "completed", input: {}, said: "• [x] a schedule" }], texts: ["Nothing to do."], complete: true, unpriced: false, endType: "idle", endSeq: 0, startAt: 0, endAt: 0, endMsgAt: 0, ...over });

/**
 * One conversation with one recurring schedule: event A (the delivery whose turn cancels the schedule while the lead is still working) and
 * event B (the next firing, which history delivered after the cancellation). `kind`: "waiting" — B's firing came in during A's turn and was
 * still waiting when the cancellation committed; "stale" — B's firing came after the cancellation.
 */
function mkCase(i, { kind = "waiting", bSpan = {}, session = {}, nextInputAfterS = null, cancelAtS = null, bText = null, aCreatedFirst = false } = {}) {
  const B = T0 + i * 3_600_000;
  const sid = `ses_${i}`;
  const job = `c0de00${i}0`;
  const text = `check ${job}`;
  const aCreated = aCreatedFirst ? B + 0.2 * S : B + 0.9 * S; // the origin record can come after the message exists
  const aEnd = kind === "waiting" ? 400 : 140;
  const cancelAt = cancelAtS ?? (kind === "waiting" ? 350 : 130);
  const bAt = kind === "waiting" ? 404.5 : 301;
  const aSpan = span({ cost: 1, tools: ["schedule_cancel"], calls: [{ seq: 11, name: "schedule_cancel", status: "completed", input: { id: job }, said: `Cancelled scheduled task ${job}.`, ranAt: B + (cancelAt - 1) * S, completedAt: B + cancelAt * S }], texts: ["Cancelled it."], endSeq: 11, startAt: aCreated, endAt: B + aEnd * S, endMsgAt: B + (aEnd + 1) * S });
  const bSpanFull = span({ cost: 0.5, endSeq: 21, startAt: B + bAt * S + 500, endAt: B + (bAt + 15) * S, endMsgAt: B + (bAt + 16) * S, ...bSpan });
  const a = { origin: "schedule", sessionId: sid, sessionOrd: i, messageId: `msg_a${i}`, at: B + 0.5 * S, sourceRef: job, window: "pinned", found: true, text, seq: 10, createdAt: aCreated, span: aSpan, session: { found: true, parentId: null, directory: `/work/p${i}`, internal: false, ...session } };
  const b = { ...a, text: bText ?? text, messageId: `msg_b${i}`, at: B + bAt * S, seq: 20, createdAt: B + bAt * S + 500, span: bSpanFull };
  const tl = [row(2, "user", B - 200 * S), row(3, "assistant", B - 199 * S, B - 190 * S), row(4, "idle", B - 189 * S), row(10, "user", aCreated), row(11, "assistant", B + 1 * S, B + aEnd * S), row(12, "idle", B + (aEnd + 1) * S), row(20, "user", B + bAt * S + 500), row(21, "assistant", B + (bAt + 1) * S, B + (bAt + 15) * S), row(22, "idle", B + (bAt + 16) * S)];
  if (nextInputAfterS != null) tl.push(row(30, "user", B + (bAt + 15 + nextInputAfterS) * S), row(31, "assistant", B + (bAt + 16 + nextInputAfterS) * S, B + (bAt + 40 + nextInputAfterS) * S, { tokens: { input: 5, output: 5, cacheRead: 1_000_000, cacheWrite: 0 } }), row(32, "idle", B + (bAt + 41 + nextInputAfterS) * S));
  const calls = [
    { sessionId: sid, seq: 1, name: "schedule_create", status: "completed", input: { cron: "*/5 * * * *", recurring: true, label: "l", prompt: "p" }, said: `Scheduled recurring (*/5 * * * *). Job id ${job}. It will run in this session.`, ranAt: B - 100 * S, completedAt: B - 99 * S },
    { sessionId: sid, seq: 11, name: "schedule_cancel", status: "completed", input: { id: job }, said: `Cancelled scheduled task ${job}.`, ranAt: B + (cancelAt - 1) * S, completedAt: B + cancelAt * S },
  ];
  return { events: [a, b], tl: [sid, tl], calls };
}

function mkExtraction(cases, over = {}) {
  const events = cases.flatMap((c) => c.events).sort((p, q) => p.at - q.at);
  events.forEach((e, i) => (e.n = i + 1));
  return {
    originRows: events.length,
    partial: false,
    extractedMs: 1,
    events,
    scheduleCalls: cases.flatMap((c) => c.calls),
    timelines: new Map(cases.map((c) => c.tl)),
    rateRows: RATES,
    jobs: [],
    routines: [],
    lead: { slug: "manta", present: true, root: "/agents", since: 0 },
    jobsSeen: 0,
    jobsMissing: 0,
    jobsMissingPinned: 0,
    ...over,
  };
}
const byN = (a, ref, which) => a.rows.find((r) => r.sourceRef === ref && r.n === which);

// ------------------------------------------------------------------------------------------------------------ led

test("led is reconstructed with the rules of agents.classify from the records of that moment, and never guessed", () => {
  const ctx = { jobs: [{ childSessionID: "job_child", createdAt: 100, startedAt: 100, finishedAt: 500 }], routines: [{ id: "run1", sessionID: "r", endedAt: 400 }], lead: { slug: "manta", present: true, root: "/agents", since: 50 } };
  const ev = (session, at = 600, id = "x") => ({ sessionId: id, at, session: { found: true, parentId: null, directory: "/work", internal: false, ...session } });
  assert.deepEqual(reconstructLed(ev({}), ctx), { kind: "led", rule: "ordinary-chat" });
  assert.equal(reconstructLed({ sessionId: "x", at: 600, session: { found: false } }, ctx).kind, "unknown");
  assert.equal(reconstructLed(ev({ directory: "/agents/dev/home" }), ctx).kind, "not-led", "a specialist's own conversation");
  assert.equal(reconstructLed(ev({ directory: "/agents/manta/home" }), ctx).kind, "led", "the lead's own folder is led");
  assert.equal(reconstructLed(ev({ internal: true, runId: "run1" }, 600, "r"), ctx).rule, "ended-routine-run");
  assert.equal(reconstructLed(ev({ internal: true, runId: "run1" }, 300, "r"), ctx).rule, "routine-run-live", "the run had not ended yet");
  assert.equal(reconstructLed(ev({ internal: true, runId: "gone" }, 600, "r"), ctx).kind, "unknown", "a pruned run is not decidable");
  assert.equal(reconstructLed(ev({ internal: true }), ctx).kind, "not-led", "other internal sessions are never led");
  assert.equal(reconstructLed(ev({ parentId: "p" }, 300, "job_child"), ctx).rule, "task-live");
  assert.equal(reconstructLed(ev({ parentId: "p" }, 600, "job_child"), ctx).rule, "ended-task-session");
  assert.equal(reconstructLed(ev({ parentId: "p" }, 600, "other"), ctx).kind, "unknown", "a child session with no job record might be an ended job: not decidable");
  assert.equal(reconstructLed(ev({}, 10), ctx).kind, "unknown", "before the lead existed");
  assert.equal(reconstructLed(ev({}), { ...ctx, lead: { ...ctx.lead, present: false } }).kind, "unknown");
});

// ------------------------------------------------------------------------------------------------- schedule facts

test("a cancellation counts only when completed, affirmative and inside an earlier turn of that job in that conversation", () => {
  const c = mkCase(1);
  const facts = scheduleFacts([...c.calls, { sessionId: "ses_1", seq: 12, name: "schedule_cancel", status: "completed", input: { id: "c0de0010" }, said: "No such task", completedAt: T0 }, { sessionId: "ses_other", seq: 11, name: "schedule_cancel", status: "completed", input: { id: "c0de0010" }, said: "Cancelled scheduled task c0de0010.", completedAt: T0 }]);
  const v = verifyCancellations(c.events.map((e, i) => ({ ...e, n: i + 1 })), facts.cancels);
  assert.deepEqual(v.map((x) => x.valid), [true, false, false]);
  assert.equal(facts.creates.get("c0de0010").cron, "*/5 * * * *");
  assert.equal(facts.creates.get("c0de0010").recurring, true);
  const dup = scheduleFacts([...c.calls, c.calls[0]]);
  assert.equal(dup.creates.has("c0de0010"), false, "an id created twice cannot name one generation");
});

test("the firings that explain a delivery: minutes after the previous delivery up to this one, with the poll instant varied", () => {
  const gen = { id: "j", createdAt: T0 - 100 * S, cron: "*/5 * * * *", recurring: true };
  const at = T0 + 305 * S;
  assert.deepEqual(ticksOf({ gen, prevAt: T0 + 0.5 * S, at, jitterMs: 0 }).ticks.map((t) => t.t), [T0 + 300 * S]);
  assert.deepEqual(ticksOf({ gen, prevAt: T0 + 0.5 * S, at, jitterMs: 29_999 }).ticks.map((t) => t.t), [T0 + 300 * S + 5 * S], "a firing never comes after the delivery it caused");
  assert.equal(ticksOf({ gen, prevAt: T0 + 0.5 * S, at: T0 + 100 * S, jitterMs: 0 }).ok, false, "no firing explains a delivery 100 s later");
  assert.equal(ticksOf({ gen: { ...gen, recurring: false }, prevAt: gen.createdAt, at: T0 + 2000 * S, jitterMs: 0 }).ticks.length, 1, "a one-shot fires once");
  assert.equal(ticksOf({ gen: null, prevAt: 0, at: 1, jitterMs: 0 }).why, "no-create-call");
  assert.equal(ticksOf({ gen, prevAt: 0, at: 5 * 24 * 3600_000, jitterMs: 0 }).why, "window-too-long");
});

test("busy intervals: inputs that follow each other with no idle marker abut; the last one ends at the idle marker", () => {
  const tl = [row(1, "user", 1000), row(2, "assistant", 1100, 2000), row(3, "synthetic", 2200), row(4, "assistant", 2300, 3000), row(5, "idle", 3050), row(6, "user", 9000), row(7, "assistant", 9100, 9500)];
  assert.deepEqual(inputIntervals(tl), [{ seq: 1, start: 1000, end: 2200 }, { seq: 3, start: 2200, end: 3050 }, { seq: 6, start: 9000, end: 9500 }]);
  assert.equal(inputIntervals(tl, -100)[1].end, 2950);
});

// ------------------------------------------------------------------------------------------------- the candidate

test("the real engine decides from the records: a firing still waiting behind the cancelling turn is cancelled, one after it never runs, the cancelling turn itself runs", async () => {
  for (const kind of ["waiting", "stale"]) {
    const x = mkExtraction([mkCase(1, { kind })]);
    const a = await analyze(x);
    const [rowA, rowB] = a.rows;
    assert.equal(rowA.outcome, "posted", `${kind}: the turn that cancelled the schedule is delivered`);
    assert.equal(rowB.outcome, "cancelled", kind);
    assert.equal(rowB.variantsCancelled, rowB.variants, "the same under every jitter / idle-slack variant");
    assert.equal(rowB.tickAfterCancel, kind === "stale");
    assert.equal(rowB.credited, true, `${kind}: ${rowB.notCreditedBecause}`);
  }
});

test("an input's own turn never blocks its own firing, even when its message was created before the origin was recorded", async () => {
  const a = await analyze(mkExtraction([mkCase(1, { aCreatedFirst: true })]));
  assert.equal(a.rows[0].variantsCancelled, 0, "A is delivered in every variant: its own historical turn is not what made the chat busy");
  assert.equal(a.rows[1].credited, true, a.rows[1].notCreditedBecause.join());
});

test("a firing the chat could already claim is delivered: an accepted claim is never recalled", async () => {
  // The cancelling call is at +350 s but the chat went idle at +141 s: B's firing at +300 s finds an idle chat and is claimed at once.
  const c = mkCase(1, { kind: "waiting" });
  const [a, b] = c.events;
  const B = T0 + 3_600_000;
  a.span.endAt = B + 140 * S;
  c.tl[1] = c.tl[1].map((r) => (r.seq === 11 ? { ...r, doneAt: B + 140 * S } : r.seq === 12 ? { ...r, createdAt: B + 141 * S } : r));
  const run = await runCandidate({ events: [a, b].map((e, i) => ({ ...e, n: i + 1 })), led: new Map([[1, { kind: "led" }], [2, { kind: "led" }]]), recs: new Map(), cancelAt: new Map(), timelines: new Map([c.tl]) }, {});
  assert.equal(run.outcomes.get(2).outcome, "posted");
});

test("a cancellation made by a turn the candidate does not run never happens", async () => {
  const x = mkExtraction([mkCase(1, { kind: "stale" })]);
  const ctx = buildContext(x);
  assert.equal(ctx.cancelAt.size, 1, "the cancellation is verified and has a generation");
  const run = (skipped) => runCandidate(ctx, { skipped });
  assert.equal((await run(new Set())).outcomes.get(2).outcome, "cancelled");
  // Skip A itself (as if its own schedule had been cancelled earlier): its cancel call is dropped, so B is delivered.
  assert.equal((await run(new Set([1]))).outcomes.get(2).outcome, "posted", "without the cancelling turn nothing is cancelled");
});

test("a cancellation that committed within the recording error of the chat going idle is not proof: it must hold under every uncertainty", async () => {
  // A's turn ends at +400 s; the cancellation committed at +400 s. If the chat went idle 2 s earlier than recorded, B's firing was claimed first.
  const a = await analyze(mkExtraction([mkCase(1, { kind: "waiting", cancelAtS: 400 })]));
  const b = a.rows[1];
  assert.ok(b.variantsCancelled > 0 && b.variantsCancelled < b.variants, `${b.variantsCancelled}/${b.variants}`);
  assert.equal(b.credited, false);
  assert.match(b.notCreditedBecause.join(), /claim-timing-not-stable/);
  assert.equal(b.afterCost, b.beforeCost);
});

test("only the SAME instruction counts: a firing whose text differs from the cancelling turn's is skipped but not credited", async () => {
  const b = (await analyze(mkExtraction([mkCase(1, { bText: "a different instruction" })]))).rows[1];
  assert.equal(b.outcome, "cancelled", "the engine cancels whatever the text");
  assert.equal(b.credited, false);
  assert.match(b.notCreditedBecause.join(), /text-differs-from-cancelling-turn/);
});

// ----------------------------------------------------------------------------------------------------- the credit

test("every skip is credited only with all proofs; what cannot be proven keeps its price and its lead turn", async () => {
  const cases = [
    mkCase(1), // proven
    mkCase(2, { bSpan: { tools: ["shell"], calls: [{ seq: 21, name: "shell", status: "completed", input: { command: "x" }, said: "ok" }] } }), // it ran something
    mkCase(3, { session: { parentId: "p" } }), // a child session with no job record: not decidable
    mkCase(4, { bSpan: { texts: ["x".repeat(500)] } }), // a long message to the person
    mkCase(5, { bSpan: { endType: "idle", complete: false } }), // partial span
    mkCase(6, { bSpan: { calls: [{ seq: 21, name: "schedule_cancel", status: "completed", input: { id: "another" }, said: "Cancelled scheduled task another." }], tools: ["schedule_cancel"] } }), // cancels a different schedule
  ];
  const a = await analyze(mkExtraction(cases));
  const B = (i) => a.rows.find((r) => r.sessionOrd === i && r.beforeCost === (i === 5 ? 0.5 : 0.5));
  assert.equal(B(1).credited, true);
  assert.match(B(2).notCreditedBecause.join(), /owed-work/);
  assert.equal(B(2).trace.verdict, "unproven");
  assert.equal(B(3).led, "unknown");
  assert.equal(B(3).outcome, "legacy", "an undecidable conversation passes through the existing path: nothing skipped, nothing credited");
  assert.equal(B(3).credited || B(3).changed, false);
  assert.match(B(4).notCreditedBecause.join(), /long-user-visible-text/);
  assert.match(B(5).notCreditedBecause.join(), /span-not-clean/);
  assert.match(B(6).notCreditedBecause.join(), /span-cancels-another-schedule/);
  for (const i of [2, 4, 5, 6]) {
    assert.equal(B(i).afterCost, B(i).beforeCost, `case ${i}: kept price`);
    assert.equal(B(i).afterTurns, 1, `case ${i}: kept lead turn`);
  }
  assert.equal(B(1).afterCost, 0);
  assert.equal(B(1).afterTurns, 0);
  assert.equal(a.pinned.overall.credited, 1);
  assert.equal(a.pinned.overall.beforeTurns - a.pinned.overall.afterTurns, 1);
});

test("a skip that depends on something a skipped span created is not credited", async () => {
  // Two schedules in ONE conversation: job 2's firing B2 is skipped and its span holds the tool call that created job 1.
  const c1 = mkCase(1);
  const c2 = mkCase(2);
  const off = 1000;
  const moved = (e) => ({ ...e, sessionId: "ses_1", seq: e.seq + off, span: { ...e.span, endSeq: e.span.endSeq + off, calls: e.span.calls.map((k) => ({ ...k, seq: k.seq + off })) } });
  const events2 = c2.events.map(moved);
  const tl = [...c1.tl[1], ...c2.tl[1].map((r) => ({ ...r, seq: r.seq + off }))].sort((p, q) => p.createdAt - q.createdAt);
  const calls2 = c2.calls.map((k) => ({ ...k, sessionId: "ses_1", seq: k.seq + off }));
  const x = mkExtraction([{ events: [...c1.events, ...events2], tl: ["ses_1", tl], calls: [...c1.calls, ...calls2] }]);
  const b2 = x.events.find((e) => e.messageId === "msg_b2");
  // job 1 was created by a call inside B2's span (the skipped one)
  x.scheduleCalls = x.scheduleCalls.map((k) => (k.name === "schedule_create" && k.said.includes("c0de0010") ? { ...k, seq: b2.seq + 1, ranAt: b2.span.startAt - 5000000 } : k));
  const a = await analyze(x);
  const rowB1 = a.rows.find((r) => r.beforeCost === 0.5 && r.proofs && r.proofs.generation && r.n !== b2.n && r.outcome === "cancelled");
  assert.ok(rowB1, "B1 is skipped by the engine");
  assert.equal(rowB1.credited, false);
  assert.match(rowB1.notCreditedBecause.join(), /depends-on-a-skipped-span/);
});

test("the next turn's prompt cache is priced: a skipped turn that kept it warm is charged its re-write, and a loss is not hidden", async () => {
  // B ends at +420 s; the next input comes 290 s later (cache still warm: gap ≤ 5 min). Without B the previous activity is A, which ended at +400 s: gap 310 s > 5 min.
  const x = mkExtraction([mkCase(1, { nextInputAfterS: 290 })]);
  const a = await analyze(x);
  const b = a.rows[1];
  assert.equal(b.credited, true);
  assert.ok(Math.abs(b.cacheCharge - 4.8) < 0.05, `1 M cached tokens re-written at 5 instead of read at 0.2: ${b.cacheCharge}`);
  assert.equal(b.example, false, "a 0.5 saving against a 4.8 charge is no example");
  assert.ok(Math.abs(b.afterCost - b.cacheCharge) < 1e-9);
  assert.equal(a.pinned.overall.afterCost > a.pinned.overall.beforeCost, true, "the loss is in the totals");
  assert.ok(a.cache.charge5m > 4);
  assert.equal(a.cache.charge60m, 0, "a one hour TTL would not have gone cold");
  // an unpriceable model blocks the credit
  const y = mkExtraction([mkCase(1, { nextInputAfterS: 290 })], { rateRows: [] });
  const blocked = (await analyze(y)).rows[1];
  assert.equal(blocked.credited, false);
  assert.match(blocked.notCreditedBecause.join(), /cache-effect-unpriced/);
});

test("fitRates recovers the recorded per-token prices; cacheEffects ignores a gap the skip did not create", () => {
  const rates = fitRates(RATES);
  const m = rates.get("m");
  assert.equal(m.ok, true);
  assert.ok(Math.abs(m.cacheRead - 0.2) < 1e-2 && Math.abs(m.cacheWrite - 5) < 1e-2 && Math.abs(m.input - 4) < 1e-2 && Math.abs(m.output - 20) < 2e-2);
  assert.equal(fitRates(RATES.slice(0, 5)).size, 0, "too few rows to fit");
  const tl = new Map([["s", [row(1, "assistant", 0, 100_000, { tokens: tok() }), row(2, "assistant", 200_000, 210_000, { tokens: tok() }), row(3, "assistant", 900_000, 910_000, { tokens: tok({ cacheRead: 1_000_000 }) })]]]);
  const cold = cacheEffects({ skipped: new Map([[7, { sessionId: "s", seq: 1.5, endSeq: 2 }]]), timelines: tl, rates, ttlMs: 300_000 });
  assert.equal(cold.size, 0, "the original gap (690 s) was already longer than the TTL");
});

// --------------------------------------------------------------------------------------------------------- owed work

test("what a skipped turn did is traced in a fixed vocabulary, and whether a replacement schedule carries it", () => {
  const e = { sourceRef: "j", span: { texts: ["hello"], calls: [{ name: "agent_handoff", status: "completed", input: { title: "Review PR #1904" }, said: "Handed to Tech Lead (job x)." }, { name: "agent_handoff", status: "completed", input: { title: "Review PR #1999" }, said: "Not handed off: busy" }, { name: "schedule_cancel", input: { id: "other" } }, { name: "schedule_list" }] } };
  const turn = { span: { calls: [{ name: "schedule_create", status: "completed", input: { cron: "*/10 * * * *", label: "retry", prompt: "Retry the reviews of #1904 and #1908" } }] } };
  const t = traceOwed(e, turn);
  assert.equal(t.handoffsStarted, 1);
  assert.equal(t.handoffsRefused, 1);
  assert.equal(t.cancelledOther, 1);
  assert.equal(t.handoffsInReplacement, 1);
  assert.equal(t.verdict, "work-moves-to-replacement-and-changes-other-schedules", "it also cancelled another schedule: that one keeps firing in the candidate");
  const t2 = traceOwed({ sourceRef: "j", span: { texts: [], calls: [{ name: "agent_handoff", status: "completed", input: { title: "Review PR #1904" }, said: "Handed to X" }] } }, turn);
  assert.equal(t2.verdict, "work-moves-to-replacement");
  assert.equal(traceOwed({ sourceRef: "j", span: { texts: [], calls: [{ name: "schedule_list" }, { name: "schedule_cancel", input: { id: "j" } }] } }, turn).verdict, "inert");
  assert.equal(traceOwed({ sourceRef: "j", span: { texts: [], calls: [{ name: "shell", status: "completed" }] } }, turn).verdict, "unproven");
});

// ----------------------------------------------------------------------------------------------- recovery and gate

test("under restart, refusal, lost response, swallowed send, concurrent intake and a crash after every step nothing is duplicated, dangling or lost", async () => {
  const a = await analyze(mkExtraction([mkCase(1), mkCase(2, { kind: "stale" })]));
  assert.deepEqual(Object.keys(a.recovery).sort(), ["concurrent", "crash", "lost", "refusal", "restart", "swallow"]);
  for (const [name, s] of Object.entries(a.recovery)) {
    assert.equal(s.extraAdmissions, 0, `${name}: a send of an id that had already landed is an extra model turn`);
    assert.equal(s.dangling, 0, name);
    assert.equal(s.unpricedExtra, 0, name);
    assert.equal(Object.values(s.states).reduce((p, q) => p + q, 0), s.accepted, `${name}: every accepted input ends in one terminal state`);
  }
  assert.ok(a.recovery.refusal.retries > 0, "refusals are retried (under the same id)");
  assert.equal(a.recovery.lost.retries, 0, "a lost response is found by id, not re-sent");
  assert.ok(a.recovery.swallow.retries > 0);
  assert.ok(a.recovery.crash.restarts > 0, "the process dies after every step");
});

test("the gate demands every §5 condition: five proven examples, strictly lower cost and turns, the latest window, recovery in every scenario", async () => {
  const cases = [1, 2, 3, 4, 5].map((i) => mkCase(i, { kind: i % 2 ? "waiting" : "stale" }));
  const x = mkExtraction(cases);
  const a = await analyze(x);
  const g = evaluateGate(a, { coverage: { promptOriginRows: 10, events: 10 }, partial: false });
  assert.equal(g.pass, true, JSON.stringify(g.checks.filter((c) => !c.ok)));
  assert.equal(a.pinned.overall.examples, 5);
  assert.ok(a.pinned.overall.afterCost < a.pinned.overall.beforeCost && a.pinned.overall.afterTurns < a.pinned.overall.beforeTurns);

  const four = evaluateGate(await analyze(mkExtraction(cases.slice(0, 4))), { coverage: { promptOriginRows: 8, events: 8 }, partial: false });
  assert.equal(four.pass, false);
  assert.equal(four.checks.find((c) => c.id === "five-real-examples").ok, false, "four proven examples are not enough, whatever the totals say");

  const fail = (patch, id, opts = { coverage: { promptOriginRows: 10, events: 10 }, partial: false }) => {
    const copy = structuredClone(a);
    patch(copy);
    const gg = evaluateGate(copy, opts);
    assert.equal(gg.checks.find((c) => c.id === id).ok, false, `${id} must fail`);
    assert.equal(gg.pass, false);
  };
  fail(() => {}, "extraction-complete", { coverage: { promptOriginRows: 10, events: 10 }, partial: true });
  fail((r) => (r.recent.overall.afterCost = r.recent.overall.beforeCost + 1), "latest-window-no-regression");
  fail((r) => (r.recovery.refusal.unpricedExtra = 1), "recovery-no-unpriced-extra-admission");
  fail((r) => (r.recovery.crash.dangling = 1), "recovery-nothing-dangling");
  fail((r) => delete r.recovery.restart, "recovery-measured-in-every-scenario");
  fail((r) => (r.scenarioErrors = { restart: "boom" }), "recovery-measured-in-every-scenario");
  fail((r) => (r.recovery.lost.charge = 1e6), "strictly-lower-cost");
  fail((r) => (r.pinned.overall.afterTurns = r.pinned.overall.beforeTurns), "fewer-lead-turns");
  fail((r) => (r.rows.find((q) => q.example).cacheCharge = 1e6), "each-example-at-least-5x-its-charges");
  fail((r) => (r.base[0].duplicateAdmittedIds = 1), "no-duplicate-admitted-ids");
});

test("the report and the CSV carry ordinals and numbers only: no text, session, message or job id", async () => {
  const c = mkCase(1);
  for (const e of c.events) e.text = "SECRET-TEXT sentinel";
  c.events[1].span.texts = ["SECRET-REPLY sentinel"];
  const x = mkExtraction([c]);
  const a = await analyze(x);
  const report = buildReport(x, a, { cutoff: T0, includeRecent: true });
  const blob = JSON.stringify(report) + eventsCsv(a) + recoveryCsv(a);
  for (const secret of ["SECRET", "ses_1", "msg_a1", "msg_b1", "c0de0010", "/work/p1"]) assert.equal(blob.includes(secret), false, `${secret} leaked`);
  assert.equal(report.strata.notAvailable.trackerPromptsNotInHistory, 0);
  assert.deepEqual(report.strata.zeroHistory.sort(), ["peer", "plugin", "routine", "tracker", "webhook", "job"].sort());
  assert.equal(report.previousFive.identifiable, false);
  assert.equal(eventsCsv(a).split("\n").length, a.rows.length + 2, "one linked row per event");
});

// ------------------------------------------------------------------------------------------- the admission ledger

/**
 * ONE historical delivery of a recurring job whose cron minutes `ticks` (every 5 min) lie between the job's creation and that delivery: history
 * delivered ONE message. `busy`: the chat was working (one long earlier input) through all of those minutes; otherwise it was idle in between.
 */
function mkGapCase(i, { ticks = 5, busy = false, cost = 0.5 } = {}) {
  const B = T0 + i * 3_600_000;
  const sid = `ses_${i}`;
  const job = `9a9a00${i}0`;
  const at = B + (ticks - 1) * 300 * S + 60 * S; // the delivery lands a minute after the last cron minute, clear of the poll and idle-boundary uncertainty
  const e = { n: 0, origin: "schedule", sessionId: sid, sessionOrd: i, messageId: `msg_g${i}`, at, sourceRef: job, window: "pinned", found: true, text: `gap ${job}`, seq: 10, createdAt: at, span: span({ cost, endSeq: 11, startAt: at, endAt: at + 20 * S, endMsgAt: at + 21 * S }), session: { found: true, parentId: null, directory: `/work/g${i}`, internal: false } };
  const tl = [row(2, "user", B - 400 * S), row(3, "assistant", B - 399 * S, B - 390 * S), row(4, "idle", B - 389 * S)];
  if (busy) tl.push(row(5, "user", B - 50 * S), row(6, "assistant", B - 49 * S, at - 3 * S), row(7, "idle", at - 2 * S));
  tl.push(row(10, "user", at), row(11, "assistant", at + S, at + 20 * S), row(12, "idle", at + 21 * S));
  const calls = [{ sessionId: sid, seq: 1, name: "schedule_create", status: "completed", input: { cron: "*/5 * * * *", recurring: true, label: "l", prompt: "p" }, said: `Scheduled recurring (*/5 * * * *). Job id ${job}. It will run in this session.`, ranAt: B - 100 * S, completedAt: B - 99 * S }];
  return { events: [e], tl: [sid, tl], calls, B, job, sid };
}

test("five independent posts against ONE historical turn are four extra model admissions, charged at that turn's recorded price", async () => {
  const a = await analyze(mkExtraction([mkGapCase(1, { ticks: 5 })]));
  const r = a.rows[0];
  assert.equal(r.outcome, "posted");
  assert.equal(r.postedLeaders, 5, "the chat was idle at each of the five cron minutes: each was claimed and sent at once");
  assert.equal(r.extraAdmissions, 4);
  assert.equal(r.extraKinds.idle, 4, "no historical delivery explains these firings: unwitnessed");
  assert.equal(r.extraCharge, 2);
  assert.equal(r.afterTurns, 5, "one historical turn becomes five");
  assert.ok(Math.abs(r.afterCost - 2.5) < 1e-9, String(r.afterCost));
  assert.equal(a.pinned.overall.afterTurns - a.pinned.overall.beforeTurns, 4);
  assert.ok(a.pinned.overall.afterCost > a.pinned.overall.beforeCost);
  assert.equal(a.admissions.totals.extraAdmissions, 4);
  assert.equal(a.admissions.unresolved.length, 0);
});

test("one leader plus four folded members is ONE admission: folds are no turn", async () => {
  const a = await analyze(mkExtraction([mkGapCase(1, { ticks: 5, busy: true })]));
  const r = a.rows[0];
  assert.equal(r.outcome, "posted");
  assert.equal(r.postedLeaders, 1);
  assert.equal(r.foldedMembers, 4);
  assert.equal(r.extraAdmissions, 0);
  assert.equal(r.extraCharge, 0);
  assert.equal(r.afterTurns, 1);
  assert.equal(a.admissions.unresolved.length, 0, "every folded member points at a posted leader");
});

test("a retry of the same message id is no new turn: the ledger counts distinct landed ids, not sends", async () => {
  const a = await analyze(mkExtraction([mkGapCase(1, { ticks: 1 }), mkGapCase(2, { ticks: 1 })]));
  for (const name of ["refusal", "swallow"]) {
    const s = a.admissions.runs[name];
    assert.ok(s.retries > 0, `${name}: sends were repeated`);
    assert.equal(s.postedLeaders, s.distinctMessageIds - s.messageIdsNotPosted, `${name}: one admission per distinct id`);
    assert.equal(s.extraAdmissions, 0, `${name}: a retry is not an extra admission`);
  }
  assert.equal(a.rows[0].extraAdmissions, 0);
  assert.equal(a.rows[0].afterTurns, 1);
});

test("a firing that no cron minute explains or a receipt left waiting is unresolved: the ledger fails closed", async () => {
  const x = mkExtraction([mkGapCase(1, { ticks: 1 })]);
  const a = await analyze(x);
  const g = evaluateGate(a, { coverage: { promptOriginRows: 1, events: 1 }, partial: false });
  assert.equal(g.checks.find((c) => c.id === "admission-ledger-reconciled").ok, true);
  const copy = structuredClone(a);
  copy.admissions.unresolved.push({ n: 1, why: "receipt left waiting" });
  assert.equal(evaluateGate(copy, { coverage: { promptOriginRows: 1, events: 1 }, partial: false }).checks.find((c) => c.id === "admission-ledger-reconciled").ok, false);
  const unpriced = structuredClone(a);
  unpriced.admissions.totals.unpricedExtra = 1;
  assert.equal(evaluateGate(unpriced, { coverage: { promptOriginRows: 1, events: 1 }, partial: false }).checks.find((c) => c.id === "no-unpriced-admission").ok, false);
});

test("the extra admissions are in the totals and the gate: proven skips cannot hide them", async () => {
  const cases = [1, 2, 3, 4, 5].map((i) => mkCase(i, { kind: i % 2 ? "waiting" : "stale" }));
  const meta = { coverage: { promptOriginRows: 10, events: 10 }, partial: false };
  const ok = evaluateGate(await analyze(mkExtraction(cases)), meta);
  assert.equal(ok.pass, true, JSON.stringify(ok.checks.filter((c) => !c.ok)));
  // the same five savings (2.5 cost, 5 turns) next to ONE historical delivery that the candidate would admit eight times (+3.5 cost, +7 turns)
  const bad = evaluateGate(await analyze(mkExtraction([...cases, mkGapCase(9, { ticks: 8 })])), meta);
  assert.equal(bad.checks.find((c) => c.id === "strictly-lower-cost").ok, false);
  assert.equal(bad.checks.find((c) => c.id === "fewer-lead-turns").ok, false);
  assert.equal(bad.pass, false);
});

// ------------------------------------------------- replacement schedules: a skipped cancellation leaves another schedule live

/**
 * Case 1 (stale kind) plus a second recurring job J that the skipped turn B cancelled. J had one historical delivery (cost 0.4) before the cancellation.
 * Case 9 only moves the end of the corpus eight hours later. `laterCancelAtS`: a later cancellation of J made by a turn the candidate does run.
 */
function mkReplacement({ laterCancelAtS = null, ownCancel = false } = {}) {
  const c = mkCase(1, { kind: "stale" });
  const B = T0 + 3_600_000;
  const J = "7e7e00010";
  const target = ownCancel ? "c0de0010" : J;
  c.events[1].span = span({ cost: 0.5, endSeq: 21, startAt: B + 301.5 * S, endAt: B + 316 * S, endMsgAt: B + 317 * S, tools: ["schedule_cancel"], calls: [{ seq: 21, name: "schedule_cancel", status: "completed", input: { id: target }, said: `Cancelled scheduled task ${target}.`, ranAt: B + 304 * S, completedAt: B + 305 * S }] });
  const o1At = B - 897 * S;
  const o1 = { ...c.events[0], messageId: "msg_o1", at: o1At, createdAt: o1At, sourceRef: J, seq: 5, text: "other check", span: span({ cost: 0.4, endSeq: 6, startAt: o1At, endAt: o1At + 10 * S, endMsgAt: o1At + 11 * S }) };
  c.tl[1].push(row(5, "user", o1At), row(6, "assistant", o1At + S, o1At + 10 * S), row(7, "idle", o1At + 11 * S));
  c.tl[1].sort((p, q) => p.createdAt - q.createdAt);
  c.events.push(o1);
  c.calls.push({ sessionId: "ses_1", seq: 3, name: "schedule_create", status: "completed", input: { cron: "*/5 * * * *", recurring: true, label: "o", prompt: "o" }, said: `Scheduled recurring (*/5 * * * *). Job id ${J}. It will run in this session.`, ranAt: B - 1000 * S, completedAt: B - 999 * S });
  c.calls.push({ sessionId: "ses_1", seq: 21, name: "schedule_cancel", status: "completed", input: { id: target }, said: `Cancelled scheduled task ${target}.`, ranAt: B + 304 * S, completedAt: B + 305 * S });
  if (laterCancelAtS != null) c.calls.push({ sessionId: "ses_1", seq: 900, name: "schedule_cancel", status: "completed", input: { id: J }, said: `Cancelled scheduled task ${J}.`, ranAt: B + (laterCancelAtS - 1) * S, completedAt: B + laterCancelAtS * S });
  return mkExtraction([c, mkCase(9, { kind: "stale" })]);
}

test("a cancellation made inside a skipped turn never happens: the other schedule it cancelled keeps firing and those firings are charged", async () => {
  const a = await analyze(mkReplacement());
  const b = a.rows.find((r) => r.sessionOrd === 1 && r.outcome === "cancelled");
  assert.ok(b, "the engine skips the stale firing");
  assert.ok(b.replacementFirings > 50, `eight hours of */5 firings of the schedule that stays alive: ${b.replacementFirings}`);
  assert.ok(Math.abs(b.replacementCharge - b.replacementFirings * 0.4) < 1e-6, "priced at that schedule's own recorded deliveries");
  assert.equal(b.replacementOpenEnded, true, "nothing in the records ends it: the effect is cut off only by the end of the corpus");
  assert.equal(b.credited, false);
  assert.ok(b.afterCost >= b.beforeCost + b.replacementCharge - 1e-9);
  const g = evaluateGate(a, { coverage: { promptOriginRows: 6, events: 6 }, partial: false });
  assert.equal(g.checks.find((c) => c.id === "no-unbounded-replacement-effects").ok, false);
  assert.equal(g.pass, false);
});

test("a later cancellation by a turn the candidate runs bounds it; an own-job cancel already made earlier is covered", async () => {
  const a = await analyze(mkReplacement({ laterCancelAtS: 1200 }));
  const b = a.rows.find((r) => r.sessionOrd === 1 && r.outcome === "cancelled");
  assert.equal(b.replacementFirings, 3, "the cron minutes at +600 s, +900 s and +1200 s");
  assert.equal(b.replacementOpenEnded, false);
  assert.equal(evaluateGate(a, { coverage: { promptOriginRows: 6, events: 6 }, partial: false }).checks.find((c) => c.id === "no-unbounded-replacement-effects").ok, true);
  const own = await analyze(mkReplacement({ ownCancel: true }));
  const bo = own.rows.find((r) => r.sessionOrd === 1 && r.outcome === "cancelled");
  assert.equal(bo.replacementFirings, 0, "the job's own cancellation had already been made by the turn before it");
});

test("a replacement schedule with no recorded price cannot be charged: the ledger fails closed", async () => {
  const x = mkReplacement();
  x.events = x.events.filter((e) => e.sourceRef !== "7e7e00010");
  x.events.forEach((e, i) => (e.n = i + 1));
  const a = await analyze(x);
  const b = a.rows.find((r) => r.sessionOrd === 1 && r.outcome === "cancelled");
  assert.equal(b.replacementUnpriced, true);
  const g = evaluateGate(a, { coverage: { promptOriginRows: 6, events: 6 }, partial: false });
  assert.equal(g.checks.find((c) => c.id === "no-unpriced-admission").ok, false);
});
