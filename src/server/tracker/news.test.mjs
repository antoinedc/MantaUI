// News for a project's chat (notify by judgment §3.4, acceptance 4, 5 and 9) against a real request store and tracker engine, with a fake clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { createTrackerEngine } from "./engine.mjs";
import { createNews } from "./news.mjs";
import { createDecisionWatch } from "../work/pingReads.mjs";
import { createPings } from "../work/pings.mjs";

const MIN = 60_000;
const P = "proj-1";

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-news-"));
  const w = { now: 1_800_000_000_000, chat: true, posts: [], boxed: [], boxMessages: [], cards: new Map(), jobs: [], released: [], notified: new Set(), unready: new Set(), warnings: [], post: null };
  const open = () => {
    w.store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => w.now });
    w.engine = createTrackerEngine({ requestStore: w.store, setup: async () => ({ labels: [], rules: [] }), now: () => w.now, autoKick: false, log: { warn: () => {} } });
    w.news = createNews({
      handle: w.store.trackerHandle(), now: () => w.now, warn: (m) => w.warnings.push(m),
      lastPostAt: (p) => w.engine.lastLimitPostAt(p),
      hasChat: async () => w.chat,
      post: async (a) => { if (w.post) return w.post(a); w.posts.push(a); return { ok: true }; },
      openCards: async () => [...w.cards.values()],
      loadJobs: async () => w.jobs,
      isArtifactReady: (id) => !w.unready.has(id),
      wasNotified: (card) => w.notified.has(card),
      boxSend: async (a) => { if (w.boxSend) return w.boxSend(a); w.boxed.push(a.entry.id); w.news.withdraw(a.entry.id); }, // (its push went out at once)
      boxSendMessage: async (m) => { w.boxMessages.push(m); return w.reach === false ? { unreached: true } : {}; },
      boxRelease: (card) => w.released.push(card),
    });
  };
  open();
  w.restart = () => { w.store.close(); open(); };
  w.after = async (ms) => { w.now += ms; await w.news.pass(); };
  /** A tracker hold, as the decision watch hands it over. */
  w.hold = async (n, extra = {}) => {
    const entry = { id: `wait:itm_${n}:1`, project: P, text: `Question ${n}?`, box: true, ...extra };
    w.cards.set(entry.id, entry);
    await w.news.needsEntry(entry);
    return entry;
  };
  w.file = async (n) => {
    w.jobs = [{ id: "job1", childSessionID: "ses_job", deliverResult: false }];
    await w.news.artifactMade({ sessionId: "ses_job" }, { project: P, id: `art_${n}`, title: `Report ${n}` });
  };
  t.after(() => { w.engine.stop(); w.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return w;
}

test("a question nobody picked up wakes the chat once it is 5 minutes old, with its card", async (t) => {
  const w = world(t);
  await w.hold(1);
  await w.after(4 * MIN);
  assert.equal(w.posts.length, 0);
  await w.after(1 * MIN);
  assert.equal(w.posts.length, 1);
  assert.equal(w.posts[0].project, P);
  assert.equal(w.posts[0].text, 'From the box, not the user. No notification was sent for these:\n- Question 1? (card "wait:itm_1:1")\nDecide whether the user should be notified now. If not, end your turn without a reply.');
  await w.after(60 * MIN);
  assert.equal(w.posts.length, 1, "told once");
});

test("a reply takes the news first: no post", async (t) => {
  const w = world(t);
  await w.hold(1);
  const said = w.engine.takeNotes(P);
  assert.match(said, /No notification was sent for these:\n- Question 1\? \(card "wait:itm_1:1"\)/);
  assert.doesNotMatch(said, /end your turn without a reply/, "a reply is being written: it carries on");
  await w.after(10 * MIN);
  assert.equal(w.posts.length, 0);
  assert.equal(w.engine.takeNotes(P), null);
});

test("ten items in an hour make one post when none of them is a question", async (t) => {
  const w = world(t);
  await w.file(0);
  await w.after(5 * MIN);
  assert.equal(w.posts.length, 1);
  for (let i = 1; i <= 9; i++) { await w.file(i); await w.after(5 * MIN); }
  assert.equal(w.posts.length, 1, "45 minutes later: still the one post");
  await w.after(15 * MIN);
  assert.equal(w.posts.length, 2);
  assert.equal(w.posts[1].text.split("\n").filter((l) => l.startsWith("- ")).length, 9);
});

test("a question posts at most every 15 minutes, carries everything waiting, and does not wait for the hour", async (t) => {
  const w = world(t);
  await w.file(1);
  await w.after(5 * MIN); // the hour's post is used
  await w.file(2);
  await w.hold(1);
  await w.after(5 * MIN);
  assert.equal(w.posts.length, 2, "the question does not wait for the hourly post");
  assert.match(w.posts[1].text, /Report 2[\s\S]*Question 1\?/);
  await w.hold(2);
  await w.after(10 * MIN);
  assert.equal(w.posts.length, 2, "10 minutes after the last question post");
  await w.after(5 * MIN);
  assert.equal(w.posts.length, 3);
});

test("a question post counts towards the hour: a file after it waits", async (t) => {
  const w = world(t);
  await w.hold(1);
  await w.after(5 * MIN);
  await w.file(1);
  await w.after(59 * MIN);
  assert.equal(w.posts.length, 1);
  await w.after(1 * MIN);
  assert.equal(w.posts.length, 2);
});

test("a restart between the note and the post neither loses nor doubles it", async (t) => {
  const w = world(t);
  await w.hold(1);
  w.restart();
  await w.after(5 * MIN);
  w.restart();
  await w.after(60 * MIN);
  assert.equal(w.posts.length, 1);
});

test("a post that failed is sent again as the same message, also after a restart", async (t) => {
  const w = world(t);
  await w.hold(1);
  const tried = [];
  w.post = async (a) => { tried.push(a.messageId); throw new Error("opencode is down"); };
  await w.after(5 * MIN);
  w.restart();
  w.post = null;
  await w.after(MIN);
  assert.deepEqual(w.posts.map((p) => p.messageId), [tried[0]]);
  await w.after(60 * MIN);
  assert.equal(w.posts.length, 1);
});

test("answered, withdrawn, already notified or opened before the post: dropped", async (t) => {
  const w = world(t);
  const a = await w.hold(1);
  const b = await w.hold(2);
  const c = await w.hold(3);
  await w.file(1);
  w.cards.delete(a.id); // answered
  w.news.withdraw(b.id);
  w.notified.add(c.id);
  w.unready.add("art_1"); // opened
  await w.after(10 * MIN);
  assert.equal(w.posts.length, 0);
  assert.equal(w.engine.takeNotes(P), null, "nor handed over with a later reply");
});

test("with no chat open the box sends a question at once and once; a file stays in Ready", async (t) => {
  const w = world(t);
  w.chat = false;
  await w.hold(1);
  await w.file(1);
  await w.after(0);
  w.restart();
  await w.after(60 * MIN);
  assert.deepEqual(w.boxed, ["wait:itm_1:1"]);
  assert.equal(w.posts.length, 0);
});

test("a chat that closed as the post went out: the box sends the question instead", async (t) => {
  const w = world(t);
  await w.hold(1);
  w.post = async () => { w.chat = false; return { ok: false, code: "NO_CHAT" }; };
  await w.after(5 * MIN);
  await w.after(MIN);
  assert.deepEqual(w.boxed, ["wait:itm_1:1"]);
});

test("what a chat hears is not news: its own question, or one of a task whose result comes back to it", async (t) => {
  const w = world(t);
  w.jobs = [{ id: "job1", childSessionID: "ses_job" }, { id: "job2", deliverResult: false, project: { slug: P } }];
  assert.equal(await w.news.needsEntry({ id: "question:sq_chat", project: P, text: "Mine?" }), false);
  assert.equal(await w.news.needsEntry({ id: "question:sq_task", project: P, text: "Task?", jobId: "job1" }), false);
  assert.equal(await w.news.artifactMade({ sessionId: "ses_job" }, { project: P, id: "art_1", title: "Log" }), false);
  assert.equal(await w.news.needsEntry({ id: "review:job2", project: null, text: "Which one?", jobId: "job2" }), true);
  w.cards.set("review:job2", { id: "review:job2", project: P, text: "Which one?" });
  await w.after(5 * MIN);
  assert.equal(w.posts[0].project, P, "placed by the task's own project");
});

test("a task's refused notify reaches the project's chat once, and the box sends it when no chat is open", async (t) => {
  const w = world(t);
  const said = { project: P, sessionId: "ses_run", message: "The price dropped", title: "Watch", urgent: false, card: null };
  w.news.refused(said);
  w.news.refused(said);
  await w.after(5 * MIN);
  assert.equal(w.posts.length, 1);
  assert.equal(w.posts[0].text.split("\n")[1], "- A task asked to notify the user: Watch: The price dropped");
  w.chat = false;
  w.news.refused({ ...said, message: "It is back up" });
  await w.after(0);
  assert.deepEqual(w.boxMessages, [{ message: "It is back up", title: "Watch", urgent: false, sessionId: "ses_run", project: P }]);
});

test("one short read of what waits doesn't lose a question: it is posted, once, when the next read has it", async (t) => {
  const w = world(t);
  const hold = { waitId: "itm_1", holdSeq: 1, question: "Which one?", project: P, since: w.now };
  let waits = [hold];
  const watch = createDecisionWatch({
    read: async () => ({ itemWaits: waits }), bootAt: w.now - MIN, now: () => w.now,
    decision: (entry) => { w.cards.set(entry.id, entry); void w.news.needsEntry(entry); },
    withdraw: (id) => w.news.drop(id),
    stillOpen: (ids) => w.news.restore(ids),
  });
  await watch.check();
  waits = []; // a source failed: it reads as empty
  await watch.check();
  assert.equal(w.engine.takeNotes(P), null, "not handed over while it looks answered");
  waits = [hold];
  await watch.check();
  await w.after(5 * MIN);
  await watch.check();
  await w.after(60 * MIN);
  assert.equal(w.posts.length, 1);
});

test("a short read by the post itself doesn't lose it either", async (t) => {
  const w = world(t);
  const a = await w.hold(1);
  w.cards.delete(a.id);
  await w.after(5 * MIN);
  w.cards.set(a.id, a);
  w.news.restore([a.id]);
  await w.after(MIN);
  w.news.restore([a.id]);
  await w.after(60 * MIN);
  assert.equal(w.posts.length, 1);
});

test("news of a card the user was notified of never comes back", async (t) => {
  const w = world(t);
  const a = await w.hold(1);
  w.notified.add(a.id);
  w.news.withdraw(a.id);
  w.news.restore([a.id]);
  await w.after(60 * MIN);
  assert.equal(w.posts.length, 0);
});

test("only the news chat picks news up with a reply: another chat gets its notes without it, and it stays waiting", async (t) => {
  const w = world(t);
  assert.equal(w.engine.hasNews(P), false);
  await w.hold(1);
  assert.equal(w.engine.hasNews(P), true);
  assert.equal(w.engine.takeNotes(P, { withNews: false }), null);
  assert.equal(w.engine.hasNews(P), true);
  assert.match(w.engine.takeNotes(P, { withNews: true }), /Question 1\?/);
  assert.equal(w.engine.hasNews(P), false);
});

test("a routine run's question is news for the project's chat, although its task reports to that chat; its blocked end is not (the card says it)", async (t) => {
  const w = world(t);
  w.jobs = [{ id: "job1", childSessionID: "ses_job", routine: { routineId: "r1" }, project: { slug: P } }];
  assert.equal(await w.news.needsEntry({ id: "question:sq_1", project: P, text: "Which table?", jobId: "job1" }), true);
  assert.equal(await w.news.needsEntry({ id: "review:job1", project: P, text: "Which table?", jobId: "job1" }), false);
});

test("a given-up routine failure is posted to the project's chat; with no chat open the box sends it, again until it gets through", async (t) => {
  const w = world(t);
  const send = { title: "Digest · failed", message: "boom", sessionId: null, tag: "routine-r1", routineRunId: "run1" };
  w.news.failedRun({ project: P, runId: "run1", text: 'Routine "Digest" failed: boom', send });
  await w.after(5 * MIN);
  assert.match(w.posts[0].text, /- Routine "Digest" failed: boom\n/);
  w.chat = false;
  w.reach = false;
  w.news.failedRun({ project: P, runId: "run2", text: "Failed again", send });
  await w.after(0);
  w.reach = true;
  await w.after(MIN);
  await w.after(MIN);
  assert.deepEqual(w.boxMessages, [{ ...send, project: P }, { ...send, project: P }], "the unreached try, then the one that got through");
});

test("a message that names a card is sent although that card is no longer open", async (t) => {
  const w = world(t);
  w.news.refused({ project: P, sessionId: "ses_run", message: "Look", title: "", urgent: false, card: "question:gone" });
  await w.after(5 * MIN);
  assert.equal(w.posts.length, 1);
});

/** The box's own send, wired to the decision watch as index.mjs wires it: a held or failed one keeps the news. */
function noChat(t) {
  const w = world(t);
  w.chat = false;
  w.sent = [];
  w.reach = true;
  w.away = false; // is the person looking at the project
  const timers = [];
  w.pings = createPings({
    now: () => w.now, warn: () => {}, viewing: () => !w.away,
    send: (p) => (w.reach ? void w.sent.push(p) : { unreached: true }),
    onSent: (items) => { for (const i of items) { w.notified.add(i.id); w.news.withdraw(i.id); } },
    setTimer: (fn, ms) => { const timer = { fn, at: w.now + ms }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.done = true; },
  });
  w.boxSend = async ({ entry }) => w.pings.decision({ id: entry.id, project: entry.project, projectName: "P", text: entry.text, extras: { source: "no-chat" } });
  w.advance = async (ms) => {
    await w.after(ms);
    for (const timer of timers.filter((x) => !x.done && x.at <= w.now)) { timer.done = true; timer.fn(); }
    await new Promise((r) => setImmediate(r));
  };
  w.watch = createDecisionWatch({
    read: async () => ({ itemWaits: w.waits }), now: () => w.now, bootAt: w.now - MIN, warn: () => {}, placeSession: async () => null,
    decision: (entry) => w.news.needsEntry(entry),
    withdraw: (id) => { w.pings.withdraw(id); w.news.drop(id); },
    stillOpen: (ids) => { w.pings.reopen(ids); w.news.restore(ids); },
    setTimer: () => ({ unref() {} }),
  });
  w.wait = { itemId: "itm_1", waitId: "itm_1", holdSeq: 1, project: P, reason: "stuck", since: w.now, question: "Hand it over?" };
  w.card = "wait:itm_1:1";
  w.cards.set(w.card, { id: w.card, project: P, text: "Hand it over?" });
  w.read = async (waits) => { w.waits = waits; await w.watch.check(); await new Promise((r) => setImmediate(r)); };
  return w;
}

test("no chat open: a question held for its push, missed by one read and back in the next is sent once", async (t) => {
  const w = noChat(t);
  await w.read([w.wait]);
  await w.advance(0); // held: the person is looking at the project
  assert.deepEqual(w.sent, []);
  await w.read([]);
  await w.read([w.wait]);
  w.away = true;
  await w.advance(MIN);
  await w.advance(10 * MIN);
  assert.equal(w.sent.length, 1);
  assert.deepEqual(w.sent[0].cards, [w.card]);
});

test("no chat open: a question whose first phone send failed is sent once by a later pass, also after a restart", async (t) => {
  const w = noChat(t);
  w.away = true;
  w.reach = false;
  await w.read([w.wait]);
  await w.advance(0);
  assert.deepEqual(w.sent, []);
  w.restart();
  w.reach = true;
  await w.advance(3 * MIN);
  await w.advance(10 * MIN);
  assert.equal(w.sent.length, 1);
});
