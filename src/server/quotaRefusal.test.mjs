import { test } from "node:test";
import assert from "node:assert/strict";
import { parseResetDurationMs, quotaRefusalOf, MAX_QUOTA_RESET_MS } from "./quotaRefusal.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIN = 60_000;

// The body OpenCode Go's gateway answers with (opencode zen handler: HTTP 429,
// `error.type` GoUsageLimitError, `metadata.limitName`, the reset in the text).
const goBody = (message, limitName) =>
  JSON.stringify({ type: "error", error: { type: "GoUsageLimitError", message }, metadata: { workspace: "wrk_1", limitName } });

const goError = (over = {}) => ({
  name: "ApiError",
  data: {
    message: "Weekly usage limit reached. Resets in 2 days. To continue using this model now, enable usage from your available balance: https://opencode.ai/workspace/wrk_1/go",
    statusCode: 429,
    isRetryable: true,
    responseBody: goBody("Weekly usage limit reached. Resets in 2 days. To continue using this model now, enable usage from your available balance: https://opencode.ai/workspace/wrk_1/go", "weekly"),
    ...over,
  },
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
  assert.deepEqual(quotaRefusalOf(goError()), { resetInMs: 2 * DAY, window: "weekly" });
});

test("the 5-hour and monthly refusals name their window; the window comes from the body's limitName", () => {
  const five = "5-hour usage limit reached. Resets in 3hr 10min. To continue using this model now, enable usage";
  assert.deepEqual(
    quotaRefusalOf(goError({ message: five, responseBody: goBody(five, "5 hour") })),
    { resetInMs: 3 * HOUR + 10 * MIN, window: "5 hour" },
  );
  const month = "Monthly usage limit reached. Resets in 20 days. To continue";
  assert.deepEqual(
    quotaRefusalOf(goError({ message: month, responseBody: goBody(month, "monthly") })),
    { resetInMs: 20 * DAY, window: "monthly" },
  );
});

test("the Retry-After header, when the error carries it, is the exact reset and beats the rounded text", () => {
  const r = quotaRefusalOf(goError({ responseHeaders: { "retry-after": "222591" } }));
  assert.deepEqual(r, { resetInMs: 222_591_000, window: "weekly" });
});

test("V2 errors keep no headers and no body type guarantee: the wording alone is enough", () => {
  const msg = "Weekly usage limit reached. Resets in 2d 14h.";
  assert.deepEqual(
    quotaRefusalOf({ name: "ApiError", data: { message: msg, statusCode: 429, type: "provider.quota" } }),
    { resetInMs: 2 * DAY + 14 * HOUR, window: "weekly" },
  );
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
  const bare = "Weekly usage limit reached.";
  assert.equal(quotaRefusalOf(goError({ message: bare, responseBody: goBody(bare, "weekly") })), null);
});

test("a stated reset beyond the cap is held for the cap, never longer (a mis-parse cannot park an account for years)", () => {
  const msg = "Monthly usage limit reached. Resets in 900 days.";
  assert.equal(quotaRefusalOf(goError({ message: msg, responseBody: goBody(msg, "monthly") })).resetInMs, MAX_QUOTA_RESET_MS);
});

test("an unparseable body is ignored, the message still decides", () => {
  const r = quotaRefusalOf(goError({ responseBody: "<html>502</html>" }));
  assert.equal(r.resetInMs, 2 * DAY);
});
