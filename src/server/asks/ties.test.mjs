// Ties for lines led by a main conversation (spec 2026-12-28-lines-sort-themselves §2.1, §2.2): the real record over a made-up
// conversation. Invented data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { askStores } from "../fixtures/askStores.mjs";
import { createAsksEngine } from "./engine.mjs";
import { createAskStore } from "./store.mjs";
import { createTies } from "./ties.mjs";

const PROJECT = "acme-shop";
const MAIN = "ses_main";

function box(t) {
  const { store: requests } = askStores(t, "asks-ties-");
  const handle = requests.trackerHandle();
  const w = { clock: 1000, records: [], jobs: [], events: [] };
  const store = createAskStore({ handle, now: () => w.clock });
  const config = { asks: { lineProjects: [PROJECT] } };
  const engine = createAsksEngine({
    handle, configGet: async () => config, facts: async () => ({ led: true, project: PROJECT, own: false }), thread: () => ({ parts: [] }),
    timeline: async () => w.records, runs: async () => w.jobs, card: async () => null, userStarted: () => true, commandOf: () => null,
  });
  const ties = createTies({ store, lineProjects: engine.lineProjects, timeline: async () => w.records, publish: (e) => w.events.push(e) });
  w.ties = ties;
  w.store = store;
  const record = (r) => (w.records.push({ time: { created: ++w.clock }, ...r }), r.id);
  let n = 0;
  /** A line with a message of the user's tied to it. */
  w.line = (title) => {
    const a = store.create({ project: PROJECT, title, session: MAIN });
    const id = `msg_${++n}`;
    store.decide(id, a.id, MAIN, "opened");
    return { ask: a.id, message: id };
  };
  w.user = (id) => record({ id, type: "user", text: "Invented words" });
  w.result = (jobId) => record({ id: `msg_result${++n}`, type: "synthetic", metadata: { source: "subagent", manta: { jobId } } });
  w.reply = () => record({ id: `msg_reply${++n}`, type: "assistant", finish: "tool-calls" });
  w.ends = () => {
    record({ id: `msg_end${++n}`, type: "assistant", finish: "stop" });
    record({ id: `idle_${n}`, type: "idle", outcome: "succeeded" });
  };
  /** A task launched from the main conversation by the reply being made, as the job engine records it. */
  w.launch = async (jobId, { commit = null, branch = null } = {}) => {
    w.jobs.push({ id: jobId, status: "running" });
    await engine.link({ kind: "run", ref: jobId, fromSession: MAIN, at: ++w.clock });
    handle.run(
      "INSERT INTO item_run(job_id,project_slug,kind,how,title,status,created_at,code_version,branch) VALUES (?,?,'task','launch','Task','done',?,?,?)",
      jobId, PROJECT, w.clock, commit, branch,
    );
  };
  w.lineOf = (kind, ref) => store.link(kind, ref).ask_id;
  return w;
}

const SHA = "c".repeat(40);
const merge = (w, over = {}) => ({ project: PROJECT, repo: "acme/shop", number: 7, sha: SHA, base: "main", branch: "gift-cards", sessionID: MAIN, at: ++w.clock, ...over });
const REF = `acme/shop#7@${SHA}`;

test("a main conversation's task, launched while answering a message of one line, is tied; a later pass changes nothing", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.user(cards.message);
  w.reply();
  await w.launch("job_1");
  assert.equal(w.lineOf("run", "job_1"), "");
  assert.deepEqual(await w.ties.tieLoose(MAIN), [{ kind: "run", ref: "job_1", ask: cards.ask, how: "message" }]);
  assert.equal(w.lineOf("run", "job_1"), cards.ask);
  assert.deepEqual(w.events, [{ kind: "asks.changed", payload: { project: PROJECT } }]);
  assert.deepEqual(await w.ties.tieLoose(MAIN), []);
});

test("a reply that answers messages of two lines ties nothing", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  const emails = w.line("Order emails");
  w.user(cards.message);
  w.user(emails.message);
  w.reply();
  await w.launch("job_1");
  assert.deepEqual(await w.ties.tieLoose(MAIN), []);
  assert.equal(w.lineOf("run", "job_1"), "");
});

test("a task launched from that task's result is tied to the same line", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.user(cards.message);
  w.reply();
  await w.launch("job_1");
  w.ends();
  w.result("job_1");
  w.reply();
  await w.launch("job_2");
  assert.deepEqual((await w.ties.tieLoose(MAIN)).map((x) => [x.ref, x.ask, x.how]), [["job_1", cards.ask, "message"], ["job_2", cards.ask, "result"]]);
});

test("a message still being read ties nothing until its line is known", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.user(cards.message);
  w.user("msg_unread");
  w.store.addReading({ messageId: "msg_unread", sessionId: MAIN, project: PROJECT });
  w.reply();
  await w.launch("job_1");
  assert.deepEqual(await w.ties.tieLoose(MAIN), []);
  w.store.moveReading("msg_unread", "pending", { state: "done", decided: [] });
  assert.equal((await w.ties.tieLoose(MAIN)).length, 1);
});

test("work made after the reply ended is not tied to it", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.user(cards.message);
  w.ends();
  await w.launch("job_1");
  assert.deepEqual(await w.ties.tieLoose(MAIN), []);
});

/** The task's line comes from its own reply; the merge is asked for while answering another line's message. */
async function mergedAfterTask(t, task) {
  const w = box(t);
  const cards = w.line("Gift cards");
  const emails = w.line("Order emails");
  w.user(cards.message);
  w.reply();
  await w.launch("job_1", task);
  await w.ties.tieLoose(MAIN);
  w.ends();
  w.user(emails.message);
  w.reply();
  return { w, cards, emails };
}

test("a merge is recorded and tied through its task's commit", async (t) => {
  const { w, cards } = await mergedAfterTask(t, { commit: SHA, branch: "other" });
  await w.ties.onMerged(merge(w));
  assert.deepEqual([w.lineOf("merge", REF), w.store.link("merge", REF).how], [cards.ask, "commit"]);
});

test("without the commit, a merge is tied through its task's branch", async (t) => {
  const { w, cards } = await mergedAfterTask(t, { branch: "gift-cards" });
  await w.ties.onMerged(merge(w));
  assert.deepEqual([w.lineOf("merge", REF), w.store.link("merge", REF).how], [cards.ask, "branch"]);
});

test("without a task, a merge is tied by the message being answered", async (t) => {
  const { w, emails } = await mergedAfterTask(t, {});
  await w.ties.onMerged(merge(w));
  assert.deepEqual([w.lineOf("merge", REF), w.store.link("merge", REF).how], [emails.ask, "message"]);
});

test("the same merge twice leaves one record, with its first tie", async (t) => {
  const { w, cards } = await mergedAfterTask(t, { commit: SHA });
  await w.ties.onMerged(merge(w));
  w.ends();
  await w.ties.onMerged(merge(w));
  assert.deepEqual(w.store.linksOfAsk(cards.ask).filter((l) => l.kind === "merge").map((l) => l.ref), [REF]);
  assert.deepEqual(w.store.unfilled(MAIN), []);
});

test("a merge whose commit belongs to tasks of two lines is not tied, whatever is being answered", async (t) => {
  const { w, emails } = await mergedAfterTask(t, { commit: SHA });
  w.reply();
  await w.launch("job_2", { commit: SHA });
  await w.ties.tieLoose(MAIN);
  assert.equal(w.lineOf("run", "job_2"), emails.ask);
  await w.ties.onMerged(merge(w));
  assert.equal(w.lineOf("merge", REF), "");
});

test("a merge in a project without side chats is not recorded", async (t) => {
  const w = box(t);
  await w.ties.onMerged(merge(w, { project: "other-shop" }));
  assert.equal(w.store.link("merge", REF), null);
});
