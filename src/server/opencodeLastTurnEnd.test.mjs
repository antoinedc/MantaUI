// The newest turn end of a conversation, from its records. Invented data, shaped like OpenCode 2.6.7's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lastTurnEndOf } from "./opencode.mjs";

const idle = (at, outcome) => ({ type: "idle", outcome, time: { created: at } });
const cut = { type: "assistant", finish: "error", error: { type: "aborted" }, time: { created: 30, completed: 40 } };

test("a reply ended as aborted with no idle record after it is an interrupted turn (OpenCode restarted)", () => {
  assert.deepEqual(lastTurnEndOf([idle(10, "succeeded"), { type: "user", time: { created: 20 } }, cut]), { outcome: "interrupted", at: 40, succeededAt: 10 });
  assert.deepEqual(lastTurnEndOf([cut]), { outcome: "interrupted", at: 40, succeededAt: null });
});

test("an idle record, or anything newer, speaks instead", () => {
  assert.deepEqual(lastTurnEndOf([cut, idle(41, "succeeded")]), { outcome: "succeeded", at: 41, succeededAt: 41 });
  assert.equal(lastTurnEndOf([cut, { type: "user", time: { created: 50 } }]), null);
  assert.equal(lastTurnEndOf([]), null);
});

const open = { type: "assistant", time: { created: 30 } };

test("an unfinished reply is an interrupted turn only when OpenCode says the chat isn't running", () => {
  const rows = [idle(10, "succeeded"), { type: "user", time: { created: 20 } }, open];
  assert.deepEqual(lastTurnEndOf(rows, { running: false }), { outcome: "interrupted", at: 30, succeededAt: 10 });
  assert.equal(lastTurnEndOf(rows).outcome, "succeeded"); // running, or not asked: the last recorded end
  assert.equal(lastTurnEndOf([open]), null);
  assert.equal(lastTurnEndOf([{ ...open, time: { created: 30, completed: 31 } }], { running: false }), null);
});
