// What a message gets while a handoff switches the chat (the fence and the commit). A sender that still has its message is
// refused before anything is posted or stored; work whose producer can't try again is kept in the handoff's journal and
// delivered once. Driven through the real delivery engine and the real senders, wired as index.mjs wires them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeJob } from "../capabilities.mjs";
import { notifyCapSession } from "../capNotifier.mjs";
import { sendPeerMessage } from "../peers.mjs";
import { createPromptDelivery } from "../promptDelivery.mjs";
import { createTaskQuestions } from "../taskQuestions.mjs";
import { deliverWebhook } from "../webhooks.mjs";
import { Crash, readyRecord, settle, standardWorld } from "./testWorld.mjs";

const PROJECTS = [
  {
    tmuxSession: "proj",
    windows: [
      { index: 3, name: "work", opencodeSessionId: "ses_p", paneCurrentPath: "/proj" },
      { index: 4, name: "other", opencodeSessionId: "ses_o", paneCurrentPath: "/proj" },
    ],
  },
];
const HELD = "A handoff is starting — try again in a moment.";
const noTimers = { setTimeout: () => ({}), clearTimeout() {}, setInterval: () => ({}), clearInterval() {} };

const deliveryOn = (engine) =>
  createPromptDelivery({
    sendPrompt: (args) => engine().admitOwnedPrompt(args),
    isSwitching: (sid) => engine().isSwitching(sid),
    resolveTarget: (sid) => engine().resolveAdmissionTarget(sid),
    timers: noTimers,
  });
const status = (delivery, type) => delivery.observeEvent({ type: "session.status", properties: { sessionID: "ses_p", status: { type } } });

/** A replacement start parked at `step`. `release()` lets it finish; `restart()` kills the box there and boots a new one. */
async function switching({ step = "fence", refuseCreate = false, before } = {}) {
  const w = standardWorld();
  let release, die, reached;
  const parked = new Promise((resolve, reject) => ((release = resolve), (die = () => reject(new Crash(step)))));
  const at = new Promise((r) => (reached = r));
  w.engine = w.build({ hooks: { step: async (name) => { if (name === step) { reached(); await parked; } } } });
  w.delivery = deliveryOn(() => w.engine);
  const card = await readyRecord(w);
  await before?.(w);
  if (refuseCreate) w.failures.create.push({ status: 400 });
  const started = w.engine.start(card.id, { how: "clear", disposition: "send" }).catch(() => {});
  await at;
  return {
    w,
    release: async () => (release(), await started, await settle(20)),
    restart: async () => {
      die();
      await started;
      w.timers.length = 0; // the old process is gone, and its in-memory queue with it
      w.engine = w.build();
      w.delivery = deliveryOn(() => w.engine);
      await w.engine.recover();
      await w.runTimers();
      await settle(20);
    },
  };
}

/** Every message OpenCode holds whose text has `needle`, in any conversation. */
const landed = (w, needle) => [...w.messages.values()].flatMap((m) => [...m.values()]).filter((m) => String(m.text).includes(needle));
const posted = (w, needle) => w.posts.filter((p) => String(p.text).includes(needle));

const prompt = (w, text, id) => w.engine.admitPrompt({ sessionId: "ses_p", text, messageID: id });
const peer = (w, text) =>
  sendPeerMessage({ sessionID: "ses_o", directory: "/proj", target: "work", message: text }, { listProjects: async () => PROJECTS, sendPrompt: (a) => w.delivery.deliver(a) });
const finishPlugin = async (w) => {
  const jobs = [{ id: "cap_1", sessionID: "ses_p", status: "running", capability: "render", cap: "render", plugin: "video" }];
  const out = await completeJob("cap_1", { status: "done", result: { file: "out.mp4" } }, {
    load: async () => jobs,
    save: async () => {},
    notifySession: (args) => notifyCapSession(args, { deliver: w.delivery.deliver }),
  });
  assert.equal(out.ok, true);
};
const hooks = [{ token: "a".repeat(32), sessionID: "ses_p", unsigned: true, provider: "manta", label: "ci" }];
const webhook = (w, body) =>
  deliverWebhook({ token: hooks[0].token, rawBody: JSON.stringify({ body }) }, { load: async () => hooks.map((h) => ({ ...h })), save: async () => {}, enqueue: (sessionId, text, extra) => w.delivery.deliver({ sessionId, text, ...extra }) });

test("a sender's prompt and a box result are refused during the switch with nothing posted or stored", async () => {
  const { w, release } = await switching();
  for (const send of [() => prompt(w, "typed text", "msg_a"), () => w.engine.admitSynthetic("ses_p", { id: "msg_r", text: "task result" })]) {
    await assert.rejects(send, (e) => e.message === HELD && e.rpcStatus === 409 && e.status === undefined);
  }
  assert.deepEqual(w.engine._state.held, {});
  await release();
  assert.equal(posted(w, "typed text").length + posted(w, "task result").length, 0, "a refused message is never posted later");
  await prompt(w, "typed text", "msg_b"); // the same text sent again, under a new id
  assert.equal(landed(w, "typed text").length, 1);
});

for (const refuseCreate of [false, true]) {
  test(`A then B during the switch are both refused and neither posts later (${refuseCreate ? "rollback" : "commit"})`, async () => {
    const { w, release } = await switching({ refuseCreate });
    await assert.rejects(prompt(w, "text A", "msg_a"), { message: HELD });
    await assert.rejects(prompt(w, "text B", "msg_b"), { message: HELD });
    await release();
    await w.runTimers();
    assert.equal(posted(w, "text A").length + posted(w, "text B").length, 0);
  });
}

test("a peer message during the switch is answered with a failure and never posted", async () => {
  const { w, release } = await switching();
  const out = await peer(w, "rebase first");
  assert.deepEqual(out, { ok: false, status: 409, error: HELD });
  await release();
  await w.runTimers();
  assert.equal(posted(w, "rebase first").length, 0);
});

for (const [name, body] of [["idle", "idle-event"], ["busy", "busy-event"], ["busy with a twin waiting", "twin-event"]]) {
  test(`a webhook during the switch to a ${name} chat gets 503 and is never delivered; the retry after it delivers once`, async () => {
    const { w, release } = await switching({
      before: async (w) => {
        if (name !== "idle") status(w.delivery, "busy");
        if (name === "busy with a twin waiting") assert.equal((await webhook(w, body)).status, 202);
      },
    });
    const refused = await webhook(w, body);
    assert.deepEqual([refused.ok, refused.status], [false, 503]);
    await release();
    // the twin accepted before the switch is owed once; the refused attempt adds nothing
    const owed = name === "busy with a twin waiting" ? 1 : 0;
    if (name !== "idle") status(w.delivery, "idle");
    await settle(20);
    assert.equal(landed(w, body).length, owed);
    if (owed) return;
    assert.equal((await webhook(w, body)).status, 200);
    await settle(20);
    assert.equal(landed(w, body).length, 1);
  });
}

/** The box's questions with a chat's answer wired as index.mjs wires it. `defer` holds back the forwarding that follows the response. */
const questionsOn = (w, root, defer) =>
  createTaskQuestions({
    root,
    delegate: { rootJobOf: (j) => j.id, loadRecords: async () => [], addJobMilestone: async () => {} },
    oc: { replyQuestion: async () => {}, readMessageStrict: async (sid, id) => ({ state: w.messages.get(sid)?.has(id) ? "found" : "missing" }) },
    sessions: {
      isBusy: async () => false,
      isSwitching: (sid) => w.engine.isSwitching(sid),
      send: (args) => w.engine.admitOwnedPrompt(args),
      exists: async () => true,
      liveEnd: async (sid) => w.engine.resolveAdmissionTarget(sid).target,
    },
    ...(defer ? { defer } : {}),
    schedule: () => {},
    log: { info: () => {}, warn: () => {} },
  });
const form = { id: "frm_1", sessionID: "ses_p", fields: [{ key: "a", title: "Which?", description: "Which one?", type: "select", custom: true, options: [{ label: "x" }] }] };

for (const kind of ["chat", "agent-chat", "subagent"]) {
  for (const after of ["commit", "rollback", "restart"]) {
    test(`a typed answer to a ${kind} question during the switch reaches the chat once (${after})`, async () => {
      const root = await mkdtemp(join(tmpdir(), "manta-answer-"));
      let id;
      const { w, release, restart } = await switching({
        refuseCreate: after === "rollback",
        before: async (w) => {
          const ctx = { kind, parentSessionID: "ses_p", subagent: { parentSessionID: "ses_p" } };
          ({ id } = await questionsOn(w, root).captureSession(kind === "subagent" ? { ...form, sessionID: "ses_gone_sub" } : form, ctx));
        },
      });
      const held = [];
      const questions = questionsOn(w, root, (fn) => held.push(fn));
      const answering = questions.answer(id, [["my own typed words"]]);
      // the forwarding runs only if the response waits for it: otherwise the box dies first, as after a fast success
      let out;
      void answering.then((r) => (out = r));
      while (held.length === 0) await new Promise((r) => setTimeout(r, 5)); // the claim is stored: the forwarding is queued
      await settle(20);
      if (!out) held.splice(0).forEach((fn) => fn());
      assert.equal((await answering).ok, true);
      if (after === "restart") await restart();
      else await release();
      assert.equal(landed(w, "my own typed words").length, 1);
      const again = await questionsOn(w, root).answer(id, [["my own typed words"]]);
      assert.equal(again.ok, true, "still answered: nothing to retype");
      assert.equal(landed(w, "my own typed words").length, 1);
      await rm(root, { recursive: true, force: true });
    });
  }
}

test("the same answer pressed twice during the switch: neither press hears success before the journal has it, and it lands once", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-answer-"));
  let id;
  const { w, restart } = await switching({ before: async (w) => ({ id } = await questionsOn(w, root).captureSession(form, { kind: "chat" })) });
  const held = [];
  const questions = questionsOn(w, root, (fn) => held.push(fn));
  const heard = [];
  const press = () => questions.answer(id, [["my own typed words"]]).then((r) => (heard.push(r), r));
  const first = press();
  while (held.length === 0) await new Promise((r) => setTimeout(r, 5));
  const second = press();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(heard, [], "nothing is saved yet, so nobody is told it was sent");
  held.splice(0).forEach((fn) => fn());
  assert.deepEqual([(await first).ok, (await second).ok], [true, true]);
  await restart();
  assert.equal(landed(w, "my own typed words").length, 1);
  await rm(root, { recursive: true, force: true });
});

test("the same answer pressed again just after the switch, while the first press still waits: it waits too, and hears the first one's outcome", async () => {
  const root = await mkdtemp(join(tmpdir(), "manta-answer-"));
  let id;
  const { w, release } = await switching({ before: async (w) => ({ id } = await questionsOn(w, root).captureSession(form, { kind: "chat" })) });
  const held = [];
  const questions = questionsOn(w, root, (fn) => held.push(fn));
  const heard = [];
  const press = () => questions.answer(id, [["my own typed words"]]).then((r) => (heard.push(r), r));
  const first = press();
  while (held.length === 0) await new Promise((r) => setTimeout(r, 5));
  await release();
  const second = press();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(heard, [], "the answer is nowhere yet, so nobody is told it was sent");
  held.splice(0).forEach((fn) => fn());
  assert.deepEqual([(await first).ok, (await second).ok], [true, true]);
  assert.equal(landed(w, "my own typed words").length, 1);
  await rm(root, { recursive: true, force: true });
});

const OWNED = {
  "a plugin completion": {
    needle: "cap_1",
    send: finishPlugin,
  },
  // consumed by the scheduler while the chat was busy, then reaching the switch from the shared queue
  "an already queued one-shot schedule": {
    needle: "one-shot-text",
    before: async (w) => {
      status(w.delivery, "busy");
      const out = await w.delivery.deliver({ sessionId: "ses_p", text: "one-shot-text", scheduleId: "sch_1", coalesceKey: "sched:sch_1", origin: "schedule" });
      assert.equal(out.queued, true);
    },
    send: async (w) => (status(w.delivery, "idle"), await settle(20)),
  },
  "an already queued peer message": {
    needle: "queued-peer-text",
    before: async (w) => {
      status(w.delivery, "busy");
      assert.equal((await peer(w, "queued-peer-text")).ok, true);
    },
    send: async (w) => (status(w.delivery, "idle"), await settle(20)),
  },
};

for (const [name, { needle, before, send }] of Object.entries(OWNED)) {
  for (const refuseCreate of [false, true]) {
    test(`${name} reaching the switch is delivered once after ${refuseCreate ? "rollback" : "commit"}`, async () => {
      const { w, release } = await switching({ before, refuseCreate });
      await send(w);
      assert.equal(posted(w, needle).length, 0, "kept, not posted to the conversation being switched");
      await release();
      assert.equal(landed(w, needle).length, 1);
    });
  }

  for (const step of ["fence", "create", "prepare", "send-attempt", "send", "attach", "link", "ownership", "committed"]) {
    test(`${name} survives a restart after the "${step}" step and is delivered once`, async () => {
      const { w, restart } = await switching({ step, before });
      await send(w);
      await restart();
      assert.equal(landed(w, needle).length, 1);
    });
  }

  test(`${name} that OpenCode accepted but whose reply was lost is posted once`, async () => {
    const { w, release } = await switching({ step: "send", before });
    await send(w);
    w.failures.send.push({ land: true });
    await release();
    await w.runTimers();
    assert.equal(posted(w, needle).length, 1);
    assert.equal(landed(w, needle).length, 1);
  });
}

/** OpenCode answering every post of the next few drains the same way. */
const refuses = (w, status) => w.failures.send.push(...Array.from({ length: 40 }, () => ({ status })));

/** A journal entry whose first reply was lost while OpenCode couldn't be read, on a committed switch. */
async function stuckEntry() {
  const { w, release } = await switching({ step: "send" });
  await finishPlugin(w);
  const successor = Object.values(w.engine._state.records)[0].successorId;
  w.failures.send.push({});
  w.failReads.add(successor);
  await release();
  const tick = async () => (await w.runTimers(), await settle(20));
  const entries = () => w.engine._state.held[successor]?.length ?? 0;
  return { w, successor, tick, entries };
}

test("an entry OpenCode refuses once it can be read again, and proves it doesn't hold, is settled: the chat takes messages again", async () => {
  const { w, successor, tick, entries } = await stuckEntry();
  w.failReads.clear();
  refuses(w, 400);
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(entries(), 0);
  assert.equal(w.heldFailures.length, 1, "reported like a first refusal");
  w.failures.send.length = 0; // the refusal was of that message only
  await prompt(w, "fresh message", "msg_fresh");
  assert.ok(w.acceptedIds(successor).includes("msg_fresh"));
});

for (const [name, fault] of [
  ["is still unreachable", (w) => refuses(w, 400)],
  ["says the id already exists", (w) => (w.failReads.clear(), refuses(w, 409))],
  ["refuses it but can't be read afterwards", (w, sid) => {
    w.failReads.clear();
    let reads = 0;
    w.beforeInbox = async () => { if (++reads > 1) w.failReads.add(sid); };
    refuses(w, 400);
  }],
]) {
  test(`an entry stays when OpenCode ${name}`, async () => {
    const { w, successor, tick, entries } = await stuckEntry();
    fault(w, successor);
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(entries(), 1);
    assert.equal(w.heldFailures.length, 0);
  });
}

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
});
