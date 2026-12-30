import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { allBackFromMachine, branchForMachine, earlierConversation, leftOnlyThere } from "./recovery.mjs";

const round = (id, continues, place) => ({ id, continues, ...(place ? { place: { on: "machine", ...place } } : {}) });

test("work left on a machine keeps the task there, also past a round that never ran; a lost machine has nothing left", () => {
  const unsaved = leftOnlyThere({ git: { commits: 1, delivered: false, uncommitted: { count: 0, paths: [] } } });
  const never = leftOnlyThere({ git: null, endCode: "cancelled-before-start" });
  assert.deepEqual([unsaved, never, leftOnlyThere({ git: null, endCode: "machine-lost" })], [true, undefined, false]);
  // the machine of a half-restored folder is given up, and held only part of what the box has
  assert.equal(leftOnlyThere({ git: { commits: 0, delivered: false, halfRestored: true }, endCode: "prepare-failed" }), false);
  const jobs = [round("a", undefined, { onlyThere: true }), round("b", "a", {})];
  assert.equal(allBackFromMachine(jobs, round("c", "b", {})), false);
  assert.equal(allBackFromMachine([round("a", undefined, { onlyThere: false }), jobs[1]], round("c", "b", {})), true);
  assert.equal(allBackFromMachine([], round("c", "gone", {})), false, "nothing says, so nothing is assumed");
});

test("a round the local worker ran was made here: everything is on the box's branch", () => {
  assert.equal(allBackFromMachine([round("a", undefined, { local: true })], round("b", "a", {})), true);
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

test("a branch checked out in another folder stays on the box, whatever that folder holds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "recovery-"));
  try {
    const repo = join(dir, "repo");
    const own = join(dir, "own");
    const other = join(dir, "other");
    const git = (args) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git(["init", "-q", "-b", "main", repo]);
    git(["-C", repo, "commit", "-q", "--allow-empty", "-m", "base"]);
    git(["-C", repo, "worktree", "add", "-q", "-b", "task", own]);
    const ask = () => branchForMachine({ id: "j", isolation: "worktree", worktree: own, branch: "task", parentDirectory: repo }, { git: async (a) => git(a), pathExists: async (p) => existsSync(p), stillWorking: async () => null });
    assert.match(await ask(), /^[0-9a-f]{40}$/, "its own folder doesn't count");
    git(["-C", repo, "worktree", "remove", own]);
    git(["-C", repo, "worktree", "add", "-q", other, "task"]);
    assert.equal(await ask(), null, "clean");
    await writeFile(join(other, "left.txt"), "x");
    assert.equal(await ask(), null, "dirty");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
