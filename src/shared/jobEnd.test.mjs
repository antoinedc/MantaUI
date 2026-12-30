// One table per rule of docs/reviews/2026-12-23-fix-design-task-waits-for-its-commands.md (rules 1–8).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHECK_IN_MS, checkInText, decideEnd, GONE_GRACE_MS, ownCommands, stoppedLine, WAIT_MS, WAKE_CHECK_MS, wakeUnanswered } from "./jobEnd.mjs";

const T = 1_000_000_000; // the last turn ended
const cmd = (id, command = "npm test", startedAt = T - 60_000) => ({ id, command, startedAt });
const base = { turnEnd: "succeeded", active: false, commands: [], inbox: 0, idleSince: T, now: T + 1000, ceilingAt: T + 4 * WAIT_MS, readable: true };
const decide = (over) => decideEnd({ ...base, ...over });
const like = (got, want) => assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, got[k]])), want);
const table = (rows) => {
  for (const [name, input, action, more = {}] of rows) it(name, () => like(decide(input), { action, ...more }));
};

describe("rule 1: a good turn is not the end while something is still coming", () => {
  table([
    ["nothing left: settle", {}, "settle"],
    ["a command of the task runs: hold", { commands: [cmd("a")] }, "hold", { reason: "waiting" }],
    ["a notice is on its way: hold", { inbox: 1 }, "hold"],
    ["the list can't be read: hold", { readable: false }, "hold", { reason: "unreadable" }],
    ["a turn is running: hold", { active: true, commands: [cmd("a")] }, "hold", { reason: "working" }],
    ["no turn has ended yet: hold", { turnEnd: null, idleSince: null }, "hold", { reason: "no-turn" }],
    ["a turn running past the ceiling is for the caller's time limit, not for this rule", { active: true, now: T + 10 * WAIT_MS }, "hold"],
  ]);
});

describe("rule 2: the hour runs from the end of the last turn", () => {
  table([
    ["59:59 after the turn: hold", { commands: [cmd("a")], waiting: { idleSince: T, commands: [cmd("a")], goneAt: null, nudged: false, checkedIn: true }, now: T + WAIT_MS - 1000 }, "hold"],
    ["an hour after it: the task is woken", { commands: [cmd("a")], now: T + WAIT_MS }, "wake"],
    ["a task with its own wait limit stops at that", { commands: [cmd("a")], waitMs: 60_000, now: T + 60_000 }, "wake"],
    ["a later turn starts a new wait, however old the command", { commands: [cmd("a", "serve", T - 5 * WAIT_MS)], idleSince: T + WAIT_MS, now: T + WAIT_MS + 1000 }, "hold"],
  ]);
});

describe("rule 3: at the hour or the time limit it ends, naming what still runs", () => {
  table([
    ["the hour wakes it, naming them", { commands: [cmd("a")], now: T + WAIT_MS }, "wake", { reason: "wait-over", commands: [cmd("a")] }],
    ["no wake while a stop or pause is on its way", { commands: [cmd("a")], now: T + WAIT_MS, mayWake: false }, "stop", { reason: "wait-over", checked: true }],
    ["the time limit comes first", { commands: [cmd("a")], now: T + 5000, ceilingAt: T + 4000 }, "stop", { reason: "time-limit" }],
    ["the list is still unreadable at the hour", { readable: false, now: T + WAIT_MS }, "stop", { checked: false }],
    ["done just past the time limit with nothing running is a plain end", { now: T + 5000, ceilingAt: T + 4000 }, "settle"],
  ]);

  it("names the commands seen before when the list went unreadable", () => {
    const first = decide({ commands: [cmd("a")] });
    const last = decide({ readable: false, commands: [cmd("half-read")], waiting: first.waiting, now: T + WAIT_MS });
    like(last, { action: "stop", commands: [cmd("a")], checked: false });
  });
});

describe("a command that still runs after a quarter of an hour: the task is asked to look", () => {
  const at = T + CHECK_IN_MS;
  table([
    ["just before: hold", { commands: [cmd("a")], now: at - 1 }, "hold"],
    ["then: asked, naming them", { commands: [cmd("a")], now: at }, "checkin", { commands: [cmd("a")] }],
    ["not while a stop or pause is on its way", { commands: [cmd("a")], now: at, mayWake: false }, "hold"],
    ["not while a notice is on its way", { commands: [cmd("a")], inbox: 1, now: at }, "hold"],
    ["not when the list can't be read", { readable: false, now: at }, "hold"],
  ]);

  it("asked once per turn end; its answer starts a new wait", () => {
    const asked = decide({ commands: [cmd("a")], now: at }).waiting;
    const held = decide({ commands: [cmd("a")], waiting: asked, now: at + 60_000 });
    assert.equal(held.action, "hold");
    assert.equal(decide({ commands: [cmd("a")], waiting: held.waiting, now: T + WAIT_MS }).action, "wake", "no answer: the hour still ends it");
    const answered = { commands: [cmd("a")], waiting: held.waiting, idleSince: at + 90_000 };
    assert.equal(decide({ ...answered, now: T + WAIT_MS }).action, "checkin");
    assert.equal(decide({ ...answered, now: at + 91_000 }).action, "hold");
  });

  it("says how long each has run", () => {
    assert.match(checkInText([cmd("a"), cmd("b", "serve", null)], at), /- npm test \(started 16 minutes ago\)\n- serve\n/);
  });
});

describe("rule 5: a turn that did not end well ends at once", () => {
  table(["failed", "interrupted", "question"].map((turnEnd) => [turnEnd, { turnEnd, commands: [cmd("a")], inbox: 1, readable: false }, "settle"]));
});

describe("rule 6: the wake never comes", () => {
  const held = () => decide({ commands: [cmd("a")] }).waiting;

  it("sends one message after two looks 30 s apart", () => {
    const first = decide({ waiting: held(), now: T + 5000 });
    assert.equal(first.action, "hold");
    const early = decide({ waiting: first.waiting, now: T + 5000 + WAKE_CHECK_MS - 1 });
    assert.equal(early.action, "hold");
    const second = decide({ waiting: early.waiting, now: T + 5000 + WAKE_CHECK_MS });
    like(second, { action: "nudge", commands: [cmd("a")] });
    // sent: not again, whatever time passes before the turn starts
    assert.equal(decide({ waiting: second.waiting, now: T + 10 * WAKE_CHECK_MS }).action, "hold");
  });

  it("a subagent's turn in between does not forget what was waited for", () => {
    const busy = decide({ waiting: held(), active: true, now: T + 5000 });
    const first = decide({ waiting: busy.waiting, now: T + 9000 });
    assert.equal(first.action, "hold");
    like(decide({ waiting: first.waiting, now: T + 9000 + WAKE_CHECK_MS }), { action: "nudge", commands: [cmd("a")] });
  });

  it("a task that then says nothing more is done with its last message", () => {
    const nudged = { idleSince: T, commands: [cmd("a")], goneAt: T, nudged: true };
    assert.equal(decide({ waiting: nudged, idleSince: T + 90_000, now: T + 91_000 }).action, "settle");
  });

  it("a wake that did come is a plain end", () => {
    assert.equal(decide({ waiting: held(), idleSince: T + 90_000, now: T + 91_000 }).action, "settle");
  });

  it("a notice on its way is waited for, then counted from anew", () => {
    const onWay = decide({ waiting: held(), inbox: 1, now: T + 5000 });
    like(onWay, { action: "hold" });
    like(onWay.waiting, { commands: [cmd("a")], goneAt: null });
  });

  it("commands gone minutes before the hour: the task is still told, and ends only if it stays silent", () => {
    const gone = T + WAIT_MS - 10_000;
    const first = decide({ waiting: held(), now: gone });
    const atHour = decide({ waiting: first.waiting, now: T + WAIT_MS });
    assert.equal(atHour.action, "hold");
    const told = decide({ waiting: atHour.waiting, now: gone + WAKE_CHECK_MS });
    assert.equal(told.action, "nudge");
    assert.equal(decide({ waiting: told.waiting, now: gone + GONE_GRACE_MS - 1 }).action, "hold");
    like(decide({ waiting: told.waiting, now: gone + GONE_GRACE_MS }), { action: "wake", reason: "wait-over", commands: [cmd("a")] });
  });

  it("one unreadable look does not forget that they went", () => {
    const gone = T + WAIT_MS - 10_000;
    const first = decide({ waiting: held(), now: gone });
    const blind = decide({ waiting: first.waiting, readable: false, now: T + WAIT_MS + 5000 });
    assert.equal(blind.action, "hold");
    assert.equal(decide({ waiting: blind.waiting, now: gone + WAKE_CHECK_MS }).action, "nudge");
  });

  it("gone early: a silent task is still held to its hour", () => {
    const first = decide({ waiting: held(), now: T + 600_000 });
    const told = decide({ waiting: first.waiting, now: T + 600_000 + WAKE_CHECK_MS });
    assert.equal(told.action, "nudge");
    assert.equal(decide({ waiting: told.waiting, now: T + 1_200_000 }).action, "hold");
  });

  it("gone only at the hour: no rule-6 message, the hour's wake names them", () => {
    like(decide({ waiting: held(), now: T + WAIT_MS }), { action: "wake", commands: [cmd("a")] });
  });

  it("the time limit gives no such extra time", () => {
    like(decide({ waiting: held(), now: T + 5000, ceilingAt: T + 4000 }), { action: "stop", reason: "time-limit" });
  });
});

describe("the wake at the hour: once, then the next end settles", () => {
  const H = T + WAIT_MS;
  const woken = () => decide({ commands: [cmd("a")], now: H }).waiting;
  // the commands stopped, the engine's idle time read (`from`), the message taken
  const sent = (from = H + 10) => ({ ...woken(), wake: { ...woken().wake, from, sent: true } });
  const after = (over) => decide({ waiting: sent(), idleSince: H + 10, now: H + 1000, ...over });

  it("until it is sent it is asked for again, whatever the stop's own turn ended as", () => {
    like(decide({ waiting: woken(), turnEnd: "interrupted", idleSince: H + 10, now: H + 1000 }), { action: "wake", commands: [cmd("a")] });
  });

  it("sent, with no turn yet: held, then ended as before once the grace is over", () => {
    assert.equal(after({ turnEnd: "interrupted" }).action, "hold");
    like(after({ turnEnd: "interrupted", now: H + GONE_GRACE_MS }), { action: "stop", reason: "no-answer", commands: [cmd("a")] });
    assert.equal(wakeUnanswered(sent(), H + 10), true);
  });

  it("never delivered: ended once the grace is over", () => {
    like(decide({ waiting: woken(), now: H + GONE_GRACE_MS }), { action: "stop", reason: "no-answer" });
  });

  it("the next turn end settles, also with a new command running, which is named with the stopped one", () => {
    const got = after({ idleSince: H + 5000, commands: [cmd("b", "sleep 1")], inbox: 1, now: H + 6000 });
    like(got, { action: "stop", commands: [cmd("a"), cmd("b", "sleep 1")] });
    assert.ok(got.waiting.wake, "kept: no second wake if the end is judged again");
    assert.equal(wakeUnanswered(sent(), H + 5000), false);
  });

  it("with nothing running it still names what the hour stopped", () => {
    like(after({ idleSince: H + 5000, now: H + 10 * WAIT_MS }), { action: "stop", commands: [cmd("a")] });
  });

  it("a woken turn that fails ends the task as a failed turn", () => {
    like(after({ idleSince: H + 5000, turnEnd: "failed" }), { action: "settle", reason: "turn-failed" });
  });

  it("a turn that runs is held, past the grace too", () => {
    assert.equal(after({ active: true, now: H + 3 * GONE_GRACE_MS }).action, "hold");
  });
});

describe("rules 4, 7 and 8: whose commands, and what the result says", () => {
  it("counts only the task's own and its subagents' running commands", () => {
    const list = [
      { id: "1", status: "running", sessionID: "ses_task", command: "a", startedAt: 5 },
      { id: "2", status: "running", sessionID: "ses_sub", command: "b", startedAt: 5 },
      { id: "3", status: "running", sessionID: "ses_other", command: "c", startedAt: 5 },
      { id: "4", status: "exited", sessionID: "ses_task", command: "d", startedAt: 5 },
      { id: "5", status: "running", sessionID: null, command: "e", startedAt: 5 },
      { id: "6", status: "running", sessionID: "ses_task", command: "f", startedAt: 50 },
    ];
    assert.deepEqual(ownCommands(list, ["ses_task", "ses_sub"]).map((c) => c.command), ["a", "b", "f"]);
    assert.deepEqual(ownCommands(list, ["ses_task", "ses_sub"], { startedBefore: 10 }).map((c) => c.command), ["a", "b"]);
  });

  it("a command's credential never reaches the list or the line", () => {
    const [c] = ownCommands([{ id: "1", status: "running", sessionID: "s", command: "API_TOKEN=MARKER-SECRET serve\nsecond line", startedAt: 0 }], ["s"]);
    assert.equal(c.command, "API_TOKEN=[REDACTED] serve");
    assert.doesNotMatch(stoppedLine([{ ...c, command: "curl -H 'Authorization: Bearer MARKER-SECRET'" }], { afterWait: false }), /MARKER-SECRET/);
  });

  it("says why they were stopped", () => {
    const commands = [cmd("a", "python -m http.server", T - 12 * 60_000)];
    assert.equal(stoppedLine(commands, { afterWait: true, endedAt: T }), "Stopped after waiting for it: `python -m http.server` (started 12 min before it ended)");
    assert.equal(stoppedLine(commands, { afterWait: false, endedAt: T }), "Stopped with it: `python -m http.server` (started 12 min before it ended)");
    assert.equal(stoppedLine([], { afterWait: true, endedAt: T }), null);
  });
});
