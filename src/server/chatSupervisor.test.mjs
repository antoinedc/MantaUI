// Level 1 of the chat supervision tree (unattended-work spec step 5, §4.C and §6 AC-C1…C8, AC-X1). Every outside read is injected; time is a fake
// clock whose timers run when the test advances it. The error bodies are the ones the 16→17 Dec night left in the store (secrets stripped).

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { fakeClock } from "./fixtures/fakeClock.mjs";
import { emptySupervisorState } from "./chatSupervisorStore.mjs";
import { classifyEnd, createChatSupervisor, describePending, wakeText, WAKE_DELAYS_MS, MAX_WAKES_PER_HOUR } from "./chatSupervisor.mjs";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const MANTA = "ses_manta";
const LEAD = "ses_lead";

// the night's real failures, in the shape the stream gives them (errorFromV2)
const NO_ROUTE = { name: "ApiError", data: { message: "Model unavailable: voskaai/default", type: "provider.no-route" } };
const AUTH_401 = { name: "ProviderAuthError", data: { message: "Unauthorized", statusCode: 401, type: "provider.auth" } };
const NO_AGENT = { name: "UnknownError", data: { message: "Agent not found: agent-dev" } };
const HANG_UP = { name: "ApiError", data: { message: "socket hang up" } };
const UNAVAILABLE = { name: "ApiError", data: { message: "Service Unavailable", statusCode: 503 } };
const QUOTA = { name: "ApiError", data: { message: "The usage limit has been reached", statusCode: 429, type: "provider.quota" } };
const ABORTED = { name: "MessageAbortedError", data: { message: "The operation was aborted." } };

/** A supervisor with everything faked. `state` is what the box's stores say; tests change it between steps. */
function rig({ file = null, clock: sharedClock = null, chat = { kind: "project", project: "envie" }, pending = { results: ["owner review"] }, limit = null, armed = false, mantaId = MANTA, lastEnd = null, candidates = [] } = {}) {
  const clock = sharedClock ?? fakeClock();
  const state = { chat, pending, limit, armed, mantaId, lastEnd, supervised: { [LEAD]: chat }, running: new Set(), delivering: new Set(), candidates };
  const delivered = [];
  const lines = [];
  const notified = [];
  const aborted = [];
  const sup = createChatSupervisor({
    isSupervised: async (sid) => state.supervised[sid] ?? null,
    readLastEnd: async () => {
      if (state.lastEndFails?.()) throw new Error("store down");
      return state.lastEnd;
    },
    pendingWork: async () => {
      state.onPending?.();
      return state.pending;
    },
    deliver: async (a) => {
      delivered.push({ ...a, at: clock.now() });
      return { delivered: true };
    },
    limitFor: () => state.limit,
    handoffOf: (sid) => state.handoff?.[sid] ?? null,
    isResumeArmed: () => state.armed,
    mantaConversation: async () => state.mantaId,
    notify: (n) => notified.push(n),
    abortSession: async (sid) => void aborted.push(sid),
    isRunningNow: async (sid) => state.running.has(sid),
    isDelivering: (sid) => state.delivering.has(sid),
    candidates: async () => state.candidates,
    store: file ? { load: () => structuredClone(file.data), save: async (d) => { if (file.failSave) throw new Error("disk full"); file.data = structuredClone(d); } } : null,
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    log: (l) => lines.push(l),
    warn: () => {},
  });
  /** One turn of a chat, as the lifecycle stream tells it: busy, then idle (with the error first when it failed). */
  const turn = async (sid, { error, tool = false, steps = 0 } = {}) => {
    sup.observeEvent({ type: "session.status", properties: { sessionID: sid, status: { type: "busy" } } });
    if (tool) sup.observeEvent({ type: "message.part.updated", properties: { sessionID: sid, part: { type: "tool", callID: "c1", state: { status: "running" } } } });
    for (let i = 0; i < steps; i++) sup.observeEvent({ type: "session.next.step.ended", properties: { sessionID: sid } });
    if (error) sup.observeEvent({ type: "session.error", properties: { sessionID: sid, error } });
    sup.observeEvent({ type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } });
    sup.observeEvent({ type: "session.idle", properties: { sessionID: sid } });
    await clock.advance(0);
  };
  const toLead = () => delivered.filter((d) => d.sessionId === LEAD);
  const toManta = () => delivered.filter((d) => d.sessionId === MANTA);
  const supLines = (kind) => lines.filter((l) => l.startsWith(`[supervise] ${kind} `));
  return { sup, clock, state, delivered, lines, notified, aborted, turn, toLead, toManta, supLines };
}

describe("a side chat of an open line", () => {
  const SIDE = { kind: "side", project: "envie" };
  const line = { lines: ["Gift cards"] };

  test("a failed turn with nothing else in flight is woken, told to check what already took effect when it was cut mid-step", async () => {
    const r = rig({ chat: SIDE, pending: line });
    await r.turn(LEAD, { error: NO_ROUTE, steps: 1 });
    await r.clock.advance(1 * MIN);
    assert.equal(r.toLead().length, 1);
    assert.match(r.toLead()[0].text, /the unfinished line of this side chat \(Gift cards\)/);
    assert.match(r.toLead()[0].text, /check whether anything it sends, publishes or deploys already took effect/);
  });

  test("a Stop pressed before OpenCode was killed, its interrupt never recorded, still holds", async () => {
    const r = rig({ chat: SIDE, pending: line, candidates: [LEAD] });
    const startedAt = r.clock.now();
    await r.clock.advance(5 * SEC);
    await r.sup.noteUserStop(LEAD);
    // what the store says of the killed turn: interrupted, timed at the start of its unfinished reply
    r.state.lastEnd = { outcome: "interrupted", at: startedAt, succeededAt: null };
    await r.sup.noteReconnect();
    await r.clock.advance(HOUR);
    assert.equal(r.delivered.length, 0);
  });

  test("never after the user's Stop", async () => {
    const r = rig({ chat: SIDE, pending: line });
    await r.sup.noteUserStop(LEAD);
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(HOUR);
    assert.equal(r.delivered.length, 0);
  });

  test("never while a question of the line waits for the user, a turn cut mid-step included", async () => {
    const r = rig({ chat: SIDE, pending: { asking: true } });
    await r.turn(LEAD, { error: NO_ROUTE, steps: 1 });
    await r.clock.advance(HOUR);
    assert.equal(r.delivered.length, 0);
  });

  test("three wakes, then one report", async () => {
    const r = rig({ chat: SIDE, pending: line });
    for (let i = 0; i < 5; i++) {
      await r.turn(LEAD, { error: NO_ROUTE });
      await r.clock.advance(31 * MIN);
    }
    assert.equal(r.toLead().length, 3);
    assert.equal(r.toManta().length, 1);
  });
});

describe("a wake on its way is not a wake that failed", () => {
  /** An interrupt with no known cause allows one wake: it is sent, and its turn hasn't been seen yet. */
  async function woken(opts) {
    const r = rig(opts);
    await r.turn(LEAD, { error: ABORTED, steps: 1 });
    await r.clock.advance(1 * MIN);
    assert.equal(r.toLead().length, 1);
    return r;
  }
  const reports = (r) => r.toManta().length + r.notified.length;

  test("a sweep while the wake is queued or being sent reports nothing; the woken turn then closes the incident", async () => {
    const r = await woken();
    r.state.delivering.add(LEAD);
    await r.sup.sweep();
    await r.clock.advance(5 * MIN);
    await r.sup.sweep();
    assert.equal(reports(r), 0);
    r.state.delivering.delete(LEAD);
    await r.turn(LEAD);
    await r.sup.sweep();
    assert.equal(reports(r), 0);
    assert.equal(r.toLead().length, 1);
  });

  test("a woken turn OpenCode is running, its start not seen, is not reported", async () => {
    const r = await woken();
    r.state.running.add(LEAD);
    await r.sup.sweep();
    assert.equal(reports(r), 0);
  });

  test("after a restart of the box, a woken turn still running is not reported", async () => {
    const file = { data: emptySupervisorState() };
    const first = await woken({ file });
    const r = rig({ file, clock: first.clock, candidates: [LEAD] });
    r.state.running.add(LEAD);
    r.state.lastEnd = { outcome: "interrupted", at: first.toLead()[0].at - 1 * MIN, succeededAt: null };
    await r.sup.adopt();
    await r.sup.sweep();
    assert.equal(reports(r), 0);
  });

  test("a wake that went nowhere (nothing queued, nothing running, no turn) is still reported, once", async () => {
    const r = await woken();
    await r.sup.sweep();
    await r.sup.sweep();
    assert.equal(reports(r), 1);
  });

  test("one broken turn is one end: the store's later time for it neither restarts the wait nor adds a wake", async () => {
    const r = rig({ candidates: [LEAD] });
    const cutAt = r.clock.now();
    r.state.lastEnd = { outcome: "interrupted", at: cutAt, succeededAt: null }; // the reply, ended as aborted
    await r.sup.adopt();
    await r.clock.advance(30 * SEC);
    r.state.lastEnd = { outcome: "interrupted", at: cutAt + 20 * SEC, succeededAt: null }; // then its idle record
    await r.sup.adopt();
    await r.clock.advance(31 * SEC);
    assert.equal(r.toLead().length, 1, "a minute after the turn was cut");
    assert.equal(r.sup.snapshot(LEAD).end.at, cutAt);
  });
});

describe("the end classifier (the night's real errors)", () => {
  const cls = (error, extra = {}) => classifyEnd({ outcome: "failed", error, ...extra }).class;
  test("no-route, a hang-up and a 503 are transient", () => {
    assert.equal(cls(NO_ROUTE), "transient");
    assert.equal(cls(HANG_UP), "transient");
    assert.equal(cls(UNAVAILABLE), "transient");
  });
  test("auth, 'Agent not found', context overflow and an unknown failure are for the user", () => {
    assert.equal(cls(AUTH_401), "other");
    assert.equal(cls(NO_AGENT), "other");
    assert.equal(cls({ name: "ContextOverflowError", data: { message: "too long" } }), "other");
    assert.equal(cls({ name: "UnknownError", data: { message: "something odd" } }), "other");
  });
  test("a plan limit with a known reset is its own class; without one it is for the user", () => {
    const v = classifyEnd({ outcome: "failed", error: QUOTA, limit: { limited: true, label: "Codex", resetsAt: 5 } });
    assert.deepEqual([v.class, v.resetsAt], ["limit", 5]);
    assert.equal(cls(QUOTA), "other");
  });
  test("an interrupt is transient but allowed one wake; a foreign resume turns ANY error transient (the night's 401s)", () => {
    const i = classifyEnd({ outcome: "interrupted" });
    assert.deepEqual([i.class, i.maxWakes], ["transient", 1]);
    const f = classifyEnd({ outcome: "failed", error: AUTH_401, foreign: true });
    assert.deepEqual([f.class, f.maxWakes], ["transient", 3]);
  });
});

describe("what is pending, in the wake's words", () => {
  test("nothing pending is null; each kind of work is listed with titles; a cut turn counts", () => {
    assert.equal(describePending({}), null);
    const p = describePending({ results: ["a", "b", "c", "d"], running: ["x"], schedules: 2, items: 1 }, { posts: 1, cut: true });
    assert.match(p.text, /4 results \(a, b, c, \+1 more\)/);
    assert.match(p.text, /1 tracker post/);
    assert.match(p.text, /1 task still running \(x\)/);
    assert.match(p.text, /2 scheduled check-ins/);
    assert.match(p.text, /a turn cut mid-step/);
    assert.equal(describePending({}, { cut: true }).log, "cut=1");
  });
  test("the wake starts with today's Keep going", () => {
    assert.match(wakeText({ cause: "model unreachable", pending: { text: "3 results" } }), /^Keep going\. The last turn stopped \(model unreachable\)\. Waiting for you: 3 results\.$/);
  });
});

describe("AC-C1: a no-route end with a queued result: wakes at +1, +5, +30 min, then one escalation", () => {
  async function runIncident() {
    const r = rig({ pending: { results: ["owner review"], running: ["build"] } });
    await r.turn(LEAD, { error: NO_ROUTE });
    return r;
  }
  test("nothing before a minute; the first wake lists the pending result and carries no model", async () => {
    const r = await runIncident();
    await r.clock.advance(59 * SEC);
    assert.equal(r.toLead().length, 0);
    await r.clock.advance(2 * SEC);
    const [w] = r.toLead();
    assert.match(w.text, /^Keep going\. The last turn stopped \(the model was unreachable/);
    assert.match(w.text, /1 result \(owner review\)/);
    assert.equal("model" in w, false, "a wake never names a model");
  });
  test("the next failures wake at +5 then +30 min after each failed end; then exactly one report to the user's Manta conversation and silence", async () => {
    const r = await runIncident();
    await r.clock.advance(61 * SEC);
    await r.turn(LEAD, { error: NO_ROUTE }); // the wake's turn fails the same way
    await r.clock.advance(4 * MIN);
    assert.equal(r.toLead().length, 1, "not before 5 minutes");
    await r.clock.advance(61 * SEC);
    assert.equal(r.toLead().length, 2);
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(29 * MIN);
    assert.equal(r.toLead().length, 2, "not before 30 minutes");
    await r.clock.advance(2 * MIN);
    assert.equal(r.toLead().length, 3);
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(0);
    assert.equal(r.toManta().length, 1, "one escalation");
    assert.match(r.toManta()[0].text, /ses_lead/);
    assert.match(r.toManta()[0].text, /3 wakes did not bring it back/);
    for (let h = 0; h < 48; h++) {
      await r.clock.advance(HOUR);
      await r.sup.sweep(); // the sweep looks at the dead chat every minute in production
    }
    assert.equal(r.toLead().length, 3, "no fourth wake");
    assert.equal(r.toManta().length, 1, "no second report");
  });
  test("AC-X1: one [supervise] line per action: 3 wakes and 1 escalation", async () => {
    const r = await runIncident();
    for (let i = 0; i < 3; i++) {
      await r.clock.advance(31 * MIN);
      await r.turn(LEAD, { error: NO_ROUTE });
    }
    assert.equal(r.supLines("wake").length, 3);
    assert.equal(r.supLines("escalate").length, 1);
    assert.equal(r.lines.length, 4);
    assert.match(r.supLines("wake")[0], /^\[supervise\] wake session=ses_lead class=transient attempt=1\/3 pending=results=1,running=1$/);
    assert.match(r.supLines("escalate")[0], /^\[supervise\] escalate session=ses_lead to=ses_manta reason=retries-exhausted$/);
  });
  test("a wake whose turn completes ends the incident: the next failure starts a fresh one", async () => {
    const r = await runIncident();
    await r.clock.advance(61 * SEC);
    await r.turn(LEAD); // succeeded
    assert.equal(r.sup.snapshot(LEAD).incident, null);
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(61 * SEC);
    assert.equal(r.toLead().length, 2);
    assert.match(r.supLines("wake")[1], /attempt=1\/3/);
  });
});

describe("AC-C2: a user Stop is never woken and never escalated", () => {
  test("a turn that ends aborted after a recorded Stop is the user's: nothing is sent in a day", async () => {
    const r = rig();
    r.sup.observeEvent({ type: "session.status", properties: { sessionID: LEAD, status: { type: "busy" } } });
    r.sup.noteUserStop(LEAD);
    await r.turn(LEAD, { error: ABORTED });
    await r.clock.advance(24 * HOUR);
    assert.deepEqual([r.delivered.length, r.lines, r.notified.length], [0, [`[supervise] stop session=${LEAD} from=button`], 0]);
  });
  test("any end within 60 s of a Stop is the user's, even a failure; one 61 s later is not (control)", async () => {
    const mine = rig();
    mine.sup.noteUserStop(LEAD);
    await mine.clock.advance(30 * SEC);
    await mine.turn(LEAD, { error: NO_ROUTE });
    await mine.clock.advance(24 * HOUR);
    assert.equal(mine.delivered.length, 0);
    const control = rig();
    control.sup.noteUserStop(LEAD);
    await control.clock.advance(61 * SEC);
    await control.turn(LEAD, { error: NO_ROUTE });
    await control.clock.advance(61 * SEC);
    assert.equal(control.toLead().length, 1, "outside the window it is an ordinary failure");
  });
  test("a result arriving for a stopped chat wakes nothing; once the user writes again, a later failure is judged as any other", async () => {
    const r = rig();
    r.sup.noteUserStop(LEAD);
    await r.turn(LEAD, { error: ABORTED });
    await r.sup.noteArrival(LEAD, "result");
    await r.sup.sweep();
    await r.clock.advance(2 * HOUR);
    assert.equal(r.delivered.length, 0);
    r.sup.noteUserPrompt(LEAD);
    await r.clock.advance(5 * MIN);
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(61 * SEC);
    assert.equal(r.toLead().length, 1);
  });
  test("a Stop pressed while a wake incident waits cancels the wake", async () => {
    const r = rig();
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(20 * SEC);
    r.sup.noteUserStop(LEAD);
    await r.clock.advance(HOUR);
    assert.equal(r.delivered.length, 0);
  });
});

describe("AC-C3: interrupted by an eviction with 3 undelivered results: woken once, the results listed", () => {
  test("one wake naming all three results; if that turn is interrupted again the user is told, not woken again", async () => {
    const r = rig({ pending: { results: ["owner review", "independent review", "#182–#184 build"] } });
    await r.turn(LEAD, { error: ABORTED, tool: true });
    await r.clock.advance(61 * SEC);
    assert.equal(r.toLead().length, 1);
    assert.match(r.toLead()[0].text, /3 results \(owner review, independent review, #182–#184 build\)/);
    assert.match(r.toLead()[0].text, /interrupted/);
    await r.turn(LEAD, { error: ABORTED });
    await r.clock.advance(HOUR);
    assert.equal(r.toLead().length, 1, "an interrupt nobody can explain is woken once");
    assert.equal(r.toManta().length, 1);
  });
});

describe("AC-C4: the chat's own plan at its limit is woken at the reset time, not before", () => {
  test("a wake at the reset; none before; the cause says the limit was reset", async () => {
    const r = rig();
    r.state.limit = { limited: true, label: "Codex", resetsAt: r.clock.now() + 3 * HOUR };
    await r.turn(LEAD, { error: QUOTA });
    await r.clock.advance(3 * HOUR - 2 * MIN);
    assert.equal(r.delivered.length, 0);
    r.state.limit = null; // the reset passed
    await r.clock.advance(3 * MIN);
    assert.equal(r.toLead().length, 1);
    assert.match(r.toLead()[0].text, /Codex plan is at its limit.*limit has been reset/);
    assert.match(r.supLines("wake")[0], /class=limit attempt=1\/3/);
  });
  test("the limit is read when the chat is judged, after the usage-stop engine has noted the refusal (it does so a few awaits after the same event)", async () => {
    const r = rig();
    r.state.onPending = () => {
      r.state.limit = { limited: true, label: "Codex", resetsAt: r.clock.now() + 2 * HOUR };
    };
    await r.turn(LEAD, { error: QUOTA });
    await r.clock.advance(HOUR);
    assert.equal(r.delivered.length, 0, "not reported, not woken early");
    r.state.onPending = null;
    r.state.limit = null;
    await r.clock.advance(HOUR + 2 * MIN);
    assert.equal(r.toLead().length, 1);
    assert.equal(r.toManta().length, 0);
  });
  test("a wall that moved is waited for again, with no wake spent", async () => {
    const r = rig();
    r.state.limit = { limited: true, label: "Codex", resetsAt: r.clock.now() + HOUR };
    await r.turn(LEAD, { error: QUOTA });
    r.state.limit = { limited: true, label: "Codex", resetsAt: r.clock.now() + 5 * HOUR };
    await r.clock.advance(HOUR + MIN);
    assert.equal(r.delivered.length, 0);
    r.state.limit = null;
    await r.clock.advance(4 * HOUR);
    assert.equal(r.toLead().length, 1);
  });
  test("a plan limit with no known reset time is reported once, never woken; a chat the usage-resume engine owns is left to it", async () => {
    const none = rig();
    await none.turn(LEAD, { error: QUOTA });
    await none.clock.advance(HOUR);
    assert.deepEqual([none.toLead().length, none.toManta().length], [0, 1]);
    const armed = rig({ armed: true });
    armed.state.limit = { limited: true, label: "Codex", resetsAt: armed.clock.now() + HOUR };
    await armed.turn(LEAD, { error: QUOTA });
    await armed.clock.advance(3 * HOUR);
    assert.equal(armed.delivered.length, 0);
  });
});

describe("AC-C5: an abnormal end with no work in flight is left alone", () => {
  test("no wake, no escalation, no incident, whatever the error", async () => {
    const r = rig({ pending: {} });
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.turn(LEAD, { error: AUTH_401 });
    await r.clock.advance(48 * HOUR);
    assert.deepEqual([r.delivered.length, r.lines.length, r.notified.length], [0, 0, 0]);
    assert.equal(r.sup.snapshot(LEAD).incident, null);
  });
  test("a turn cut mid-step is work in flight (control); a turn that failed on its first call is not", async () => {
    const cut = rig({ pending: {} });
    await cut.turn(LEAD, { error: NO_ROUTE, steps: 2 });
    await cut.clock.advance(61 * SEC);
    assert.match(cut.toLead()[0].text, /a turn cut mid-step/);
    const first = rig({ pending: {} });
    await first.turn(LEAD, { error: NO_ROUTE });
    await first.clock.advance(HOUR);
    assert.equal(first.delivered.length, 0);
  });
  test("a chat that is not led by Manta is never looked at", async () => {
    const r = rig();
    r.state.supervised = {};
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(HOUR);
    assert.equal(r.delivered.length, 0);
  });
});

describe("AC-C6: a turn silent for 30 minutes with no tool running is aborted, then woken as transient", () => {
  const stuckRig = async () => {
    const r = rig({ pending: { running: ["build"] } });
    r.sup.observeEvent({ type: "session.status", properties: { sessionID: LEAD, status: { type: "busy" } } });
    r.state.running.add(LEAD);
    return r;
  };
  test("at 30 min of silence the supervisor aborts it (one abort-stuck line, not a user Stop) and the interrupt is woken at +1 min, up to 3 times", async () => {
    const r = await stuckRig();
    await r.clock.advance(29 * MIN);
    await r.sup.sweep();
    assert.equal(r.aborted.length, 0);
    await r.clock.advance(2 * MIN);
    await r.sup.sweep();
    assert.deepEqual(r.aborted, [LEAD]);
    assert.match(r.supLines("abort-stuck")[0], /^\[supervise\] abort-stuck session=ses_lead idle=31$/);
    r.state.running.delete(LEAD);
    await r.turn(LEAD, { error: ABORTED }); // the abort's end
    await r.clock.advance(61 * SEC);
    assert.equal(r.toLead().length, 1, "woken: a supervisor abort is not a user Stop");
    assert.match(r.toLead()[0].text, /stuck with no activity/);
    assert.match(r.supLines("wake")[0], /attempt=1\/3/);
  });
  test("a running tool is never cut, however long; events keep the turn alive; a turn the box never saw start is left alone", async () => {
    const r = rig();
    r.sup.observeEvent({ type: "session.status", properties: { sessionID: LEAD, status: { type: "busy" } } });
    r.sup.observeEvent({ type: "message.part.updated", properties: { sessionID: LEAD, part: { type: "tool", callID: "t", state: { status: "running" } } } });
    r.state.running.add(LEAD);
    await r.clock.advance(5 * HOUR);
    await r.sup.sweep();
    assert.equal(r.aborted.length, 0, "a long tool run");
    const chatty = rig();
    chatty.sup.observeEvent({ type: "session.status", properties: { sessionID: LEAD, status: { type: "busy" } } });
    chatty.state.running.add(LEAD);
    for (let i = 0; i < 8; i++) {
      await chatty.clock.advance(20 * MIN);
      chatty.sup.observeEvent({ type: "session.next.step.ended", properties: { sessionID: LEAD } });
      await chatty.sup.sweep();
    }
    assert.equal(chatty.aborted.length, 0, "activity every 20 minutes");
    const unseen = rig();
    unseen.sup.observeEvent({ type: "session.status", properties: { sessionID: LEAD, status: { type: "retry" } } });
    unseen.state.running.add(LEAD);
    await unseen.clock.advance(2 * HOUR);
    await unseen.sup.sweep();
    assert.equal(unseen.aborted.length, 0, "tool state unknown: never cut");
  });
  test("opencode saying the session is not running stops the abort", async () => {
    const r = await stuckRig();
    r.state.running.delete(LEAD);
    await r.clock.advance(HOUR);
    await r.sup.sweep();
    assert.equal(r.aborted.length, 0);
  });
});

describe("AC-C7: budgets hold against a chat that fails every turn", () => {
  test("3 wakes per incident, one escalation, never two prompts to a chat within a minute — over two days", async () => {
    const r = rig();
    await r.turn(LEAD, { error: NO_ROUTE });
    let handled = 0;
    for (let i = 0; i < 2 * 24 * 60; i++) {
      await r.clock.advance(MIN);
      if (r.toLead().length > handled) {
        handled = r.toLead().length;
        await r.turn(LEAD, { error: NO_ROUTE }); // each wake's turn fails the same way
      }
    }
    assert.equal(r.toLead().length, 3);
    assert.equal(r.toManta().length, 1);
    const times = r.toLead().map((d) => d.at);
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= MIN, "two prompts within a minute");
  });
  test("6 wakes an hour per chat: a chat that fails and recovers over and over is reported once, then left", async () => {
    const r = rig();
    for (let i = 0; i < MAX_WAKES_PER_HOUR + 3; i++) {
      await r.turn(LEAD, { error: NO_ROUTE });
      await r.clock.advance(2 * MIN);
      await r.turn(LEAD); // the wake works: a new incident next time
    }
    assert.equal(r.toLead().length, MAX_WAKES_PER_HOUR);
    assert.equal(r.toManta().length, 1);
    assert.match(r.supLines("escalate")[0], /reason=budget$/);
  });
  test("one wake a second box-wide: six chats failing together are woken at least a second apart", async () => {
    const r = rig();
    const ids = ["a", "b", "c", "d", "e", "f"].map((x) => `ses_${x}`);
    for (const id of ids) r.state.supervised[id] = { kind: "project", project: "p" };
    for (const id of ids) await r.turn(id, { error: HANG_UP });
    await r.clock.advance(61 * SEC);
    await r.clock.advance(10 * SEC);
    const at = r.delivered.map((d) => d.at);
    assert.equal(at.length, 6);
    // the fake clock jumps to each due timer, so staggered wakes sit one box slot apart
    for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 1000, `wakes ${i - 1} and ${i} are ${at[i] - at[i - 1]} ms apart`);
  });
  test("never two wakes to one chat within a minute, even when a plan limit's reset is seconds away the second time", async () => {
    const r = rig();
    r.state.limit = { limited: true, label: "Codex", resetsAt: r.clock.now() + HOUR };
    await r.turn(LEAD, { error: QUOTA });
    r.state.limit = null;
    await r.clock.advance(HOUR + SEC);
    assert.equal(r.toLead().length, 1);
    r.state.limit = { limited: true, label: "Codex", resetsAt: r.clock.now() + 5 * SEC }; // the wake's turn is refused again, the wall is 5 s from falling
    await r.turn(LEAD, { error: QUOTA });
    await r.clock.advance(30 * SEC);
    assert.equal(r.toLead().length, 1, "30 s after the last wake: too soon");
    await r.clock.advance(40 * SEC);
    assert.equal(r.toLead().length, 2);
    assert.ok(r.toLead()[1].at - r.toLead()[0].at >= MIN);
  });
  test("an outage: three chats stopped for the same reason are ONE notify, not three reports", async () => {
    const r = rig({ chat: { kind: "project", project: "p" } });
    const ids = ["x", "y", "z"].map((x) => `ses_${x}`);
    for (const id of ids) r.state.supervised[id] = { kind: "project", project: "p" };
    for (const id of ids) await r.turn(id, { error: AUTH_401 });
    await r.clock.advance(HOUR);
    assert.equal(r.notified.length, 1);
    assert.match(r.notified[0].message, /3 chats stopped for the same reason/);
    assert.equal(r.toManta().length, 2, "the first two were reported before the outage showed");
    assert.equal(r.supLines("escalate").length, 3, "each chat's report is still one line");
  });
});

describe("AC-C8 and the wake events: posts, results and foreign resumes", () => {
  test("a post reaching a chat whose last turn ended normally is left to the delivery: the supervisor sends nothing", async () => {
    const r = rig();
    await r.turn(LEAD); // ended normally
    await r.sup.noteArrival(LEAD, "post");
    await r.clock.advance(HOUR);
    assert.equal(r.delivered.length, 0);
  });
  test("…also for a chat that had failed earlier and has since completed a turn, with work still in flight", async () => {
    const r = rig({ pending: { results: ["owner review"] } });
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.turn(LEAD); // back by itself before the wake was due
    await r.sup.noteArrival(LEAD, "post");
    await r.sup.sweep();
    await r.clock.advance(HOUR);
    assert.equal(r.delivered.length, 0);
    assert.equal(r.lines.length, 0);
  });
  test("a post reaching a chat that ended abnormally is listed in the wake as a tracker post", async () => {
    const r = rig({ pending: {} });
    await r.turn(LEAD, { error: HANG_UP, steps: 0 });
    await r.sup.noteArrival(LEAD, "post"); // the limit post
    await r.clock.advance(61 * SEC);
    assert.equal(r.toLead().length, 1);
    assert.match(r.toLead()[0].text, /1 tracker post/);
  });
  test("a post or an answer that reached a chat while it was fine, whose turn then fails on its first call, is still pending; a normal turn clears them", async () => {
    const r = rig({ pending: {} });
    await r.sup.noteArrival(LEAD, "post");
    await r.sup.noteArrival(LEAD, "answer");
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(61 * SEC);
    assert.match(r.toLead()[0].text, /1 answer, 1 tracker post/);
    await r.turn(LEAD); // processed
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(HOUR);
    assert.equal(r.toLead().length, 1, "nothing is pending any more");
  });
  test("a result arriving after the end opens the incident that the end alone did not", async () => {
    const r = rig({ pending: {} });
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(5 * MIN);
    assert.equal(r.delivered.length, 0);
    r.state.pending = { results: ["late review"] };
    await r.sup.noteArrival(LEAD, "result");
    await r.clock.advance(MIN + SEC);
    assert.equal(r.toLead().length, 1, "the wake is due at once: the end is older than a minute");
    assert.match(r.toLead()[0].text, /late review/);
  });
  test("a foreign resume that failed the chat with a 401 is a transient incident: woken, not reported (the night's Ronda lead)", async () => {
    const r = rig();
    r.state.lastEnd = { outcome: "failed", error: AUTH_401, at: r.clock.now() - 5 * SEC, succeededAt: r.clock.now() - HOUR };
    await r.sup.noteForeignResume(LEAD);
    await r.clock.advance(61 * SEC);
    assert.equal(r.toLead().length, 1);
    assert.match(r.toLead()[0].text, /another process took it over/);
    assert.equal(r.toManta().length, 0);
  });
  test("the same 401 with no foreign resume is for the user (control)", async () => {
    const r = rig({ candidates: [LEAD] });
    r.state.lastEnd = { outcome: "failed", error: AUTH_401, at: r.clock.now() - 5 * SEC, succeededAt: null };
    await r.sup.adopt();
    await r.clock.advance(HOUR);
    assert.deepEqual([r.toLead().length, r.toManta().length], [0, 1]);
  });
  test("a foreign resume whose failure is only written later is found by the sweep", async () => {
    const r = rig();
    r.state.lastEnd = { outcome: "succeeded", at: r.clock.now() - HOUR, succeededAt: r.clock.now() - HOUR };
    await r.sup.noteForeignResume(LEAD);
    await r.clock.advance(MIN);
    r.state.lastEnd = { outcome: "failed", error: NO_ROUTE, at: r.clock.now() - 2 * SEC, succeededAt: r.clock.now() - HOUR };
    await r.sup.sweep();
    await r.clock.advance(61 * SEC);
    assert.equal(r.toLead().length, 1);
  });
});

describe("a turn that completed while the box was not listening is not woken over", () => {
  test("the store says a normal turn ended after the failure: the incident closes, nothing is sent", async () => {
    const r = rig();
    await r.turn(LEAD, { error: NO_ROUTE });
    r.state.lastEnd = { outcome: "succeeded", at: r.clock.now() + 10 * SEC, succeededAt: r.clock.now() + 10 * SEC };
    await r.clock.advance(61 * SEC);
    assert.equal(r.delivered.length, 0);
    assert.equal(r.sup.snapshot(LEAD).incident, null);
  });
  test("a store that can't be read holds the wake (never a wake on a read that failed); the next sweep sends it once the store answers", async () => {
    const r = rig();
    let down = true;
    r.state.lastEndFails = () => down;
    await r.turn(LEAD, { error: NO_ROUTE });
    await r.clock.advance(61 * SEC);
    assert.equal(r.delivered.length, 0);
    down = false;
    await r.sup.sweep();
    await r.clock.advance(SEC);
    assert.equal(r.toLead().length, 1);
  });
});

describe("boot and reconnect: chats the box has work for are looked at once, from the store", () => {
  test("a chat whose last end (read from the store) was a failure 3 minutes ago is woken at +1 min after that end", async () => {
    const r = rig({ candidates: [LEAD] });
    r.state.lastEnd = { outcome: "failed", error: NO_ROUTE, at: r.clock.now() - 3 * MIN, succeededAt: null };
    await r.sup.adopt();
    await r.clock.advance(MIN);
    assert.equal(r.toLead().length, 1);
  });
  test("an end older than 12 hours is history; a normal end is nothing; a failed end with no work is nothing", async () => {
    const old = rig({ candidates: [LEAD] });
    old.state.lastEnd = { outcome: "failed", error: NO_ROUTE, at: old.clock.now() - 13 * HOUR, succeededAt: null };
    await old.sup.adopt();
    await old.clock.advance(HOUR);
    assert.equal(old.delivered.length, 0);
    const fine = rig({ candidates: [LEAD] });
    fine.state.lastEnd = { outcome: "succeeded", at: fine.clock.now() - MIN, succeededAt: fine.clock.now() - MIN };
    await fine.sup.adopt();
    await fine.clock.advance(HOUR);
    assert.equal(fine.delivered.length, 0);
    const idle = rig({ candidates: [LEAD], pending: {} });
    idle.state.lastEnd = { outcome: "failed", error: NO_ROUTE, at: idle.clock.now() - MIN, succeededAt: null };
    await idle.sup.adopt();
    await idle.clock.advance(HOUR);
    assert.equal(idle.delivered.length, 0);
  });
  test("a user's Stop read from the store after a restart can't be told from a crash: the interrupt is woken once, then reported", async () => {
    const r = rig({ candidates: [LEAD] });
    r.state.lastEnd = { outcome: "interrupted", at: r.clock.now() - 2 * MIN, succeededAt: null };
    await r.sup.adopt();
    await r.clock.advance(MIN);
    assert.equal(r.toLead().length, 1);
  });
});

describe("the user's own Manta conversation is reported through notify, never to itself", () => {
  test("a Manta conversation that stopped for a reason a retry can't fix is a notification", async () => {
    const r = rig({ chat: { kind: "manta" } });
    await r.turn(LEAD, { error: AUTH_401 });
    await r.clock.advance(HOUR);
    assert.equal(r.delivered.length, 0);
    assert.equal(r.notified.length, 1);
    assert.match(r.supLines("escalate")[0], /to=notify reason=unrecoverable$/);
  });
  test("with no Manta conversation to write to, a project chat's report also goes to notify", async () => {
    const r = rig({ mantaId: null });
    await r.turn(LEAD, { error: AUTH_401 });
    assert.equal(r.notified.length, 1);
  });
});

test("the wake delays are 1, 5 and 30 minutes", () => {
  assert.deepEqual([...WAKE_DELAYS_MS], [MIN, 5 * MIN, 30 * MIN]);
});

/** A fake of the durable file: what `save` wrote is what the next instance's `load` reads. */
const newFile = () => ({ data: emptySupervisorState(), failSave: false });

describe("review 1: a user's Stop survives a restart of manta-server", () => {
  test("Stop, then a fresh supervisor instance adopts the stored interrupted end: 0 wakes, 0 reports, in a day", async () => {
    const file = newFile();
    const first = rig({ file });
    first.sup.noteUserStop(LEAD);
    await first.sup.noteUserStop(LEAD); // resolves once the file is written
    assert.ok(file.data.stops[LEAD], "the Stop is in the file");
    // manta-server restarts: a new instance, the same clock and file; opencode's store holds the interrupted end the Stop left
    const second = rig({ file, clock: first.clock, candidates: [LEAD] });
    second.state.lastEnd = { outcome: "interrupted", at: first.clock.now() + 2 * SEC, succeededAt: null };
    await second.sup.adopt();
    await second.clock.advance(24 * HOUR);
    assert.deepEqual([second.delivered.length, second.lines.length, second.notified.length], [0, 0, 0]);
  });
  test("a Stop pressed on a chat that was already down (its end is older than the Stop) is the user's after a restart too", async () => {
    const file = newFile();
    const first = rig({ file });
    const endAt = first.clock.now() - 10 * MIN;
    await first.clock.advance(MIN);
    await first.sup.noteUserStop(LEAD);
    const second = rig({ file, clock: first.clock, candidates: [LEAD] });
    second.state.lastEnd = { outcome: "failed", error: NO_ROUTE, at: endAt, succeededAt: null };
    await second.sup.adopt();
    await second.clock.advance(HOUR);
    assert.equal(second.delivered.length, 0);
  });
  test("the Stop outlives the 10-minute memory limit and 600 other chats: it is still the user's an hour later", async () => {
    const file = newFile();
    const r = rig({ file, candidates: [LEAD] });
    await r.sup.noteUserStop(LEAD);
    for (let i = 0; i < 600; i++) {
      const sid = `ses_other_${i}`;
      r.state.supervised[sid] = { kind: "project", project: "p" };
      await r.turn(sid, { error: AUTH_401 });
    }
    await r.clock.advance(HOUR);
    await r.sup.sweep();
    r.state.lastEnd = { outcome: "interrupted", at: r.clock.now() - HOUR + 30 * SEC, succeededAt: null };
    await r.sup.adopt();
    await r.clock.advance(HOUR);
    assert.equal(r.toLead().length, 0);
  });
  test("control: with no Stop on record the same stored interrupt is woken", async () => {
    const r = rig({ file: newFile(), candidates: [LEAD] });
    r.state.lastEnd = { outcome: "interrupted", at: r.clock.now() - 5 * SEC, succeededAt: null };
    await r.sup.adopt();
    await r.clock.advance(MIN);
    assert.equal(r.toLead().length, 1);
  });
  test("the user writing again clears the Stop, in the file too: a later interrupt is judged as any other", async () => {
    const file = newFile();
    const first = rig({ file });
    await first.sup.noteUserStop(LEAD);
    first.sup.noteUserPrompt(LEAD);
    await first.clock.advance(0);
    await new Promise((r) => setImmediate(r));
    assert.equal(file.data.stops[LEAD], undefined);
    const second = rig({ file, clock: first.clock, candidates: [LEAD] });
    second.state.lastEnd = { outcome: "interrupted", at: first.clock.now() + SEC, succeededAt: null };
    await second.sup.adopt();
    await second.clock.advance(MIN + 2 * SEC);
    assert.equal(second.toLead().length, 1);
  });
  test("a file that can't be written is said (a warning), never swallowed silently, and the Stop still holds in this process", async () => {
    const file = newFile();
    file.failSave = true;
    const warns = [];
    const clock = fakeClock();
    const sup = createChatSupervisor({ isSupervised: async () => ({ kind: "project" }), pendingWork: async () => ({ results: ["x"] }), deliver: async () => {}, store: { load: () => file.data, save: async () => { throw new Error("disk full"); } }, now: clock.now, setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn, log: () => {}, warn: (...a) => warns.push(a.join(" ")) });
    await sup.noteUserStop(LEAD);
    assert.match(warns.join("\n"), /couldn't save the supervisor's file.*disk full/);
  });
});

describe("review 2: budgets and the escalation survive a restart", () => {
  async function escalatedFile() {
    const file = newFile();
    const first = rig({ file });
    await first.turn(LEAD, { error: AUTH_401 }); // for the user: escalated at once
    await first.clock.advance(0); // the write of the file settles
    assert.equal(first.toManta().length, 1);
    assert.equal(file.data.chats[LEAD].incident.escalated, true);
    return { file, first };
  }
  test("escalate, restart: the same end is not reported again and not woken (store read after the restart)", async () => {
    const { file, first } = await escalatedFile();
    const second = rig({ file, clock: first.clock, candidates: [LEAD] });
    second.state.lastEnd = { outcome: "failed", error: AUTH_401, at: first.clock.now() + 500, succeededAt: null };
    await second.sup.adopt();
    await second.sup.sweep();
    await second.clock.advance(48 * HOUR);
    assert.deepEqual([second.delivered.length, second.notified.length, second.lines.length], [0, 0, 0]);
  });
  test("after a normal turn the escalated record is over: the next failure is a new incident and is judged again", async () => {
    const { file, first } = await escalatedFile();
    const second = rig({ file, clock: first.clock });
    await second.turn(LEAD); // back to normal
    await new Promise((r) => setImmediate(r));
    assert.equal(file.data.chats[LEAD].incident, undefined);
    await second.turn(LEAD, { error: NO_ROUTE });
    await second.clock.advance(61 * SEC);
    assert.equal(second.toLead().length, 1);
  });
  test("a restart in the middle of an incident keeps the wakes it had used: 2 more, not 3 more", async () => {
    const file = newFile();
    const first = rig({ file });
    await first.turn(LEAD, { error: NO_ROUTE });
    await first.clock.advance(61 * SEC); // wake 1
    await first.turn(LEAD, { error: NO_ROUTE });
    await first.clock.advance(5 * MIN + SEC); // wake 2
    assert.equal(first.toLead().length, 2);
    const second = rig({ file, clock: first.clock, candidates: [LEAD] });
    second.state.lastEnd = { outcome: "failed", error: NO_ROUTE, at: first.clock.now() - 2 * SEC, succeededAt: null };
    await second.sup.adopt();
    await second.clock.advance(31 * MIN); // wake 3
    await second.turn(LEAD, { error: NO_ROUTE });
    await second.clock.advance(HOUR);
    assert.equal(second.toLead().length, 1, "one wake left, not three");
    assert.equal(second.toManta().length, 1, "then the one report");
  });
  test("the hourly budget is carried over: 6 wakes in the file leave none for the next incident an hour-less minutes later", async () => {
    const file = newFile();
    const first = rig({ file });
    for (let i = 0; i < MAX_WAKES_PER_HOUR; i++) {
      await first.turn(LEAD, { error: NO_ROUTE });
      await first.clock.advance(2 * MIN);
      await first.turn(LEAD);
    }
    assert.equal(first.toLead().length, MAX_WAKES_PER_HOUR);
    const second = rig({ file, clock: first.clock });
    await second.turn(LEAD, { error: NO_ROUTE });
    await second.clock.advance(HOUR / 2);
    assert.equal(second.toLead().length, 0, "the budget was not reset by the restart");
  });
});

describe("review 3: memory", () => {
  test("a chat whose abnormal end is older than 12 hours is dropped from memory; a plan-limit wait whose reset is still ahead is kept", async () => {
    const r = rig();
    const other = "ses_other";
    r.state.supervised[other] = { kind: "project", project: "p" };
    await r.turn(LEAD, { error: AUTH_401 });
    r.state.limit = { limited: true, label: "Codex", resetsAt: r.clock.now() + 4 * 24 * HOUR };
    await r.turn(other, { error: QUOTA });
    assert.ok(r.sup.snapshot(LEAD) && r.sup.snapshot(other));
    await r.clock.advance(13 * HOUR);
    await r.sup.sweep();
    assert.equal(r.sup.snapshot(LEAD), null, "history");
    assert.ok(r.sup.snapshot(other), "its wake at the reset is still armed");
  });
});

describe("a chat with a handoff (retired, or in flight)", () => {
  /** The relay interrupts the chat on purpose: an interrupted turn with results still "waiting". */
  const interrupted = (r) => r.turn(LEAD, { error: ABORTED, steps: 1 });
  const nothingSent = (r) => {
    assert.equal(r.delivered.length, 0);
    assert.equal(r.notified.length, 0);
  };

  test("a retired chat interrupted by the relay is neither woken nor escalated", async () => {
    const r = rig();
    r.state.handoff = { [LEAD]: "replaced" };
    await interrupted(r);
    await r.clock.advance(2 * HOUR);
    await r.sup.sweep();
    await r.clock.advance(HOUR);
    nothingSent(r);
  });

  test("a chat whose handoff is in flight is left alone; the commit retires it for good", async () => {
    const r = rig();
    r.state.handoff = { [LEAD]: "in-flight" };
    await interrupted(r);
    await r.clock.advance(10 * MIN);
    await r.sup.sweep();
    await r.clock.advance(10 * MIN);
    nothingSent(r);
    r.state.handoff = { [LEAD]: "replaced" };
    await r.sup.sweep();
    await r.clock.advance(HOUR);
    nothingSent(r);
  });

  test("a handoff that fails puts supervision back", async () => {
    const r = rig();
    r.state.handoff = { [LEAD]: "in-flight" };
    await interrupted(r);
    await r.clock.advance(10 * MIN);
    nothingSent(r);
    r.state.handoff = {};
    await r.sup.sweep();
    await r.clock.advance(MIN);
    assert.equal(r.toLead().length, 1);
  });

  for (const h of ["in-flight", "replaced"]) {
    test(`a handoff that starts after the wake was armed (${h}): re-checked before the wake`, async () => {
      const r = rig();
      await r.turn(LEAD, { error: UNAVAILABLE });
      r.state.handoff = { [LEAD]: h };
      await r.clock.advance(2 * HOUR);
      nothingSent(r);
    });

    test(`a handoff that commits while the box reads what is waiting (${h}): re-checked before the escalation`, async () => {
      const r = rig();
      r.state.onPending = () => (r.state.handoff = { [LEAD]: h });
      await r.turn(LEAD, { error: AUTH_401 });
      await r.clock.advance(MIN);
      nothingSent(r);
    });
  }

  test("a stuck chat whose handoff is in flight is not aborted", async () => {
    const r = rig();
    r.state.handoff = { [LEAD]: "in-flight" };
    r.state.running.add(LEAD);
    r.sup.observeEvent({ type: "session.status", properties: { sessionID: LEAD, status: { type: "busy" } } });
    await r.clock.advance(HOUR);
    await r.sup.sweep();
    assert.deepEqual(r.aborted, []);
  });

  test("another chat that really stopped is still woken", async () => {
    const r = rig();
    r.state.handoff = { ses_other: "replaced" };
    await r.turn(LEAD, { error: UNAVAILABLE });
    await r.clock.advance(MIN);
    assert.equal(r.toLead().length, 1);
  });
});
