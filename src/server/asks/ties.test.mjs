// Ties for lines led by a main conversation (spec 2026-12-28-lines-sort-themselves §2.1, §2.2): the real record over a made-up
// conversation. Invented data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { askStores } from "../fixtures/askStores.mjs";
import { createAsksEngine } from "./engine.mjs";
import { createAskStore } from "./store.mjs";
import { createTies } from "./ties.mjs";
import { askOfSession } from "./work.mjs";

const PROJECT = "acme-shop";
const MAIN = "ses_main";
const BLOG = "acme-blog";

function box(t) {
  const { store: requests } = askStores(t, "asks-ties-");
  const handle = requests.trackerHandle();
  const w = { clock: 1000, records: [], jobs: [], events: [] };
  const store = createAskStore({ handle, now: () => w.clock });
  const config = { asks: { lineProjects: [PROJECT, BLOG] } };
  const engine = createAsksEngine({
    handle, configGet: async () => config, facts: async () => ({ led: true, project: PROJECT, own: false }), thread: () => ({ parts: [] }),
    timeline: async () => w.records, runs: async () => w.jobs, card: async () => null, userStarted: () => true, commandOf: () => null,
  });
  const ties = createTies({ store, lineProjects: engine.lineProjects, timeline: async (_sid, o) => w.records.slice(-o.maxPages * (o.limit ?? 200)), publish: (e) => w.events.push(e), runs: async () => w.jobs, askOfSession: (sid) => askOfSession(store, () => ({ parts: [{ sessionId: sid }] }), sid) });
  w.ties = ties;
  w.engine = engine;
  w.handle = handle;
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
  /** A message the box posts into the conversation. */
  w.post = (metadata) => record({ id: `msg_post${++n}`, type: "synthetic", metadata });
  w.reply = () => record({ id: `msg_reply${++n}`, type: "assistant", finish: "tool-calls" });
  w.ends = () => {
    record({ id: `msg_end${++n}`, type: "assistant", finish: "stop" });
    record({ id: `idle_${n}`, type: "idle", outcome: "succeeded" });
  };
  /** A task launched from the main conversation by the reply being made, as the job engine records it. */
  w.addItem = (id) => handle.run(
    "INSERT OR IGNORE INTO item(id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at) VALUES (?,?,?,'Post','Why','chat','x','open','{}',?,1,1)",
    id, PROJECT, Number(id.slice(4)), id,
  );
  w.launch = async (jobId, { commit = null, branch = null, project = PROJECT, item = null, session = null, prompt = "Invented brief", taskBrief, base } = {}) => {
    w.jobs.push({ id: jobId, status: "running", prompt, ...(taskBrief ? { taskBrief } : {}), ...(base ? { branchedFrom: base } : {}) });
    await engine.link({ kind: "run", ref: jobId, fromSession: MAIN, at: ++w.clock });
    if (item) w.addItem(item);
    handle.run(
      "INSERT INTO item_run(job_id,project_slug,kind,how,title,status,created_at,code_version,branch,item_id,session_id) VALUES (?,?,'task','launch','Task','done',?,?,?,?,?)",
      jobId, project, w.clock, commit, branch, item, session,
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
  await w.launch("job_1", { branch: "gift-cards-build" });
  w.ends();
  w.result("job_1");
  w.reply();
  await w.launch("job_2", { prompt: "Review gift-cards-build" });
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

test("without a task, a merge made in a line's own conversation is that line's, also once it ended", async (t) => {
  for (const state of ["open", "done"]) {
    const w = box(t);
    const cards = w.line("Gift cards");
    w.store.mark(cards.ask, { work_session: "ses_cards" });
    if (state === "done") w.store.update(cards.ask, { state });
    await w.ties.onMerged(merge(w, { sessionID: "ses_cards" }));
    assert.deepEqual([w.lineOf("merge", REF), w.store.link("merge", REF).how], [cards.ask, "work"], state);
  }
});

test("a merge of another line's task stays that line's, whichever conversation made it", async (t) => {
  const { w, cards, emails } = await mergedAfterTask(t, { commit: SHA });
  w.store.mark(emails.ask, { work_session: "ses_emails" });
  await w.ties.onMerged(merge(w, { sessionID: "ses_emails" }));
  assert.equal(w.lineOf("merge", REF), cards.ask);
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

/** A reply that answers lines A and B, its messages 30 records apart, with a task launched at its end. */
async function twoLineReply(t) {
  const w = box(t);
  const [a, b] = [w.line("Gift cards"), w.line("Order emails")];
  w.user(a.message);
  for (let i = 0; i < 30; i++) w.reply();
  w.user(b.message);
  w.reply();
  await w.launch("job_1");
  w.ends();
  return w;
}

test("a tie refused for two lines is not made once the older message is out of what is read", async (t) => {
  const w = await twoLineReply(t);
  for (let turn = 0; turn < 40; turn++) {
    assert.deepEqual(await w.ties.tieLoose(MAIN), [], `turn ${turn}`);
    for (let i = 0; i < 36; i++) w.reply();
    w.ends();
  }
});

for (const [when, during] of [["during it", true], ["before it starts", false]]) {
  test(`a task's result starts a reply and the user writes about another line ${when}: no tie`, async (t) => {
    const w = box(t);
    const cards = w.line("Gift cards");
    const emails = w.line("Order emails");
    w.user(cards.message);
    w.reply();
    await w.launch("job_1");
    await w.ties.tieLoose(MAIN);
    w.ends();
    w.result("job_1");
    if (during) w.reply();
    w.user(emails.message);
    w.reply();
    await w.launch("job_2");
    assert.deepEqual(await w.ties.tieLoose(MAIN), []);
    assert.equal(w.lineOf("run", "job_2"), "");
  });
}

for (const [what, task] of [["commit", { commit: SHA }], ["branch", { branch: "gift-cards" }]]) {
  test(`a merge of a task with no line, known by its ${what}, is not tied to what is being answered`, async (t) => {
    const w = box(t);
    const emails = w.line("Order emails");
    w.reply();
    await w.launch("job_1", task);
    w.ends();
    w.user(emails.message);
    w.reply();
    await w.ties.onMerged(merge(w));
    assert.equal(w.lineOf("merge", REF), "");
  });
}

test("a task or a merge of one project is not tied to a line of another", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.user(cards.message);
  w.reply();
  await w.launch("job_1", { project: BLOG });
  await w.ties.onMerged(merge(w, { project: BLOG, branch: "other" }));
  await w.ties.tieLoose(MAIN);
  assert.deepEqual([w.lineOf("run", "job_1"), w.lineOf("merge", REF)], ["", ""]);
});

for (const [end, close] of [["filed", (w, line) => w.store.decide("msg_failed", line, MAIN, "added")], ["closed", (w) => w.store.decide("msg_failed", "", MAIN, "none")]]) {
  test(`a message whose reading failed holds the tie until it is ${end}`, async (t) => {
    const w = box(t);
    const cards = w.line("Gift cards");
    w.user(cards.message);
    w.user("msg_failed");
    w.store.addReading({ messageId: "msg_failed", sessionId: MAIN, project: PROJECT, state: "failed" });
    w.reply();
    await w.launch("job_1");
    assert.deepEqual(await w.ties.tieLoose(MAIN), []);
    close(w, cards.ask);
    assert.equal((await w.ties.tieLoose(MAIN)).length, 1);
  });
}

test("new work started from a finished line's result is not tied to it", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.user(cards.message);
  w.reply();
  await w.launch("job_1", { branch: "gift-cards-build" });
  await w.ties.tieLoose(MAIN);
  w.store.update(cards.ask, { state: "done" });
  w.ends();
  w.result("job_1");
  w.reply();
  await w.launch("job_2", { prompt: "Review gift-cards-build" });
  assert.deepEqual(await w.ties.tieLoose(MAIN), []);
  assert.equal(w.lineOf("run", "job_2"), "");
});

/** The reply that `starts` sets off, during which the user writes about line A and Manta launches `job_next`. */
async function steered(t, before) {
  const w = box(t);
  const a = w.line("Gift cards");
  await before(w);
  w.reply();
  w.user(a.message);
  w.reply();
  await w.launch("job_next");
  await w.ties.tieLoose(MAIN);
  return { w, a };
}

for (const [what, starts] of [
  ["the result of a task with no line", async (w) => {
    w.reply();
    await w.launch("job_loose");
    w.ends();
    w.result("job_loose");
  }],
  ["the result of a task the list has no record of", async (w) => w.result("job_unknown")],
  ["a merged pull request post", async (w) => w.post({ source: "merge" })],
]) {
  test(`a reply started by ${what} ties nothing to the line the user then writes about`, async (t) => {
    const { w } = await steered(t, starts);
    assert.equal(w.lineOf("run", "job_next"), "");
  });
}

for (const [what, metadata] of [
  ["a note from a line", { source: "manta", askNote: { ask: "ask_1", title: "Order emails", count: 1 } }],
  ["a line's finish", { source: "manta", askDone: { ask: "ask_1", title: "Order emails" } }],
  ["a topic's outcome", { source: "manta", manta: { kind: "topic-outcome", topicId: "top_1" } }],
  ["a spoken-message note", { source: "spoken", noteId: "note_1" }],
]) {
  test(`${what} before the user's message doesn't stop a tie`, async (t) => {
    const { w, a } = await steered(t, async (w) => w.post(metadata));
    assert.equal(w.lineOf("run", "job_next"), a.ask);
  });
}

test("a task of another project, its item and a later task on that item all stay untied", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.handle.run(
    "INSERT INTO item(id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at) VALUES ('itm_1',?,1,'Post','Why','chat','x','open','{}','k',1,1)",
    BLOG,
  );
  w.user(cards.message);
  w.reply();
  await w.launch("job_1", { project: BLOG });
  await w.engine.link({ kind: "item", ref: "itm_1", fromSession: MAIN, at: ++w.clock });
  await w.ties.tieLoose(MAIN);
  assert.deepEqual([w.lineOf("run", "job_1"), w.lineOf("item", "itm_1")], ["", ""]);
  w.ends();
  w.user(cards.message);
  w.reply();
  w.jobs.push({ id: "job_2", status: "running" });
  await w.engine.link({ kind: "run", ref: "job_2", fromSession: MAIN, item: "itm_1", at: ++w.clock });
  w.handle.run("INSERT INTO item_run(job_id,project_slug,kind,how,title,status,created_at) VALUES ('job_2',?,'task','launch','Task','running',?)", BLOG, w.clock);
  await w.ties.tieLoose(MAIN);
  assert.equal(w.lineOf("run", "job_2"), "");
});

test("a message with neither a reading nor a filing holds the tie until it is filed", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.user(cards.message);
  w.user("msg_unfiled");
  w.reply();
  await w.launch("job_1");
  assert.deepEqual(await w.ties.tieLoose(MAIN), []);
  w.store.decide("msg_unfiled", "", MAIN, "none");
  assert.equal((await w.ties.tieLoose(MAIN)).length, 1);
});

test("work from a reply to the box's pick-up of open lines is tied to nothing, even with one line's message steered in", async (t) => {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.post({ source: "manta", manta: { kind: "pick-up" } });
  w.reply();
  await w.launch("job_1");
  w.user(cards.message);
  w.reply();
  await w.launch("job_2");
  assert.deepEqual(await w.ties.tieLoose(MAIN), []);
  assert.deepEqual([w.lineOf("run", "job_1"), w.lineOf("run", "job_2")], ["", ""]);
});

/** A line with one task tied by the user's message; `then` launches from that task's result. */
async function afterResult(t, first = {}) {
  const w = box(t);
  const cards = w.line("Gift cards");
  w.user(cards.message);
  w.reply();
  await w.launch("job_1", first);
  await w.ties.tieLoose(MAIN);
  w.ends();
  w.then = async (from, jobId, task) => {
    w.ends();
    w.result(from);
    w.reply();
    await w.launch(jobId, task);
    await w.ties.tieLoose(MAIN);
    return w.lineOf("run", jobId);
  };
  return { w, line: cards.ask };
}

test("one filed message, then results whose briefs name nothing: only the message's task is tied", async (t) => {
  const { w, line } = await afterResult(t, { branch: "gift-cards-build" });
  const tied = [w.lineOf("run", "job_1")];
  for (let n = 2; n <= 6; n++) tied.push(await w.then(`job_${n - 1}`, `job_${n}`, { branch: `other-work-${n}` }));
  assert.deepEqual(tied, [line, "", "", "", "", ""]);
});

test("a build, a review naming its branch and a fix naming the review's commit are all on the line", async (t) => {
  const { w, line } = await afterResult(t, { branch: "gift-cards-build" });
  assert.equal(await w.then("job_1", "job_2", { commit: "a1b2c3d4".repeat(5), prompt: "Review the branch gift-cards-build, please" }), line);
  assert.equal(await w.then("job_2", "job_3", { prompt: "Fix the findings on a1b2c3d." }), line);
});

for (const [what, fix] of [
  ["names the build's branch", { prompt: "Fix the review's findings on gift-cards-build" }],
  ["names the build's commit", { prompt: "Fix the review's findings on a1b2c3d" }],
  ["was started from the build's branch", { base: { ref: "gift-cards-build", source: "explicit" } }],
]) {
  test(`after a review that leaves no commit, a fix that ${what} is on the line, as is what follows it`, async (t) => {
    const { w, line } = await afterResult(t, { branch: "gift-cards-build", commit: "a1b2c3d4".repeat(5) });
    assert.equal(await w.then("job_1", "job_2", { prompt: "Review gift-cards-build" }), line);
    assert.equal(await w.then("job_2", "job_3", { ...fix, branch: "gift-cards-fix" }), line);
    assert.equal(await w.then("job_3", "job_4", { prompt: "Review gift-cards-fix" }), line);
  });
}

test("a task may name the work of a line that was since merged into this one", async (t) => {
  const { w, line } = await afterResult(t, { branch: "gift-cards-build" });
  const emails = w.line("Order emails");
  w.user(emails.message);
  w.reply();
  await w.launch("job_2", { branch: "order-emails-build" });
  await w.ties.tieLoose(MAIN);
  w.store.mark(line, { merged_into: emails.ask });
  w.ends();
  w.result("job_2");
  w.reply();
  await w.launch("job_3", { prompt: "Review gift-cards-build" });
  await w.ties.tieLoose(MAIN);
  assert.equal(w.lineOf("run", "job_3"), emails.ask);
});

const FIRST = { branch: "gift-cards", item: "itm_1", session: "ses_child1", commit: "b".repeat(40) };
for (const [what, task] of [
  ["is on the same item", { item: "itm_1" }],
  ["was started from its branch", { base: { ref: "gift-cards", source: "explicit" } }],
  ["was started from the remote's copy of its branch", { base: { ref: "origin/gift-cards", source: "explicit" } }],
  ["has a brief naming its job id", { prompt: "Carry on from job_1." }],
  ["has a brief naming its session", { prompt: "Read ses_child1 first" }],
  ["has a brief naming its branch with the remote's name", { prompt: "Review origin/gift-cards" }],
]) {
  test(`a task started by a result takes its line when it ${what}`, async (t) => {
    const { w, line } = await afterResult(t, FIRST);
    assert.equal(await w.then("job_1", "job_2", task), line);
  });
}

for (const [what, first, task] of [
  ["a longer branch name", FIRST, { prompt: "Build gift-cards-2" }],
  ["a branch that is one plain word", { branch: "review" }, { prompt: "Do a review of the emails" }],
  ["a commit it doesn't start with", FIRST, { prompt: "Look at abcdef1" }],
  ["a branch it was not asked to start from", FIRST, { base: { ref: "gift-cards", source: "remote-default" } }],
  ["its branch only in the chat the box added to the prompt", FIRST, { prompt: "Sort the emails\n\nRecent chat: gift-cards is ready", taskBrief: "Sort the emails" }],
]) {
  test(`a task started by a result takes no line from ${what}`, async (t) => {
    const { w } = await afterResult(t, first);
    assert.equal(await w.then("job_1", "job_2", task), "");
  });
}

test("two starting results on two lines tie nothing, whatever the brief names", async (t) => {
  const { w } = await afterResult(t, { branch: "gift-cards-build" });
  const emails = w.line("Order emails");
  w.user(emails.message);
  w.reply();
  await w.launch("job_2", { branch: "order-emails-build" });
  await w.ties.tieLoose(MAIN);
  w.ends();
  w.result("job_1");
  w.result("job_2");
  w.reply();
  await w.launch("job_3", { prompt: "Review gift-cards-build and order-emails-build" });
  await w.ties.tieLoose(MAIN);
  assert.equal(w.lineOf("run", "job_3"), "");
});

const fileItem = (w, id) => w.engine.link({ kind: "item", ref: id, fromSession: MAIN, at: ++w.clock });

test("an item filed after a result, and a later task on it, take no line", async (t) => {
  const { w } = await afterResult(t, { item: "itm_1" });
  w.addItem("itm_2");
  w.result("job_1");
  w.reply();
  await fileItem(w, "itm_2");
  await w.ties.tieLoose(MAIN);
  assert.equal(w.lineOf("item", "itm_2"), "");
  w.ends();
  w.result("job_1");
  w.reply();
  await w.engine.link({ kind: "run", ref: "job_2", fromSession: MAIN, item: "itm_2", at: ++w.clock });
  w.handle.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,status,created_at) VALUES ('job_2','itm_2',?,'task','launch','Task','running',?)", PROJECT, w.clock);
  await w.ties.tieLoose(MAIN);
  assert.equal(w.lineOf("run", "job_2"), "");
});

test("an item the box filed for a tied task is tied with it", async (t) => {
  const { w, line } = await afterResult(t, { branch: "gift-cards-build" });
  w.addItem("itm_2");
  w.result("job_1");
  w.reply();
  await fileItem(w, "itm_2");
  await w.launch("job_2", { item: "itm_2", prompt: "Review gift-cards-build" });
  await w.ties.tieLoose(MAIN);
  assert.deepEqual([w.lineOf("run", "job_2"), w.lineOf("item", "itm_2")], [line, line]);
});

test("a task whose record is gone takes a line only by being on the same item", async (t) => {
  const { w, line } = await afterResult(t, FIRST);
  w.result("job_1");
  w.reply();
  await w.launch("job_2", { prompt: "Review gift-cards" });
  await w.launch("job_3", { item: "itm_1" });
  w.jobs.length = 0;
  await w.ties.tieLoose(MAIN);
  assert.deepEqual([w.lineOf("run", "job_2"), w.lineOf("run", "job_3")], ["", line]);
});
