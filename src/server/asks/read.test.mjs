// The list of asks behind side chats (`asks:list`): what each line says and which group it is in. Invented data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequestStore } from "../requests/store.mjs";
import { askStores } from "../fixtures/askStores.mjs";
import { createAsksRead } from "./read.mjs";
import { createAskStore } from "./store.mjs";

const PROJECT = "acme-shop";
const DIR = "/home/sam/acme-shop";

function box(t, { on = true } = {}) {
  const { store } = askStores(t, "asks-read-");
  const w = { clock: 1000, jobs: [], cards: {}, moved: {}, folders: {}, busy: [], runsBroken: false, sessionReads: [], background: {}, turnEnded: {} };
  w.asks = createAskStore({ handle: store.trackerHandle(), now: () => ++w.clock });
  w.read = createAsksRead({
    now: () => w.clock,
    store: w.asks,
    lineEnabled: async () => on,
    publish: () => {},
    runs: async () => {
      if (w.runsBroken) throw new Error("disk gone");
      return w.jobs;
    },
    card: async (id) => w.cards[id] ?? null,
    liveSession: (sid) => w.moved[sid] ?? sid,
    readSession: async (sid) => {
      w.sessionReads.push(sid);
      return w.folders[sid] === null ? { state: "missing" } : { state: "found", session: { directory: w.folders[sid] ?? DIR } };
    },
    runningSessions: () => w.busy,
    inBackground: async (sid) => (sid in w.background ? w.background[sid] : false),
    completedSince: async (sid, at) => (w.turnEnded[sid] === null ? null : (w.turnEnded[sid] ?? 0) > at),
  });
  /** An ask opened from the main conversation; `work`: it has its own working conversation. */
  w.ask = (title, { work = null, message = null, now = null } = {}) => {
    const a = w.asks.create({ project: PROJECT, title, session: "ses_main", nowText: now, openedMessage: message });
    if (work) w.asks.mark(a.id, { work_session: work });
    if (message) w.asks.decide(message, a.id, "ses_main", "opened");
    return a.id;
  };
  /** A run tied to `askId` (null: tied to none). */
  w.run = (askId, { id = `job_${w.jobs.length + 1}`, status = "running", parent = "ses_work", said = null, ...rest } = {}) => {
    const at = ++w.clock;
    const job = { id, status, parentSessionID: parent, childSessionID: `ses_${id}`, createdAt: at, finishedAt: ["running", "queued"].includes(status) ? null : at, ...rest };
    w.jobs.push(job);
    w.asks.putLink({ kind: "run", ref: id, askId: askId ?? "", fromSession: parent, how: askId ? "launcher" : "none", nowText: said, at });
    return job;
  };
  w.question = (askId, text, { id = "tq_1", state = "open" } = {}) => {
    w.cards[id] = { id, state, questions: [{ question: text, options: [] }] };
    w.asks.putLink({ kind: "card", ref: id, askId, fromSession: "ses_work", how: "asker", at: ++w.clock });
  };
  w.list = () => w.read.list(PROJECT);
  w.line = async (id) => (await w.list()).asks.find((a) => a.id === id);
  return w;
}

test("where side chats are off the answer is {enabled:false}, and nothing is read", async (t) => {
  const w = box(t, { on: false });
  w.runsBroken = true;
  assert.deepEqual(await w.list(), { enabled: false });
});

test("a line nobody started is waiting, says Manta is on it, and opens the main conversation at its message", async (t) => {
  const w = box(t);
  const id = w.ask("Gift cards", { message: "msg_1" });
  assert.deepEqual(await w.line(id), {
    id, title: "Gift cards", state: "waiting", line: "Manta is picking this up", movedAt: 1001, seen: false,
    open: { sessionId: "ses_main", messageId: "msg_1", cwd: DIR }, runs: [],
  });
});

test("a line runs only while a run of it, or its own conversation, is running", async (t) => {
  const w = box(t);
  const byRun = w.ask("Slow calendar", { work: "ses_work", now: "Found the cause, now testing the fix" });
  w.run(byRun);
  const byTalk = w.ask("Export of orders", { work: "ses_export" });
  w.busy = ["ses_export"];
  const queued = w.ask("New plan name", { work: "ses_plan" });
  w.run(queued, { status: "queued" });
  const idle = w.ask("Dark mode", { work: "ses_dark", now: "Waiting on your colors" });
  w.run(idle, { status: "done" });
  const got = async (id) => [(await w.line(id)).state, (await w.line(id)).line];
  assert.deepEqual(await got(byRun), ["running", "Found the cause, now testing the fix"]);
  assert.deepEqual(await got(byTalk), ["running", "Working on it"]);
  assert.deepEqual(await got(queued), ["waiting", "Waiting to start"]);
  assert.deepEqual(await got(idle), ["waiting", "Manta is picking this up"]);
  assert.deepEqual((await w.line(byRun)).open, { sessionId: "ses_work", cwd: DIR });
});

test("what only the user can do, and what a line waits for, are its group and its second line", async (t) => {
  const w = box(t);
  const id = w.ask("Profile text", { now: "Draft is ready" });
  w.run(id, { status: "failed" });
  w.asks.update(id, { needs_text: "Paste the text on your profile" });
  let line = await w.line(id);
  assert.deepEqual([line.state, line.line, line.question], ["needs", "Paste the text on your profile", undefined]);
  w.asks.update(id, { needs_text: null, wait_text: "The printer's delivery", wait_until: 500_000, wait_at: w.clock });
  line = await w.line(id);
  assert.deepEqual([line.state, line.line, line.until], ["waiting", "The printer's delivery", 500_000]);
  w.run(id);
  assert.equal((await w.line(id)).state, "running", "a run beats both");
  w.question(id, "Blue or green?");
  assert.equal((await w.line(id)).state, "needs", "a question card beats everything");
});

test("once the date has passed the wait no longer explains the line", async (t) => {
  const w = box(t);
  const id = w.ask("Profile text");
  w.asks.update(id, { wait_text: "The printer's delivery", wait_until: 500_000, wait_at: w.clock });
  w.clock = 500_001;
  const line = await w.line(id);
  assert.deepEqual([line.state, line.line, line.until], ["waiting", "Manta is picking this up", undefined]);
});

test("a line Manta couldn't get going needs the user, with a plain question; a failed last run stays \"didn't finish\"", async (t) => {
  const w = box(t);
  const id = w.ask("Old idea", { now: "Thinking about it" });
  w.asks.gaveUp(id);
  const line = await w.line(id);
  assert.deepEqual([line.state, line.line], ["needs", "Manta couldn't get this going. Continue it or drop it?"]);
  w.run(id, { status: "failed" });
  assert.equal((await w.line(id)).state, "stopped");
});

test("a store made before these facts opens, and its idle lines are waiting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "asks-old-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.sqlite");
  // a real store, taken back to what it was before these columns
  const first = createRequestStore({ path });
  createAskStore({ handle: first.trackerHandle(), now: () => 1 }).create({ project: PROJECT, title: "Old line", session: "ses_main", nowText: "Ready for you to try" });
  first.close();
  const old = new DatabaseSync(path);
  for (const column of ["needs_text", "wait_text", "wait_until", "wait_at", "picks", "picked_at", "gave_up"]) old.exec(`ALTER TABLE ask DROP COLUMN ${column}`);
  old.close();
  const store = createRequestStore({ path });
  t.after(() => store.close());
  const read = createAsksRead({
    store: createAskStore({ handle: store.trackerHandle() }), lineEnabled: async () => true, publish: () => {}, runs: async () => [],
    card: async () => null, liveSession: (sid) => sid, readSession: async () => ({ state: "found", session: { directory: DIR } }),
  });
  const [line] = (await read.list(PROJECT)).asks;
  assert.deepEqual([line.state, line.line], ["waiting", "Manta is picking this up"]);
});

test("an open question makes the line need the user, also while work runs; an answered one doesn't", async (t) => {
  const w = box(t);
  const id = w.ask("Blocking berths", { work: "ses_work" });
  w.run(id);
  w.question(id, "What about berths that are already booked?", { id: "tq_old", state: "answered" });
  assert.equal((await w.line(id)).state, "running");
  w.question(id, "What about berths that are already booked?");
  const line = await w.line(id);
  assert.deepEqual([line.state, line.line, line.question], ["needs", "What about berths that are already booked?", { id: "tq_1", text: "What about berths that are already booked?" }]);
});

test("a long or technical question keeps a plain sentence on the line and the whole question beside it", async (t) => {
  const w = box(t);
  const id = w.ask("Blocking berths");
  const text = "Should I change src/server/berths.mjs or leave it?";
  w.question(id, text);
  const line = await w.line(id);
  assert.deepEqual([line.line, line.question.text], ["Waiting for your answer", text]);
});

test("a line is stopped when its last work didn't finish and nothing else runs", async (t) => {
  const w = box(t);
  const id = w.ask("Import of bookings", { work: "ses_work", now: "214 bookings have no email address" });
  w.run(id, { status: "done" });
  w.run(id, { status: "failed" });
  assert.deepEqual([(await w.line(id)).state, (await w.line(id)).line], ["stopped", "214 bookings have no email address"]);
  w.run(id);
  assert.equal((await w.line(id)).state, "running");
  w.jobs.at(-1).status = "done";
  w.jobs.at(-1).finishedAt = ++w.clock;
  assert.equal((await w.line(id)).state, "waiting");
});

test("a stopped line keeps its last good sub-line, and a technical one is never shown", async (t) => {
  const w = box(t);
  const id = w.ask("Slow calendar", { work: "ses_work" });
  w.run(id, { status: "failed", said: "Trying it on older phones" });
  w.asks.update(id, { now_text: "Editing src/app/calendar.tsx" });
  assert.equal((await w.line(id)).line, "Trying it on older phones");
  const none = w.ask("Reviews", { work: "ses_reviews" });
  w.asks.update(none, { now_text: "branch fix/reviews pushed" });
  assert.equal((await w.line(none)).line, "Manta is picking this up");
});

test("a finished line is done until it is seen, then earlier; a dropped one is earlier at once", async (t) => {
  const w = box(t);
  const id = w.ask("New-price email", { message: "msg_1", now: "Writing it" });
  w.asks.update(id, { state: "done", result: "The new prices went to every owner.", link: "https://shop.example/prices" });
  let line = await w.line(id);
  assert.deepEqual([line.state, line.line, line.result, line.link, line.seen], ["done", "The new prices went to every owner.", "The new prices went to every owner.", "https://shop.example/prices", false]);
  const moved = line.movedAt;
  await w.read.seen(id);
  line = await w.line(id);
  assert.deepEqual([line.state, line.seen, line.movedAt], ["earlier", true, moved]);
  const dropped = w.ask("Printed list");
  w.asks.update(dropped, { state: "dropped", reason: "not needed" });
  assert.deepEqual([(await w.line(dropped)).state, (await w.line(dropped)).line], ["earlier", "Dropped"]);
});

test("something done on the spot opens the live main conversation at its message, also after a handoff", async (t) => {
  const w = box(t);
  const id = w.ask("Tide times", { message: "msg_7" });
  w.moved.ses_main = "ses_main2";
  assert.deepEqual((await w.line(id)).open, { sessionId: "ses_main2", messageId: "msg_7", cwd: DIR });
});

test("without a saved opening message, the one that opened the line is used", async (t) => {
  const w = box(t);
  const id = w.ask("Tide times");
  w.asks.decide("msg_9", id, "ses_main", "opened");
  assert.equal((await w.line(id)).open.messageId, "msg_9");
});

test("a handed-off working conversation opens where it lives now, and counts as running there", async (t) => {
  const w = box(t);
  const id = w.ask("Slow calendar", { work: "ses_work" });
  w.moved.ses_work = "ses_work2";
  w.busy = ["ses_work2"];
  const line = await w.line(id);
  assert.deepEqual([line.state, line.open], ["running", { sessionId: "ses_work2", cwd: DIR }]);
});

test("a conversation that is gone still has the project's folder; with no folder at all the call fails", async (t) => {
  const w = box(t);
  const gone = w.ask("Old work", { work: "ses_gone" });
  w.folders.ses_gone = null;
  assert.equal((await w.line(gone)).open.cwd, DIR);
  const bare = box(t);
  bare.ask("Old work");
  bare.folders.ses_main = null;
  await assert.rejects(bare.list(), /couldn't open/i);
});

test("a merged ask is read through the one it went into: its runs, its question, its messages", async (t) => {
  const w = box(t);
  const into = w.ask("Gift cards", { work: "ses_work", message: "msg_1" });
  const merged = w.ask("Gift card emails", { message: "msg_2" });
  w.run(merged, { said: "Writing the email" });
  w.question(merged, "Which name goes on it?");
  w.asks.mark(merged, { merged_into: into });
  const list = await w.list();
  assert.deepEqual(list.asks.map((a) => [a.id, a.state, a.runs.map((r) => r.id)]), [[into, "needs", ["job_1"]]]);
  assert.deepEqual(list.filed, [{ messageId: "msg_1", ask: into, how: "opened" }, { messageId: "msg_2", ask: into, how: "opened" }]);
  assert.equal(list.untied, 0);
});

test("runs are told in plain words with their outcome, never with an agent, a tool or a file", async (t) => {
  const w = box(t);
  const id = w.ask("Slow calendar", { work: "ses_work" });
  w.run(id, { status: "done", said: "Checked by a second pair of eyes", resultLine: "One case isn't clear", agentName: "Iris", prompt: "read src/x.mjs" });
  w.run(id, { status: "done", said: "Iris is checking it", resultLine: "Changed src/app/calendar.tsx" });
  w.run(id, { status: "failed", said: "Running tests on feature/calendar" });
  w.run(id, { status: "running", said: "Trying it on older phones" });
  w.run(id, { status: "queued" });
  const line = await w.line(id);
  assert.deepEqual(line.runs, [
    { id: "job_1", state: "done", line: "Checked by a second pair of eyes: One case isn't clear" },
    { id: "job_2", state: "done", line: "A step of the work: done" },
    { id: "job_3", state: "failed", line: "A step of the work: didn't finish" },
    { id: "job_4", state: "running", line: "Trying it on older phones" },
    { id: "job_5", state: "queued", line: "A step of the work: waiting to start" },
  ]);
  assert.ok(!JSON.stringify(line).includes("Iris"));
});

test("only the newest round of a continued run is shown", async (t) => {
  const w = box(t);
  const id = w.ask("Slow calendar", { work: "ses_work" });
  w.run(id, { status: "failed", supersededBy: "job_2" });
  w.run(id, { status: "done" });
  const line = await w.line(id);
  assert.deepEqual([line.state, line.runs.map((r) => r.id)], ["waiting", ["job_2"]]);
});

test("runs with no ask are counted from the project's conversations, never made a line", async (t) => {
  const w = box(t);
  w.run(null, { parent: "ses_main", id: "before" }); // before the project had any line
  const id = w.ask("Slow calendar", { work: "ses_work" });
  w.moved.ses_main = "ses_main2";
  w.run(id, { parent: "ses_work" });
  w.run(null, { parent: "ses_main", id: "loose" });
  w.run(null, { parent: "ses_main2", id: "after_handoff" });
  w.run(null, { parent: "ses_loose", id: "below" }); // started by an untied run
  w.run(null, { parent: "ses_elsewhere", id: "other_chat" });
  w.run(null, { parent: "ses_main", id: "other_project", project: { slug: "harbor", name: "Harbor" } });
  w.run(null, { parent: "ses_main", id: "old_round", supersededBy: "loose" });
  const list = await w.list();
  assert.equal(list.untied, 3);
  assert.equal(list.asks.length, 1);
});

test("lines come newest movement first, and each conversation is read once", async (t) => {
  const w = box(t);
  const a = w.ask("First");
  const b = w.ask("Second");
  assert.deepEqual((await w.list()).asks.map((x) => x.id), [b, a]);
  w.run(a, { parent: "ses_main" });
  assert.deepEqual((await w.list()).asks.map((x) => x.id), [a, b]);
  assert.deepEqual(w.sessionReads, ["ses_main"]);
});

test("when the run records can't be read, the call fails instead of answering a state", async (t) => {
  const w = box(t);
  w.ask("Slow calendar");
  w.runsBroken = true;
  await assert.rejects(w.list(), /disk gone/);
});

test("the answer carries the finish sentences it is given, unchanged, and none without a source", async (t) => {
  const w = box(t);
  assert.deepEqual((await w.list()).finishes, []);
  const finishes = [{ ask: "ask_0a1b2c3d4e5f", title: "Tide times", text: "Tide times are on the home page.", messageId: "msg_f1", sessionId: "ses_main", at: 5 }];
  const asked = [];
  const read = createAsksRead({
    store: w.asks, lineEnabled: async () => true, publish: () => {}, runs: async () => [], card: async () => null,
    liveSession: (sid) => sid, readSession: async () => ({ state: "missing" }),
    finishes: (project) => { asked.push(project); return finishes; },
  });
  assert.deepEqual((await read.list(PROJECT)).finishes, finishes);
  assert.deepEqual(asked, [PROJECT]);
});

test("a failed task the chat took over: running while its command runs, then an ordinary line, the run marked as picked up", async (t) => {
  const w = box(t);
  const id = w.ask("Import of bookings", { work: "ses_work", now: "Running the last checks" });
  w.run(id, { status: "failed", said: "Checking the import" });
  Object.assign(w.jobs.at(-1), { parentSessionID: "ses_work", completionDelivery: "delivered" });
  // not handled yet: no turn has ended since the result reached the chat
  let line = await w.line(id);
  assert.deepEqual([line.state, line.runs[0].line], ["stopped", "Checking the import: didn't finish"]);
  // the chat finished a turn and waits for a command it started in the background
  w.turnEnded.ses_work = w.jobs.at(-1).finishedAt + 1;
  w.background.ses_work = true;
  line = await w.line(id);
  assert.deepEqual([line.state, line.line], ["running", "Checking the import"]);
  // the command ended
  w.background.ses_work = false;
  line = await w.line(id);
  assert.deepEqual([line.state, line.runs[0].line], ["waiting", "Checking the import: didn't finish, the chat carried on"]);
});

test("a result that hasn't reached the chat yet leaves the line stopped, whatever turns ended", async (t) => {
  const w = box(t);
  const id = w.ask("Import of bookings", { work: "ses_work" });
  w.run(id, { status: "failed" });
  Object.assign(w.jobs.at(-1), { parentSessionID: "ses_work", completionDelivery: "pending" });
  w.turnEnded.ses_work = w.jobs.at(-1).finishedAt + 1;
  assert.equal((await w.line(id)).state, "stopped");
});

test("what couldn't be read about the chat never says it didn't finish", async (t) => {
  const w = box(t);
  const id = w.ask("Import of bookings", { work: "ses_work" });
  w.run(id, { status: "failed" });
  Object.assign(w.jobs.at(-1), { parentSessionID: "ses_work", completionDelivery: "delivered" });
  w.background.ses_work = null;
  assert.equal((await w.line(id)).state, "waiting");
  w.background.ses_work = false;
  w.turnEnded.ses_work = null;
  assert.equal((await w.line(id)).state, "waiting");
});
