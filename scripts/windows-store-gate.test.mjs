// windows-store-gate.mjs on made-up log lines: the verdicts of the spec's table (remove tmux, step 1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./windows-store-gate.mjs", import.meta.url));
const gate = (lines) => spawnSync(process.execPath, [SCRIPT], { input: `${lines.join("\n")}\n`, encoding: "utf8" });

const sum = ({ compared = 10_000, saveFailed = 0, ops = "new-window:12,chat-window:4,new-session:4,kill-window:18,kill-session:2,new-chat:5" } = {}) =>
  `[windows] sum compared=${compared} skipped=3 saves=40 saveFailed=${saveFailed} ops=${ops} fail=0 other=0`;
const enough = ["[windows] start imported=54", "[windows] start compared=54 diffs=0", "[windows] start compared=55 diffs=0", sum(), "[latency] unrelated"];
const verdict = (r) => r.stdout.split("\n")[0];

test("enough seen and nothing wrong is PASS", () => {
  const r = gate(enough);
  assert.equal(verdict(r), "PASS");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /compared=10000 opened=20 closed=20 newChat=5 restarts=2/);
});

test("too little seen is NOT PROVEN, and names the operations never seen", () => {
  for (const lines of [
    [...enough.slice(0, 3), sum({ compared: 9_999 })],
    [...enough.slice(0, 3), sum({ ops: "new-window:19,kill-window:20,new-chat:5" })],
    [...enough.slice(0, 3), sum({ ops: "new-window:20,kill-window:19,new-chat:5" })],
    [...enough.slice(0, 3), sum({ ops: "new-window:20,kill-window:20,new-chat:4" })],
    [enough[0], enough[1], sum()],
    [],
  ]) {
    const r = gate(lines);
    assert.equal(verdict(r), "NOT PROVEN", lines.join("\n"));
    assert.notEqual(r.status, 0);
  }
  assert.match(gate([...enough.slice(0, 3), sum({ ops: "new-window:1" })]).stdout, /never seen: .*\brebase\b/);
});

test("a failing difference, a failed save or the record turning itself off is FAIL, with the line", () => {
  for (const line of [
    "[windows] diff origin=manta op=new-window kind=name chat=1 n=1",
    "[windows] diff origin=start op=none kind=extra chat=0 n=1",
    "[windows] diff origin=outside op=none kind=chat chat=1 n=1",
    "[windows] diff origin=outside op=none kind=missing chat=1 n=2",
    "[windows] save-failed code=ENOSPC",
    sum({ saveFailed: 1 }),
    "[windows] off reason=error",
  ]) {
    const r = gate([...enough, line]);
    assert.equal(verdict(r), "FAIL", line);
    assert.notEqual(r.status, 0);
    assert.ok(r.stdout.includes(line), line);
  }
});

test("reported differences and the setting turned off are not failures", () => {
  const r = gate([
    ...enough,
    "[windows] diff origin=outside op=none kind=extra chat=1 n=1",
    "[windows] diff origin=outside op=none kind=name chat=1 n=1",
    "[windows] diff origin=manta op=kill-window kind=active chat=1 n=1",
    "[windows] diff origin=failed-command op=none kind=chat chat=1 n=1",
    "[windows] diff origin=tmux-restart op=none kind=extra chat=1 n=9",
    "[windows] off reason=config",
  ]);
  assert.equal(verdict(r), "PASS");
});

const decideSum = (unrepaired = 0) => `${sum()} repaired=0 unrepaired=${unrepaired} chats=54`;
const decideEnough = ["[windows] start decide chats=54 diffs=0", "[windows] start decide chats=54 diffs=0", decideSum()];

test("decide: a lost window that a repair fixed passes, and the repairs are printed", () => {
  const r = gate([
    ...decideEnough,
    "[windows] diff mode=decide origin=tmux-restart op=none kind=extra chat=1 n=2",
    "[windows] repaired n=1",
    "[windows] repaired n=1",
    "[windows] diff mode=decide origin=manta op=kill-window kind=active chat=1 n=1",
  ]);
  assert.equal(verdict(r), "PASS", r.stdout);
  assert.match(r.stdout, /restarts=2\nrepaired=2\n/);
});

test("decide: any other difference on a chat window, a loss left unrepaired, a failed save or an error is FAIL", () => {
  for (const lines of [
    ["[windows] diff mode=decide origin=outside op=none kind=name chat=1 n=1"],
    ["[windows] diff mode=decide origin=failed-command op=none kind=chat chat=1 n=1"],
    ["[windows] diff mode=decide origin=tmux-restart op=none kind=extra chat=1 n=2", "[windows] repaired n=1"],
    // a repair that came before the loss does not cover it
    ["[windows] repaired n=1", "[windows] diff mode=decide origin=failed-command op=none kind=extra chat=1 n=1"],
    ["[windows] unrepaired reason=folder n=1"],
    [decideSum(1)],
    ["[windows] save-failed code=ENOSPC"],
    ["[windows] off reason=error"],
  ]) {
    const r = gate([...decideEnough, ...lines]);
    assert.equal(verdict(r), "FAIL", lines.join("\n"));
  }
});
