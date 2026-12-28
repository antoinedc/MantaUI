// What a conversation is still doing between its turns. Invented data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createConversationWork } from "./conversationWork.mjs";

const DIR = "/home/sam/acme-shop";

function rig() {
  const w = { clock: 1_000_000, shells: [], reads: 0, turnReads: 0, succeededAt: null, broken: false, subagent: false, chain: {} };
  w.work = createConversationWork({
    listRunningShells: async () => {
      w.reads++;
      if (w.broken) throw new Error("no answer");
      return w.shells;
    },
    readSession: async (sid) => (sid === "ses_gone" ? { state: "missing" } : { state: "found", session: { directory: DIR } }),
    readLastTurnEnd: async () => {
      w.turnReads++;
      if (w.broken) throw new Error("no answer");
      return { succeededAt: w.succeededAt };
    },
    chainOf: (sid) => w.chain[sid] ?? [sid],
    subagentRunning: () => w.subagent,
    now: () => w.clock,
  });
  w.command = (type, data) => w.work.observe({ kind: "opencode", payload: { type, location: { directory: DIR }, data } });
  return w;
}
const running = (sessionID) => ({ id: "sh_1", status: "running", sessionID });
const created = { info: { id: "sh_1", metadata: { sessionID: "ses_work" } } };

test("a command of the conversation counts, read once however often it is asked, and again after a command starts or ends", async () => {
  const w = rig();
  assert.equal(await w.work.background("ses_work"), false);
  assert.equal(await w.work.background("ses_work"), false);
  assert.equal(await w.work.background("ses_other"), false);
  assert.equal(w.reads, 1);
  w.shells = [running("ses_work")];
  assert.equal(w.command("shell.created", created), "ses_work");
  assert.equal(await w.work.background("ses_work"), true);
  assert.equal(await w.work.background("ses_other"), false);
  w.shells = [];
  assert.equal(w.command("shell.exited", { id: "sh_1" }), "ses_work");
  assert.equal(await w.work.background("ses_work"), false);
  assert.equal(w.reads, 3);
});

test("a command started before a handoff, and a subagent, count", async () => {
  const w = rig();
  w.chain.ses_work2 = ["ses_work", "ses_work2"];
  w.shells = [running("ses_work")];
  assert.equal(await w.work.background("ses_work2"), true);
  w.shells = [];
  w.work.reset();
  w.subagent = true;
  assert.equal(await w.work.background("ses_work2"), true);
});

test("a read that fails is unknown, and is made again the next time; a gone conversation has nothing running", async () => {
  const w = rig();
  w.broken = true;
  assert.equal(await w.work.background("ses_work"), null);
  assert.equal(await w.work.completedSince("ses_work", 5), null);
  w.broken = false;
  assert.equal(await w.work.background("ses_work"), false);
  assert.equal(await w.work.background("ses_gone"), false);
});

test("a turn completed since a moment: read once, and again after the conversation's next turn", async () => {
  const w = rig();
  w.succeededAt = 100;
  assert.equal(await w.work.completedSince("ses_work", 200), false);
  assert.equal(await w.work.completedSince("ses_work", 200), false);
  assert.equal(w.turnReads, 1);
  w.succeededAt = 300;
  w.work.observe({ kind: "opencode", payload: { type: "session.execution.succeeded", data: { sessionID: "ses_work" } } });
  assert.equal(await w.work.completedSince("ses_work", 200), true);
  assert.equal(await w.work.completedSince("ses_work", 200), true);
  assert.equal(w.turnReads, 2);
});
