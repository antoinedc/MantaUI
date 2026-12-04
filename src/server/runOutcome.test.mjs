// runOutcome.test.mjs — the closed run-outcome codes and the W6 failure classification (pure).

import { test } from "node:test";
import assert from "node:assert/strict";
import { runFailureClass, canFailover } from "./runOutcome.mjs";

test("runFailureClass: provider / quality / local three-way split", () => {
  assert.equal(runFailureClass({ ok: false, code: "model-error-429" }), "provider");
  assert.equal(runFailureClass({ ok: false, code: "model-error" }), "provider");
  assert.equal(runFailureClass({ ok: false, code: "model-error-5xx", httpStatus: 503 }), "provider");
  // §4.1a: a prompt-http 402/429 on a PINNED model is provider evidence.
  assert.equal(runFailureClass({ ok: false, code: "prompt-http", httpStatus: 402, pinned: true }), "provider");
  assert.equal(runFailureClass({ ok: false, code: "prompt-http", httpStatus: 429, pinned: true }), "provider");
  // …and on an UNPINNED default it is ambiguous — local.
  assert.equal(runFailureClass({ ok: false, code: "prompt-http", httpStatus: 402, pinned: false }), "local");
  // Quality cascade unchanged.
  assert.equal(runFailureClass({ ok: false, code: "empty-output" }), "quality");
  assert.equal(runFailureClass({ ok: false, code: "schema-invalid" }), "quality");
  // Local lifecycle + verdicts.
  assert.equal(runFailureClass({ ok: false, code: "create-http", httpStatus: 500 }), "local");
  assert.equal(runFailureClass({ ok: false, code: "provenance-error" }), "local");
  assert.equal(runFailureClass({ ok: false, code: "no-healthy-endpoint" }), "local");
  assert.equal(runFailureClass({ ok: false, code: "no-alternate-endpoint" }), "local");
  assert.equal(runFailureClass({ ok: true }), null);
});

test("canFailover: never a non-retryable failure or an authoritative status", () => {
  assert.equal(canFailover({ ok: false, code: "model-error-429", httpStatus: 429, retryable: true }), true);
  assert.equal(canFailover({ ok: false, code: "model-error-5xx", httpStatus: 503 }), true);
  assert.equal(canFailover({ ok: false, code: "model-error", retryable: true }), true);
  // The provider itself said non-retryable.
  assert.equal(canFailover({ ok: false, code: "model-error-429", httpStatus: 429, retryable: false }), false);
  // §4.5 authoritative: out-of-credit / forbidden / not-found exclude on first occurrence.
  assert.equal(canFailover({ ok: false, code: "model-error-402", httpStatus: 402 }), false);
  assert.equal(canFailover({ ok: false, code: "model-error-403", httpStatus: 403 }), false);
  assert.equal(canFailover({ ok: false, code: "model-error-404", httpStatus: 404 }), false);
  // 401 is arming (§4.5a), not authoritative — governed by isRetryable.
  assert.equal(canFailover({ ok: false, code: "model-error-401", httpStatus: 401, retryable: true }), true);
  assert.equal(canFailover({ ok: false, code: "model-error-401", httpStatus: 401, retryable: false }), false);
});
