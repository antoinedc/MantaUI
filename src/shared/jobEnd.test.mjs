// One table per rule of docs/reviews/2026-12-23-fix-design-task-waits-for-its-commands.md (rules 1–8).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideEnd, GONE_GRACE_MS, ownCommands, stoppedLine, WAIT_MS, WAKE_CHECK_MS } from "./jobEnd.mjs";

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
    ["59:59 after the turn: hold", { commands: [cmd("a")], now: T + WAIT_MS - 1000 }, "hold"],
    ["an hour after it: stop", { commands: [cmd("a")], now: T + WAIT_MS }, "stop"],
    ["a task with its own wait limit stops at that", { commands: [cmd("a")], waitMs: 60_000, now: T + 60_000 }, "stop"],
    ["a later turn starts a new wait, however old the command", { commands: [cmd("a", "serve", T - 5 * WAIT_MS)], idleSince: T + WAIT_MS, now: T + WAIT_MS + 1000 }, "hold"],
  ]);
});

describe("rule 3: at the hour or the time limit it ends, naming what still runs", () => {
  table([
    ["the hour", { commands: [cmd("a")], now: T + WAIT_MS }, "stop", { reason: "wait-over", commands: [cmd("a")], checked: true }],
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
    like(decide({ waiting: told.waiting, now: gone + GONE_GRACE_MS }), { action: "stop", reason: "wait-over", commands: [cmd("a")] });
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

  it("gone only at the hour it is not sent: the task ends and the commands are named", () => {
    like(decide({ waiting: held(), now: T + WAIT_MS }), { action: "stop", commands: [cmd("a")] });
  });

  it("the time limit gives no such extra time", () => {
    like(decide({ waiting: held(), now: T + 5000, ceilingAt: T + 4000 }), { action: "stop", reason: "time-limit" });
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
