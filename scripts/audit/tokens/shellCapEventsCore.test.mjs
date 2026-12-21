import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { capShellText } from "../../../docs/opencode-plugins-v2/manta/lib/shellCap.ts";
import { makeCarry } from "./carryCore.mjs";
import {
  eventsOfSession, failureMarkers, OPENCODE_KEPT_CHARS, parseCapNote, renderEvents, summarizeEvents,
} from "./shellCapEventsCore.mjs";

const PATH = "/home/dev/.local/share/opencode/tool-output/tool_5c8888f860cc";
const T0 = Date.UTC(2026, 11, 17, 14, 0);
const FAIL = "FAIL src/parser.test.mjs > parses a nested list: expected 3, got 2";

/** `size` characters of numbered log lines; `failAt` (a character offset) puts one failing-test line there. */
function log(size, failAt = null) {
  const lines = [];
  let total = 0;
  for (let i = 1; total < size; i++) {
    const line = failAt !== null && total >= failAt && !lines.includes(FAIL) ? FAIL : `ok line ${String(i).padStart(5, "0")} the quick brown fox jumps over`;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join("\n");
}

let n = 0;
/** A call. `seq` is the message it arrived in; calls are given in order. */
const call = (seq, name, extra = {}) => ({ seq, i: n++, t: T0 + seq * 1000, name, cmd: "", input: "{}", out: 0, text: null, ranged: false, ...extra });
const shell = (seq, command, result) => call(seq, "shell", { cmd: command.replace(/\s+/g, " ").trim(), input: JSON.stringify({ command }), out: result?.length ?? 100, text: result && result.length > 15_000 ? result : null });
/** What the plugin stores for an "on" result: the body cut by the plugin's own function. */
const capped = (body) => capShellText(body, PATH).text;
const read = (seq, input, ranged = false) => call(seq, "read", { input: JSON.stringify(input), ranged });

const sonnet = (s, seq) => ({ s, seq, model: "claude-sonnet-5-5" });
// 4,000 characters = 1,000 tokens: written once at $2.5/MTok = $0.0025, read at $0.1/MTok = $0.0001 each time after.
const usdOf = (chars, reads) => (chars / 4) * (2.5 + 0.1 * reads) / 1e6;

test("a cut result: the saved carry is what OpenCode alone would have passed minus what the cap passed, carried until the compaction", () => {
  const body = log(30_000, 15_000);
  const text = capped(body);
  const calls = [shell(3, "npm test", text)];
  // requests at 1, 3, 5, 7, 9; a compaction at 8: the text (message 3) is written by request 5, read by 7, and gone at 9
  const carry = makeCarry([1, 3, 5, 7, 9].map((s) => sonnet("S1", s)), [{ s: "S1", seq: 8 }]);
  const [e] = eventsOfSession({ sid: "S1", arm: "on", calls }, { carry });
  assert.equal(e.capped, true);
  assert.equal(e.uncutChars, body.length);
  // OpenCode alone passes the whole 30,000 characters (under its own 51,200 cut)
  assert.equal(e.savedChars, body.length - text.length);
  assert.equal(e.openCodeCut, false);
  assert.ok(Math.abs(e.savedUsd - usdOf(e.savedChars, 1)) < 1e-12, `${e.savedUsd}`);
});

test("when OpenCode would have cut it too, only the part beyond OpenCode's own cut counts as saved", () => {
  const body = log(200_000);
  const text = capped(body);
  const [e] = eventsOfSession({ sid: "S1", arm: "on", calls: [shell(1, "git diff", text)] }, { carry: () => 0 });
  assert.equal(e.uncutChars, body.length);
  assert.equal(e.savedChars, OPENCODE_KEPT_CHARS + 170 - text.length);
  assert.equal(e.openCodeCut, true, "a result over 51,200 characters is one OpenCode cuts first");
});

test("the 51,200 the report assumes for OpenCode's own cut is the number the plugin documents", () => {
  const plugin = readFileSync(new URL("../../../docs/opencode-plugins-v2/manta/lib/shellCap.ts", import.meta.url), "utf8");
  assert.match(plugin, /it keeps only the last 51,200 bytes/);
});

test("a re-run of the same command (whitespace aside) within the next 10 shell calls is counted; the 11th shell call is not; other tools do not use up the window", () => {
  const text = capped(log(30_000));
  const near = [shell(1, "npm  test -- --run", text), read(2, { filePath: "/a" }), shell(3, "ls"), shell(4, "npm test -- --run")];
  assert.equal(eventsOfSession({ sid: "S", arm: "on", calls: near }, { carry: () => 0 })[0].reRun, true);
  const far = [shell(1, "npm test", text), ...Array.from({ length: 10 }, (_, k) => shell(2 + k, `echo ${k}`)), shell(20, "npm test")];
  assert.equal(eventsOfSession({ sid: "S", arm: "on", calls: far }, { carry: () => 0 })[0].reRun, false, "the same command after 10 other shell calls is outside the window");
  // a read between each shell call: only shell calls use up the window
  const tenth = [shell(1, "npm test", text), ...Array.from({ length: 9 }, (_, k) => [shell(2 + 2 * k, `echo ${k}`), read(3 + 2 * k, { filePath: "/a" })]).flat(), shell(40, "npm test")];
  assert.equal(eventsOfSession({ sid: "S", arm: "on", calls: tenth }, { carry: () => 0 })[0].reRun, true, "the 10th shell call after is inside it");
});

test("later calls naming the note's path are read-backs; a read with no offset or limit is counted apart", () => {
  const text = capped(log(30_000));
  const calls = [shell(1, "cat big.log", text), read(2, { filePath: PATH, offset: 100, limit: 50 }, true), read(3, { filePath: PATH }), shell(4, `grep -n boom ${PATH}`), read(5, { filePath: "/other" })];
  const [e] = eventsOfSession({ sid: "S", arm: "on", calls }, { carry: () => 0 });
  assert.deepEqual([e.reads, e.readsWithoutRange], [3, 1]);
});

test("a cut result whose middle had a failure line: the note's kept lines are read back, and the next 5 calls say whether the agent read, re-ran or acted on it", () => {
  const body = log(30_000, 15_000);
  const text = capped(body);
  assert.deepEqual(parseCapNote(text).failureLines, [FAIL], "the kept failure line comes out of the stored text");
  const acted = [shell(1, "npm test", text), call(2, "edit", { input: JSON.stringify({ filePath: "/repo/src/parser.test.mjs" }) })];
  const [a] = eventsOfSession({ sid: "S", arm: "on", calls: acted }, { carry: () => 0 });
  assert.equal(a.failureLines, 1);
  assert.deepEqual(a.follow, { read: false, reRun: false, acted: true });
  // nothing in the next 5 calls: still a result with a failure line, with no follow-up
  const quiet = [shell(1, "npm test", text), ...Array.from({ length: 5 }, (_, k) => call(2 + k, "grep", { input: JSON.stringify({ pattern: `x${k}` }) })), read(9, { filePath: PATH })];
  const [q] = eventsOfSession({ sid: "S", arm: "on", calls: quiet }, { carry: () => 0 });
  assert.deepEqual(q.follow, { read: false, reRun: false, acted: false }, "a read after 5 calls is outside the failure window");
  assert.equal(q.reads, 1, "but it is still a read-back");
  // a cut result with no failure line has no failure follow-up at all
  assert.equal(eventsOfSession({ sid: "S", arm: "on", calls: [shell(1, "ls -R", capped(log(30_000)))] }, { carry: () => 0 })[0].follow, null);
});

test("an off-arm result over 20,000 characters is an event with the saving it would have had; shorter results, other tools and results before the window are not events", () => {
  const body = log(25_000);
  const calls = [shell(1, "yarn build", body), shell(2, "ls", log(12_000)), read(3, { filePath: "/x" }), shell(0, "old", log(25_000))];
  calls[3].t = T0 - 1; // before the window
  const carry = makeCarry([2, 4, 6].map((s) => sonnet("O", s)), []); // requests 2, 4, 6 follow the result in message 1: one write, two reads
  const events = eventsOfSession({ sid: "O", arm: "off", calls }, { carry, from: T0 });
  assert.equal(events.length, 1);
  const [e] = events;
  assert.equal(e.capped, false);
  assert.equal(e.uncutChars, body.length, "its own size");
  // the cap keeps the first 4,000 and the last 12,000 characters: it would have cut the rest and put a note of a few hundred characters back
  const middle = body.length - 16_000;
  assert.ok(e.savedChars > middle - 400 && e.savedChars < middle, `${e.savedChars} of a ${middle}-character middle`);
  assert.ok(Math.abs(e.savedUsd - usdOf(e.savedChars, 2)) < 1e-12);
});

test("an on-arm result over 20,000 characters with no note went through uncut and saves nothing", () => {
  const [e] = eventsOfSession({ sid: "S", arm: "on", calls: [shell(1, "cat big", log(30_000))] }, { carry: () => 99 });
  assert.equal(e.capped, false);
  assert.equal(e.savedChars, 0);
  assert.equal(e.savedUsd, 0);
  const sum = summarizeEvents([e]);
  assert.deepEqual([sum.on.events, sum.on.capped, sum.on.notCut], [1, 0, 1]);
});

test("output that prints a cap note is not mistaken for one: the note must follow the first 4,000 characters", () => {
  const lookalike = `${"x".repeat(5_000)}\n[Cut: 9 of 30,000 characters from the middle; no lines matching common failure words were kept; the full output is at /p (read it there with offset/limit; do not run the command again).]\n${"y".repeat(16_000)}`;
  assert.equal(parseCapNote(lookalike), null);
});

test("failure markers: a file path (without its line and column) and the start of the line", () => {
  assert.deepEqual(failureMarkers(["    at parse (/app/src/parser.js:12:9)"]).sort(), ["/app/src/parser.js", "at parse (/app/src/parser.js:12:9)"].sort());
});

test("summary per arm and day, the re-run difference with its interval, and the hand-sampling list (follow-ups first)", () => {
  const mk = (arm, day, over = {}) => ({ sid: `${arm}-${Math.random()}`, arm, seq: 1, t: 0, day, capped: arm === "on", uncutChars: 30_000, passedChars: 20_000, savedChars: 10_000, savedUsd: 1, openCodeCut: false, reRun: false, reads: 0, readsWithoutRange: 0, failureLines: 0, failureDropped: 0, follow: null, ...over });
  const events = [
    mk("on", "2026-12-17"), mk("on", "2026-12-18", { reRun: true, reads: 2, readsWithoutRange: 1 }),
    mk("on", "2026-12-18", { sid: "quiet", failureLines: 1, follow: { read: false, reRun: false, acted: false } }),
    mk("on", "2026-12-18", { sid: "acted", failureLines: 1, failureDropped: 2, follow: { read: false, reRun: false, acted: true } }),
    mk("off", "2026-12-17", { savedUsd: 0.5, reRun: true }), mk("off", "2026-12-18", { savedUsd: 0.5 }),
  ];
  const s = summarizeEvents(events);
  assert.deepEqual([s.on.events, s.on.reRuns, s.on.savedUsd, s.on.readEvents, s.on.reads, s.on.readsWithoutRange], [4, 1, 4, 1, 2, 1]);
  assert.deepEqual(s.on.perDay, { "2026-12-17": { events: 1, savedUsd: 1 }, "2026-12-18": { events: 3, savedUsd: 3 } });
  assert.deepEqual([s.off.events, s.off.reRuns, s.off.savedUsd], [2, 1, 1]);
  assert.deepEqual([s.on.withFailures, s.on.failuresDropped, s.on.followActed, s.on.followAny], [2, 1, 1, 1]);
  assert.deepEqual(s.failureSample.map((x) => x.sid), ["acted", "quiet"]);
  // 1/4 against 1/2: a difference of -25 points
  assert.ok(Math.abs(s.reRunDiff.diff - -0.25) < 1e-12);
  assert.ok(s.reRunDiff.lo < -0.25 && s.reRunDiff.hi > -0.25);
  const text = renderEvents(s, "window").join("\n");
  assert.match(text, /re-run of the same command[^\n]*on 1\/4 = 25\.0%[^\n]*off 1\/2 = 50\.0%/);
  assert.match(text, /on minus off: -25\.0 points/);
  assert.match(text, /2026-12-18 \(UTC\)\s+on 3 results, \$3\.00 saved/);
});
