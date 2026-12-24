import assert from "node:assert/strict";
import { test } from "node:test";
import { allBackFromMachine, branchForMachine, earlierConversation, leftOnlyThere } from "./recovery.mjs";

const round = (id, continues, place) => ({ id, continues, ...(place ? { place: { on: "machine", ...place } } : {}) });

test("work left on a machine keeps the task there, also past a round that never ran; a lost machine has nothing left", () => {
  const unsaved = leftOnlyThere({ git: { commits: 1, delivered: false, uncommitted: { count: 0, paths: [] } } });
  const never = leftOnlyThere({ git: null, endCode: "cancelled-before-start" });
  assert.deepEqual([unsaved, never, leftOnlyThere({ git: null, endCode: "machine-lost" })], [true, undefined, false]);
  const jobs = [round("a", undefined, { onlyThere: true }), round("b", "a", {})];
  assert.equal(allBackFromMachine(jobs, round("c", "b", {})), false);
  assert.equal(allBackFromMachine([round("a", undefined, { onlyThere: false }), jobs[1]], round("c", "b", {})), true);
  assert.equal(allBackFromMachine([], round("c", "gone", {})), false, "nothing says, so nothing is assumed");
});

test("a box worktree on another branch, or with a command still running, stays on the box", async () => {
  const job = { id: "j", isolation: "worktree", worktree: "/wt", branch: "b", parentDirectory: "/repo" };
  const ask = ({ head = "refs/heads/b", running = null } = {}) =>
    branchForMachine(job, {
      git: async (args) => (args.includes("rev-parse") ? `${"a".repeat(40)}\n` : args.includes("symbolic-ref") ? `${head}\n` : ""),
      pathExists: async () => true,
      stillWorking: async () => running,
    });
  assert.equal(await ask(), "a".repeat(40));
  assert.equal(await ask({ head: "refs/heads/other" }), null);
  assert.equal(await ask({ running: "commands-running" }), null);
});

test("nothing said, nothing summarised", () => assert.equal(earlierConversation([]), ""));
