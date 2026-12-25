// After OpenCode's process restarted, a chat or an ended task that was waiting on a background command is told once that it was killed
// (docs/reviews/2026-12-22-fix-design-failed-tasks-recover.md, brief 4). The supervisor, the history reader and the redaction are the real ones;
// only OpenCode, the job store and the state file are fakes.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createKilledCommandNotices } from "./killedCommandNotices.mjs";
import { createChatSupervisor, MAX_WAKES_PER_HOUR } from "./chatSupervisor.mjs";
import { readCutCommands } from "./delegate.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_800_000_000_000; // the restart
const OLD = { id: "100:old", startedAt: T0 - 5 * HOUR };
const NEW = { id: "200:new", startedAt: T0 };

const background = (id, command, at = -10 * MIN) => ({ type: "tool", id, name: "shell", time: { ran: T0 + at }, state: { status: "completed", input: { command }, metadata: { status: "running", shellID: `sh_${id}` } } });
const step = (at, content) => ({ type: "assistant", time: { created: T0 + at }, finish: "stop", content });
const finished = (id, at) => ({ type: "synthetic", time: { created: T0 + at }, metadata: { source: "shell", shellID: `sh_${id}`, state: "completed", exit: 0 } });
// what OpenCode 2.6.7 leaves when systemd stops it, as on a box: `killed` and no signal (the shape `killedNotice` has in delegateV2Jobs.test.mjs)
const killedMetadata = (id) => ({ source: "shell", shellID: `sh_${id}`, state: "completed", killed: true });
const endedTask = (over = {}) => ({ id: "job1", childSessionID: "ses_task", status: "failed", completionOwner: "manta", origin: "delegate", finishedAt: T0 - MIN, worktree: "/wt/job1", commandsAtEnd: { checked: true, running: [{ command: "npm run e2e", startedAt: null }] }, ...over });

/** A box. `w` is what OpenCode and the stores say; tests change it between looks. `restart()` of the box is a new notices engine over the same state file. */
function box({ chats = ["ses_chat"], jobs = [], process = NEW, stored = { process: OLD.id, startedAt: OLD.startedAt, previousStartedAt: null, done: true } } = {}) {
  const w = {
    chats, jobs, process, running: new Set(), folders: new Set(["/wt/job1", "/repo"]), handoff: {}, file: stored, sent: [], unreadable: new Set(),
    inboxes: {}, history: { ses_chat: [step(-10 * MIN, [background("t1", "npm run build")])], ses_task: [step(-10 * MIN, [background("t2", "npm run e2e --token=hunter2secret")])] },
    results: {}, supervised: { ses_chat: { kind: "project", project: "leasebot" } }, held: new Set(), now: T0 + MIN, pendingItems: 0, woken: [], notified: [], pause: null, armed: new Set(),
  };
  w.supervisor = createChatSupervisor({
    isSupervised: async (sid) => w.supervised[sid] ?? null,
    pendingWork: async () => ({ items: w.pendingItems }),
    deliver: async (a) => void w.woken.push(a),
    notify: (n) => w.notified.push(n),
    handoffOf: (sid) => w.handoff[sid] ?? null,
    now: () => w.now,
    // the box's one-a-second wait runs at once; a wake armed for minutes ahead runs when the test fires it
    setTimeoutFn: (fn, ms) => {
      if (ms <= 1_000) return void queueMicrotask(async () => { await w.pause?.(); fn(); });
      const timer = { fn };
      w.armed.add(timer);
      return timer;
    },
    clearTimeoutFn: (timer) => w.armed.delete(timer),
    log: () => {},
    warn: () => {},
  });
  const deps = {
    listRawTimeline: async (sid, { type }) => {
      if (w.unreadable.has(sid)) throw new Error("opencode is busy");
      return type === "assistant" ? (w.history[sid] ?? []) : (w.results[sid] ?? []);
    },
    listInbox: async (sid) => w.inboxes[sid] ?? [],
    redactText: async (t) => t,
  };
  w.restartBox = () => {
    w.notices = createKilledCommandNotices({
      opencodeProcess: async () => w.process,
      store: { load: () => structuredClone(w.file), save: async (s) => void (w.file = structuredClone(s)) },
      chats: async () => w.chats,
      jobs: async () => w.jobs,
      readCut: (sid, window) => readCutCommands(sid, deps, window),
      listRunning: async () => [...w.running],
      sessionDirectory: async (sid) => (sid === "ses_task" ? "/wt/job1" : "/repo"),
      folderExists: (d) => w.folders.has(d),
      chatTurn: (sid, send) => w.supervisor.tell(sid, send),
      userStopped: (sid) => w.supervisor.userStopped(sid),
      send: async ({ sessionId, text, messageID }) => {
        if (w.held.has(messageID)) throw Object.assign(new Error("already there"), { status: 409 });
        w.held.add(messageID);
        w.sent.push({ sessionId, text });
      },
      now: () => w.now,
      log: () => {},
      warn: () => {},
    });
  };
  w.restartBox();
  w.look = () => w.notices.check();
  w.sentTo = () => w.sent.map((s) => s.sessionId);
  return w;
}

describe("after an OpenCode restart", () => {
  test("an idle chat and an ended task waiting on a background command each get one message naming it", async () => {
    const w = box({ jobs: [endedTask()] });
    await w.look();
    assert.deepEqual(w.sentTo().sort(), ["ses_chat", "ses_task"]);
    const chat = w.sent.find((s) => s.sessionId === "ses_chat").text;
    assert.match(chat, /OpenCode restarted/);
    assert.match(chat, /- npm run build/);
    assert.match(chat, /check for partial output/);
    const task = w.sent.find((s) => s.sessionId === "ses_task").text;
    assert.match(task, /npm run e2e/);
    assert.doesNotMatch(task, /hunter2secret/);
  });

  test("a command whose only trace is OpenCode's 'killed' notice, unread or just recorded, is named", async () => {
    const unread = box();
    unread.inboxes.ses_chat = [{ id: "msg_killed", type: "synthetic", delivery: "steer", payload: { text: "Command was killed: the process daemon stopped", description: "npm run build", metadata: killedMetadata("t1") } }];
    const recorded = box();
    recorded.results.ses_chat = [{ type: "synthetic", time: { created: T0 + 1000 }, metadata: killedMetadata("t1") }];
    for (const w of [unread, recorded]) {
      await w.look();
      assert.deepEqual(w.sentTo(), ["ses_chat"]);
      assert.match(w.sent[0].text, /- npm run build/);
    }
  });

  test("a command started after the restart is not called killed", async () => {
    const w = box();
    w.history.ses_chat.push(step(30_000, [background("t5", "npm run dev", 30_000)]));
    await w.look();
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0].text, /- npm run build/);
    assert.doesNotMatch(w.sent[0].text, /npm run dev/);
  });

  test("two killed commands make one message naming both", async () => {
    const w = box();
    w.history.ses_chat = [step(-10 * MIN, [background("t1", "npm run build"), background("t3", "npm test")])];
    await w.look();
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0].text, /- npm run build\n- npm test/);
  });

  test("once per restart: a second look and a restart of the box send nothing more", async () => {
    const w = box({ jobs: [endedTask()] });
    await w.look();
    await w.look();
    w.restartBox();
    await w.look();
    assert.equal(w.sent.length, 2);
  });

  test("a box that restarted too still sends one", async () => {
    const w = box();
    w.restartBox(); // nothing was looked at before the box itself restarted
    await w.look();
    w.restartBox();
    await w.look();
    assert.deepEqual(w.sentTo(), ["ses_chat"]);
  });

  test("a pass the box didn't finish is made again without a second message", async () => {
    const w = box({ chats: ["ses_chat", "ses_other"] });
    w.supervised.ses_other = { kind: "project", project: "envie" };
    w.history.ses_other = [step(-10 * MIN, [background("t4", "make deploy")])];
    w.unreadable.add("ses_other");
    await w.look();
    w.restartBox();
    w.unreadable.clear();
    w.now += MIN;
    await w.look();
    assert.deepEqual(w.sentTo(), ["ses_chat", "ses_other"]);
  });

  test("the same process (a reconnect) does nothing", async () => {
    const w = box({ process: OLD });
    await w.look();
    assert.deepEqual(w.sent, []);
  });

  test("a first look long after OpenCode started says nothing; just after it started, it does", async () => {
    const late = box({ stored: null });
    late.now = T0 + HOUR;
    await late.look();
    assert.deepEqual(late.sent, []);
    const fresh = box({ stored: null });
    await fresh.look();
    assert.deepEqual(fresh.sentTo(), ["ses_chat"]);
  });

  test("a command that finished before the restart, or started before the previous one, is not reported", async () => {
    const done = box();
    done.results.ses_chat = [finished("t1", -5 * MIN)];
    done.history.ses_chat.push(step(-4 * MIN, []));
    await done.look();
    assert.deepEqual(done.sent, []);
    const older = box();
    older.history.ses_chat = [step(-6 * HOUR, [background("t1", "npm run build", -6 * HOUR)])];
    await older.look();
    assert.deepEqual(older.sent, []);
  });

  test("a session already working, a replaced chat, a user Stop and a chat Manta doesn't lead get nothing", async () => {
    for (const arrange of [
      (w) => w.running.add("ses_chat"),
      (w) => (w.handoff.ses_chat = "replaced"),
      (w) => w.supervisor.noteUserStop("ses_chat"),
      (w) => delete w.supervised.ses_chat,
    ]) {
      const w = box();
      await arrange(w);
      await w.look();
      assert.deepEqual(w.sent, [], String(arrange));
    }
  });

  test("a user Stop in an ended task's session, or one pressed while the message waits its turn, sends nothing", async () => {
    const task = box({ chats: [], jobs: [endedTask()] });
    await task.supervisor.noteUserStop("ses_task");
    await task.look();
    assert.deepEqual(task.sent, []);
    const w = box({ chats: ["ses_chat", "ses_other"] });
    w.supervised.ses_other = { kind: "project", project: "envie" };
    w.history.ses_other = [step(-10 * MIN, [background("t4", "make deploy")])];
    w.pause = () => w.supervisor.noteUserStop("ses_other"); // the second message waits for the box's one-a-second slot
    await w.look();
    assert.deepEqual(w.sentTo(), ["ses_chat"]);
  });

  test("the message stands for the wake of the turn the restart cut: no second prompt, no report", async () => {
    const w = box();
    w.supervisor.observeEvent({ type: "session.status", properties: { sessionID: "ses_chat", status: { type: "busy" } } });
    w.supervisor.observeEvent({ type: "session.error", properties: { sessionID: "ses_chat", error: { name: "MessageAbortedError" } } });
    w.pendingItems = 1;
    w.supervisor.observeEvent({ type: "session.idle", properties: { sessionID: "ses_chat" } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(w.supervisor.snapshot("ses_chat").incident.dueAt, "a wake is armed");
    await w.look();
    assert.deepEqual(w.sentTo(), ["ses_chat"]);
    w.now += 10 * MIN;
    for (const timer of w.armed) timer.fn();
    await w.supervisor.sweep();
    assert.deepEqual([w.woken, w.notified], [[], []]);
  });

  test("a chat being handed off is told once the handoff has failed", async () => {
    const w = box();
    w.handoff.ses_chat = "in-flight";
    await w.look();
    assert.deepEqual(w.sent, []);
    delete w.handoff.ses_chat;
    await w.look();
    assert.deepEqual(w.sentTo(), ["ses_chat"]);
  });

  test("the message counts against the chat's wake budget", async () => {
    const w = box();
    for (let i = 0; i < MAX_WAKES_PER_HOUR; i++) {
      assert.equal(await w.supervisor.tell("ses_chat", async () => true), "sent");
      w.now += 2 * MIN;
    }
    await w.look();
    assert.deepEqual(w.sent, []);
  });

  test("it gives up half an hour after the restart on what it couldn't read", async () => {
    const w = box();
    w.unreadable.add("ses_chat");
    await w.look();
    w.now = T0 + 31 * MIN;
    await w.look();
    w.unreadable.clear();
    await w.look();
    assert.deepEqual(w.sent, []);
  });

  test("ended tasks that are not waiting on anything get nothing", async () => {
    for (const over of [
      { commandsAtEnd: undefined },
      { commandsAtEnd: { checked: true, stopped: "with", running: [{ command: "npm run e2e" }] } },
      { status: "stopped" },
      { stopRequested: true },
      { supersededBy: "job2" },
      { finishedAt: T0 - 25 * HOUR },
      { status: "running" },
      { place: { on: "machine" } },
      { worktree: "/wt/removed" },
    ]) {
      const w = box({ chats: [], jobs: [endedTask(over)] });
      if (over.worktree) w.folders.delete("/wt/job1");
      await w.look();
      assert.deepEqual(w.sent, [], JSON.stringify(over));
    }
  });

  test("an ended task whose commands couldn't be read at its end is looked at", async () => {
    const w = box({ chats: [], jobs: [endedTask({ status: "done", commandsAtEnd: { checked: false, running: [] } })] });
    await w.look();
    assert.deepEqual(w.sentTo(), ["ses_task"]);
  });
});
