// A sender that lost the reply sends the same message again, to the part it first sent it to. After a handoff that
// part forwards to its successor, so the box must first look where the message already is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readyRecord, standardWorld } from "./testWorld.mjs";

const PROMPT = { sessionId: "ses_p", text: "deploy it", messageID: "msg_phone1", origin: "user" };

const RESEND = { ...PROMPT, resend: true };

async function replaced(w, sessionId = "ses_p") {
  const r = await readyRecord(w, { sessionId });
  return (await w.engine.start(r.id, { how: "clear", disposition: "send" })).successorId;
}
const copies = (w) => w.posts.filter((p) => p.id === "msg_phone1").map((p) => p.target);

test("resend after a handoff: a message the first part already holds is not sent again to the successor", async () => {
  const w = standardWorld();
  await w.engine.admitPrompt(PROMPT); // accepted; the reply is lost
  await replaced(w);
  assert.deepEqual(await w.engine.admitPrompt(RESEND), { deliveredTo: "ses_p" });
  assert.deepEqual(copies(w), ["ses_p"]);
});

test("resend after a handoff: a message still waiting in the first part's inbox is not sent again", async () => {
  const w = standardWorld();
  await replaced(w);
  w.inbox.set("ses_p", [{ id: "msg_phone1" }]);
  assert.deepEqual(await w.engine.admitPrompt(RESEND), { deliveredTo: "ses_p" });
  assert.deepEqual(copies(w), []);
});

test("resend after a handoff: a message that never arrived goes to the successor", async () => {
  const w = standardWorld();
  const succ = await replaced(w);
  assert.deepEqual(await w.engine.admitPrompt(RESEND), { deliveredTo: succ });
  assert.deepEqual(copies(w), [succ]);
});

test("resend after a handoff: when the first part can't be asked, nothing is sent and the sender is told", async () => {
  const w = standardWorld();
  await replaced(w);
  w.failReads.add("ses_p");
  await assert.rejects(w.engine.admitPrompt(RESEND));
  assert.deepEqual(copies(w), []);
});

test("resend after a handoff: when the first part's inbox answers but its messages can't be read, nothing is sent", async () => {
  const w = standardWorld();
  await replaced(w);
  w.failMessageReads.add("ses_p");
  await assert.rejects(w.engine.admitPrompt(RESEND));
  assert.deepEqual(copies(w), []);
});

test("resend after a handoff: a first part that no longer exists has no inbox, and the message goes on", async () => {
  const w = standardWorld();
  const succ = await replaced(w);
  w.beforeInbox = async (id) => {
    if (id === "ses_p") throw Object.assign(new Error("not found"), { status: 404 });
  };
  assert.deepEqual(await w.engine.admitPrompt(RESEND), { deliveredTo: succ });
});

/** Runs `during` while the switch is parked before it creates the successor, then lets it finish. */
async function whileSwitching(w, during, { sessionId = "ses_p", before } = {}) {
  const r = await readyRecord(w, { sessionId });
  let release, reached;
  const parked = new Promise((res) => (release = res));
  const atCreate = new Promise((res) => (reached = res));
  const engine = w.build({
    hooks: {
      step: async (n) => {
        if (n === "create") {
          reached();
          await parked;
        }
      },
    },
  });
  await before?.(engine);
  const start = engine.start(r.id, { how: "clear", disposition: "send" });
  await atCreate;
  await during(engine);
  release();
  return { engine, successorId: (await start).successorId };
}

test("resend while the handoff is being committed: a message already in the first part is not held for the successor", async () => {
  const w = standardWorld();
  await w.engine.admitPrompt(PROMPT);
  await whileSwitching(w, async (engine) => assert.deepEqual(await engine.admitPrompt(RESEND), { deliveredTo: "ses_p" }));
  assert.deepEqual(copies(w), ["ses_p"]);
});

test("resend while the handoff is being committed: a message that never arrived is refused, and the next try sends it once", async () => {
  const w = standardWorld();
  const { engine, successorId } = await whileSwitching(w, (engine) => assert.rejects(engine.admitPrompt(RESEND), { rpcStatus: 409 }));
  assert.deepEqual(copies(w), []);
  assert.deepEqual(await engine.admitPrompt(RESEND), { deliveredTo: successorId });
  assert.deepEqual(copies(w), [successorId]);
});

test("resend: a second handoff that finishes while the first part is being asked has its part asked too", async () => {
  const w = standardWorld();
  const middle = await replaced(w);
  await w.engine.admitPrompt(PROMPT); // it reached the middle part; the reply is lost
  assert.deepEqual(copies(w), [middle]);
  w.beforeInbox = async (id) => {
    if (id !== "ses_p") return;
    w.beforeInbox = null;
    await replaced(w, middle);
  };
  assert.deepEqual(await w.engine.admitPrompt(RESEND), { deliveredTo: middle });
  assert.deepEqual(copies(w), [middle]);
});

test("resend: a second handoff that starts while the first part is being asked refuses the message, and nothing is kept", async () => {
  const w = standardWorld();
  const middle = await replaced(w);
  let asking, answer;
  const asked = new Promise((r) => (asking = r));
  const parked = new Promise((r) => (answer = r));
  w.beforeInbox = async (id) => {
    if (id !== "ses_p") return;
    w.beforeInbox = null;
    asking();
    await parked;
  };
  let sending;
  await whileSwitching(
    w,
    async (engine) => {
      answer();
      assert.equal((await sending).rpcStatus, 409);
      assert.deepEqual(engine._state.held, {});
    },
    {
      sessionId: middle,
      before: async (engine) => {
        sending = engine.admitPrompt(RESEND).catch((e) => e);
        await asked;
      },
    },
  );
  assert.deepEqual(copies(w), []);
});
