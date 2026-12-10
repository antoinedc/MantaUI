import test from "node:test";
import assert from "node:assert/strict";
import { createBackgroundRouter, QUEUE_MAX_PER_PROJECT, ROUTED_ORIGINS, TEXT_MAX } from "./router.mjs";
import { createPromptDelivery } from "../promptDelivery.mjs";
import { tempStore, delivery } from "./fakes.mjs";

function setup({ target = { routable: true, project: { slug: "proj", name: "Proj" } }, topic = null } = {}) {
  const t = tempStore();
  const queued = [];
  const router = createBackgroundRouter({
    store: t.store,
    classifyTarget: async (sid) => (typeof target === "function" ? target(sid) : target),
    topicOfScheduleJob: topic,
    onQueued: () => queued.push(1),
    now: t.clock.now,
    warn: () => {},
  });
  return { ...t, router, queued };
}

test("every routed origin aimed at a project chat is taken over, with the answer senders get today (accepted, queued)", async () => {
  const s = setup();
  try {
    for (const origin of ROUTED_ORIGINS) {
      const out = await s.router.route(delivery({ origin, coalesceKey: undefined }));
      assert.deepEqual(out, { delivered: false, queued: true, routed: true }, origin);
    }
    assert.equal(s.store.listQueue(["queued"]).length, ROUTED_ORIGINS.length);
    assert.equal(s.queued.length, ROUTED_ORIGINS.length, "the triage runner is woken each time");
  } finally {
    s.cleanup();
  }
});

test("origins that are not routed (routine, user, job, unknown, anything else) answer null and queue nothing", async () => {
  const s = setup();
  try {
    for (const origin of ["routine", "user", "job", "unknown", "background-ask", undefined, "made-up"]) {
      assert.equal(await s.router.route(delivery({ origin })), null, String(origin));
    }
    assert.equal(s.store.listQueue(["queued", "running"]).length, 0);
  } finally {
    s.cleanup();
  }
});

test("targets that are not a led chat in a registered project answer null: nothing is queued", async () => {
  for (const target of [
    { routable: false, reason: "an agent's conversation" },
    { routable: false, reason: "a job" },
    { routable: false, reason: "a subagent" },
    { routable: false, reason: "outside any project" },
    { routable: true }, // no project
  ]) {
    const s = setup({ target });
    try {
      assert.equal(await s.router.route(delivery()), null, JSON.stringify(target));
      assert.equal(s.store.listQueue(["queued"]).length, 0);
    } finally {
      s.cleanup();
    }
  }
});

test("a classifier that throws sends the delivery the old way (null), never fails it", async () => {
  const s = setup({
    target: () => {
      throw new Error("opencode unreachable");
    },
  });
  try {
    assert.equal(await s.router.route(delivery()), null);
  } finally {
    s.cleanup();
  }
});

test("a switched-off store routes nothing", async () => {
  const s = setup();
  try {
    s.store.close(); // a closed / corrupt store is off
    assert.equal(await s.router.route(delivery()), null);
  } finally {
    s.cleanup();
  }
});

test("the queue row is durable before the answer: text, model, origin, source and topic are all on it", async () => {
  const s = setup({ topic: (job) => (job === "job1" ? "topic_1" : null) });
  try {
    const model = { providerID: "openai", modelID: "gpt" };
    await s.router.route(delivery({ model, text: "Do the thing" }));
    const [row] = s.store.listQueue(["queued"]);
    assert.equal(row.text, "Do the thing");
    assert.deepEqual(row.model, model);
    assert.equal(row.origin, "schedule");
    assert.equal(row.sourceRef, "job1");
    assert.equal(row.coalesceKey, "sched:job1");
    assert.equal(row.topicId, "topic_1");
    assert.equal(row.targetSessionId, "ses_chat");
    assert.equal(row.projectSlug, "proj");
  } finally {
    s.cleanup();
  }
});

test("without the topic pieces (phase 3a absent) the row carries no topic", async () => {
  const s = setup({ topic: null });
  try {
    await s.router.route(delivery());
    assert.equal(s.store.listQueue(["queued"])[0].topicId, null);
  } finally {
    s.cleanup();
  }
});

test("a newer firing of the same repeating check-in replaces its waiting one; the older still ends in one recorded outcome", async () => {
  const s = setup();
  try {
    await s.router.route(delivery({ text: "first" }));
    await s.router.route(delivery({ text: "second" }));
    const waiting = s.store.listQueue(["queued"]);
    assert.deepEqual(waiting.map((r) => r.text), ["second"]);
    assert.equal(s.store.countItems(), 1);
    const [item] = s.store.readItemsForBox();
    assert.equal(item.action, "quiet");
    assert.equal(item.reason, "superseded");
  } finally {
    s.cleanup();
  }
});

test("past 50 waiting for one project the delivery goes the old way and the fallback is recorded", async () => {
  const s = setup();
  try {
    for (let i = 0; i < QUEUE_MAX_PER_PROJECT; i++) assert.ok(await s.router.route(delivery({ sourceRef: `j${i}`, coalesceKey: undefined })));
    assert.equal(await s.router.route(delivery({ sourceRef: "overflow", coalesceKey: undefined })), null);
    const items = s.store.readItemsForBox();
    assert.equal(items.length, 1);
    assert.equal(items[0].action, "fallback");
    assert.equal(items[0].reason, "queue full");
  } finally {
    s.cleanup();
  }
});

test("a text too large to keep a copy of is not routed", async () => {
  const s = setup();
  try {
    assert.equal(await s.router.route(delivery({ text: "x".repeat(TEXT_MAX + 1) })), null);
  } finally {
    s.cleanup();
  }
});

test("promptDelivery: a routed delivery answers as accepted and sends nothing into the chat; an unrouted one is untouched", async () => {
  const sent = [];
  const routed = [];
  const d = createPromptDelivery({
    sendPrompt: async (a) => void sent.push(a),
    route: async (a) => {
      routed.push(a);
      return a.origin === "schedule" ? { delivered: false, queued: true, routed: true } : null;
    },
  });
  const r1 = await d.deliver({ sessionId: "ses_a", text: "hi", origin: "schedule", sourceRef: "j", coalesceKey: "k" });
  assert.deepEqual(r1, { delivered: false, queued: true, routed: true });
  assert.equal(sent.length, 0);
  assert.deepEqual(routed[0], { sessionId: "ses_a", text: "hi", origin: "schedule", sourceRef: "j", coalesceKey: "k" });
  const r2 = await d.deliver({ sessionId: "ses_a", text: "from a person's tool", origin: "routine" });
  assert.equal(r2.delivered, true);
  assert.equal(sent.length, 1);
});

test("promptDelivery: noRoute (the fallback) never asks the router; a throwing router leaves the delivery as before", async () => {
  const sent = [];
  let asked = 0;
  const d = createPromptDelivery({
    sendPrompt: async (a) => void sent.push(a),
    route: async () => {
      asked++;
      throw new Error("boom");
    },
  });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const a = await d.deliver({ sessionId: "ses_a", text: "one", origin: "schedule" });
    assert.equal(a.delivered, true, "a router that throws is not a delivery failure");
    assert.equal(asked, 1);
    const b = await d.deliver({ sessionId: "ses_b", text: "two", origin: "schedule", noRoute: true });
    assert.equal(b.delivered, true);
    assert.equal(asked, 1, "noRoute skips the router");
    assert.equal("noRoute" in sent[1], false, "the flag never reaches opencode");
  } finally {
    console.warn = warn;
  }
});

test("promptDelivery: with no router wired the engine behaves exactly as before", async () => {
  const sent = [];
  const d = createPromptDelivery({ sendPrompt: async (a) => void sent.push(a) });
  assert.equal((await d.deliver({ sessionId: "s", text: "t", origin: "schedule" })).delivered, true);
  assert.equal(sent.length, 1);
});
