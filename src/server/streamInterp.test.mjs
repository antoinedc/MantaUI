import { describeTruncation } from "../shared/streamInterpretation.mjs";
// Unit tests for the V2 stream interpreter (OpenCode V2 cutover, slice C1).
// Each test feeds hand-built raw V2 events (`{id, type, data}`); the recorded
// end-to-end streams live in streamInterp.golden.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStreamInterpreter, SHELL_POLL_MS, IN_FLIGHT_MAX_CHARS, IN_FLIGHT_MAX_SESSIONS } from "./streamInterp.mjs";
import { permissionFromV2, questionFromForm } from "../shared/opencodeV2.mjs";

const SID = "ses_main";
const MID = "msg_a1";
let n = 0;
const ev = (type, data = {}, id) => ({ id: id ?? `evt_${++n}`, type, data: { sessionID: SID, ...data } });

function make(opts = {}) {
  const events = [];
  const interp = createStreamInterpreter({ publish: (e) => events.push(e), now: () => 500_000, ...opts });
  return { interp, events };
}
const subs = (events, sub) => events.filter((e) => e.sub === sub);

function makeTimed(opts = {}) {
  let clock = 1_000_000;
  const events = [];
  const timers = [];
  const interp = createStreamInterpreter({
    publish: (e) => events.push(e),
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { at: clock + ms, fn, dead: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => { t.dead = true; },
    ...opts,
  });
  const advance = async (ms) => {
    const until = clock + ms;
    for (;;) {
      const due = timers.filter((t) => !t.dead && t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.dead = true;
      clock = due.at;
      due.fn();
      await new Promise((r) => setImmediate(r));
    }
    clock = until;
  };
  return { interp, events, advance, pending: () => timers.filter((t) => !t.dead).length };
}

// ---- turn lifecycle ----

test("execution.started -> running frame with a non-null since; the idle edge clears it", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.execution.started"));
  const [run] = subs(events, "running");
  assert.deepEqual(run.payload, { running: true, type: "busy", since: 500_000 });
  interp.interpret(ev("session.execution.succeeded"));
  assert.deepEqual(subs(events, "running").at(-1).payload, { running: false, type: "idle", since: null });
  assert.deepEqual(subs(events, "turnComplete").at(-1).payload, { complete: true, running: false, since: null });
});

test("a second started while already running keeps the SAME since (clock not restarted)", () => {
  let t = 1000;
  const events = [];
  const interp = createStreamInterpreter({ publish: (e) => events.push(e), now: () => t });
  interp.interpret(ev("session.execution.started"));
  t = 9000;
  interp.interpret(ev("session.execution.started"));
  assert.deepEqual(subs(events, "running").map((e) => e.payload.since), [1000, 1000]);
});

test("execution.failed -> sessionError (V1 error names) + running false + turnComplete", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.execution.started"));
  interp.interpret(ev("session.execution.failed", { error: { type: "provider.no-route", message: "Model unavailable: anthropic/x" } }));
  const [err] = subs(events, "sessionError");
  assert.deepEqual(err.payload, {
    name: "ApiError",
    message: "Model unavailable: anthropic/x",
    display: { text: "API error: Model unavailable: anthropic/x", reconnect: null },
  });
  assert.equal(subs(events, "running").at(-1).payload.running, false);
  assert.equal(subs(events, "turnComplete").at(-1).payload.complete, true);
});

test("execution.failed maps the typed error classes to the V1 names the banners switch on", () => {
  for (const [type, name] of [["provider.auth", "ProviderAuthError"], ["context.length", "ContextOverflowError"], ["output.length", "MessageOutputLengthError"]]) {
    const { interp, events } = make();
    interp.interpret(ev("session.execution.failed", { error: { type, message: "m" } }));
    assert.equal(subs(events, "sessionError")[0].payload.name, name);
  }
});

test("sessionError carries rawMessage only when humanizing changed the text", () => {
  const { interp, events } = make();
  const body = JSON.stringify({ type: "error", error: { type: "authentication_error", message: "OAuth token has expired" } });
  interp.interpret(ev("session.execution.failed", { error: { type: "provider.auth", message: `Unauthorized: ${body}` } }));
  interp.interpret(ev("session.execution.failed", { error: { type: "provider.internal", message: "plain failure" } }));
  const [wrapped, plain] = subs(events, "sessionError").map((e) => e.payload);
  assert.equal(wrapped.message, "OAuth token has expired");
  assert.equal(wrapped.rawMessage, `Unauthorized: ${body}`);
  assert.equal(plain.message, "plain failure");
  assert.equal("rawMessage" in plain, false);
});

test("execution.interrupted -> `aborted` {} and NO sessionError; running false + turnComplete follow", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.execution.started"));
  interp.interpret(ev("session.execution.interrupted", { reason: "user" }));
  assert.equal(subs(events, "sessionError").length, 0);
  assert.deepEqual(subs(events, "aborted").map((e) => e.payload), [{}]);
  assert.equal(subs(events, "running").at(-1).payload.running, false);
  assert.equal(subs(events, "turnComplete").at(-1).payload.complete, true);
});

test("the same event delivered twice (a reconnect) is interpreted once; a new one emits again", () => {
  const { interp, events } = make();
  const e = ev("session.execution.interrupted", {}, "evt_dup");
  interp.interpret(e);
  interp.interpret(e);
  assert.equal(subs(events, "aborted").length, 1);
  interp.interpret(ev("session.execution.interrupted"));
  assert.equal(subs(events, "aborted").length, 2);
});

test("interpret ignores events with no session id and malformed input", () => {
  const { interp, events } = make();
  interp.interpret({ id: "x", type: "project.updated", data: {} });
  interp.interpret({ type: "session.execution.started" });
  interp.interpret(null);
  interp.interpret({ type: 5 });
  assert.equal(events.length, 0);
});

test("retry: session.retry.scheduled publishes the banner payload; the next step clears it with null", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.retry.scheduled", { attempt: 2, at: 1792167156112, error: { type: "provider.internal", message: "Overloaded", status: 529 } }));
  assert.deepEqual(subs(events, "retry")[0].payload, {
    attempt: 2,
    message: "Overloaded",
    next: 1792167156112,
    headline: "Retrying…",
    caption: "attempt 2",
    body: "Overloaded",
  });
  interp.interpret(ev("session.step.started", { assistantMessageID: MID, model: { providerID: "p", id: "m" } }));
  assert.equal(subs(events, "retry").at(-1).payload, null);
  assert.equal(subs(events, "retry").length, 2);
});

test("a retry is cleared once by the turn edge too, and never twice", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.retry.scheduled", { attempt: 2, at: 1, error: { message: "x" } }));
  interp.interpret(ev("session.execution.failed", { error: { type: "provider.internal", message: "x" } }));
  interp.interpret(ev("session.execution.succeeded"));
  assert.equal(subs(events, "retry").filter((e) => e.payload === null).length, 1);
});

// ---- text ----

test("text and reasoning deltas are forwarded as they arrive (phrase-level), keyed by message + ordinal", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.text.delta", { assistantMessageID: MID, ordinal: 0, delta: "Hello! I'm ready" }));
  interp.interpret(ev("session.reasoning.delta", { assistantMessageID: MID, ordinal: 0, delta: "thinking…" }));
  interp.interpret(ev("session.text.delta", { assistantMessageID: MID, ordinal: 1, delta: " more" }));
  assert.deepEqual(subs(events, "flush").map((e) => e.payload), [
    { messageID: MID, partID: `${MID}:text:0`, field: "text", text: "Hello! I'm ready" },
    { messageID: MID, partID: `${MID}:reasoning:0`, field: "reasoning", text: "thinking…" },
    { messageID: MID, partID: `${MID}:text:1`, field: "text", text: " more" },
  ]);
});

test("a delta with no message id or no text emits nothing", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.text.delta", { delta: "x" }));
  interp.interpret(ev("session.text.delta", { assistantMessageID: MID, delta: "" }));
  assert.equal(subs(events, "flush").length, 0);
});

// ---- in-flight text (replayed to a client that focuses a session mid-segment) ----

test("inFlightText accumulates deltas per part in creation order and returns copies", () => {
  const { interp } = make();
  assert.deepEqual(interp.inFlightText(SID), []);
  interp.interpret(ev("session.reasoning.delta", { assistantMessageID: MID, ordinal: 0, delta: "think" }));
  interp.interpret(ev("session.text.delta", { assistantMessageID: MID, ordinal: 0, delta: "Hel" }));
  interp.interpret(ev("session.text.delta", { assistantMessageID: MID, ordinal: 0, delta: "lo" }));
  const got = interp.inFlightText(SID);
  assert.deepEqual(got, [
    { messageID: MID, partID: `${MID}:reasoning:0`, field: "reasoning", text: "think" },
    { messageID: MID, partID: `${MID}:text:0`, field: "text", text: "Hello" },
  ]);
  got[1].text = "mutated";
  assert.equal(interp.inFlightText(SID)[1].text, "Hello");
});

test("inFlightText drops a part on its ended event and keeps the others", () => {
  const { interp } = make();
  interp.interpret(ev("session.text.delta", { assistantMessageID: MID, ordinal: 0, delta: "a" }));
  interp.interpret(ev("session.reasoning.delta", { assistantMessageID: MID, ordinal: 0, delta: "b" }));
  interp.interpret(ev("session.text.ended", { assistantMessageID: MID, ordinal: 0, text: "a" }));
  assert.deepEqual(interp.inFlightText(SID).map((p) => p.partID), [`${MID}:reasoning:0`]);
  interp.interpret(ev("session.reasoning.ended", { assistantMessageID: MID, ordinal: 0, text: "b" }));
  assert.deepEqual(interp.inFlightText(SID), []);
});

test("inFlightText is cleared when the turn ends (any outcome) and when the session is deleted", () => {
  for (const end of ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"]) {
    const { interp } = make();
    interp.interpret(ev("session.execution.started"));
    interp.interpret(ev("session.text.delta", { assistantMessageID: MID, ordinal: 0, delta: "partial" }));
    assert.equal(interp.inFlightText(SID).length, 1, end);
    interp.interpret(ev(end, { error: { type: "provider.internal", message: "x" } }));
    assert.deepEqual(interp.inFlightText(SID), [], end);
  }
});

test("inFlightText caps each part at IN_FLIGHT_MAX_CHARS and the store at IN_FLIGHT_MAX_SESSIONS (oldest evicted)", () => {
  const { interp } = make();
  const big = "x".repeat(IN_FLIGHT_MAX_CHARS - 5);
  interp.interpret(ev("session.text.delta", { assistantMessageID: MID, ordinal: 0, delta: big }));
  interp.interpret(ev("session.text.delta", { assistantMessageID: MID, ordinal: 0, delta: "0123456789" }));
  interp.interpret(ev("session.text.delta", { assistantMessageID: MID, ordinal: 0, delta: "more" }));
  const [part] = interp.inFlightText(SID);
  assert.equal(part.text.length, IN_FLIGHT_MAX_CHARS);
  assert.ok(part.text.endsWith("01234"));

  const { interp: many } = make();
  const sid = (i) => `ses_${i}`;
  for (let i = 0; i < IN_FLIGHT_MAX_SESSIONS + 1; i++) {
    many.interpret({ id: `evt_cap_${i}_${++n}`, type: "session.text.delta", data: { sessionID: sid(i), assistantMessageID: MID, ordinal: 0, delta: "t" } });
  }
  assert.deepEqual(many.inFlightText(sid(0)), [], "the oldest session was evicted");
  assert.equal(many.inFlightText(sid(1)).length, 1);
  assert.equal(many.inFlightText(sid(IN_FLIGHT_MAX_SESSIONS)).length, 1);
});

// ---- steps: stepEnded / truncation / context / cache ----

const STEP = { assistantMessageID: MID, finish: "stop", rawFinish: "end_turn", cost: 0.01, tokens: { input: 3, output: 7, reasoning: 0, cache: { read: 1000, write: 200 } } };

test("step.ended -> stepEnded with normalised tokens, cost and the provider's finish", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.step.ended", STEP));
  assert.deepEqual(subs(events, "stepEnded")[0].payload, {
    messageID: MID,
    tokens: { input: 3, output: 7, reasoning: 0, cache: { read: 1000, write: 200 } },
    cost: 0.01,
    finish: "end_turn",
  });
});

test("step.ended without usage still announces the step (zeros, no cost/finish)", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.step.ended", { assistantMessageID: MID }));
  assert.deepEqual(subs(events, "stepEnded")[0].payload, { messageID: MID, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } });
  assert.equal(subs(events, "context").length, 0);
});

test("truncation: max_tokens -> output-cap with the messageID; a tool-calls stop promotes to tool-cutoff", () => {
  const a = make();
  a.interp.interpret(ev("session.step.ended", { assistantMessageID: MID, finish: "length", rawFinish: "max_tokens" }));
  assert.deepEqual(subs(a.events, "truncation")[0].payload.kind, "output-cap");
  assert.equal(subs(a.events, "truncation")[0].payload.messageID, MID);
  // The live frame carries the SAME {kind,label,hint} as the canonical view.truncation (WS11 D8).
  assert.deepEqual(
    { kind: subs(a.events, "truncation")[0].payload.kind, label: subs(a.events, "truncation")[0].payload.label, hint: subs(a.events, "truncation")[0].payload.hint },
    { kind: "output-cap", ...describeTruncation("output-cap") },
  );
  const b = make();
  b.interp.interpret(ev("session.step.ended", { assistantMessageID: MID, finish: "tool-calls", rawFinish: "max_tokens" }));
  assert.equal(subs(b.events, "truncation")[0].payload.kind, "tool-cutoff");
  const c = make();
  c.interp.interpret(ev("session.step.ended", STEP));
  assert.equal(subs(c.events, "truncation").length, 0);
});

test("context: disjoint buckets are summed against the model's limit (resolver); repeated identical steps are deduped", () => {
  const seen = [];
  const { interp, events } = make({ contextLimitFor: (p, m) => (seen.push([p, m]), 1_000_000) });
  interp.interpret(ev("session.step.started", { assistantMessageID: MID, model: { providerID: "anthropic", id: "claude-x" } }));
  interp.interpret(ev("session.step.ended", STEP));
  interp.interpret(ev("session.step.ended", STEP));
  const ctx = subs(events, "context");
  assert.equal(ctx.length, 1);
  assert.equal(ctx[0].payload.totalInput, 1203);
  assert.equal(ctx[0].payload.hasLimit, true);
  assert.equal(ctx[0].payload.pct, 0);
  assert.deepEqual(seen[0], ["anthropic", "claude-x"]);
  assert.equal(subs(events, "cache").length, 1); // an identical re-evaluation is deduped
});

test("a resolver miss passes the unknown limit straight through (no fake window)", () => {
  const { interp, events } = make({ contextLimitFor: () => null });
  interp.interpret(ev("session.step.ended", STEP));
  assert.equal(subs(events, "context")[0].payload.hasLimit, false);
  assert.equal(subs(events, "context")[0].payload.pct, null);
});

test("cache staleness predicts against the configured TTL, falling back to 5m", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const oneHour = [];
  const i1 = createStreamInterpreter({ publish: (e) => oneHour.push(e), readCacheTtl: async () => "1h" });
  await flush();
  i1.interpret(ev("session.step.ended", STEP));
  assert.equal(subs(oneHour, "cache")[0].payload.ttlMs, 3_600_000);
  const five = [];
  const i2 = createStreamInterpreter({ publish: (e) => five.push(e), readCacheTtl: async () => null });
  await flush();
  i2.interpret(ev("session.step.ended", STEP));
  assert.equal(subs(five, "cache")[0].payload.ttlMs, 5 * 60_000);
});

test("cache staleness, never chosen: a conversation predicts 1h (re-emitted once known), a child / non-conversation 5m, an explicit choice wins", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const ttls = (events) => subs(events, "cache").map((e) => e.payload.ttlMs);
  const HOUR = 3_600_000;
  const FIVE = 5 * 60_000;
  const asked = [];
  const isConversation = async (sid) => (asked.push(sid), sid === SID);

  // a root, non-internal session: 5m until known, then 1h (the frame is re-emitted with the new TTL)
  const chat = [];
  const a = createStreamInterpreter({ publish: (e) => chat.push(e), now: () => 500_000, readCacheTtl: async () => null, isConversation });
  await flush();
  a.interpret(ev("session.step.ended", STEP));
  await flush();
  assert.deepEqual(ttls(chat), [FIVE, HOUR]);
  assert.deepEqual(asked, [SID], "asked once for the session");
  a.interpret(ev("session.step.ended", { ...STEP, assistantMessageID: "msg_a2" }));
  await flush();
  assert.deepEqual(asked, [SID], "an answer is fixed for the session's life: never asked again");

  // a session the interpreter saw created under a parent is a child: 5m, no lookup
  const kid = [];
  asked.length = 0;
  const b = createStreamInterpreter({ publish: (e) => kid.push(e), now: () => 500_000, readCacheTtl: async () => null, isConversation });
  await flush();
  b.interpret(ev("session.created", { sessionID: "ses_kid", parentID: SID }));
  b.interpret(ev("session.step.ended", { sessionID: "ses_kid", ...STEP }));
  await flush();
  assert.deepEqual(subs(kid, "cache").map((e) => e.payload.ttlMs), [FIVE]);
  assert.deepEqual(asked, []);

  // a session that is not a conversation (e.g. internal-marked) stays 5m
  const other = [];
  const c = createStreamInterpreter({ publish: (e) => other.push(e), now: () => 500_000, readCacheTtl: async () => null, isConversation: async () => false });
  await flush();
  c.interpret(ev("session.step.ended", STEP));
  await flush();
  assert.deepEqual(ttls(other), [FIVE]);

  // an explicit choice applies to everything, and is not even looked up
  asked.length = 0;
  const explicit = [];
  const d = createStreamInterpreter({ publish: (e) => explicit.push(e), now: () => 500_000, readCacheTtl: async () => "5m", isConversation });
  await flush();
  d.interpret(ev("session.step.ended", STEP));
  await flush();
  assert.deepEqual(ttls(explicit), [FIVE]);
  assert.deepEqual(asked, []);

  // a lookup that fails leaves the session at 5m (never a guess of 1h)
  const failing = [];
  const f = createStreamInterpreter({ publish: (e) => failing.push(e), now: () => 500_000, readCacheTtl: async () => null, isConversation: async () => { throw new Error("opencode down"); } });
  await flush();
  f.interpret(ev("session.step.ended", STEP));
  await flush();
  assert.deepEqual(ttls(failing), [FIVE]);
});

test("cache staleness, never chosen: a background session predicts 1h once two of its step starts were more than 5 minutes apart (re-emitted at that step start)", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const MIN = 60_000;
  const at = (created, type, data) => ({ ...ev(type, data), created });
  const run = async ({ isConversation, readCacheTtl = async () => null, gapMin }) => {
    const frames = [];
    const interp = createStreamInterpreter({ publish: (e) => frames.push(e), now: () => 500_000, readCacheTtl, isConversation });
    await flush();
    interp.interpret(at(0, "session.step.started", { assistantMessageID: "msg_p1" }));
    interp.interpret(at(MIN, "session.step.ended", { ...STEP, assistantMessageID: "msg_p1" }));
    await flush();
    const before = subs(frames, "cache").map((e) => e.payload.ttlMs);
    interp.interpret(at(gapMin * MIN, "session.step.started", { assistantMessageID: "msg_p2" }));
    await flush();
    return { before, after: subs(frames, "cache").map((e) => e.payload.ttlMs) };
  };
  const FIVE = 5 * MIN;
  const HOUR = 60 * MIN;

  const job = await run({ isConversation: async () => false, gapMin: 11 });
  assert.deepEqual(job.before, [FIVE]);
  assert.deepEqual(job.after, [FIVE, HOUR], "the step that starts after the pause flips the prediction to 1h, before it ends");

  const quick = await run({ isConversation: async () => false, gapMin: 5 });
  assert.deepEqual(quick.after, [FIVE], "exactly 5 minutes between two step starts is not more than 5");

  const chosen = await run({ isConversation: async () => false, readCacheTtl: async () => "5m", gapMin: 30 });
  assert.deepEqual(chosen.after, [FIVE], "an explicit choice wins");

  const unknown = await run({ isConversation: async () => { throw new Error("down"); }, gapMin: 30 });
  assert.deepEqual(unknown.after, [FIVE], "a session whose kind is unknown stays 5m");
});

test("cache staleness: many sessions asking at once never put more than 4 session reads in flight, and every one is answered in the end", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  let inFlight = 0;
  let peak = 0;
  const answered = [];
  const isConversation = async (sid) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await flush();
    inFlight--;
    answered.push(sid);
    return true;
  };
  const frames = [];
  const interp = createStreamInterpreter({ publish: (e) => frames.push(e), now: () => 500_000, readCacheTtl: async () => null, isConversation });
  await flush();
  const sids = Array.from({ length: 12 }, (_, i) => `ses_many_${i}`);
  for (const sid of sids) interp.interpret(ev("session.step.ended", { sessionID: sid, ...STEP }));
  for (let i = 0; i < 20; i++) await flush();
  assert.equal(peak, 4);
  assert.equal(answered.length, 12);
  const last = new Map(subs(frames, "cache").map((e) => [e.sessionId, e.payload.ttlMs]));
  assert.ok(sids.every((sid) => last.get(sid) === 3_600_000), "each session ends on the 1h prediction");
});

// ---- tools ----

const called = (id, name, input, extra = {}) => [
  ev("session.tool.input.started", { assistantMessageID: MID, id, name }),
  ev("session.tool.called", { assistantMessageID: MID, id, input, ...extra }),
];
const success = (id, text, metadata = {}) => ev("session.tool.success", { assistantMessageID: MID, id, content: [{ type: "text", text }], metadata });

test("toolStarted fires once per tool with the V1 tool name; toolEnded + toolBoundary on success", () => {
  const { interp, events } = make();
  for (const e of called("toolu_1", "shell", { command: "ls" })) interp.interpret(e);
  interp.interpret(success("toolu_1", "a\nb\n"));
  interp.interpret(success("toolu_1", "a\nb\n", {}));
  assert.deepEqual(subs(events, "toolStarted").map((e) => e.payload), [
    { sessionId: SID, idx: "toolu_1", callID: "toolu_1", toolName: "bash", toolPresentationHint: null, status: "pending" },
    { sessionId: SID, idx: "toolu_1", callID: "toolu_1", toolName: "bash", toolPresentationHint: "ls", status: "running" },
  ]);
  assert.deepEqual(subs(events, "toolOutput").map((e) => e.payload.text), ["a\nb\n"]);
  assert.equal(subs(events, "toolEnded")[0].payload.ok, true);
  assert.deepEqual(subs(events, "toolBoundary")[0].payload, { messageID: MID, partID: "toolu_1", callID: "toolu_1", tool: "bash", status: "completed" });
});

test("toolStarted carries the card header as toolPresentationHint once the input is known (command / relative path)", () => {
  const { interp, events } = make();
  const withDir = (e) => ({ ...e, location: { directory: "/w" } });
  for (const e of called("t1", "shell", { command: "npm test" })) interp.interpret(withDir(e));
  for (const e of called("t2", "read", { path: "/w/src/a.ts" })) interp.interpret(withDir(e));
  for (const e of called("t3", "my_custom_tool", { x: 1 })) interp.interpret(withDir(e));
  const started = subs(events, "toolStarted").map((e) => [e.payload.idx, e.payload.toolPresentationHint, e.payload.status]);
  assert.deepEqual(started, [
    ["t1", null, "pending"], ["t1", "npm test", "running"],
    ["t2", null, "pending"], ["t2", "src/a.ts", "running"],
    ["t3", null, "pending"],
  ]);
});

test("a tool first seen at tool.called is announced once, already carrying its hint", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.tool.called", { assistantMessageID: MID, id: "t1", name: "shell", input: { command: "ls" } }));
  assert.deepEqual(subs(events, "toolStarted").map((e) => e.payload.toolPresentationHint), ["ls"]);
});

test("tool.failed -> toolEnded ok:false and a boundary with status error", () => {
  const { interp, events } = make();
  for (const e of called("toolu_1", "shell", { command: "x" })) interp.interpret(e);
  interp.interpret(ev("session.tool.failed", { assistantMessageID: MID, id: "toolu_1", error: { type: "aborted", message: "Tool execution interrupted" } }));
  assert.equal(subs(events, "toolEnded")[0].payload.ok, false);
  assert.equal(subs(events, "toolBoundary")[0].payload.status, "error");
});

test("an unnamed tool event (e.g. after a reconnect) does not start a nameless tool", () => {
  const { interp, events } = make();
  interp.interpret(success("toolu_9", "x"));
  assert.equal(subs(events, "toolStarted").length, 0);
  assert.equal(subs(events, "toolEnded").length, 1);
});

test("live shell output: polled by cursor, every 250 ms at first, until the tool ends, only deltas are sent", async () => {
  let produced = "";
  const reads = [];
  const { interp, events, advance, pending } = makeTimed({
    fetchShellOutput: async ({ shellID, cursor, directory }) => {
      reads.push([shellID, cursor, directory]);
      return { output: produced.slice(cursor), cursor: produced.length };
    },
  });
  for (const e of called("toolu_1", "shell", { command: "loop" })) interp.interpret(e);
  interp.interpret({ ...ev("session.tool.progress", { assistantMessageID: MID, id: "toolu_1", metadata: { shellID: "sh_1" } }), location: { directory: "/w" } });
  assert.equal(pending() >= 1, true);
  produced = "tick1\n";
  await advance(SHELL_POLL_MS);
  produced = "tick1\ntick2\n";
  await advance(SHELL_POLL_MS);
  await advance(SHELL_POLL_MS); // nothing new -> nothing sent
  assert.deepEqual(subs(events, "toolOutput").map((e) => e.payload.text), ["tick1\n", "tick2\n"]);
  assert.deepEqual(reads.map((r) => r[1]), [0, 6, 12]);
  assert.ok(reads.every((r) => r[0] === "sh_1" && r[2] === "/w"), "the shell is read in the event's location");
  // the final result carries a tail the poll had not yet seen -> only the remainder is added
  interp.interpret(success("toolu_1", "tick1\ntick2\ntick3\n"));
  assert.deepEqual(subs(events, "toolOutput").map((e) => e.payload.text), ["tick1\n", "tick2\n", "tick3\n"]);
  await advance(1000);
  assert.equal(reads.length, 3, "polling stopped with the tool");
});

test("the live tail is capped at 20k chars per tool, with one truncation marker and toolEnded.truncated", async () => {
  const big = "x".repeat(30_000);
  const { interp, events, advance } = makeTimed({
    fetchShellOutput: async ({ cursor }) => ({ output: big.slice(cursor), cursor: big.length }),
  });
  for (const e of called("toolu_1", "shell", {})) interp.interpret(e);
  interp.interpret(ev("session.tool.progress", { assistantMessageID: MID, id: "toolu_1", metadata: { shellID: "sh_1" } }));
  await advance(SHELL_POLL_MS);
  interp.interpret(success("toolu_1", big));
  const out = subs(events, "toolOutput").map((e) => e.payload.text);
  assert.equal(out.length, 1);
  assert.ok(out[0].endsWith("… [output truncated]"));
  assert.equal(out[0].length, 20_000 + "… [output truncated]".length);
  assert.equal(subs(events, "toolEnded")[0].payload.truncated, true);
});

test("a shell opencode no longer knows is not polled for good: a few misses in a row end the tail, one miss doesn't", async () => {
  let reads = 0;
  const { interp, advance } = makeTimed({ fetchShellOutput: async ({ cursor }) => (++reads === 2 ? { output: "", cursor } : null) }); // miss, found, then gone (a restart killed it)
  for (const e of called("toolu_1", "shell", {})) interp.interpret(e);
  interp.interpret(ev("session.tool.progress", { assistantMessageID: MID, id: "toolu_1", metadata: { shellID: "sh_1" } }));
  for (let i = 0; i < 40; i++) await advance(SHELL_POLL_MS);
  assert.equal(reads, 7);
});

test("an interrupt stops the shell poll", async () => {
  const reads = [];
  const { interp, advance } = makeTimed({ fetchShellOutput: async ({ cursor }) => (reads.push(cursor), { output: "", cursor }) });
  for (const e of called("toolu_1", "shell", {})) interp.interpret(e);
  interp.interpret(ev("session.tool.progress", { assistantMessageID: MID, id: "toolu_1", metadata: { shellID: "sh_1" } }));
  await advance(SHELL_POLL_MS);
  interp.interpret(ev("session.execution.interrupted", { reason: "user" }));
  const before = reads.length;
  await advance(2000);
  assert.equal(reads.length, before);
});

test("todo_write input drives the todos frame (active, visible, terminal flags)", () => {
  const { interp, events } = make();
  for (const e of called("toolu_t", "todo_write", { todos: [
    { content: "a", status: "in_progress", priority: "high" },
    { content: "b", status: "pending", priority: "low" },
  ] })) interp.interpret(e);
  const first = subs(events, "todos")[0].payload;
  assert.equal(first.active.length, 2);
  assert.equal(first.allTerminal, false);
  for (const e of called("toolu_u", "todo_write", { todos: [{ content: "a", status: "completed", priority: "high" }, { content: "b", status: "cancelled", priority: "low" }] })) interp.interpret(e);
  const last = subs(events, "todos").at(-1).payload;
  assert.equal(last.allTerminal, true);
  assert.equal(last.anyTerminal, true);
});

// ---- subagents ----

test("session.created with a parentID -> childSession published under the PARENT", () => {
  const { interp, events } = make();
  interp.interpret({ id: "e1", type: "session.created", data: { sessionID: "ses_child", parentID: SID, agent: "explore" } });
  assert.deepEqual(events.filter((e) => e.sub === "childSession").map((e) => [e.sessionId, e.payload]), [
    [SID, { childSessionId: "ses_child", parentSessionId: SID }],
  ]);
  interp.interpret({ id: "e2", type: "session.created", data: { sessionID: "ses_top" } });
  assert.equal(subs(events, "childSession").length, 1, "a top-level session announces no child");
});

test("subagent frames follow the tool: running with the child id, then completed with the unwrapped result", () => {
  const { interp, events } = make();
  for (const e of called("toolu_s", "subagent", { agent: "explore", description: "Find greet", prompt: "go" })) interp.interpret(e);
  interp.interpret(ev("session.tool.progress", { assistantMessageID: MID, id: "toolu_s", metadata: { sessionID: "ses_child", status: "running" } }));
  interp.interpret(success("toolu_s", '<subagent sessionID="ses_child" state="completed">\nfound it\n</subagent>', { sessionID: "ses_child", status: "completed" }));
  const sub = subs(events, "subagent").map((e) => e.payload);
  assert.equal(sub[0].status, "running");
  assert.equal(sub[0].childSessionId, "ses_child");
  assert.equal(sub[0].agent, "explore");
  assert.equal(sub[0].description, "Find greet");
  assert.equal(sub[0].runningCount, 1);
  assert.equal(sub.at(-1).status, "completed");
  assert.equal(sub.at(-1).output, "found it");
  assert.equal(sub.at(-1).runningCount, 0);
  assert.equal(subs(events, "toolStarted")[0].payload.toolName, "task");
});

// ---- asks: questions + permissions ----

const FORM = {
  id: "frm_1",
  sessionID: SID,
  title: "Questions",
  metadata: { kind: "question", tool: { messageID: MID, id: "toolu_q" } },
  fields: [{ key: "q0", title: "Colour", description: "Which colour?", type: "string", options: [{ value: "Red", label: "Red", description: "warm" }, { value: "Blue", label: "Blue" }], custom: true }],
};

test("form.created (question) -> attention + questions in the QuestionRequest shape; replied clears both", () => {
  const { interp, events } = make();
  interp.interpret({ id: "f1", type: "form.created", data: { form: FORM } });
  assert.deepEqual(subs(events, "attention").map((e) => e.payload.kind), ["question"]);
  const q = subs(events, "questions").at(-1).payload.questions[0];
  assert.equal(q.requestId, "frm_1");
  assert.deepEqual(q.tool, { messageID: MID, callID: "toolu_q" });
  assert.equal(q.questions[0].question, "Which colour?");
  assert.equal(q.questions[0].header, "Colour");
  assert.deepEqual(q.questions[0].options, [{ label: "Red", description: "warm" }, { label: "Blue" }]);
  assert.equal(events.at(-1).sub, "questions", "questions is the LAST frame of the event");
  interp.interpret({ id: "f2", type: "form.replied", data: { id: "frm_1", sessionID: SID, answer: { q0: "Red" } } });
  assert.deepEqual(subs(events, "attention").map((e) => e.payload.kind), ["question", null]);
  assert.deepEqual(subs(events, "questions").at(-1).payload.questions, []);
});

test("form.cancelled clears the question; a non-question form (OAuth etc.) is ignored", () => {
  const { interp, events } = make();
  interp.interpret({ id: "f1", type: "form.created", data: { form: { ...FORM, metadata: { kind: "oauth" } } } });
  assert.equal(events.length, 0);
  interp.interpret({ id: "f2", type: "form.created", data: { form: FORM } });
  interp.interpret({ id: "f3", type: "form.cancelled", data: { id: "frm_1", sessionID: SID } });
  assert.deepEqual(subs(events, "questions").at(-1).payload.questions, []);
});

const PERM = { id: "per_1", sessionID: SID, action: "shell", resources: ["echo hi"], save: ["echo *"], source: { type: "tool", messageID: MID, id: "toolu_p" } };

test("permission.asked -> permissions in the PermissionCard shape + attention; replied removes it", () => {
  const { interp, events } = make();
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  const perm = subs(events, "permissions")[0].payload.permissions[0];
  assert.equal(perm.id, "per_1");
  assert.equal(perm.permission, "bash");
  assert.deepEqual(perm.patterns, ["echo hi"]);
  assert.deepEqual(perm.always, ["echo *"]);
  assert.equal(perm.metadata.command, "echo hi");
  assert.deepEqual(subs(events, "attention").map((e) => e.payload.kind), ["permission"]);
  interp.interpret({ id: "p2", type: "permission.replied", data: { sessionID: SID, requestID: "per_1", reply: "once" } });
  assert.deepEqual(subs(events, "permissions").at(-1).payload.permissions, []);
  assert.deepEqual(subs(events, "attention").map((e) => e.payload.kind), ["permission", null]);
});

test("attention: question wins over permission; null only when nothing is pending", () => {
  const { interp, events } = make();
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  interp.interpret({ id: "f1", type: "form.created", data: { form: FORM } });
  interp.interpret({ id: "f2", type: "form.replied", data: { id: "frm_1", sessionID: SID } });
  interp.interpret({ id: "p2", type: "permission.replied", data: { sessionID: SID, requestID: "per_1" } });
  assert.deepEqual(subs(events, "attention").map((e) => e.payload.kind), ["permission", "question", "permission", null]);
});

test("permission.asked for another session is not folded into this one's pending list", () => {
  const { interp, events } = make();
  interp.interpret({ id: "p1", type: "permission.asked", data: { ...PERM, sessionID: "ses_other" } });
  assert.deepEqual(events.filter((e) => e.sub === "permissions").map((e) => [e.sessionId, e.payload.permissions.length]), [["ses_other", 1]]);
});

// ---- plan mode, compaction, snapshot ----

test("session.agent.selected: plan -> planMode on; build -> off", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.agent.selected", { agent: "plan" }));
  interp.interpret(ev("session.agent.selected", { agent: "build" }));
  assert.deepEqual(subs(events, "planMode").map((e) => e.payload.on), [true, false]);
});

test("compaction: started / delta / ended map to frames; the transcript goes stale once the compaction's execution settles (not in the same render as `ended`)", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.compaction.started", { reason: "manual" }));
  interp.interpret(ev("session.compaction.delta", { text: "## Objective" }));
  interp.interpret(ev("session.compaction.ended", { reason: "manual", text: "full" }));
  assert.deepEqual(subs(events, "compaction").map((e) => e.payload), [
    { phase: "started", text: "", reason: "manual" },
    { phase: "delta", text: "## Objective" },
    { phase: "ended", firstLine: "## Objective" },
  ]);
  assert.equal(subs(events, "transcriptStale").length, 0);
  interp.interpret(ev("session.execution.succeeded"));
  interp.interpret(ev("session.execution.succeeded"));
  assert.deepEqual(subs(events, "transcriptStale").map((e) => e.payload), [{}], "exactly once");
  interp.interpret(ev("session.compacted"));
  assert.equal(subs(events, "transcriptStale").length, 2);
});

test("messageChanged: step/tool/text events name their message; coalesced to one frame per 100 ms, trailing edge guaranteed", async () => {
  const { interp, events, advance } = makeTimed();
  for (let i = 0; i < 5; i++) interp.interpret(ev("session.tool.progress", { assistantMessageID: MID, id: "t", metadata: {} }));
  assert.equal(subs(events, "messageChanged").length, 1, "leading edge only inside the window");
  await advance(100);
  assert.equal(subs(events, "messageChanged").length, 2, "one trailing frame for everything after the first");
  await advance(500);
  assert.equal(subs(events, "messageChanged").length, 2);
  interp.interpret(ev("session.inbox.delivered", { inboxID: "msg_user" }));
  assert.equal(subs(events, "messageChanged").at(-1).payload.messageID, "msg_user");
});

test("messageChanged: flushPending fires an outstanding trailing frame; dispose drops timers", () => {
  const { interp, events, pending } = makeTimed();
  interp.interpret(ev("session.step.started", { assistantMessageID: MID }));
  interp.interpret(ev("session.step.ended", { assistantMessageID: MID }));
  const before = subs(events, "messageChanged").length;
  assert.equal(pending() > 0, true);
  interp.flushPending();
  assert.equal(subs(events, "messageChanged").length, before + 1);
  interp.interpret(ev("session.step.started", { assistantMessageID: "msg_b" }));
  interp.interpret(ev("session.step.ended", { assistantMessageID: "msg_b" }));
  interp.dispose();
  assert.equal(pending(), 0);
});

test("snapshotState always emits exactly one runningSet frame (index 0), even with nothing running", () => {
  const { interp } = make();
  const snap = interp.snapshotState();
  assert.equal(snap.length, 1);
  // `epoch` identifies this interpreter process (WS11 D11): clients keep run values of the latest connection's epoch only.
  assert.deepEqual(snap[0], { kind: "runningSet", payload: { sessions: [], epoch: interp.epoch } });
  assert.equal(typeof interp.epoch, "string");
});

test("snapshotState lists a running session with its original since, replays pending asks, drops finished ones", () => {
  let t = 1000;
  const interp = createStreamInterpreter({ publish: () => {}, now: () => t });
  interp.interpret(ev("session.execution.started"));
  t = 2000;
  interp.interpret({ id: "f1", type: "form.created", data: { form: FORM } });
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  const snap = interp.snapshotState();
  assert.deepEqual(snap[0].payload.sessions, [{ sessionId: SID, since: 1000, type: "busy" }]);
  assert.deepEqual(snap.filter((f) => f.sub === "attention").map((f) => f.payload.kind), ["question"]);
  assert.equal(snap.filter((f) => f.sub === "questions").length, 1);
  assert.equal(snap.filter((f) => f.sub === "permissions").length, 1);
  interp.interpret({ id: "f2", type: "form.replied", data: { id: "frm_1", sessionID: SID } });
  interp.interpret({ id: "p2", type: "permission.replied", data: { sessionID: SID, requestID: "per_1" } });
  interp.interpret(ev("session.execution.succeeded"));
  const after = interp.snapshotState();
  assert.equal(after.length, 1);
  assert.deepEqual(after[0].payload.sessions, []);
});

test("a question pending without a running turn is still replayed (not gated on running)", () => {
  const { interp } = make();
  interp.interpret({ id: "f1", type: "form.created", data: { form: FORM } });
  const snap = interp.snapshotState();
  assert.equal(snap[0].payload.sessions.length, 0);
  assert.equal(snap.filter((f) => f.sub === "questions").length, 1);
});

// ---- reconnect resync ----

test("resync after a reconnect: a turn that ended while disconnected is closed; asks are replaced by the server's list; clients refetch", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.execution.started"));
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  events.length = 0;
  interp.resync(SID, { running: false, permissions: [], questions: [] });
  assert.equal(subs(events, "running")[0].payload.running, false);
  assert.equal(subs(events, "turnComplete")[0].payload.complete, true);
  assert.deepEqual(subs(events, "permissions")[0].payload.permissions, []);
  assert.deepEqual(subs(events, "attention").map((e) => e.payload.kind), [null]);
  assert.equal(subs(events, "transcriptStale").length, 1);
});

test("resync on a session the interpreter never saw does nothing", () => {
  const { interp, events } = make();
  interp.resync("ses_unknown", { running: false });
  assert.equal(events.length, 0);
});

// C4: a client treats `runningSet` as "replay starts" and clears ask-derived state, so it must stay frame 0 whatever follows.
test("C4: the connect replay always starts with the runningSet frame, ahead of attention / questions / permissions", () => {
  const { interp } = make();
  interp.interpret(ev("session.execution.started"));
  interp.interpret({ id: "f1", type: "form.created", data: { form: FORM } });
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  interp.interpret({ id: "f9", type: "form.created", data: { form: { ...FORM, id: "frm_2", sessionID: "ses_other" } } });
  const snap = interp.snapshotState();
  assert.equal(snap[0].kind, "runningSet");
  assert.equal(snap.filter((f) => f.kind === "runningSet").length, 1);
  assert.ok(snap.length > 3, "asks follow the runningSet frame");
  assert.ok(snap.slice(1).every((f) => f.kind !== "runningSet"));
});

// ---- reconcile (status freshness S1/S2/S4) ----

const readPerm = () => permissionFromV2(PERM);
const readQuestion = () => questionFromForm(FORM);

test("reconcile seeds a session the interpreter never saw: running + asks, through the normal frames", () => {
  const { interp, events } = make();
  const r = interp.reconcile(SID, { running: true, permissions: [readPerm()], questions: [readQuestion()], expectRev: interp.revOf(SID) });
  assert.equal(r.changed, true);
  assert.equal(subs(events, "running")[0].payload.running, true);
  assert.deepEqual(subs(events, "attention").map((e) => e.payload.kind), ["question"]);
  assert.equal(subs(events, "permissions")[0].payload.permissions[0].id, "per_1");
  assert.equal(subs(events, "questions")[0].payload.questions[0].requestId, "frm_1");
  assert.equal(interp.snapshotState()[0].payload.sessions[0].sessionId, SID);
});

test("reconcile publishes nothing when the interpreter already agrees with opencode", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.execution.started"));
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  interp.interpret({ id: "f1", type: "form.created", data: { form: FORM } });
  events.length = 0;
  const r = interp.reconcile(SID, { running: true, permissions: [readPerm()], questions: [readQuestion()], expectRev: interp.revOf(SID) });
  assert.deepEqual(r, { changed: false, stale: false });
  assert.equal(events.length, 0);
});

test("reconcile closes a turn / asks opencode no longer has, and a session with nothing to seed stays unknown", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.execution.started"));
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  events.length = 0;
  interp.reconcile(SID, { running: false, permissions: [], questions: [] });
  assert.equal(subs(events, "running")[0].payload.running, false);
  assert.deepEqual(subs(events, "permissions")[0].payload.permissions, []);
  assert.deepEqual(subs(events, "attention").map((e) => e.payload.kind), [null]);
  assert.equal(subs(events, "transcriptStale").length, 1, "a running change tells clients to refetch");
  const quiet = make();
  assert.equal(quiet.interp.reconcile("ses_idle", { running: false, permissions: [], questions: [] }).changed, false);
  assert.equal(quiet.interp.knownSessionIds().length, 0);
});

test("reconcile leaves a session alone when an event touched it while the read was in flight", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.execution.started"));
  const expectRev = interp.revOf(SID);
  interp.interpret(ev("session.execution.succeeded")); // overtakes the (older) read below
  events.length = 0;
  const r = interp.reconcile(SID, { running: true, expectRev });
  assert.deepEqual(r, { changed: false, stale: true });
  assert.equal(events.length, 0);
  // A session that was unknown when the read started and has since seen an event is also left to the stream.
  const other = make();
  const unknownRev = other.interp.revOf(SID);
  assert.equal(unknownRev, -1);
  other.interp.interpret(ev("session.step.started", { assistantMessageID: MID }));
  assert.equal(other.interp.reconcile(SID, { running: true, expectRev: unknownRev }).stale, true);
});

test("reconcile onlyDrop removes stale asks and never adds or starts anything", () => {
  const { interp, events } = make();
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  interp.interpret({ id: "f1", type: "form.created", data: { form: FORM } });
  events.length = 0;
  const extra = { ...PERM, id: "per_2" };
  const r = interp.reconcile(SID, { running: true, permissions: [permissionFromV2(extra)], questions: [], onlyDrop: true });
  assert.equal(r.changed, true);
  assert.deepEqual(interp.getState(SID).permissions, [], "per_1 is gone at opencode and per_2 is not adopted");
  assert.deepEqual(interp.getState(SID).questions, []);
  assert.equal(interp.getState(SID).running, false, "onlyDrop never starts a turn");
  assert.equal(subs(events, "running").length, 0);
  assert.equal(subs(events, "transcriptStale").length, 0);
  assert.equal(make().interp.reconcile(SID, { permissions: [], questions: [], onlyDrop: true }).changed, false);
});

test("reconcile: a new ask is adopted only if adopt() allows it; one already held is kept regardless", () => {
  const { interp } = make();
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  const second = permissionFromV2({ ...PERM, id: "per_2" });
  const seen = [];
  interp.reconcile(SID, {
    permissions: [readPerm(), second],
    adopt: (kind, item) => {
      seen.push(`${kind}:${item.id}`);
      return false;
    },
  });
  assert.deepEqual(seen, ["permission:per_2"], "adopt is asked only about asks the interpreter does not hold");
  assert.deepEqual(interp.getState(SID).permissions.map((x) => x.id), ["per_1"]);
  interp.reconcile(SID, { permissions: [readPerm(), second], adopt: () => true });
  assert.deepEqual(interp.getState(SID).permissions.map((x) => x.id).sort(), ["per_1", "per_2"]);
});

// ---- WS11 D2: stale-cache instant + context against the selected model ----

const BIG_STEP = { ...STEP, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 6_000, write: 0 } } };

test("D2 cache: the running step-end emit has staleAt null; the idle edge carries lastCompleted + ttl", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.execution.started"));
  interp.interpret(ev("session.step.ended", { ...BIG_STEP }, undefined));
  const stepEnd = subs(events, "cache").at(-1).payload;
  assert.equal(stepEnd.staleAt, null);
  interp.interpret(ev("session.execution.succeeded"));
  const idle = subs(events, "cache").at(-1).payload;
  assert.equal(idle.lastCompleted, 500_000);
  assert.equal(idle.staleAt, 500_000 + 5 * 60_000);
  assert.equal(idle.isStale, false);
});

test("D2 cache: below the minimum cached tokens there is no staleAt", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.step.ended", { ...STEP }));
  interp.interpret(ev("session.execution.succeeded"));
  assert.equal(subs(events, "cache").at(-1).payload.staleAt, null);
});

test("D2 cache: the connect snapshot replays cache + context for a session that finished a step", () => {
  const { interp } = make();
  interp.interpret(ev("session.step.ended", { ...BIG_STEP }));
  interp.interpret(ev("session.execution.succeeded"));
  const snap = interp.snapshotState();
  const cache = snap.find((f) => f.sub === "cache");
  assert.equal(cache.payload.staleAt, 500_000 + 5 * 60_000);
  assert.ok(snap.find((f) => f.sub === "context"));
});

test("D2 cache: setCacheTtlLabel re-emits with the new TTL (a config change needs no restart)", () => {
  const { interp, events } = make();
  interp.interpret(ev("session.step.ended", { ...BIG_STEP }));
  interp.interpret(ev("session.execution.succeeded"));
  const before = subs(events, "cache").length;
  interp.setCacheTtlLabel("1h");
  const after = subs(events, "cache");
  assert.equal(after.length, before + 1);
  assert.equal(after.at(-1).payload.ttlMs, 3_600_000);
  assert.equal(after.at(-1).payload.staleAt, 500_000 + 3_600_000);
});

test("D2 context: measured against the resolved model, and re-emitted when the selection changes", () => {
  let selected = { providerID: "anthropic", modelID: "small", basis: "selected" };
  const { interp, events } = make({
    contextLimitFor: (_p, m) => (m === "big" ? 1_000_000 : 200_000),
    resolveContextModel: () => selected,
  });
  interp.interpret(ev("session.step.ended", { ...BIG_STEP }));
  assert.equal(subs(events, "context").at(-1).payload.limit, 200_000);
  assert.equal(subs(events, "context").at(-1).payload.basis, "selected");
  selected = { providerID: "anthropic", modelID: "big", basis: "selected" };
  interp.reemitContext(SID);
  const last = subs(events, "context").at(-1).payload;
  assert.equal(last.limit, 1_000_000);
  assert.deepEqual(last.model, { providerID: "anthropic", modelID: "big" });
  const n = subs(events, "context").length;
  interp.reemitContext(SID); // nothing changed → deduped
  assert.equal(subs(events, "context").length, n);
});

// ---- what a long-lived session keeps (2026-11-30 memory investigation) ----
// A session lives as long as its window does, and every tool call of it used to stay in `st.tools` WITH its whole input
// (a file written, a diff, a script) for the life of the session. After a tool has ended its input is of no use to anyone: the
// transcript holds it, and the one thing the entry still does is dedupe a repeated event.

test("an ended tool keeps no input and no output text; the activity tap still saw the input when it ended", () => {
  const { interp } = make();
  const seen = [];
  interp.onActivity?.((r) => { if (r.type === "toolEnded") seen.push(r.input); });
  const big = { filePath: "/w/a.ts", content: "x".repeat(50_000) };
  for (const e of called("t1", "write", big)) interp.interpret(e);
  assert.equal(interp.getState(SID).tools.get("t1").input.content.length, 50_000, "while it runs the input is held");
  interp.interpret(success("t1", "wrote it"));
  assert.deepEqual(interp.getState(SID).tools.get("t1").input, {}, "after it ended nothing of the input is kept");
  if (seen.length) assert.equal(seen[0].content.length, 50_000, "the activity tap got the full input at the end");
});

test("a session that ran thousands of tools keeps a bounded tail of small ended entries", () => {
  const { interp } = make();
  for (let i = 0; i < 1500; i++) {
    for (const e of called(`t${i}`, "write", { content: "y".repeat(10_000) })) interp.interpret(e);
    interp.interpret(success(`t${i}`, "ok"));
  }
  const tools = interp.getState(SID).tools;
  assert.ok(tools.size <= 500, `kept ${tools.size} tools`);
  assert.ok(tools.has("t1499"), "the newest is kept");
  assert.ok([...tools.values()].every((t) => JSON.stringify(t.input).length < 100), "none of them holds an input");
});

test("a tool still running is never dropped by the bound", () => {
  const { interp } = make();
  for (const e of called("long", "shell", { command: "sleep 9999" })) interp.interpret(e);
  for (let i = 0; i < 700; i++) {
    for (const e of called(`t${i}`, "write", { content: "z" })) interp.interpret(e);
    interp.interpret(success(`t${i}`, "ok"));
  }
  assert.ok(interp.getState(SID).tools.has("long"));
  assert.equal(interp.getState(SID).tools.get("long").input.command, "sleep 9999");
});

test("a finished shell call retains no command text: not in its input and not in its presentation hint", () => {
  const { interp, events } = make();
  const command = "echo " + "c".repeat(50_000);
  for (const e of called("sh1", "shell", { command })) interp.interpret(e);
  assert.ok(subs(events, "toolStarted").some((e) => (e.payload.toolPresentationHint ?? "").length > 1000), "the card header carried the command while it ran");
  interp.interpret(success("sh1", "done"));
  const kept = JSON.stringify([...interp.getState(SID).tools.values()]);
  assert.ok(!kept.includes("cccccccccc"), `command text kept: ${kept.length} characters`);
  assert.ok(kept.length < 1000, `${kept.length} characters kept for one finished call`);
});

test("a replaced session stops asking for the user; its open card is still sent, also to a client that connects later", () => {
  let retired = false;
  const { interp, events } = make({ isRetired: () => retired });
  interp.interpret({ id: "p1", type: "permission.asked", data: PERM });
  retired = true;
  interp.retireAttention(SID);
  assert.deepEqual(subs(events, "attention").map((e) => e.payload.kind), ["permission", null]);
  const snap = interp.snapshotState();
  assert.equal(snap.some((e) => e.sub === "attention"), false);
  assert.equal(snap.find((e) => e.sub === "permissions").payload.permissions[0].id, "per_1");
});

// ---- the pace of the live shell tail (server-load fix 2) ----

const tail = (interp) => {
  for (const e of called("toolu_1", "shell", {})) interp.interpret(e);
  interp.interpret(ev("session.tool.progress", { assistantMessageID: MID, id: "toolu_1", metadata: { shellID: "sh_1" } }));
};

test("a command silent for 60 s is read at most 25 times; one with steady output at most 65", async () => {
  let reads = 0;
  const silent = makeTimed({ fetchShellOutput: async ({ cursor }) => (reads++, { output: "", cursor }) });
  tail(silent.interp);
  await silent.advance(60_000);
  assert.ok(reads <= 25, `silent: ${reads}`);
  assert.ok(reads >= 20, `silent, still read every 3 s: ${reads}`);

  reads = 0;
  const steady = makeTimed({ fetchShellOutput: async ({ cursor }) => (reads++, { output: "x", cursor: cursor + 1 }) });
  tail(steady.interp);
  await steady.advance(60_000);
  assert.ok(reads <= 65, `steady: ${reads}`);
  assert.ok(reads >= 60, `steady, still read every second: ${reads}`);
});

test("live shell tail: 4 quick reads, then 3 s while quiet and 1 s after new output; no byte lost or repeated; stops with the tool", async () => {
  let produced = "";
  let reads = 0;
  const { interp, events, advance } = makeTimed({
    fetchShellOutput: async ({ cursor }) => (reads++, { output: produced.slice(cursor), cursor: produced.length }),
  });
  const sent = () => subs(events, "toolOutput").map((e) => e.payload.text).join("");
  tail(interp);
  for (let i = 0; i < 4; i++) {
    produced += `q${i}\n`;
    await advance(SHELL_POLL_MS);
    assert.equal(reads, i + 1);
  }
  assert.equal(sent(), produced, "a 1 s command streams as before");
  await advance(1000); // read 5: nothing new, so the pace drops to 3 s
  assert.equal(reads, 5);
  produced += "late\n";
  await advance(2999);
  assert.equal(reads, 5);
  await advance(1);
  assert.equal(reads, 6);
  produced += "more\n";
  await advance(1000); // new output brought it back to 1 s
  assert.equal(reads, 7);
  assert.equal(sent(), produced);
  interp.interpret(success("toolu_1", `${produced}end\n`));
  assert.equal(sent(), `${produced}end\n`);
  await advance(10_000);
  assert.equal(reads, 7);
});

test("live shell tail: once the display cap is reached the command is read every 3 s", async () => {
  let reads = 0;
  const { interp, advance } = makeTimed({ fetchShellOutput: async ({ cursor }) => (reads++, { output: "x".repeat(10_000), cursor: cursor + 10_000 }) });
  tail(interp);
  await advance(4 * SHELL_POLL_MS); // 40 000 chars: over the cap
  assert.equal(reads, 4);
  await advance(30_000);
  assert.equal(reads, 14);
});
