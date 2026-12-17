// providerLimits.test.mjs — the shared limit fact (spec 2026-12-17 §4.L). The refusal body is the real one of the night of 16 → 17 Dec (Codex, plan
// at 100 % until 21 Dec 23:02 Paris), with nothing secret in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createProviderLimits, formatResetTime, parseResetsAt } from "./providerLimits.mjs";
import { createUsageStopEngine } from "./usageStopEnroll.mjs";

const RESETS_S = 1797890532; // 21 Dec 2026 22:02:12 UTC
const REAL_BODY = JSON.stringify({ type: "error", error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "pro", resets_at: RESETS_S, eligible_promo: null, limit_window_minutes: 10080, resets_in_seconds: 386402 }, status_code: 429, headers: { "X-Codex-Active-Limit": "premium", "X-Codex-Primary-Used-Percent": "100", "X-Codex-Primary-Reset-After-Seconds": "386403", "X-Codex-Primary-Reset-At": String(RESETS_S), "X-Codex-Secondary-Reset-At": "" } });
const NOW = (RESETS_S - 386_402) * 1000; // the moment the refusal was read (resets_in_seconds before the reset)
const quotaError = (body = REAL_BODY) => ({ name: "ApiError", data: { message: "The usage limit has been reached", responseBody: body, type: "provider.quota" } });
const ADAPTERS = { openai: "codex", anthropic: "claude" };

function make(extra = {}) {
  const w = { now: NOW, windows: null };
  const limits = createProviderLimits({ adapterForProviderID: (p) => ADAPTERS[p] ?? null, windowsOf: () => w.windows, now: () => w.now, ...extra });
  return { w, limits };
}

test("the reset time comes from the refusal's own body: resets_at, else resets_in_seconds, else the Codex headers; a past or absurd time is not trusted", () => {
  assert.equal(parseResetsAt(quotaError(), NOW), RESETS_S * 1000);
  assert.equal(parseResetsAt(quotaError(JSON.stringify({ error: { resets_in_seconds: 600 } })), NOW), NOW + 600_000);
  assert.equal(parseResetsAt(quotaError(JSON.stringify({ headers: { "X-Codex-Primary-Reset-At": String(RESETS_S) } })), NOW), RESETS_S * 1000);
  assert.equal(parseResetsAt({ response: { body: REAL_BODY } }, NOW), RESETS_S * 1000, "the body can sit under response.body (the raw V2 error)");
  assert.equal(parseResetsAt(quotaError(JSON.stringify({ error: { resets_at: RESETS_S } })), RESETS_S * 1000 + 1), null, "already past");
  assert.equal(parseResetsAt(quotaError(JSON.stringify({ error: { resets_at: RESETS_S * 1000 * 1000 } })), NOW), null, "years away is a mis-parse");
  assert.equal(parseResetsAt(quotaError("not json"), NOW), null);
  assert.equal(parseResetsAt({ data: { message: "x" } }, NOW), null);
});

test("AC-L1: a first-call plan-limit refusal with resets_at makes the provider limited until that time, and the session is enrolled as stopped by a plan limit", async () => {
  const { limits } = make();
  const upserts = [];
  const engine = createUsageStopEngine({
    upsert: async (input) => upserts.push(input),
    recheckAtLimit: async () => false, // the meter says nothing: the refusal alone must do it
    limits,
    // the session never produced a step event: its model comes from its task's record
    resolveModel: async (sid) => (sid === "ses_task" ? { providerID: "openai", modelID: "gpt-6.2-sol" } : null),
    now: () => NOW,
  });
  assert.deepEqual(limits.limitOf("openai"), { limited: false });
  await engine.observeEvent({ type: "session.error", properties: { sessionID: "ses_task", error: quotaError() } });
  const l = limits.limitOf("openai");
  assert.deepEqual([l.limited, l.resetsAt, l.source, l.provider, l.label], [true, RESETS_S * 1000, "refusal", "codex", "Codex"]);
  assert.equal(limits.limitOf("anthropic").limited, false, "another provider is untouched");
  assert.equal(upserts.length, 1, "enrolled in the stopped record");
  assert.deepEqual([upserts[0].conversation, upserts[0].provider, upserts[0].model], ["ses_task", "codex", "gpt-6.2-sol"]);
  // a session whose provider can't be told (no step event, no record) is still out of scope
  await engine.observeEvent({ type: "session.error", properties: { sessionID: "ses_unknown", error: quotaError() } });
  assert.equal(upserts.length, 1);
});

test("a limit is recorded only when a reset time is known; a plain throttle or an auth failure records nothing", () => {
  const { limits } = make();
  assert.equal(limits.noteFailure({ adapterId: "codex", errorName: "ApiError", errorMessage: "The usage limit has been reached", error: { data: { message: "x" } } }), null, "a limit with no reset time: today's retries stand");
  assert.equal(limits.noteFailure({ adapterId: "codex", errorName: "ApiError", errorMessage: "Provider request failed with HTTP 401", error: { httpStatus: 401, data: { responseBody: REAL_BODY } } }), null);
  assert.equal(limits.noteFailure({ adapterId: "codex", errorName: "ApiError", errorMessage: "The server is overloaded", error: { data: { responseBody: REAL_BODY } } }), null, "overload is never a limit");
  assert.equal(limits.limitOf("openai").limited, false);
});

test("the poller's window at 100 % says the same, and names its reset time; a model-scoped window limits only its model; a stale reading says nothing", () => {
  const { w, limits } = make();
  const reset = NOW + 3 * 3_600_000;
  w.windows = { fetchedAt: NOW, windows: [{ kind: "weekly", pct: 100, resetsAt: reset }] };
  assert.deepEqual([limits.limitOf("openai").limited, limits.limitOf("openai").resetsAt, limits.limitOf("openai").source], [true, reset, "meter"]);
  w.windows = { fetchedAt: NOW, windows: [{ kind: "weekly", pct: 100, resetsAt: reset, models: ["fable"] }] };
  assert.equal(limits.limitOf("anthropic", null, "claude-opus-5-5").limited, false);
  assert.equal(limits.limitOf("anthropic", null, "claude-fable-5").limited, true);
  w.windows = { fetchedAt: NOW - 31 * 60_000, windows: [{ kind: "weekly", pct: 100, resetsAt: reset }] };
  assert.equal(limits.limitOf("openai").limited, false, "an old reading is not now");
  // the refusal with no reset time of its own falls back to the meter's window
  w.windows = { fetchedAt: NOW, windows: [{ kind: "weekly", pct: 100, resetsAt: reset }] };
  const l = limits.noteFailure({ adapterId: "codex", errorName: "ApiError", errorMessage: "The usage limit has been reached", error: { data: { message: "x" } } });
  assert.equal(l.resetsAt, reset);
});

test("a refusal's entry stops counting at its reset time, when a later poller reading is under 100 %, or when a call on the provider goes through", async () => {
  const { w, limits } = make();
  limits.noteFailure({ adapterId: "codex", errorName: "ApiError", errorMessage: "The usage limit has been reached", error: quotaError() });
  assert.equal(limits.limitOf("openai").limited, true);
  w.now = RESETS_S * 1000 - 1;
  assert.equal(limits.limitOf("openai").limited, true, "right up to the reset");
  w.now = RESETS_S * 1000;
  assert.equal(limits.limitOf("openai").limited, false, "at the reset time the next call tests it again");
  // a reading taken after the refusal that says the plan has room
  w.now = NOW;
  limits.noteFailure({ adapterId: "codex", errorName: "ApiError", errorMessage: "The usage limit has been reached", error: quotaError() });
  w.windows = { fetchedAt: NOW - 1, windows: [{ kind: "weekly", pct: 40, resetsAt: NOW + 1e9 }] };
  assert.equal(limits.limitOf("openai").limited, true, "a reading taken BEFORE the refusal does not contradict it");
  w.windows = { fetchedAt: NOW + 1, windows: [{ kind: "weekly", pct: 40, resetsAt: NOW + 1e9 }] };
  assert.equal(limits.limitOf("openai").limited, false);
  // a step that went through
  limits.noteFailure({ adapterId: "codex", errorName: "ApiError", errorMessage: "The usage limit has been reached", error: quotaError() });
  w.windows = null;
  const engine = createUsageStopEngine({ upsert: async () => {}, recheckAtLimit: async () => false, limits });
  engine.observeEvent({ type: "session.next.step.ended", properties: { sessionID: "s", providerID: "openai", modelID: "gpt-6.2-sol" } });
  assert.equal(limits.limitOf("openai").limited, false);
});

test("limitOfJob: a failed task whose own error reads as a plan limit on a limited provider; a stall, an auth failure or another provider is never blamed on the plan", () => {
  const { limits } = make();
  limits.noteFailure({ adapterId: "codex", errorName: "ApiError", errorMessage: "The usage limit has been reached", error: quotaError() });
  const job = (patch) => ({ status: "failed", model: "openai/gpt-6.2-sol", error: "The usage limit has been reached", ...patch });
  assert.equal(limits.limitOfJob(job({}))?.resetsAt, RESETS_S * 1000);
  assert.equal(limits.limitOfJob(job({ error: "the run was cut off — opencode stopped before it finished" })), null);
  assert.equal(limits.limitOfJob(job({ error: "Provider request failed with HTTP 401" })), null);
  assert.equal(limits.limitOfJob(job({ model: "anthropic/claude-sonnet-5-5" })), null);
  assert.equal(limits.limitOfJob(job({ status: "done" })), null);
  assert.equal(limits.limitOfJob(job({ model: undefined })), null);
});

test("the reset time is told in the box's time zone, as 'Mon 21 Dec 23:02'", () => {
  assert.equal(formatResetTime(RESETS_S * 1000, "Europe/Paris"), "Mon 21 Dec 23:02");
  assert.equal(formatResetTime(RESETS_S * 1000, "UTC"), "Mon 21 Dec 22:02");
});

test("a free model is never plan-limited: no refusal on it is recorded and the meter's 100 % does not apply to it, while a paid model of the same plan is", () => {
  const { w, limits } = make();
  const reset = NOW + 3 * 3_600_000;
  w.windows = { fetchedAt: NOW, windows: [{ kind: "weekly", pct: 100, resetsAt: reset }] };
  assert.equal(limits.limitOf("opencode-go", null, "glm-5-free").limited, false);
  assert.equal(limits.limitOf("opencode-go", null, "glm-5").limited, true);
  const refusal = { name: "ApiError", httpStatus: 429, data: { message: "Too Many Requests", responseBody: JSON.stringify({ error: { resets_in_seconds: 600 } }) } };
  w.windows = null;
  assert.equal(limits.noteFailure({ adapterId: "opencode-go", errorName: "ApiError", errorMessage: "Too Many Requests", error: refusal, modelID: "glm-5-free" }), null, "a refusal on a free model records nothing");
  assert.equal(limits.limitOf("opencode-go", null, "glm-5").limited, false);
  assert.equal(limits.noteFailure({ adapterId: "opencode-go", errorName: "ApiError", errorMessage: "Too Many Requests", error: refusal, modelID: "glm-5" })?.limited, true);
  assert.equal(limits.limitOf("opencode-go", null, "glm-5-free").limited, false, "even with the paid model's wall on record");
  assert.equal(limits.limitOfModel("opencode-go/glm-5-free").limited, false);
});

test("a fresh poller reading under 100 % says room (with when it was taken); no reading, or an old one, says nothing: never room", () => {
  const { w, limits } = make();
  assert.deepEqual(limits.limitOf("openai"), { limited: false }, "no reading");
  w.windows = { fetchedAt: NOW - 1000, windows: [{ kind: "weekly", pct: 40, resetsAt: NOW + 1e9 }] };
  assert.deepEqual(limits.limitOf("openai"), { limited: false, roomAt: NOW - 1000 });
  w.windows = { fetchedAt: NOW - 31 * 60_000, windows: [{ kind: "weekly", pct: 40, resetsAt: NOW + 1e9 }] };
  assert.deepEqual(limits.limitOf("openai"), { limited: false }, "an old reading");
});
