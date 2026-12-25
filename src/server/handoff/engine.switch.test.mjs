// A message that arrives during the short switch step of a handoff (the fence and the commit) is never accepted and stored:
// it waits for the switch and is then sent as usual, or it is refused while its sender still has the text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readyRecord, settle, standardWorld } from "./testWorld.mjs";

const posts = (w, id) => w.posts.filter((p) => p.id === id);
const say = (engine, id = "msg_u", sessionId = "ses_p") => engine.admitPrompt({ sessionId, text: "hello", messageID: id });

/** Where a send stands: nothing is acknowledged until it says "sent". */
function watch(promise) {
  const seen = { state: "waiting" };
  promise.then(
    (value) => Object.assign(seen, { state: "sent", value }),
    (error) => Object.assign(seen, { state: "failed", error }),
  );
  return seen;
}

/** A replacement start parked at `step`: the switch is under way until `release()`. */
async function switching(step = "fence", disposition = "send") {
  const w = standardWorld();
  let release, reached;
  const parked = new Promise((r) => (release = r));
  const at = new Promise((r) => (reached = r));
  w.engine = w.build({ hooks: { step: async (name) => { if (name === step) { reached(); await parked; } } } });
  const card = await readyRecord(w);
  const started = w.engine.start(card.id, { how: "clear", disposition });
  await at;
  const successor = () => Object.values(w.engine._state.records)[0].successorId;
  return { w, successor, release: async () => (release(), await started, await settle(20)) };
}

test("a message sent during the switch is not acknowledged until the new conversation has it", async () => {
  const { w, successor, release } = await switching();
  const sent = watch(say(w.engine));
  await settle();
  assert.equal(sent.state, "waiting");
  assert.deepEqual(w.engine._state.held, {}, "nothing is stored");
  await release();
  assert.equal(sent.state, "sent");
  assert.equal(sent.value.deliveredTo, successor());
  assert.equal(posts(w, "msg_u").length, 1);
  assert.deepEqual(w.acceptedIds(successor()).at(-1), "msg_u");
});

test("a definite refusal after the switch reaches the sender, who still has the text", async () => {
  const { w, release } = await switching("send");
  const sent = watch(say(w.engine));
  w.failures.send.push({ status: 400 });
  await release();
  assert.equal(sent.state, "failed");
  assert.equal(sent.error.status, 400);
  assert.deepEqual(w.engine._state.held, {});
});

test("a switch that takes too long refuses the message before accepting it, with a readable retry message", async () => {
  const { w, release } = await switching();
  const sent = watch(say(w.engine));
  await settle();
  await w.runTimers();
  assert.equal(sent.state, "failed");
  assert.equal(sent.error.message, "A handoff is starting — try again in a moment.");
  assert.equal(sent.error.rpcStatus, 409);
  assert.equal(sent.error.status, undefined, "never read as OpenCode's own answer (404 = gone, 409 = already there)");
  await release();
  assert.equal(posts(w, "msg_u").length, 0, "a refused message is never posted later");
});

test("two sends of one id at the same time are one message with one answer", async () => {
  const { w, release } = await switching();
  const a = watch(say(w.engine));
  const b = watch(say(w.engine));
  await release();
  assert.equal(a.state, "sent");
  assert.deepEqual(b.value, a.value);
  assert.equal(posts(w, "msg_u").length, 1);
});

test("two sends of one id at the same time share a refusal", async () => {
  const { w, release } = await switching("send");
  const a = watch(say(w.engine));
  const b = watch(say(w.engine));
  w.failures.send.push({ status: 400 });
  await release();
  assert.deepEqual([a.state, b.state], ["failed", "failed"]);
  assert.equal(posts(w, "msg_u").length, 1);
});

test("a message OpenCode accepted but whose answer was lost is confirmed by its id and posted once", async () => {
  const { w, successor, release } = await switching("send");
  const sent = watch(say(w.engine));
  w.failures.send.push({ land: true });
  await release();
  assert.equal(sent.state, "sent");
  assert.equal(posts(w, "msg_u").length, 1);
  assert.ok(w.acceptedIds(successor()).includes("msg_u"));
});

test("a message that can't be confirmed is reported as failed and the box keeps no copy to post later", async () => {
  const { w, successor, release } = await switching("send");
  const sent = watch(say(w.engine));
  await settle();
  const succ = successor();
  w.failures.send.push({});
  w.failReads.add(succ);
  await release();
  assert.equal(sent.state, "failed");
  w.failReads.clear();
  await w.runTimers();
  assert.equal(posts(w, "msg_u").length, 1);
  assert.deepEqual(w.engine._state.held, {});
});

test("a box-posted result during the switch waits too, so its producer learns of a refusal", async () => {
  const { w, release } = await switching("send");
  const sent = watch(w.engine.admitSynthetic("ses_p", { id: "msg_r", text: "done", delivery: "queue" }));
  w.failures.send.push({ status: 400 });
  await release();
  assert.equal(sent.state, "failed");
  assert.deepEqual(w.engine._state.held, {});
});

test("a switch that is undone sends the waiting message to the conversation it was typed in", async () => {
  const w = standardWorld();
  let release, reached;
  const parked = new Promise((r) => (release = r));
  const at = new Promise((r) => (reached = r));
  w.engine = w.build({ hooks: { step: async (name) => { if (name === "fence") { reached(); await parked; } } } });
  const card = await readyRecord(w);
  w.failures.create.push({ status: 400 });
  const started = w.engine.start(card.id, { how: "clear", disposition: "send" }).catch(() => {});
  await at;
  const sent = watch(say(w.engine));
  release();
  await started;
  await settle(20);
  assert.equal(sent.state, "sent");
  assert.equal(sent.value.deliveredTo, "ses_p");
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_u"]);
});

for (const step of ["fence", "create", "prepare", "send-attempt", "send", "attach", "link", "ownership", "committed"]) {
  test(`a restart after the "${step}" step with a message in flight: never acknowledged, never posted by the box, sent once on resend`, async () => {
    const w = standardWorld();
    let die, reached;
    const parked = new Promise((r) => (die = r));
    const at = new Promise((r) => (reached = r));
    w.engine = w.build({
      hooks: { step: async (name) => { if (name === step) { reached(); await parked; throw Object.assign(new Error("restart"), { crash: true }); } } },
    });
    const card = await readyRecord(w);
    const started = w.engine.start(card.id, { how: "clear", disposition: "send" }).catch(() => {});
    await at;
    const sent = watch(say(w.engine));
    await settle();
    assert.equal(sent.state, "waiting", "no success before the restart");
    die();
    await started;
    w.timers.length = 0; // the old process is gone
    w.engine = w.build();
    await w.engine.recover();
    await w.runTimers();
    assert.equal(posts(w, "msg_u").length, 0, "the box kept no copy");
    const { deliveredTo } = await say(w.engine);
    assert.equal(posts(w, "msg_u").length, 1);
    assert.ok(w.acceptedIds(deliveredTo).includes("msg_u"));
  });
}

test("a cancelled schedule's firing that is waiting for the switch is never posted", async () => {
  const { w, release } = await switching();
  const sent = watch(w.engine.admitPrompt({ sessionId: "ses_p", text: "tick", messageID: "msg_s", scheduleIds: ["sch_1"] }));
  await settle();
  assert.equal(await w.engine.dropHeldForSchedule("sch_1"), 1);
  await release();
  assert.equal(sent.value.dropped, true);
  assert.equal(posts(w, "msg_s").length, 0);
});

test("isSwitching is true only while the switch is under way, for either end of the chain", async () => {
  const { w, release } = await switching();
  assert.equal(w.engine.isSwitching("ses_p"), true);
  await release();
  assert.equal(w.engine.isSwitching("ses_p"), false);
});

test("a normal send with no handoff is posted at once, exactly as given", async () => {
  const w = standardWorld();
  const out = await w.engine.admitPrompt({ sessionId: "ses_p", text: "hello", delivery: "queue" });
  assert.deepEqual(out, { deliveredTo: "ses_p" });
  assert.deepEqual(w.posts.map((p) => p.args), [{ sessionId: "ses_p", text: "hello", delivery: "queue" }]);
  assert.equal(w.timers.length, 0);
});
