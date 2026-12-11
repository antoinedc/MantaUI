import test from "node:test";
import assert from "node:assert/strict";
import { applyCheck, cardIdOf, foldHistory, liveCardSynthetic, stableMessageId, topicNoteSynthetic } from "./liveCard.mjs";
import { defaultNextAt } from "./engine.mjs";
import { HISTORY_MAX } from "./store.mjs";
import { harness, delivery, settle } from "./fakes.mjs";

const JOB = { job1: { cron: "*/30 * * * *", recurring: true } };

const card = (args) => async ({ sessionId, engine, end }) => {
  const out = await engine.decide("card", sessionId, args);
  if (!out.ok) throw new Error(out.error);
  end(sessionId);
};

async function fire(h, text = "Check Apartments.com") {
  await h.engine.route(delivery({ text }));
  await settle(h);
}

test("foldHistory: identical consecutive results fold into one range; a change starts a new entry; capped at 50, newest first", () => {
  let h = [];
  h = foldHistory(h, "3 listings", 100);
  h = foldHistory(h, "3 listings", 200);
  h = foldHistory(h, "3 listings", 300);
  assert.deepEqual(h, [{ from: 100, to: 300, status: "3 listings" }]);
  h = foldHistory(h, "4 listings", 400);
  assert.deepEqual(h, [
    { from: 400, to: 400, status: "4 listings" },
    { from: 100, to: 300, status: "3 listings" },
  ]);
  for (let i = 0; i < 80; i++) h = foldHistory(h, `s${i}`, 500 + i);
  assert.equal(h.length, HISTORY_MAX);
  assert.equal(h[0].status, "s79");
});

test("applyCheck: first check and a news check post an anchor; a no-news check does not and keeps its anchor", () => {
  const base = { cardId: "lc_j", scheduleJobId: "j", targetSessionId: "t", anchorSessionId: "t", watched: "w", status: "s", now: 1, nextAt: 2 };
  const first = applyCheck(null, { ...base, news: false });
  assert.equal(first.postAnchor, true);
  const existing = { ...first.card, messageId: "msg_1" };
  assert.equal(applyCheck(existing, { ...base, status: "s", news: false, now: 5 }).postAnchor, false);
  assert.equal(applyCheck(existing, { ...base, status: "s2", news: true, now: 5 }).postAnchor, true);
  assert.equal(applyCheck({ ...existing, endedAt: 9 }, { ...base, news: false }).postAnchor, true, "a card whose check-ins resumed is shown again");
});

test("ids are the same for the same thing: a card per schedule job, a message per (queue item, purpose)", () => {
  assert.equal(cardIdOf("abc"), "lc_abc");
  assert.equal(stableMessageId("bq_1", "anchor"), stableMessageId("bq_1", "anchor"));
  assert.notEqual(stableMessageId("bq_1", "anchor"), stableMessageId("bq_1", "note"));
  assert.match(stableMessageId("bq_1", "anchor"), /^msg_[0-9a-f]{32}$/);
});

test("the posted parts carry metadata the box maps: kind live-card / topic-note, source manta, queued delivery, no resume", () => {
  const c = { id: "lc_j", watched: "App Store review", status: "In review", topicId: "t1" };
  const s = liveCardSynthetic({ messageId: "msg_a", card: c });
  assert.equal(s.metadata.source, "manta");
  assert.deepEqual(s.metadata.manta, { kind: "live-card", cardId: "lc_j", topicId: "t1" });
  assert.equal(s.delivery, "queue");
  assert.equal("resume" in s, false, "a note starts no turn");
  const n = topicNoteSynthetic({ messageId: "msg_b", text: "Rent went up", topicId: null, source: "Webhook" });
  assert.deepEqual(n.metadata.manta, { kind: "topic-note", source: "Webhook" });
});

test("the first check creates the card and posts exactly one anchor", async () => {
  const h = harness({ scheduleJobs: JOB, script: card({ watched: "Apartments.com", status: "3 listings", news: false }) });
  try {
    await fire(h);
    assert.equal(h.calls.synthetic.length, 1);
    const [{ sid, body }] = h.calls.synthetic;
    assert.equal(sid, "ses_chat");
    assert.equal(body.metadata.manta.kind, "live-card");
    const c = h.store.getCardByJob("job1");
    assert.equal(c.watched, "Apartments.com");
    assert.equal(c.status, "3 listings");
    assert.equal(c.messageId, body.id);
    assert.equal(c.nextAt, h.clock.now() + 30 * 60_000, "next check from the cron");
    assert.equal(c.history.length, 1);
    assert.equal(h.store.readItemsForBox()[0].action, "card");
    assert.equal(h.calls.fallback.length, 0, "nothing was put into the chat as a message");
  } finally {
    h.cleanup();
  }
});

test("ten no-news checks post nothing and only update the time; one news check posts one new anchor and the old one is no longer current", async () => {
  let args = { watched: "Apartments.com", status: "3 listings", news: false };
  const h = harness({ scheduleJobs: JOB, script: async (ctx) => card(args)(ctx) });
  try {
    await fire(h);
    const first = h.store.getCardByJob("job1");
    for (let i = 0; i < 10; i++) {
      h.clock.advance(30 * 60_000);
      await fire(h);
    }
    assert.equal(h.calls.synthetic.length, 1, "ten quiet checks posted nothing");
    const after = h.store.getCardByJob("job1");
    assert.equal(after.messageId, first.messageId);
    assert.ok(after.checkedAt > first.checkedAt, "the checked time moved");
    assert.equal(after.history.length, 1, "identical results collapsed into one range");
    assert.equal(after.history[0].from, first.checkedAt);
    assert.equal(after.history[0].to, after.checkedAt);

    args = { watched: "Apartments.com", status: "4 listings (1 new)", news: true };
    h.clock.advance(30 * 60_000);
    await fire(h);
    assert.equal(h.calls.synthetic.length, 2, "one news check, one new anchor");
    const moved = h.store.getCardByJob("job1");
    assert.equal(moved.messageId, h.calls.synthetic[1].body.id);
    assert.notEqual(moved.messageId, first.messageId, "only the new copy is current");
    assert.equal(moved.history.length, 2);
    assert.equal(moved.history[0].status, "4 listings (1 new)");
  } finally {
    h.cleanup();
  }
});

test("a card is only for a repeating schedule: other sources and one-time jobs are refused", async () => {
  let refused;
  const h = harness({
    scheduleJobs: { once: { cron: "0 9 * * *", recurring: false }, job1: JOB.job1 },
    script: async ({ sessionId, engine, end }) => {
      refused = await engine.decide("card", sessionId, { watched: "w", status: "s" });
      await engine.decide("quiet", sessionId, {});
      end(sessionId);
    },
  });
  try {
    await h.engine.route(delivery({ origin: "webhook", sourceRef: "hook1", coalesceKey: undefined }));
    await settle(h);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /Live cards are for repeating check-ins/);
    await h.engine.route(delivery({ sourceRef: "once", coalesceKey: "sched:once" }));
    await settle(h);
    assert.match(refused.error, /Live cards are for repeating check-ins/);
    assert.equal(h.store.getCardByJob("once"), null);
    assert.equal(h.calls.synthetic.length, 0);
  } finally {
    h.cleanup();
  }
});

test("needsYou also asks the founder, through the project chat", async () => {
  const h = harness({ scheduleJobs: JOB, script: card({ watched: "Lease", status: "Landlord wants a decision", news: true, needsYou: true }) });
  try {
    await fire(h);
    assert.equal(h.store.getCardByJob("job1").needsYou, true);
    assert.equal(h.calls.ask.length, 1);
    assert.match(h.calls.ask[0].text, /Lease: Landlord wants a decision/);
  } finally {
    h.cleanup();
  }
});

test("the card ends when its schedule goes, or is disabled; its final status stays; nothing is posted", async () => {
  const jobs = { job1: { ...JOB.job1 } };
  const h = harness({ scheduleJobs: jobs, script: card({ watched: "Apartments.com", status: "3 listings", news: false }) });
  try {
    await fire(h);
    await h.engine.sweep();
    assert.equal(h.store.getCardByJob("job1").endedAt, null, "still scheduled: stays");
    jobs.job1.disabled = true;
    h.clock.advance(60_000);
    await h.engine.sweep();
    const c = h.store.getCardByJob("job1");
    assert.equal(c.endedAt, h.clock.now());
    assert.equal(c.status, "3 listings", "the final status is kept");
    assert.equal(h.calls.synthetic.length, 1, "nothing was posted when it ended");

    // and a card whose job was deleted outright ends too
    h.store.saveCard({ ...h.store.getCardByJob("job1"), endedAt: null });
    delete jobs.job1;
    await h.engine.sweep();
    assert.notEqual(h.store.getCardByJob("job1").endedAt, null);
  } finally {
    h.cleanup();
  }
});

test("the card ends when its topic is done; an unknown (a check that failed) never ends it", async () => {
  let done = false;
  let throws = false;
  const h = harness({
    scheduleJobs: JOB,
    deps: {
      topicOfScheduleJob: () => "topic_1",
      topicDone: async () => {
        if (throws) throw new Error("can't tell");
        return done;
      },
      onLiveCardChange: () => {},
    },
    script: card({ watched: "w", status: "s", news: false }),
  });
  try {
    await fire(h);
    assert.equal(h.store.getCardByJob("job1").topicId, "topic_1");
    throws = true;
    await h.engine.sweep();
    assert.equal(h.store.getCardByJob("job1").endedAt, null, "not knowing is not 'done'");
    throws = false;
    done = true;
    await h.engine.sweep();
    assert.notEqual(h.store.getCardByJob("job1").endedAt, null);
    assert.ok(h.calls.cardChanged.length >= 2, "the topic is told when the card starts and when it ends");
    assert.deepEqual(h.calls.cardChanged[0], { topicId: "topic_1" });
  } finally {
    h.cleanup();
  }
});

test("background:live-cards returns the cards of the session's lineage, with a revision; never an item", async () => {
  const h = harness({ scheduleJobs: JOB, deps: { lineageOf: async (sid) => (sid === "ses_new" ? ["ses_new", "ses_chat"] : [sid]) }, script: card({ watched: "w", status: "s", news: false }) });
  try {
    await fire(h);
    const wire = await h.engine.liveCards({ sessionId: "ses_new" });
    assert.equal(wire.supported, true);
    assert.equal(wire.cards.length, 1);
    assert.deepEqual(Object.keys(wire.cards[0]).sort(), ["checkedAt", "endedAt", "history", "id", "messageId", "needsYou", "nextAt", "status", "topicId", "watched"]);
    assert.ok(wire.revision > 0);
    assert.deepEqual((await h.engine.liveCards({ sessionId: "ses_other" })).cards, []);
    assert.deepEqual(await h.engine.liveCards({ sessionId: "" }), { supported: false });
    assert.equal(JSON.stringify(wire).includes("summary"), false);
  } finally {
    h.cleanup();
  }
});

test("hints: one background.updated per second at most, carrying the session ids", async () => {
  const h = harness({ scheduleJobs: JOB, script: card({ watched: "w", status: "s", news: false }) });
  try {
    await fire(h);
    assert.equal(h.calls.hints.length, 0, "coalesced, not yet published");
    h.clock.advance(1100);
    assert.equal(h.calls.hints.length, 1);
    assert.equal(h.calls.hints[0].kind, "background.updated");
    assert.ok(h.calls.hints[0].payload.sessionIds.includes("ses_chat"));
  } finally {
    h.cleanup();
  }
});

test("defaultNextAt is the next cron minute after the check", () => {
  const from = new Date(2026, 11, 10, 12, 5).getTime();
  assert.equal(defaultNextAt("*/30 * * * *", from), new Date(2026, 11, 10, 12, 30).getTime());
});
