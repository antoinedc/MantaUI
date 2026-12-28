// What arrives while an automatic handoff is being WRITTEN (one to three minutes on a big conversation): results and prompts
// wait for the successor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FULL_BODY, settle, standardWorld } from "./testWorld.mjs";

const records = (w) => Object.values(w.engine._state.records).filter((r) => r.fromSessionId === "ses_p");
const result = (id) => ({ id, text: `result ${id}`, delivery: "queue", resume: true });

async function turn(engine) {
  const ev = (type, properties) => engine.observeEvent({ type, properties: { sessionID: "ses_p", ...properties } });
  ev("session.status", { status: { type: "busy" } });
  ev("session.next.step.ended", { tokens: { input: 250_000, cache: { read: 0, write: 0 } }, providerID: "anthropic", modelID: "claude-opus-4-8" });
  ev("session.idle", {});
  await settle(10);
}

/** A world whose automatic handoff is parked inside the model call. */
async function writingWorld(over) {
  const w = standardWorld();
  if (over) w.engine = w.build(over(w));
  let finish;
  const text = new Promise((r) => (finish = r));
  w.generateText = () => text;
  await turn(w.engine);
  assert.equal(records(w)[0].state, "generating");
  return { w, finish: async (body = FULL_BODY) => (finish(body), await settle(12)) };
}

test("a result that arrives while the handoff is written is held, and reaches the successor after the handoff", async () => {
  const { w, finish } = await writingWorld();
  const a = await w.engine.admitSynthetic("ses_p", result("msg_a"));
  await w.engine.admitSynthetic("ses_p", result("msg_b"));
  assert.equal(a.held, true);
  assert.deepEqual(w.acceptedIds("ses_p"), [], "the old conversation is not woken");
  await finish();
  const [rec] = records(w);
  assert.equal(rec.state, "committed");
  assert.equal(w.generateCalls.length, 1, "written once");
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_a", "msg_b"]);
  assert.deepEqual(w.acceptedIds("ses_p"), []);
  assert.deepEqual(w.engine._state.held, {});
});

test("a prompt during the writing waits behind the results that were held, and the handoff goes on", async () => {
  const { w, finish } = await writingWorld();
  await w.engine.admitSynthetic("ses_p", result("msg_a"));
  const out = await w.engine.admitPrompt({ sessionId: "ses_p", text: "hello", messageID: "msg_u" });
  assert.equal(out.held, true);
  assert.deepEqual(w.acceptedIds("ses_p"), []);
  await finish();
  const [rec] = records(w);
  assert.equal(rec.state, "committed");
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_a", "msg_u"]);
});

test("a handoff that couldn't be written gives the held results back to the conversation", async () => {
  const { w, finish } = await writingWorld();
  await w.engine.admitSynthetic("ses_p", result("msg_a"));
  w.failures.generate.push({});
  await finish("");
  assert.equal(records(w)[0].state, "failed");
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_a"]);
  assert.deepEqual(w.engine._state.held, {});
});

test("a restart during the writing gives the held results back to the conversation", async () => {
  const { w } = await writingWorld();
  await w.engine.admitSynthetic("ses_p", result("msg_a"));
  w.engine = w.build();
  await w.engine.recover();
  assert.deepEqual(records(w), [], "an automatic attempt cut by a restart leaves no card");
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_a"]);
});

test("a slash command is refused while the text is written", async () => {
  const { w, finish } = await writingWorld();
  assert.throws(() => w.engine.guardCommand("ses_p"), { code: "busy" });
  await finish();
});

test("an automatic attempt that finds the conversation busy gives back the finished card it replaced", async () => {
  const w = standardWorld();
  const card = await w.engine.create({ sessionId: "ses_p", trigger: "user" });
  await settle();
  w.engine._state.records[card.id].trigger = "auto";
  w.active.add("ses_p");
  await turn(w.engine);
  assert.equal(records(w).length, 1, "the skipped attempt leaves nothing");
  assert.equal(records(w)[0].id, card.id);
  assert.equal(records(w)[0].state, "ready");
  assert.match(records(w)[0].text, /## Goal/);
});

test("a waiting prompt no app sent, refused by opencode, is reported", async () => {
  const { w, finish } = await writingWorld();
  await w.engine.admitPrompt({ sessionId: "ses_p", text: "hello", messageID: "msg_u" });
  w.failures.send.push(null, { status: 400 }); // the handoff message lands, the prompt is refused
  await finish();
  assert.equal(w.heldFailures.length, 1);
  assert.deepEqual(w.engine.heldItems(records(w)[0].successorId), []);
});

test("stopping a job during the writing gives the held results back before the stop returns, and nothing wakes it later", async () => {
  const { w, finish } = await writingWorld();
  await w.engine.admitSynthetic("ses_p", result("msg_a"));
  let land;
  w.failures.send.push({ land: true, park: new Promise((r) => (land = r)) });
  let stopped = false;
  const stop = w.engine.cancelPendingSends("ses_p").then(() => (stopped = true));
  await settle();
  assert.equal(stopped, false, "the stop waits for the held result to land");
  land();
  await stop;
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_a"]);
  await finish();
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_a"]);
  assert.equal(w.created.length, 0);
});

test("a slash command is refused once the start has fenced the conversation", async () => {
  let seen;
  const { finish } = await writingWorld((w) => ({
    hooks: {
      step: async (name) => {
        if (name !== "fence") return;
        try {
          w.engine.guardCommand("ses_p");
          seen = "allowed";
        } catch (e) {
          seen = e.code;
        }
      },
    },
  }));
  await finish();
  assert.equal(seen, "busy");
});

test("a prompt that lands while the start is being saved follows the handoff", async () => {
  let landed = null;
  const { w, finish } = await writingWorld((x) => ({
    save: async (state) => {
      x.disk.json = JSON.stringify(state);
      if (landed || !Object.values(state.records).some((r) => r.state === "starting")) return;
      landed = x.engine.admitPrompt({ sessionId: "ses_p", text: "hello", messageID: "msg_u" });
    },
  }));
  await w.engine.admitSynthetic("ses_p", result("msg_a"));
  await finish();
  await landed;
  await settle(20);
  const [rec] = records(w);
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_a", "msg_u"]);
});

for (const at of ["send", "attach"]) {
  test(`stopping a job once the successor has its first message (${at}) moves the held results there, not to the retired conversation`, async () => {
    let stop = null;
    const { w, finish } = await writingWorld((x) => ({
      hooks: {
        step: async (name) => {
          if (name === at) stop ??= x.engine.cancelPendingSends("ses_p");
          await settle(5);
        },
      },
    }));
    await w.engine.admitSynthetic("ses_p", result("msg_a"));
    await finish();
    await stop;
    await settle(60);
    const [rec] = records(w);
    assert.ok(stop, "the stop ran");
    assert.equal(rec.state, "committed");
    assert.deepEqual(w.acceptedIds("ses_p"), []);
    assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_a"]);
  });
}
