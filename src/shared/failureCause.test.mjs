// Every failure gets one cause from a closed list, and only a confirmed one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { causeOf, missingFolderIn } from "./failureCause.mjs";

const NOW = 1_800_000_000_000;
const code = (facts) => causeOf({ now: NOW, ...facts }).code;
const GONE = "could not start: Session folder /srv/work/orchard-debug no longer exists";

test("a text that names a cause without its confirming fact is unknown", () => {
  assert.equal(code({ error: GONE }), "unknown", "nothing looked at the folder");
  assert.equal(code({ error: GONE, folder: { exists: true, mounted: true } }), "unknown");
  assert.equal(code({ error: GONE, folder: { exists: false, mounted: false } }), "unknown", "the disk may only be unmounted");
  assert.equal(code({ error: "401 token revoked", failure: { provider: "acme" }, usableAccounts: 1 }), "unknown");
  assert.equal(code({ error: "401 token revoked", failure: { provider: "acme" }, usableAccounts: null }), "unknown");
  assert.equal(code({ error: "the model refused: content filter" }), "unknown", "the type alone confirms a refusal");
  assert.equal(code({ error: "the run was cut off", lostRun: true, runStartedAt: NOW - 100 }), "unknown");
  assert.equal(code({ error: "the run was cut off", lostRun: true, runStartedAt: NOW - 100, processStartedAt: NOW - 500 }), "unknown", "opencode has been up since before the run");
  assert.equal(code({ error: "usage limit reached" }), "unknown");
  assert.equal(code({ error: "usage limit reached", resetsAt: NOW - 1 }), "unknown", "that reset has passed");
});

test("each cause, confirmed", () => {
  assert.deepEqual(causeOf({ error: GONE, folder: { exists: false, mounted: true }, endReason: "never-started", now: NOW }), { code: "folder-missing", subject: "/srv/work/orchard-debug", words: "Its folder was deleted" });
  assert.deepEqual(causeOf({ failure: { status: 401, provider: "acme" }, usableAccounts: 0 }), { code: "signed-out", subject: "acme", words: "Signed out" });
  assert.equal(code({ failure: { type: "provider.content-filter" } }), "refused");
  assert.equal(code({ outside: "some", endReason: "time-limit" }), "may-have-sent");
  assert.equal(code({ outside: "unknown" }), "may-have-sent");
  assert.equal(code({ outside: "none", endReason: "time-limit" }), "time-limit");
  assert.deepEqual(causeOf({ lostRun: true, processStartedAt: NOW - 50, runStartedAt: NOW - 100 }), { code: "restart", subject: String(NOW - 50), words: "Cut off by a restart" });
  assert.equal(code({ endReason: "stalled" }), "stalled");
  assert.equal(code({ endReason: "never-started" }), "never-started");
  assert.equal(code({ resetsAt: NOW + 1000 }), "plan-limit");
  assert.equal(code({}), "unknown");
});

// The real message of a task on a machine whose sign-in had run out (the box's sign-in was renewed by then).
const EXPIRED = "provider.auth: OAuth access token has expired";

test("a sign-in the provider refused, with a sign-in that can still run, is not 'signed out' and not unknown", () => {
  const typed = { error: EXPIRED, failure: { type: "provider.auth", provider: "acme" } };
  assert.deepEqual(causeOf({ ...typed, usableAccounts: 1, now: NOW }), { code: "sign-in-expired", subject: "acme", words: "Sign-in expired" });
  assert.equal(code({ failure: { status: 401, provider: "acme" }, usableAccounts: 2 }), "sign-in-expired");
  assert.equal(code({ ...typed, usableAccounts: 0 }), "signed-out");
  assert.equal(code({ ...typed, usableAccounts: null }), "unknown", "nothing says a sign-in could run it");
  assert.equal(code({ error: EXPIRED, failure: { provider: "acme" }, usableAccounts: 1 }), "unknown", "the words alone confirm nothing");
});

test("the folder is read from the error whatever its quoting, and only when absolute", () => {
  assert.equal(missingFolderIn("Session folder: '/a b/c' does not exist"), "/a b/c");
  assert.equal(missingFolderIn("session folder c no longer exists"), null);
  assert.equal(missingFolderIn(null), null);
});
