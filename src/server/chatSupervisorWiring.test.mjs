// The supervisor wired to the REAL usage-stop engine and the REAL shared limit fact, as index.mjs wires them (spec step 5, AC-C4, with step 4's `limitOf`):
// a lead chat whose own plan refuses a turn with a reset time in the body is woken at that reset time and not before, and the refusal is read the
// way production reads it (the event reaches the usage-stop engine first, which notes the limit a few awaits later).
import test from "node:test";
import assert from "node:assert/strict";
import { createChatSupervisor } from "./chatSupervisor.mjs";
import { createLimitFor } from "./chatSupervisorReaders.mjs";
import { createProviderLimits } from "./providerLimits.mjs";
import { createUsageStopEngine } from "./usageStopEnroll.mjs";
import { classifyLimitSignal } from "./usageStopper.mjs";
import { adapterForProviderID } from "./usage.mjs";
import { fakeClock } from "./fixtures/fakeClock.mjs";

const LEAD = "ses_lead";
const MIN = 60_000;
const HOUR = 60 * MIN;

function stack() {
  const clock = fakeClock();
  const delivered = [];
  const lines = [];
  const limits = createProviderLimits({ adapterForProviderID, now: clock.now });
  const usage = createUsageStopEngine({ limits, upsert: async () => {}, recheckAtLimit: async () => false, now: clock.now });
  const sup = createChatSupervisor({
    isSupervised: async () => ({ kind: "project", project: "envie" }),
    pendingWork: async () => ({ results: ["owner review"] }),
    deliver: async (a) => void delivered.push({ ...a, at: clock.now() }),
    limitFor: createLimitFor({ modelOfSession: usage.modelOfSession, seatOf: () => null, classifyLimit: classifyLimitSignal, limitOf: limits.limitOf }),
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    log: (l) => lines.push(l),
    warn: () => {},
  });
  /** An event reaches the usage-stop engine, then the supervisor, in the order index.mjs's observeLifecycleEvent calls them. */
  const event = (evt) => {
    usage.observeEvent(evt);
    sup.observeEvent(evt);
  };
  return { clock, delivered, lines, event };
}

// the body the night's Codex refusals carried (secrets stripped): the reset is `resets_at`, epoch seconds
const quotaError = (resetsAtMs) => ({ name: "ApiError", data: { message: "The usage limit has been reached", statusCode: 429, type: "provider.quota", responseBody: JSON.stringify({ type: "error", error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "pro", resets_at: Math.round(resetsAtMs / 1000), resets_in_seconds: 3 * 3600 } }) } });

test("a chat whose own plan refused the turn is woken at the reset time the body names, never before (AC-C4)", async () => {
  const s = stack();
  s.event({ type: "session.next.step.ended", properties: { sessionID: LEAD, providerID: "openai", modelID: "gpt-6.2-sol", tokens: {} } });
  s.event({ type: "session.status", properties: { sessionID: LEAD, status: { type: "busy" } } });
  s.event({ type: "session.error", properties: { sessionID: LEAD, error: quotaError(s.clock.now() + 3 * HOUR) } });
  s.event({ type: "session.status", properties: { sessionID: LEAD, status: { type: "idle" } } });
  await s.clock.advance(3 * HOUR - 5 * MIN);
  assert.equal(s.delivered.length, 0, "not before the reset");
  await s.clock.advance(10 * MIN);
  assert.equal(s.delivered.length, 1);
  assert.match(s.delivered[0].text, /^Keep going\. The last turn stopped \(the Codex plan is at its limit\); the limit has been reset\./);
  assert.equal("model" in s.delivered[0], false, "the chat's own model runs it");
  assert.match(s.lines[0], /^\[supervise\] wake session=ses_lead class=limit attempt=1\/3/);
});

test("a plan limit whose provider the box never saw a step of has no known reset: the user is told once, the chat is not woken (control)", async () => {
  const s = stack();
  s.event({ type: "session.status", properties: { sessionID: LEAD, status: { type: "busy" } } });
  s.event({ type: "session.error", properties: { sessionID: LEAD, error: quotaError(s.clock.now() + 3 * HOUR) } });
  s.event({ type: "session.status", properties: { sessionID: LEAD, status: { type: "idle" } } });
  await s.clock.advance(4 * HOUR);
  assert.equal(s.delivered.length, 0, "no mantaConversation in this stack: reported through notify, never a wake");
  assert.match(s.lines[0], /^\[supervise\] escalate session=ses_lead to=notify reason=unrecoverable$/);
});
