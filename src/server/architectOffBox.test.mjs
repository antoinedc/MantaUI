import assert from "node:assert/strict";
import test from "node:test";
import { architectAnswerOffBox, HOLDS_SECRET } from "./architectOffBox.mjs";
import { createSecretScanner } from "./knowledge/secretScan.mjs";

const scanner = createSecretScanner({ secretValues: () => ["hunter2-hunter2"] });
const HASH = "3f786850e387550fdab836ed7e6dc881de23001b8d5f0a1c2b3e4d5f60718293";
const answer = (text) => ({ ok: true, agent: { slug: "dev", hash: HASH, agentMd: "Fix bugs." }, skills: [{ path: "skills/a/SKILL.md", text }], skipped: [], seat: null, learned: [] });

test("agent_read off the box: files with no secret go as they are, hash included; with one, nothing of them goes", async () => {
  assert.deepEqual(await architectAnswerOffBox(answer("Run the tests."), { scanner, read: true }), answer("Run the tests."));
  assert.deepEqual(await architectAnswerOffBox(answer("Log in with hunter2-hunter2."), { scanner, read: true }), { ok: false, error: HOLDS_SECRET });
});

test("agent_propose off the box: the live text a refusal or a record quotes goes without the secret", async () => {
  const stale = { ok: false, error: "changed", current: { text: "Log in with hunter2-hunter2.", hash: HASH } };
  assert.deepEqual(await architectAnswerOffBox(stale, { scanner }), { ...stale, current: { text: "Log in with [REDACTED].", hash: HASH } });
});

test("no scanner: nothing is sent", async () => {
  const broken = createSecretScanner({ secretValues: () => { throw new Error("unreadable"); } });
  await assert.rejects(architectAnswerOffBox(answer("x"), { scanner: broken, read: true }), /not available/);
});
