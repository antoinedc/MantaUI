import { test } from "node:test";
import assert from "node:assert/strict";
import { parseResetDurationMs, quotaRefusalOf, MAX_QUOTA_RESET_MS } from "./quotaRefusal.mjs";
import { errorFromV2 } from "../shared/opencodeV2.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIN = 60_000;

// What OpenCode Go's gateway really answers with (copied from a failed turn in
// this box's opencode history, 18 Dec 2026, workspace id shortened): HTTP 429,
// `error.type` GoUsageLimitError, `metadata.limitName`, the reset in the text.
const wording = (window, reset) =>
  `OpenCode Go usage limit reached (${window}, resets in ${reset}). To keep going now, turn on Use balance at https://opencode.ai/console/org_X/go?use_balance=1 (it switches back to your Go allowance when the limit resets).`;
const goBody = (message, limitName) =>
  JSON.stringify({
    type: "error",
    error: { type: "GoUsageLimitError", message },
    metadata: { workspace: "org_X", limitName, product: "go-plus", action: { kind: "extra_usage", url: "https://opencode.ai/console/org_X/go?use_balance=1" } },
  });
const WEEKLY = wording("weekly", "2d 22h");

// The V1 shape the box folds every error to; `over` replaces fields of `data`.
const goError = (over = {}) => ({
  name: "ApiError",
  data: { message: WEEKLY, statusCode: 429, isRetryable: true, responseBody: goBody(WEEKLY, "weekly"), ...over },
});

test("parseResetDurationMs reads every spelling the provider's gateway and its clients use", () => {
  assert.equal(parseResetDurationMs("2d 14h"), 2 * DAY + 14 * HOUR);
  assert.equal(parseResetDurationMs("2 days"), 2 * DAY);
  assert.equal(parseResetDurationMs("1 day 3 hours"), DAY + 3 * HOUR);
  assert.equal(parseResetDurationMs("5hr 56min"), 5 * HOUR + 56 * MIN);
  assert.equal(parseResetDurationMs("12min"), 12 * MIN);
  assert.equal(parseResetDurationMs("soon"), null);
  assert.equal(parseResetDurationMs(""), null);
  assert.equal(parseResetDurationMs(undefined), null);
});

test("a Go weekly refusal: the whole account is out until the reset the text states", () => {
  assert.deepEqual(quotaRefusalOf(goError()), { resetInMs: 2 * DAY + 22 * HOUR, window: "weekly" });
});

test("a real V2 turn error (type provider.quota, status, body; no headers) is recognised after the box's V1 fold", () => {
  const v2 = { type: "provider.quota", message: WEEKLY, status: 429, response: { body: goBody(WEEKLY, "weekly") } };
  assert.deepEqual(quotaRefusalOf(errorFromV2(v2)), { resetInMs: 2 * DAY + 22 * HOUR, window: "weekly" });
});

test("the wording alone is enough when no body reaches us: the real text names the window and the reset", () => {
  const byText = (message) => quotaRefusalOf({ name: "ApiError", data: { message, statusCode: 429 } });
  assert.deepEqual(byText(WEEKLY), { resetInMs: 2 * DAY + 22 * HOUR, window: "weekly" });
  assert.deepEqual(byText(wording("5-hour", "3h 23m")), { resetInMs: 3 * HOUR + 23 * MIN, window: "5 hour" });
  assert.deepEqual(byText(wording("monthly", "20d 4h")), { resetInMs: 20 * DAY + 4 * HOUR, window: "monthly" });
});

test("the older wording (\"Weekly usage limit reached. Resets in 2d 14h.\") is still read", () => {
  const msg = "Weekly usage limit reached. Resets in 2d 14h.";
  assert.deepEqual(
    quotaRefusalOf({ name: "ApiError", data: { message: msg, statusCode: 429 } }),
    { resetInMs: 2 * DAY + 14 * HOUR, window: "weekly" },
  );
});

test("the window comes from the body's limitName when there is one", () => {
  const five = wording("5-hour", "55m");
  assert.deepEqual(
    quotaRefusalOf(goError({ message: five, responseBody: goBody(five, "5 hour") })),
    { resetInMs: 55 * MIN, window: "5 hour" },
  );
});

test("the Retry-After header, when the error carries it, is the exact reset and beats the rounded text", () => {
  const r = quotaRefusalOf(goError({ responseHeaders: { "retry-after": "222591" } }));
  assert.deepEqual(r, { resetInMs: 222_591_000, window: "weekly" });
});

test("not a quota-with-a-reset: a plain 429, a free-tier refusal with no reset, another status, no error", () => {
  assert.equal(quotaRefusalOf({ name: "ApiError", data: { message: "Rate limit exceeded. Please try again later.", statusCode: 429 } }), null);
  assert.equal(
    quotaRefusalOf({ name: "ApiError", data: { message: "Free usage limit reached. Free models work in OpenCode", statusCode: 429, responseBody: JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } }) } }),
    null,
  );
  assert.equal(quotaRefusalOf(goError({ statusCode: 500 })), null);
  assert.equal(quotaRefusalOf(goError({ statusCode: undefined })), null);
  assert.equal(quotaRefusalOf(undefined), null);
  // A Go refusal whose text has no readable reset and no header: nothing to hold the account for.
  const bare = "OpenCode Go usage limit reached (weekly).";
  assert.equal(quotaRefusalOf(goError({ message: bare, responseBody: goBody(bare, "weekly") })), null);
});

test("a stated reset beyond the cap is held for the cap, never longer (a mis-parse cannot park an account for years)", () => {
  const msg = wording("monthly", "900d");
  assert.equal(quotaRefusalOf(goError({ message: msg, responseBody: goBody(msg, "monthly") })).resetInMs, MAX_QUOTA_RESET_MS);
});

test("an unparseable body is ignored, the message still decides", () => {
  const r = quotaRefusalOf(goError({ responseBody: "<html>502</html>" }));
  assert.deepEqual(r, { resetInMs: 2 * DAY + 22 * HOUR, window: "weekly" });
});

// #109 guard: for Claude, Codex and Kimi the METER holds the plan until its reset, per seat
// and per model; the refusal text holds the whole account only for Go (whose refusal states
// its reset; Go has a meter too since #1942 and the two agree). Claude and Codex seats share
// one providerID, so an account hold from their refusals would park seats that still have room.
test("a Claude, Codex or Kimi refusal never gives an account hold", async () => {
  const { STOP_STRINGS } = await import("./usageStopper.mjs");
  // A provider added to the stop wordings must be placed on one side of this guard on purpose.
  assert.deepEqual(Object.keys(STOP_STRINGS).sort(), ["claude", "codex", "kimi", "opencode-go"]);
  const wordings = Object.entries(STOP_STRINGS)
    .filter(([provider]) => provider !== "opencode-go")
    .flatMap(([provider, t]) => t.positive.map((p) => [provider, p.match]));
  assert.deepEqual([...new Set(wordings.map(([p]) => p))].sort(), ["claude", "codex", "kimi"]);
  const headers = [
    {},
    { "retry-after": "7200" },
    { "x-codex-primary-reset-after-seconds": "222591" },
    { "anthropic-ratelimit-unified-reset": "1798000000" },
  ];
  for (const [provider, match] of wordings) {
    const messages = [match, `${match}. Resets in 2 days`, `You've reached ${match}`];
    for (const message of messages) {
      for (const responseHeaders of headers) {
        const error = { name: "ApiError", data: { message, statusCode: 429, responseHeaders, responseBody: JSON.stringify({ error: { type: "usage_limit_reached", message } }) } };
        assert.equal(quotaRefusalOf(error), null, `${provider}: ${message} ${JSON.stringify(responseHeaders)}`);
      }
    }
  }
});
