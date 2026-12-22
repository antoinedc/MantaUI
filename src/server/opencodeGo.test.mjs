// opencodeGo.test.mjs — OpenCode Go as a connectable subscription: its usage
// adapter, its cap classifier and the enrolment path (docs/superpowers/specs/
// 2026-12-17-opencode-go-subscription.md §10). Injected I/O only.
//
// The Go API payloads in ./fixtures/opencodeGo/ were captured from the real API
// on 2026-12-17 (usage 200, and the 401 for a bad key). The 429 cap envelope has
// not been captured, so the cap tests use the spec's shape in every plausible
// place and never rely on one layout.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { opencodeGoAdapter } from "./usageAdapters/opencodeGo.mjs";
import { kimiAdapter } from "./usageAdapters/kimi.mjs";
import { createUsagePoller, adapterForProviderID, providerIDForAdapter } from "./usage.mjs";
import { classifyUsageStopped, classifyLimitSignal, decideUsageEnrolment, isMeterExemptModel, STOP_STRINGS } from "./usageStopper.mjs";
import { createUsageStopEngine } from "./usageStopEnroll.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/opencodeGo/${name}`, import.meta.url), "utf8"));
const USAGE_OK = fixture("usage.json");
const UNAUTHORIZED = fixture("unauthorized.json");
const FAKE_KEY = "oc_sk_FAKE_KEY_do_not_log_0123456789";

const res = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
  json: async () => {
    if (body === undefined) throw new SyntaxError("Unexpected end of JSON input");
    return body;
  },
});

const usageWith = (over) => ({
  usage: {
    rolling: { ...USAGE_OK.usage.rolling },
    weekly: { ...USAGE_OK.usage.weekly },
    monthly: { ...USAGE_OK.usage.monthly },
    ...over,
  },
});

const fetchGo = (response, calls = []) =>
  opencodeGoAdapter.fetch({
    readKey: async () => FAKE_KEY,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return typeof response === "function" ? response() : response;
    },
  });

// ---------------------------------------------------------------------------
// Usage adapter (FR-004, AC5)
// ---------------------------------------------------------------------------

test("opencode-go adapter: the live usage payload becomes three windows, shortest first, with percent and reset", async () => {
  const calls = [];
  const body = usageWith({
    rolling: { status: "ok", percent: 30, resetsAt: "2026-12-17T06:27:59.656Z" },
    weekly: { status: "ok", percent: 55.4, resetsAt: "2026-12-21T00:00:00.000Z" },
    monthly: { status: "ok", percent: 12, resetsAt: "2027-01-10T22:34:18.000Z" },
  });
  const snap = await fetchGo(res(200, body), calls);
  assert.equal(snap.provider, "opencode-go");
  assert.equal(snap.kind, "subscription");
  assert.equal("exhausted" in snap, false);
  assert.deepEqual(
    snap.windows.map((w) => [w.kind, w.pct, w.resetsAt]),
    [
      ["session", 30, Date.parse("2026-12-17T06:27:59.656Z")],
      ["weekly", 55, Date.parse("2026-12-21T00:00:00.000Z")],
      ["monthly", 12, Date.parse("2027-01-10T22:34:18.000Z")],
    ],
  );
  assert.deepEqual(snap.windows.map((w) => w.label), ["5h", "7d", "monthly"]);
  // The real call: the documented endpoint, the stored key as a Bearer token.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://opencode.ai/inference/go/v1/usage");
  assert.deepEqual(calls[0].init.headers, { Authorization: `Bearer ${FAKE_KEY}` });
});

test("opencode-go adapter: the captured live sample (all at 0%) reads as three 0% windows, not exhausted", async () => {
  const snap = await fetchGo(res(200, USAGE_OK));
  assert.deepEqual(snap.windows.map((w) => [w.kind, w.pct]), [["session", 0], ["weekly", 0], ["monthly", 0]]);
  assert.equal("exhausted" in snap, false);
});

test("opencode-go adapter: a window reported rate-limited marks the provider exhausted and reads 100 (even when its percent is lower)", async () => {
  const snap = await fetchGo(res(200, usageWith({ weekly: { status: "rate-limited", percent: 62, resetsAt: "2026-12-21T00:00:00.000Z" } })));
  assert.equal(snap.exhausted, true);
  assert.equal(snap.windows.find((w) => w.kind === "weekly").pct, 100, "the resume gate reads percent, so a blocked window must not look recovered");
  assert.equal(snap.windows.find((w) => w.kind === "session").pct, 0);
});

test("opencode-go adapter: a window at 100% marks the provider exhausted", async () => {
  const snap = await fetchGo(res(200, usageWith({ monthly: { status: "ok", percent: 100, resetsAt: "2027-01-10T22:34:18.000Z" } })));
  assert.equal(snap.exhausted, true);
});

test("opencode-go adapter: a 401 throws an error carrying status 401 and the provider's message, never the key", async () => {
  await assert.rejects(fetchGo(res(401, UNAUTHORIZED)), (e) => {
    assert.equal(e.status, 401);
    assert.match(e.message, /Unauthorized/);
    assert.ok(!e.message.includes(FAKE_KEY));
    return true;
  });
  // A 401 with no body at all (the spec's other documented shape) is still a 401.
  await assert.rejects(fetchGo(res(401, undefined)), (e) => e.status === 401);
});

test("opencode-go adapter: a 403 EntitlementError throws status 403 with the provider's own message", async () => {
  const body = { type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } };
  await assert.rejects(fetchGo(res(403, body)), (e) => {
    assert.equal(e.status, 403);
    assert.match(e.message, /OpenCode Go subscription required\./);
    assert.equal(e.providerMessage, "OpenCode Go subscription required.");
    return true;
  });
});

test("opencode-go adapter: a 5xx (even with a non-JSON body) throws with its status and retry-after", async () => {
  await assert.rejects(fetchGo(res(503, undefined, { "retry-after": "30" })), (e) => {
    assert.equal(e.status, 503);
    assert.equal(e.retryAfterMs, 30000);
    return true;
  });
});

test("opencode-go adapter: a 200 with no usable meters throws instead of reporting an empty or 0% reading", async () => {
  await assert.rejects(fetchGo(res(200, { usage: {} })), /no usage meters/);
  await assert.rejects(fetchGo(res(200, { somethingElse: true })), /no usage meters/);
});

test("opencode-go adapter: no stored key → inactive, and fetch never calls the network", async () => {
  assert.equal(await opencodeGoAdapter.detect({ readKey: async () => "" }), false);
  assert.equal(await opencodeGoAdapter.detect({ readKey: async () => null }), false);
  assert.equal(await opencodeGoAdapter.detect({ readKey: async () => FAKE_KEY }), true);
  let called = 0;
  await assert.rejects(
    opencodeGoAdapter.fetch({ readKey: async () => "", fetchImpl: async () => (called++, res(200, USAGE_OK)) }),
    /no OpenCode Go API key/,
  );
  assert.equal(called, 0);
});

test("opencode-go adapter: ids — adapter id and opencode provider id are both \"opencode-go\" and map both ways", async () => {
  assert.equal(opencodeGoAdapter.id, "opencode-go");
  assert.deepEqual(opencodeGoAdapter.providerIDs, ["opencode-go"]);
  assert.equal(opencodeGoAdapter.reportsHealth, true, "Go reports its 401 / 403 to the account health");
  assert.equal(kimiAdapter.reportsHealth, undefined, "Kimi does not (its usage endpoint's 403 is not a model refusal)");
  assert.equal(adapterForProviderID("opencode-go"), "opencode-go");
  assert.equal(await providerIDForAdapter("opencode-go"), "opencode-go");
});

test("opencode-go poller: a failed read keeps the last reading (carried forward) — it never becomes 0% or vanishes", async () => {
  let next = res(200, usageWith({ weekly: { status: "ok", percent: 71, resetsAt: "2099-01-01T00:00:00.000Z" } }));
  const adapter = {
    ...opencodeGoAdapter,
    detect: async () => true,
    fetch: (deps) => opencodeGoAdapter.fetch({ ...deps, readKey: async () => FAKE_KEY }),
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const poller = createUsagePoller({
      adapters: [adapter],
      fetchImpl: async () => next,
      now: () => Date.parse("2026-12-17T00:00:00Z"),
    });
    await poller.tick();
    const first = poller.snapshots[0];
    assert.equal(first.windows.find((w) => w.kind === "weekly").pct, 71);
    next = res(503, undefined);
    await poller.tick();
    assert.equal(poller.snapshots.length, 1);
    assert.equal(poller.snapshots[0].windows.find((w) => w.kind === "weekly").pct, 71, "the old reading, not 0%");
  } finally {
    console.warn = warn;
  }
});

// ---------------------------------------------------------------------------
// Cap classifier (FR-005, AC7)
// ---------------------------------------------------------------------------

const GO_BODY = (limitName) =>
  JSON.stringify({ type: "error", error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" }, metadata: { limitName } });

test("opencode-go cap: the cap wording enrols, in any case, from the error name OR the message", () => {
  for (const [name, message] of [
    ["GoUsageLimitError", "whatever"],
    ["ApiError", "Go usage limit exceeded"],
    ["ApiError", "GO USAGE LIMIT EXCEEDED"],
    ["goUsageLimitError", ""],
  ]) {
    assert.equal(classifyUsageStopped({ provider: "opencode-go", errorName: name, errorMessage: message }).enrolled, true, `${name} / ${message}`);
  }
});

test("opencode-go cap: the cap type found only in the response body still enrols (opencode keeps the body apart from its message)", () => {
  const r = classifyUsageStopped({
    provider: "opencode-go",
    errorName: "ApiError",
    errorMessage: "Too Many Requests",
    error: { name: "ApiError", data: { message: "Too Many Requests", statusCode: 429, responseBody: GO_BODY("weekly") } },
  });
  assert.equal(r.enrolled, true);
});

test("opencode-go cap: limitName names the window, wherever the body or metadata carries it; no limitName → no window", () => {
  const cases = [
    ["weekly", "weekly"],
    ["monthly", "monthly"],
    ["rolling", "session"],
    ["5-hour", "session"],
    ["five_hour", "session"],
    ["Weekly", "weekly"],
  ];
  for (const [limitName, window] of cases) {
    const inBody = classifyUsageStopped({
      provider: "opencode-go",
      errorName: "ApiError",
      errorMessage: "Go usage limit exceeded",
      error: { data: { responseBody: GO_BODY(limitName) } },
    });
    assert.equal(inBody.window, window, `body limitName=${limitName}`);
    const inMetadata = classifyUsageStopped({
      provider: "opencode-go",
      errorName: "ApiError",
      errorMessage: "Go usage limit exceeded",
      error: { data: { metadata: { limitName } } },
    });
    assert.equal(inMetadata.window, window, `metadata limitName=${limitName}`);
  }
  const none = classifyUsageStopped({ provider: "opencode-go", errorName: "ApiError", errorMessage: "Go usage limit exceeded", error: { data: {} } });
  assert.deepEqual(none, { enrolled: true, window: null });
  const unknown = classifyUsageStopped({
    provider: "opencode-go",
    errorName: "ApiError",
    errorMessage: "Go usage limit exceeded",
    error: { data: { responseBody: GO_BODY("fortnightly") } },
  });
  assert.equal(unknown.window, null);
});

test("opencode-go cap: a plain 429, the free-model limit, a missing entitlement and an overload never enrol", () => {
  const FREE = "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go";
  const FREE_BODY = JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: FREE } });
  const cases = [
    { name: "plain 429", errorName: "ApiError", errorMessage: "Too Many Requests", error: { data: { statusCode: 429 } } },
    { name: "free limit (captured real message)", errorName: "ApiError", errorMessage: FREE, error: { data: { statusCode: 429, responseBody: FREE_BODY } } },
    { name: "free limit, type only in the body", errorName: "ApiError", errorMessage: "Limit reached", error: { data: { responseBody: FREE_BODY } } },
    { name: "entitlement", errorName: "EntitlementError", errorMessage: "OpenCode Go subscription required.", error: { data: { statusCode: 403 } } },
    { name: "overloaded", errorName: "ApiError", errorMessage: "Overloaded", error: { data: { statusCode: 529 } } },
    // A negative beats a positive: an entitlement body that also quotes the cap wording.
    { name: "mixed", errorName: "ApiError", errorMessage: "Go usage limit exceeded", error: { data: { responseBody: '{"error":{"type":"EntitlementError"}}' } } },
  ];
  for (const c of cases) {
    assert.equal(classifyUsageStopped({ provider: "opencode-go", ...c }).enrolled, false, c.name);
  }
});

test("opencode-go cap: a plain 429 is still a limit SIGNAL (the throttle), a Go cap is a refusal, a 403 is neither", () => {
  assert.deepEqual(
    classifyLimitSignal({ provider: "opencode-go", errorName: "ApiError", errorMessage: "Too Many Requests", error: { httpStatus: 429 } }),
    { kind: "rate-limit" },
  );
  assert.deepEqual(
    classifyLimitSignal({ provider: "opencode-go", errorName: "ApiError", errorMessage: "Go usage limit exceeded", error: { httpStatus: 429 } }),
    { kind: "refusal" },
  );
  assert.equal(
    classifyLimitSignal({ provider: "opencode-go", errorName: "EntitlementError", errorMessage: "OpenCode Go subscription required.", error: { httpStatus: 403 } }),
    null,
  );
});

test("the other providers' classifier tables are untouched by the Go entry (no body matching, same wordings)", () => {
  assert.equal(STOP_STRINGS.claude.inBody, undefined);
  assert.equal(STOP_STRINGS.codex.inBody, undefined);
  assert.equal(STOP_STRINGS.kimi.inBody, undefined);
  // A Claude refusal wording that appears only in a response body is still not matched.
  assert.equal(
    classifyUsageStopped({ provider: "claude", errorName: "Error", errorMessage: "x", error: { data: { responseBody: "you've hit your weekly limit" } } }).enrolled,
    false,
  );
});

// ---------------------------------------------------------------------------
// Enrolment through the stream engine (AC7)
// ---------------------------------------------------------------------------

function harness({ atLimit = false } = {}) {
  const upserts = [];
  const signals = [];
  const engine = createUsageStopEngine({
    upsert: async (input) => upserts.push(input),
    recheckAtLimit: async () => atLimit,
    onLimitSignal: (s) => signals.push(s),
    now: () => 1234,
  });
  engine.observeEvent({
    type: "session.next.step.ended",
    properties: { sessionID: "s1", providerID: "opencode-go", modelID: "glm-5.3", tokens: { cache: { read: 10, write: 5 } } },
  });
  return { engine, upserts, signals };
}

const failed = (error) => ({ type: "session.error", properties: { sessionID: "s1", error } });

const silently = async (fn) => {
  const log = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = log;
  }
};

test("a Go cap error on a Go model enrols the conversation as stopped, on the go adapter, with the window from limitName", async () => {
  const { engine, upserts } = harness();
  await silently(() =>
    engine.observeEvent(
      failed({ name: "ApiError", data: { message: "Go usage limit exceeded", statusCode: 429, isRetryable: true, responseBody: GO_BODY("weekly"), type: "provider.quota" } }),
    ),
  );
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].provider, "opencode-go");
  assert.equal(upserts[0].model, "glm-5.3");
  assert.equal(upserts[0].window, "weekly");
  assert.equal(upserts[0].conversation, "s1");
});

test("a plain 429 on a Go model signals a limit but does not enrol when the Go meter has room", async () => {
  const { engine, upserts, signals } = harness({ atLimit: false });
  await silently(() => engine.observeEvent(failed({ name: "ApiError", data: { message: "Too Many Requests", statusCode: 429 } })));
  assert.equal(upserts.length, 0);
  assert.deepEqual(signals.map((s) => s.kind), ["rate-limit"]);
});

test("FreeUsageLimitError and EntitlementError never enrol, even when the Go meter reads at its limit", async () => {
  const FREE = "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go";
  for (const error of [
    { name: "ApiError", data: { message: FREE, statusCode: 429, responseBody: JSON.stringify({ error: { type: "FreeUsageLimitError", message: FREE } }), type: "provider.quota" } },
    { name: "ApiError", data: { message: "OpenCode Go subscription required.", statusCode: 403, responseBody: JSON.stringify({ type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } }) } },
  ]) {
    const { engine, upserts } = harness({ atLimit: true });
    await silently(() => engine.observeEvent(failed(error)));
    assert.equal(upserts.length, 0, error.data.message);
  }
});

// ---------------------------------------------------------------------------
// A free Go model keeps working at the cap: the meter alone never enrols it
// ---------------------------------------------------------------------------

test("isMeterExemptModel: only Go models whose id ends -free", () => {
  assert.equal(isMeterExemptModel("opencode-go", "cat-jam-free"), true);
  assert.equal(isMeterExemptModel("opencode-go", "iceman-contributor-free"), true);
  for (const [provider, model] of [["opencode-go", "glm-5.3"], ["opencode-go", "free-ish"], ["opencode-go", undefined], ["kimi", "x-free"], ["claude", "x-free"]]) {
    assert.equal(isMeterExemptModel(provider, model), false, `${provider}/${model}`);
  }
});

test("decideUsageEnrolment: the meter enrols unless it does not apply to the model; a wording match always enrols", () => {
  const none = { enrolled: false };
  assert.deepEqual(decideUsageEnrolment({ match: none, atLimit: true }), { enrol: true, window: null });
  assert.deepEqual(decideUsageEnrolment({ match: none, atLimit: true, meterApplies: false }), { enrol: false });
  assert.deepEqual(decideUsageEnrolment({ match: { enrolled: true, window: "weekly" }, atLimit: false, meterApplies: false }), { enrol: true, window: "weekly" });
});

test("Go at its cap: an unrelated failure on a free Go model is not recorded as stopped by the plan limit; on a paid Go model it is", async () => {
  for (const [modelID, enrols] of [["cat-jam-free", false], ["glm-5.3", true]]) {
    const upserts = [];
    const engine = createUsageStopEngine({ upsert: async (r) => void upserts.push(r), recheckAtLimit: async () => true, now: () => 1 });
    engine.observeEvent({ type: "session.next.step.ended", properties: { sessionID: "s1", providerID: "opencode-go", modelID, tokens: {} } });
    await silently(() => engine.observeEvent(failed({ name: "ApiError", data: { message: "Bad gateway from upstream", statusCode: 502 } })));
    assert.equal(upserts.length, enrols ? 1 : 0, modelID);
  }
});
