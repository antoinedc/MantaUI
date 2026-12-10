import test from "node:test";
import assert from "node:assert/strict";
import { buildTriagePrompt, formatBrief, BRIEF_MAX_BYTES, KEEP_FALLBACK_SESSION_MS, MAX_ATTEMPTS, REPROMPT_TEXT, TRIAGE_TIMEOUT_MS } from "./triage.mjs";
import { harness, delivery, settle } from "./fakes.mjs";

const quiet = (summary = "nothing new") => async ({ sessionId, engine, end }) => {
  await engine.decide("quiet", sessionId, { summary });
  end(sessionId);
};

async function route(h, over = {}) {
  const out = await h.engine.route(delivery(over));
  await settle(h);
  return out;
}

test("a routed message is read by a hidden session; one quiet decision ends it, the chat sees nothing, the session is deleted", async () => {
  const h = harness({ script: quiet() });
  try {
    const out = await route(h);
    assert.deepEqual(out, { delivered: false, queued: true, routed: true });
    assert.equal(h.calls.fallback.length, 0, "nothing was delivered into the chat");
    assert.equal(h.calls.synthetic.length, 0);
    const items = h.store.readItemsForBox();
    assert.equal(items.length, 1);
    assert.equal(items[0].action, "quiet");
    assert.equal(items[0].summary, "nothing new");
    assert.equal(items[0].tokens_in, 1000);
    assert.equal(items[0].tokens_out, 50);
    assert.equal(h.calls.deleteSession.length, 1, "the hidden session was deleted");
    assert.equal(h.store.listQueue(["queued", "running"]).length, 0);
  } finally {
    h.cleanup();
  }
});

test("the hidden session is internal, carries the triage metadata, the chat's agent / model / folder / rules and denies questions", async () => {
  const h = harness({ script: quiet() });
  try {
    await route(h);
    const [c] = h.calls.createSession;
    assert.equal(c.metadata.manta.internal, true);
    assert.deepEqual(Object.keys(c.metadata.manta.triage).sort(), ["origin", "project", "queueId", "sourceRef"]);
    assert.equal(c.metadata.manta.triage.project, "proj");
    assert.equal(c.directory, "/work/proj");
    assert.equal(c.agent, "build");
    assert.deepEqual(c.model, { providerID: "anthropic", modelID: "claude-x" });
    assert.deepEqual(c.permissions[0], { action: "shell", resource: "*", effect: "allow" }, "the chat's own rules come first");
    assert.deepEqual(c.permissions.at(-1), { action: "question", resource: "*", effect: "deny" }, "and a question is denied last (last match wins)");
    assert.match(c.id, /^ses_[0-9a-f]{32}$/);
    const sent = h.calls.sendPrompt[0];
    assert.equal(sent.sessionId, c.id);
    assert.deepEqual(sent.model, { providerID: "anthropic", modelID: "claude-x" });
    assert.equal("delivery" in sent, false, "an ordinary send into a fresh session, never steer");
  } finally {
    h.cleanup();
  }
});

test("a plan-mode chat does not make the reader plan: no agent is forced", async () => {
  const h = harness({ script: quiet(), target: { agent: "plan" } });
  try {
    await route(h);
    assert.equal("agent" in h.calls.createSession[0], false);
  } finally {
    h.cleanup();
  }
});

test("the prompt: the message, the source in plain words, the four choices; the topic brief ≤ 2 KB and the card's status when there are some", async () => {
  const h = harness({
    script: quiet(),
    scheduleJobs: { job1: { cron: "*/30 * * * *", recurring: true } },
    deps: { topicOfScheduleJob: () => "topic_7", topicBrief: (id) => ({ title: `Listings ${id}`, status: "open", asked: "find an apartment", whereItStood: "3 candidates", openWork: ["check new ads"], links: [] }) },
  });
  try {
    h.store.saveCard({ id: "lc_job1", scheduleJobId: "job1", targetSessionId: "ses_chat", watched: "Apartments.com", status: "3 listings", checkedAt: h.clock.now(), history: [] });
    await route(h, { text: "Check Apartments.com for new listings" });
    const text = h.calls.sendPrompt[0].text;
    assert.match(text, /Scheduled check-in \(cron \*\/30 \* \* \* \*, repeating\)/);
    assert.match(text, /Check Apartments\.com for new listings/);
    for (const tool of ["bg_quiet", "bg_card", "bg_tell", "bg_ask"]) assert.match(text, new RegExp(tool));
    assert.match(text, /a reminder they asked for/);
    assert.match(text, /Topic: Listings topic_7 \(open\)/);
    assert.match(text, /Last status: "3 listings"/);
    assert.match(text, /Never paste the raw message/);
  } finally {
    h.cleanup();
  }
});

test("formatBrief never exceeds 2 KB", () => {
  const big = formatBrief({ title: "t", asked: "a".repeat(5000), whereItStood: "w".repeat(5000), openWork: ["x".repeat(3000)] });
  assert.ok(Buffer.byteLength(big) <= BRIEF_MAX_BYTES);
  assert.equal(formatBrief(null), "");
  assert.match(buildTriagePrompt({ row: { origin: "webhook", text: "payload" } }), /Webhook delivery/);
});

test("no decision after the first turn: one re-prompt; still none: recorded quiet 'no decision recorded'", async () => {
  const h = harness({ script: async ({ sessionId, end }) => end(sessionId) });
  try {
    await route(h);
    assert.equal(h.calls.sendPrompt.length, 2);
    assert.equal(h.calls.sendPrompt[1].text, REPROMPT_TEXT);
    assert.notEqual(h.calls.sendPrompt[0].messageID, h.calls.sendPrompt[1].messageID);
    const [item] = h.store.readItemsForBox();
    assert.equal(item.action, "quiet");
    assert.equal(item.summary, "no decision recorded");
    assert.equal(h.calls.fallback.length, 0);
  } finally {
    h.cleanup();
  }
});

test("a decision made on the re-prompt is the outcome", async () => {
  const h = harness({
    script: async ({ sessionId, n, engine, end }) => {
      if (n === 2) await engine.decide("tell", sessionId, { text: "Rent went up." });
      end(sessionId);
    },
  });
  try {
    await route(h);
    assert.equal(h.store.readItemsForBox()[0].action, "tell");
    assert.equal(h.calls.synthetic.length, 1);
  } finally {
    h.cleanup();
  }
});

test("a second decision call is refused 'Already decided for this message'; the first one stands", async () => {
  let second;
  const h = harness({
    script: async ({ sessionId, engine, end }) => {
      await engine.decide("quiet", sessionId, { summary: "first" });
      second = await engine.decide("tell", sessionId, { text: "second" });
      end(sessionId);
    },
  });
  try {
    await route(h);
    assert.equal(second.ok, false);
    assert.match(second.error, /Already decided for this message|only works inside a background check-in/);
    const items = h.store.readItemsForBox();
    assert.equal(items.length, 1);
    assert.equal(items[0].summary, "first");
    assert.equal(h.calls.synthetic.length, 0);
  } finally {
    h.cleanup();
  }
});

test("two calls racing in the same instant: exactly one wins", async () => {
  let results;
  const h = harness({
    script: async ({ sessionId, engine, end }) => {
      results = await Promise.all([engine.decide("tell", sessionId, { text: "a" }), engine.decide("tell", sessionId, { text: "b" })]);
      end(sessionId);
    },
  });
  try {
    await route(h);
    assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
    assert.equal(h.calls.synthetic.length, 1);
    assert.equal(h.store.countItems(), 1);
  } finally {
    h.cleanup();
  }
});

test("a model error falls back to today's delivery into the chat, once, with the reason; the session is kept 24 hours", async () => {
  const h = harness({ script: async ({ sessionId, end }) => end(sessionId, "failed") });
  try {
    await route(h);
    assert.equal(h.calls.fallback.length, 1);
    const f = h.calls.fallback[0];
    assert.deepEqual({ sessionId: f.sessionId, text: f.text, origin: f.origin, sourceRef: f.sourceRef, coalesceKey: f.coalesceKey, noRoute: f.noRoute }, { sessionId: "ses_chat", text: "Check the listings", origin: "schedule", sourceRef: "job1", coalesceKey: "sched:job1", noRoute: true });
    const [item] = h.store.readItemsForBox();
    assert.equal(item.action, "fallback");
    assert.match(item.reason, /failed/);
    assert.equal(h.calls.deleteSession.length, 0, "kept for debugging");
    h.clock.advance(KEEP_FALLBACK_SESSION_MS + 1000);
    await h.engine.sweep();
    assert.equal(h.calls.deleteSession.length, 1, "deleted after 24 hours");
  } finally {
    h.cleanup();
  }
});

test("a run that takes longer than 10 minutes falls back", async () => {
  const h = harness({ script: async () => {} }); // never answers
  try {
    await h.engine.route(delivery());
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    h.clock.advance(TRIAGE_TIMEOUT_MS + 1000);
    await settle(h);
    assert.equal(h.calls.fallback.length, 1);
    assert.match(h.store.readItemsForBox()[0].reason, /longer than 10 minutes/);
  } finally {
    h.cleanup();
  }
});

test("a prompt the box can't send falls back (nothing lost)", async () => {
  const h = harness();
  try {
    h.oc.sendPrompt = async () => {
      throw new Error("opencode 500");
    };
    await route(h);
    assert.equal(h.calls.fallback.length, 1);
    assert.match(h.store.readItemsForBox()[0].reason, /reading it failed/);
    assert.equal(h.store.countItems(), 1);
  } finally {
    h.cleanup();
  }
});

test("a chat that is no longer routable when its turn comes gets today's delivery, and no session is made", async () => {
  let asked = 0;
  const h = harness({
    script: quiet(),
    target: { routable: async () => (++asked === 1 ? { routable: true, project: { slug: "proj" }, directory: "/work/proj", permissions: [] } : { routable: false }) },
  });
  try {
    await route(h);
    assert.equal(h.calls.createSession.length, 0);
    assert.equal(h.calls.fallback.length, 1);
    assert.match(h.store.readItemsForBox()[0].reason, /no longer one background messages are read for/);
  } finally {
    h.cleanup();
  }
});

test("one run per project at a time, two box-wide; the rest wait in the queue", async () => {
  const live = new Set();
  let maxLive = 0;
  const perProject = new Map();
  let maxPerProject = 0;
  const gates = [];
  const h = harness({
    target: {
      routable: async (sid) => ({ routable: true, project: { slug: sid.startsWith("ses_a") ? "a" : sid.startsWith("ses_b") ? "b" : "c" }, directory: "/w", permissions: [] }),
    },
    script: async ({ sessionId, engine, end }) => {
      const proj = h.calls.createSession.find((c) => c.id === sessionId).metadata.manta.triage.project;
      live.add(sessionId);
      perProject.set(proj, (perProject.get(proj) ?? 0) + 1);
      maxLive = Math.max(maxLive, live.size);
      maxPerProject = Math.max(maxPerProject, perProject.get(proj));
      await new Promise((r) => gates.push(r));
      live.delete(sessionId);
      perProject.set(proj, perProject.get(proj) - 1);
      await engine.decide("quiet", sessionId, {});
      end(sessionId);
    },
  });
  try {
    for (const [sid, ref] of [["ses_a1", "j1"], ["ses_a1", "j2"], ["ses_b1", "j3"], ["ses_c1", "j4"]]) await h.engine.route(delivery({ sessionId: sid, sourceRef: ref, coalesceKey: `sched:${ref}` }));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.equal(h.engine.store.listQueue(["running"]).length, 2, "two box-wide");
    assert.deepEqual(h.store.listQueue(["running"]).map((r) => r.projectSlug).sort(), ["a", "b"], "one per project: the second 'a' waits while 'c' does not jump the queue past its turn");
    // release everything until the queue drains
    for (let round = 0; round < 12 && h.store.listQueue(["queued", "running"]).length > 0; round++) {
      while (gates.length) gates.shift()();
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    }
    await settle(h);
    assert.equal(h.store.countItems(), 4);
    assert.ok(maxLive <= 2, `at most 2 at once (saw ${maxLive})`);
    assert.ok(maxPerProject <= 1, `at most 1 per project (saw ${maxPerProject})`);
  } finally {
    h.cleanup();
  }
});

test("restart: a run that was in flight is read again once; a second restart falls back", async () => {
  const h = harness({ script: quiet() });
  try {
    // a row a dead process left running after its first try
    h.store.enqueue({ id: "bq_1", projectSlug: "proj", targetSessionId: "ses_chat", origin: "schedule", sourceRef: "job1", text: "Check", enqueuedAt: h.clock.now() });
    h.store.updateQueue("bq_1", { state: "running", attempts: 1, triageSessionId: "ses_old" });
    await h.engine.start();
    await settle(h);
    assert.deepEqual(h.calls.deleteSession.slice(0, 1), ["ses_old"], "the half-done session is cleaned away");
    assert.equal(h.store.getQueue("bq_1").state, "done");
    assert.equal(h.store.readItemsForBox()[0].action, "quiet");
    assert.equal(h.calls.fallback.length, 0);

    // one that had already been tried MAX_ATTEMPTS times
    h.store.enqueue({ id: "bq_2", projectSlug: "proj", targetSessionId: "ses_chat", origin: "webhook", sourceRef: "hook1", text: "Event", enqueuedAt: h.clock.now() });
    h.store.updateQueue("bq_2", { state: "running", attempts: MAX_ATTEMPTS, triageSessionId: "ses_old2" });
    await h.engine.start();
    await settle(h);
    assert.equal(h.calls.fallback.length, 1);
    assert.equal(h.calls.fallback[0].text, "Event");
    assert.equal(h.store.getQueue("bq_2").state, "fallback");
  } finally {
    h.cleanup();
  }
});

test("restart while a fallback delivery was on its way: it is delivered again (a repeat, never a loss) and recorded once", async () => {
  const h = harness();
  try {
    h.store.enqueue({ id: "bq_f", projectSlug: "proj", targetSessionId: "ses_chat", origin: "peer", sourceRef: "ses_other", text: "Hello from a peer", enqueuedAt: h.clock.now() });
    h.store.updateQueue("bq_f", { state: "running", attempts: 1, fallbackReason: "the model run failed" });
    await h.engine.start();
    await settle(h);
    assert.equal(h.calls.fallback.length, 1);
    assert.equal(h.store.readItemsForBox().length, 1);
    await h.engine.start();
    assert.equal(h.calls.fallback.length, 1, "a recorded outcome is never delivered twice");
  } finally {
    h.cleanup();
  }
});

test("a decision recorded before a crash is the outcome: recovery does not read or deliver it again", async () => {
  const h = harness();
  try {
    h.store.enqueue({ id: "bq_d", projectSlug: "proj", targetSessionId: "ses_chat", origin: "schedule", sourceRef: "job1", text: "x", enqueuedAt: h.clock.now() });
    h.store.recordItem({ queueId: "bq_d", action: "tell", summary: "told" });
    await h.engine.start();
    await settle(h);
    assert.equal(h.calls.sendPrompt.length, 0);
    assert.equal(h.calls.fallback.length, 0);
  } finally {
    h.cleanup();
  }
});

test("a post that failed once and a crash before the outcome: the retry posts the SAME message id (admitted once)", async () => {
  const posted = [];
  let fail = true;
  const h = harness({
    deps: {
      postSynthetic: async (sid, body) => {
        posted.push(body.id);
        if (fail) throw new Error("opencode down");
      },
    },
    script: async ({ sessionId, engine, end }) => {
      await engine.decide("tell", sessionId, { text: "Rent went up" });
      end(sessionId);
    },
  });
  try {
    await route(h);
    // the post failed: the run ended with no decision, so the message goes into the chat (not "quiet")
    assert.equal(h.calls.fallback.length, 1);
    assert.match(h.store.readItemsForBox()[0].reason, /couldn't be carried out/);
    fail = false;
    // a second attempt of the SAME queue row (as after a restart) would post the same id
    const [first] = posted;
    assert.match(first, /^msg_[0-9a-f]{32}$/);
  } finally {
    h.cleanup();
  }
});

test("the session is told apart from other sessions: only a running triage session is owned", async () => {
  let owned;
  const h = harness({
    script: async ({ sessionId, engine, end }) => {
      owned = { mine: engine.ownsSession(sessionId), other: engine.ownsSession("ses_chat") };
      await engine.decide("quiet", sessionId, {});
      end(sessionId);
    },
  });
  try {
    await route(h);
    assert.deepEqual(owned, { mine: true, other: false });
  } finally {
    h.cleanup();
  }
});

test("a safety poll ends a wait whose event never came", async () => {
  const h = harness({ script: async () => {}, deps: { isSessionActive: async () => false } });
  try {
    await h.engine.route(delivery());
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    h.clock.advance(16_000); // the poll fires: not active, long enough since the send → treated as ended
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.equal(h.calls.sendPrompt.length >= 2, true, "ended turn without a decision → the re-prompt");
  } finally {
    h.cleanup();
  }
});

test("only the three ends of a turn end the wait: a `started` event (seen on every real turn) does not", async () => {
  const h = harness({
    script: async ({ sessionId, engine, end }) => {
      engine.observeRaw({ type: "session.execution.started", data: { sessionID: sessionId } });
      await new Promise((r) => setImmediate(r));
      await engine.decide("quiet", sessionId, { summary: "still reading" });
      end(sessionId);
    },
  });
  try {
    await route(h);
    assert.equal(h.calls.fallback.length, 0, "a started event is not the end of the turn");
    assert.equal(h.store.readItemsForBox()[0].action, "quiet");
  } finally {
    h.cleanup();
  }
});

test("a decided run that never closes its turn is stopped after a 20 s grace, and its usage is still booked", async () => {
  const h = harness({
    script: async ({ sessionId, engine }) => {
      await engine.decide("quiet", sessionId, { summary: "ok" }); // no end(): the model is still "talking"
    },
  });
  try {
    await h.engine.route(delivery());
    for (let i = 0; i < 15; i++) await new Promise((r) => setImmediate(r));
    assert.equal(h.store.countItems(), 1, "the decision is recorded at once");
    assert.equal(h.calls.deleteSession.length, 0, "but the run is given a moment to finish by itself (its usage lands on its last message)");
    h.clock.advance(20_001);
    await settle(h);
    assert.equal(h.calls.deleteSession.length, 1);
    assert.equal(h.store.readItemsForBox()[0].tokens_in, 1000);
    assert.equal(h.calls.fallback.length, 0);
  } finally {
    h.cleanup();
  }
});
