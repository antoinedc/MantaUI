// The seat-retry sweep asks opencode about a few directories at a time, in rotation, and never about a directory that is gone from the disk
// (a deleted worktree: its status read only ever failed). The rest of the sweep is in seatRetryWatch.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSeatRetryWatch, SWEEP_DIRECTORIES } from "./seatRetryWatch.mjs";

const manyDirs = (n) => Array.from({ length: n }, (_, i) => `/d${String(i).padStart(2, "0")}`);

/** A watch whose directory list is `dirs`; `askedBySweeps(count)` runs that many sweeps in a row and returns the directories each asked opencode about. */
function world(dirs, { directoryExists } = {}) {
  const asked = [];
  const watch = createSeatRetryWatch({
    sessionAssignment: () => null, onLimitSignal: async () => null, abortSession: async () => {}, deliver: async () => {},
    listDirectories: async () => dirs, directoryExists,
    listStatuses: async (dir) => (asked.push(dir), {}),
    log: { warn() {} },
  });
  return {
    async askedBySweeps(count) {
      const perSweep = [];
      for (let i = 0; i < count; i++) {
        asked.length = 0;
        await watch.sweep();
        perSweep.push([...asked]);
      }
      return perSweep;
    },
  };
}

test("at most 15 directories per sweep, in rotation: 40 directories are each asked once over three sweeps, then it starts over", async () => {
  const dirs = manyDirs(40);
  assert.equal(SWEEP_DIRECTORIES, 15);
  const perSweep = await world(dirs).askedBySweeps(4);
  assert.deepEqual(perSweep.slice(0, 3).map((a) => a.length), [15, 15, 10]);
  assert.deepEqual(perSweep.slice(0, 3).flat().sort(), dirs);
  assert.deepEqual(perSweep[3], perSweep[0], "the fourth sweep starts at the first directory again");
});

test("a directory that is gone from the disk is never asked about, and the others are still all visited", async () => {
  const dirs = manyDirs(40);
  const seen = (await world(dirs, { directoryExists: async (d) => d !== "/d07" }).askedBySweeps(3)).flat();
  assert.equal(seen.includes("/d07"), false);
  assert.deepEqual(seen.sort(), dirs.filter((d) => d !== "/d07"));
});

test("a tracked session whose directory is unknown is kept by a sweep that asked about only its share of the directories", async () => {
  const dirs = manyDirs(40);
  const NOW = 1_000_000;
  const calls = [];
  const watch = createSeatRetryWatch({
    sessionAssignment: () => ({ provider: "claude", conversation: "s1" }), conversationSeatFull: () => true,
    onLimitSignal: async () => ({ moved: false }), abortSession: async (sid) => void calls.push(["abort", sid]), deliver: async (a) => void calls.push(["deliver", a.sessionId]),
    listDirectories: async () => dirs, listStatuses: async () => ({}), sessionDirectory: () => null, // where it lives is unknown: it may be in a directory this sweep did not ask about
    now: () => NOW, log: { warn() {} },
  });
  await watch.observeEvent({ type: "session.status", properties: { sessionID: "s1", status: { type: "retry", attempt: 1, message: "rate limit", next: NOW + 3_600_000 } } });
  await watch.sweep();
  await watch.onMoved({ sessionId: "s1", provider: "claude", from: "seat-1", to: "seat-2" });
  assert.deepEqual(calls, [["abort", "s1"], ["deliver", "s1"]], "still tracked → woken by the move");
});
