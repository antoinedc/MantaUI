// A handed-off task on a machine (M1-F-split.md, "Seam 2"): `deps.remote` is a fake of the coordinator's side.
import { DEFAULT_MAX_RUNNING_JOBS } from "../shared/jobLimit.mjs";
import { createSecretScanner } from "./knowledge/secretScan.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetLostRuns,
  buildCompletionText,
  buildJobPrompt,
  countsTowardCap,
  createDelegateEngine,
  cutOffEnd,
  loadJobs,
  CAP_ERROR,
  saveJobs,
  settleV2Job,
  startJob as startJobEngine,
  startQueued,
  startSweeper,
} from "./delegate.mjs";
import { buildRoutineRuleset } from "./routines.mjs";
import { MODES } from "./autonomy.mjs";
import { validateEntry } from "./projectActions.mjs";
import { createRepeatGate } from "./work/recovery/repeatGate.mjs";
import { statePath } from "../shared/paths.mjs";
import { gitRun } from "./gitExec.mjs";
import { createKeptWork } from "./keptWork.mjs";
import { gitRemoveWorktree } from "./local.mjs";
import { createBundles } from "../coordinator/workers/bundles.mjs";
import { createSaveWork } from "../shared/saveWork.mjs";
import { createRequestStore } from "./requests/store.mjs";
import { createTrackerEngine } from "./tracker/engine.mjs";
import { createRemoteJobs } from "../coordinator/runs/remoteJobs.mjs";
import { createHandedActions } from "./work/handedActions.mjs";
import { parseSetup } from "./tracker/setup.mjs";
import { createNotesTrial } from "./knowledge/notesTrial.mjs";
import { memState } from "./knowledge/testHelpers.mjs";
import { jobStoreFakes, listProjectsFake, sayAndFinish, windowFakes, worldMaps, quietReadFakes } from "./fixtures/delegateWorldFakes.mjs";

/** The tracker's share of a box that sets no limit. */
const TRACKER_SHARE = DEFAULT_MAX_RUNNING_JOBS - 2;
const T0 = 1_700_000_000_000;
const PARENT = "ses_parent";
const REPO = "/repo";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const MACHINE_ONLY = [
  "You are working in an isolated git checkout in your current folder, on a branch of its own.",
  "Stay on that branch: only its commits are sent back. To continue another branch, get it with `git_fetch` (its `branch`) and merge it into yours.",
];
const FS_RUN_LINE = "Run tests directly here, not through fs-run: this machine has no key for it.\n";

/** The coordinator's side: one run per key, however often it is asked for. */
function fakeRemote() {
  const r = {
    calls: [],
    runs: new Map(), // key -> session id
    refuse: null,
    fail: {},
    fresh: false,
    session: null, // a session id of its own, when set
    roomAnswer: "yes",
    room: async () => r.roomAnswer,
    held: false, // a workspace of the task is still there
    holds: async () => r.held,
    async launch(job, opts) {
      r.calls.push(["launch", job.place.key, opts]);
      if (r.refuse) return { accepted: false, why: r.refuse };
      if (!r.runs.has(job.place.key)) r.runs.set(job.place.key, r.session ?? job.childSessionID);
      return { accepted: true, sessionId: r.runs.get(job.place.key) };
    },
    async nextRound(job, opts) {
      r.calls.push(["nextRound", job.place.key, opts]);
      if (r.refuse) return { accepted: false, why: r.refuse };
      if (!r.runs.has(job.place.key)) r.runs.set(job.place.key, r.session ?? job.childSessionID);
      return { accepted: true, sessionId: r.runs.get(job.place.key), fresh: r.fresh };
    },
    named: (name) => r.calls.filter((c) => c[0] === name),
  };
  for (const name of ["stop", "pause", "remove"]) {
    r[name] = async (job) => {
      r.calls.push([name, job.place.key]);
      if (r.fail[name]) throw new Error(r.fail[name]);
    };
  }
  return r;
}

function world({ remote = fakeRemote(), jobs: seed = [] } = {}) {
  const jobs = seed.map((j) => ({ ...j }));
  const calls = { create: [], send: [], window: [], kill: [], del: [], synth: [], abort: [], rmWorktree: [], addWorktree: [], stamp: [], git: [], pin: [] };
  const { sessions, active, inboxes, timelines, messages, windows } = worldMaps({ parent: PARENT, repo: REPO });
  const state = { now: T0, nextWindow: 5 };
  const deps = {
    configGet: async () => ({ defaultModel: { providerID: "anthropic", modelID: "claude-sonnet-4-6" } }),
    remote,
    getWindowOption: async () => "job",
    sleep: async () => {},
    ...jobStoreFakes({ jobs, state }),
    listProjects: listProjectsFake({ windows, cwd: REPO }),
    ...windowFakes({ calls, windows, state }),
    gitAddWorktree: async ({ name }) => {
      calls.addWorktree.push(name);
      return { path: `/wt/${name}`, branch: `job/${name}`, base: { ref: "origin/main", sha: BASE, source: "remote" } };
    },
    gitRemoveWorktree: async (i) => {
      calls.rmWorktree.push(i);
      return { removed: true };
    },
    resolveJobBase: async () => ({ ref: "origin/main", sha: BASE, source: "remote" }),
    gitRun: async (args) => {
      calls.git.push(args.join(" "));
      if (args.includes("--show-toplevel")) return { stdout: `${args[args.indexOf("-C") + 1]}\n` }; // (a checkout is its own top folder)
      if (args.includes("rev-parse")) return { stdout: `${BASE}\n` };
      if (args.includes("diff")) return { stdout: "a.txt\nb.txt\n" };
      return { stdout: "" };
    },
    ...quietReadFakes({ sessions, active, timelines, inboxes }),
    createChildSession: async (input) => {
      calls.create.push(input);
      sessions.set(input.id, { id: input.id, parentID: input.parentID, directory: REPO });
      return { id: input.id };
    },
    moveSession: async (sid, directory) => {
      sessions.get(sid).directory = directory;
    },
    sendChildPrompt: async (input) => {
      calls.send.push(input);
    },
    deleteSession: async (sid) => {
      calls.del.push(sid);
    },
    postSynthetic: async (sid, body) => {
      calls.synth.push({ sid, body });
    },
    pinKnowledgeSession: async (a) => {
      calls.pin.push(a);
      return { disabled: true };
    },
    listMessages: async (sid) => messages.get(sid) ?? [],
    redactText: async (text) => text,
    clearProgress: async () => {},
    openCommandWindows: () => [],
    abortSession: async (sid) => {
      calls.abort.push(sid);
    },
    sessionExists: async () => true,
    oc: {},
  };
  const w = {
    deps,
    remote,
    calls,
    sessions,
    active,
    timelines,
    state,
    jobs,
    job: (id) => jobs.find((j) => j.id === id),
    newEngine: () => createDelegateEngine(deps),
    ...sayAndFinish({ messages, sessions, active, state }),
  };
  w.engine = w.newEngine();
  return w;
}

const input = (extra = {}) => ({ model: { providerID: "anthropic", modelID: "claude-sonnet-4-6" },  prompt: "Fix the bug in the parser", name: "fix the bug", parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", actor: "agent", ...extra });
async function start(w, extra) {
  const res = await startJobEngine(input(extra), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  return w.job(res.job.id);
}
const result = (over = {}) => ({
  outcome: "done",
  endCode: "completed",
  endReason: null,
  resultText: "I fixed it.",
  git: { branch: "job/fix-the-bug", baseSha: BASE, headSha: HEAD, delivered: true, commits: 1, uncommitted: { count: 0, paths: [] } },
  ...over,
});
const settled = async (check) => {
  for (let i = 0; i < 100 && !check?.(); i++) await new Promise((r) => (check ? setTimeout(r, 10) : setImmediate(r)));
  if (!check) await new Promise((r) => setTimeout(r, 20));
};
/** Report a result the way the coordinator does, then let the tail (the post to the parent) run. */
async function report(w, job, over = {}) {
  await w.engine.remoteResult(job.rootJobId, job.attempt, result(over));
  await settled();
  return w.job(job.id);
}
const texts = (w) => w.calls.synth.map((s) => s.body.text);

test("launch: an accepted task has its place and session in the record, and no worktree on the box", async () => {
  const w = world();
  const job = await start(w);
  assert.deepEqual(job.place, { on: "machine", key: `${job.id}:1`, tried: 1 });
  assert.equal(job.launchState, "running");
  assert.equal(job.status, "running");
  assert.equal(job.worktree, null);
  assert.equal(job.baseSha, BASE);
  assert.equal(job.windowIndex, 5);
  assert.equal(countsTowardCap(job), false);
  assert.equal(w.calls.create.length + w.calls.addWorktree.length + w.calls.send.length, 0, "nothing ran on the box");
  assert.deepEqual(w.calls.pin, [{ sessionID: job.childSessionID, directory: REPO, force: true }]);
  const [[, , opts]] = w.remote.named("launch");
  assert.equal(opts.baseCommit, BASE);
  assert.deepEqual(opts.model, job.launch.model);
  assert.equal(opts.prompt, job.launch.text);
  assert.ok(opts.prompt.includes("Commit your work to that branch"));
  assert.ok(!opts.prompt.includes("/wt/"), "no box folder in a machine's prompt");
  for (const line of MACHINE_ONLY) assert.ok(opts.prompt.includes(line), line);
  assert.deepEqual(opts.permission.at(-1), { permission: "subagent", pattern: "*", action: "deny" });
});

test("refusal: today's launch on the same record; its fields are a local job's", async () => {
  const remote = fakeRemote();
  remote.refuse = "no snapshot of the project is ready";
  const w = world({ remote });
  const job = await start(w);
  const local = world({ remote: undefined });
  local.deps.remote = undefined;
  const plain = await start(local);
  assert.equal(job.place, undefined);
  assert.equal(job.worktree, "/wt/fix-the-bug");
  assert.equal(job.launchState, "running");
  assert.equal(w.calls.send.length, 1);
  assert.ok(w.calls.send[0].text.includes("isolated git worktree at /wt/fix-the-bug, on branch job/fix-the-bug"));
  const fields = (j) => Object.keys(JSON.parse(JSON.stringify(j))).sort();
  assert.deepEqual(fields(job), fields(plain));
});

test("an accepted task's record differs from a local one only by worktree, branch-until-the-result and place", async () => {
  const w = world();
  const machine = await start(w);
  const local = world();
  local.deps.remote = undefined;
  const plain = await start(local);
  const differing = Object.keys({ ...machine, ...plain }).filter((k) => ["worktree", "branch", "place"].includes(k) === false && !(k in machine && k in plain));
  assert.deepEqual(differing, []);
});

test("after an accepted launch there is no fallback, even when the window can't be made", async () => {
  const w = world();
  w.deps.newWindow = async () => {
    throw new Error("tmux is gone");
  };
  const job = await start(w);
  assert.equal(job.place.on, "machine");
  assert.equal(w.calls.addWorktree.length, 0);
  assert.ok(job.jobProgress.milestones.some((m) => m.text.includes("tmux is gone")));
});

test("result: branch, end commit, changed files and text come from it, and the lead is told once", async () => {
  const w = world();
  const job = await start(w);
  w.say(job.childSessionID, "I fixed it.");
  const done = await report(w, job);
  assert.equal(done.status, "done");
  assert.equal(done.branch, "job/fix-the-bug");
  assert.equal(done.endHead, HEAD);
  assert.equal(done.filesChanged, 2);
  assert.equal(done.result, "I fixed it.");
  assert.equal(done.commandsAtEnd, undefined);
  assert.equal(done.stopOwed, undefined);
  assert.equal(done.completionDelivery, "delivered");
  assert.equal(texts(w).length, 1);
  assert.ok(texts(w)[0].includes("Branch: job/fix-the-bug (2 files changed)"));
  assert.ok(!texts(w)[0].includes("Worktree:"));

  const before = structuredClone(w.jobs);
  await report(w, job);
  await report(w, job, { outcome: "failed", endCode: "machine-lost" });
  assert.deepEqual(w.jobs, before, "the same result again, or a later one, changes nothing");
  assert.equal(texts(w).length, 1);
});

test("uncommitted files: one line for the lead with the files and until when the machine is kept", async () => {
  const w = world();
  const job = await start(w);
  const git = { ...result().git, uncommitted: { count: 2, paths: ["notes.txt", "x.js"] } };
  await report(w, job, { git, note: "Not everything is saved: 2 files. Its workspace is kept paused until 2027-01-01, then deleted." });
  assert.ok(texts(w)[0].includes("\nNot everything is saved: 2 files. Its workspace is kept paused until 2027-01-01, then deleted.\n"));

  const w2 = world();
  const other = await start(w2);
  await report(w2, other, { git, keptUntil: Date.parse("2027-01-02T10:00:00Z") });
  assert.ok(texts(w2)[0].includes("\n2 files are in no commit (notes.txt, x.js). Not saved; its workspace is kept until 2027-01-02.\n"));
});

// ---- what the lead is told about files in no commit ----

/** The line about the files, of a task on a machine that ends with `over` in its git report. The box's save is dated 29 Dec 2026. */
async function saidOfFiles(over, extra = {}, head = HEAD) {
  const w = world();
  const job = await start(w);
  const run = w.deps.gitRun;
  w.deps.gitRun = async (args) => (args.includes("--format=%ct %P") ? { stdout: `${Date.parse("2026-12-29T10:00:00Z") / 1000} ${head} ${BASE}\n` } : run(args));
  w.engine = w.newEngine();
  await report(w, job, { git: { ...result().git, ...over }, ...extra });
  return w.job(job.id).place.note;
}
const inNoCommit = (...paths) => ({ uncommitted: { count: paths.length, paths } });
const whole = { kept: { sha: "c".repeat(40) } };
const KEPT_UNTIL = Date.parse("2027-01-05T10:00:00Z");
const machineNote = { note: "Not everything this task made is saved: x. Its workspace is kept paused until 2027-01-05, then deleted.", keptUntil: KEPT_UNTIL };
const IGNORED = "Files git ignores are not saved.";

test("a whole save: the files, until when the box has them, and that a follow-up starts with them", async () => {
  assert.equal(await saidOfFiles({ ...inNoCommit("a", "b", "c", "d"), ...whole }), `All 4 files it left are saved on the box until 2027-01-28; a follow-up starts with them. ${IGNORED}`);
  assert.equal(await saidOfFiles({ ...inNoCommit("a"), ...whole }), `The file it left is saved on the box until 2027-01-28; a follow-up starts with it. ${IGNORED}`);
  assert.equal(
    await saidOfFiles({ ...inNoCommit("a", "b"), kept: { ...whole.kept, notes: ["a merge was half done"] } }),
    `All 2 files it left are saved on the box until 2027-01-28; a follow-up starts with them. ${IGNORED} Note: a merge was half done.`,
  );
  assert.equal(
    await saidOfFiles({ ...inNoCommit("lib/"), kept: { ...whole.kept, notes: ["lib: its files are saved, its own commit history is not"] } }),
    `What it left uncommitted is saved on the box until 2027-01-28; a follow-up starts with it. ${IGNORED} Note: lib: its files are saved, its own commit history is not.`,
    "a folder is one name for many files: no number",
  );
  assert.equal(await saidOfFiles({ ...inNoCommit("a", "b"), ...whole }, {}, LATER), `Saved on the box at \`${"c".repeat(40)}\` until 2027-01-28. The task's branch differs, so a follow-up may start without these files. ${IGNORED}`, "saved over another commit than the branch's");
});

test("a save in part: how many are saved, what is not, and until when the machine is kept", async () => {
  const left = { count: 2, files: [{ path: "dump.bin", bytes: 640 * 1024 * 1024 }, { path: "b.iso", bytes: 2048 }] };
  assert.equal(
    await saidOfFiles({ ...inNoCommit("a", "b", "c", "dump.bin", "b.iso"), kept: { ...whole.kept, left } }, machineNote),
    `3 of 5 files are saved on the box until 2027-01-28. Not saved: dump.bin (640 MB), b.iso (2 KB); its workspace is kept until 2027-01-05. ${IGNORED}`,
  );
  const many = { count: 25, files: Array.from({ length: 20 }, (_, i) => ({ path: `big${i}`, bytes: 1 << 20 })) };
  assert.equal(
    await saidOfFiles({ uncommitted: { count: 30, paths: Array.from({ length: 30 }, (_, i) => `big${i}`) }, kept: { ...whole.kept, left: many } }, machineNote),
    `Part of what it left is saved on the box until 2027-01-28. Not saved: big0 (1 MB), big1 (1 MB), big2 (1 MB), big3 (1 MB), big4 (1 MB) and 20 more; its workspace is kept until 2027-01-05. ${IGNORED}`,
  );
  assert.equal(
    await saidOfFiles({ ...inNoCommit("sub"), kept: { ...whole.kept, left: { count: 1, files: [{ path: "sub", bytes: 0 }] } } }, machineNote),
    "Not saved: sub; its workspace is kept until 2027-01-05.",
    "nothing of the files was saved: nothing says it was",
  );
});

test("nothing saved (also: a worker that saves nothing): the files by name and until when the machine is kept, never a retry", async () => {
  assert.equal(await saidOfFiles(inNoCommit("a", "b"), machineNote), "2 files are in no commit (a, b). Not saved; its workspace is kept until 2027-01-05.");
  assert.equal(await saidOfFiles(inNoCommit("a"), machineNote), "1 file is in no commit (a). Not saved; its workspace is kept until 2027-01-05.");
  assert.equal(await saidOfFiles(inNoCommit("a")), "1 file is in no commit (a). Not saved; the task's workspace may be kept, but until when is not known.");
});

test("commits that did not arrive, or sit on another branch, are said beside the saved files", async () => {
  assert.equal(
    await saidOfFiles({ ...inNoCommit("a"), ...whole, delivered: false }, machineNote),
    `Saved on the box at \`${"c".repeat(40)}\` until 2027-01-28. The task's branch differs, so a follow-up may start without these files. Its commits could not be sent back. Its workspace is kept until 2027-01-05. ${IGNORED}`,
  );
  assert.equal(
    await saidOfFiles({ ...inNoCommit("2 commits on branch scratch", "a"), ...whole }, machineNote),
    `The file it left is saved on the box until 2027-01-28; a follow-up starts with it. Not on the task's branch: 2 commits on branch scratch. Its workspace is kept until 2027-01-05. ${IGNORED}`,
  );
});

test("another warning about the run stays beside the sentence, and a read-only task says nothing", async () => {
  const also = "The project's packages did not install on the server, so checks that need them may not have run.";
  assert.equal(await saidOfFiles({ ...inNoCommit("a"), ...whole }, { note: also, also }), `The file it left is saved on the box until 2027-01-28; a follow-up starts with it. ${IGNORED} ${also}`);
  const w = world();
  const job = await start(w, { isolation: "none", branch: null });
  await report(w, job, { git: { ...result().git, ...inNoCommit("a"), ...whole } });
  assert.equal(w.job(job.id).place.note, undefined);
});

test("the agent ended on another branch: where the files are, and that a follow-up may start without them", async (t) => {
  const s = await realSaved();
  t.after(s.done);
  const { git, w, job } = s;
  let delivered;
  const sha = await s.machineRound(
    (dir) => {
      writeFileSync(join(dir, "a.txt"), "delivered\n");
      git(dir, "commit", "-qam", "delivered");
      delivered = git(dir, "rev-parse", "HEAD");
      git(dir, "checkout", "-q", "-b", "other", s.base);
      writeFileSync(join(dir, "a.txt"), "draft\n");
    },
    () => ({ headSha: delivered, commits: 1, uncommitted: { count: 1, paths: ["a.txt"] } }),
  );
  const until = new Date(Number(git(s.repo, "log", "-1", "--format=%ct", sha)) * 1000 + 30 * 86_400_000).toISOString().slice(0, 10);
  assert.equal(w.job(job.id).place.note, `Saved on the box at \`${sha}\` until ${until}. The task's branch differs, so a follow-up may start without these files. ${IGNORED}`);
});

test("what a clean status hides: never said to be saved unless something surely is", async () => {
  const left = { count: 1, files: [{ path: "sub", bytes: 0 }] };
  const only = "Not saved: sub; its workspace is kept until 2027-01-05.";
  assert.equal(await saidOfFiles({ ...inNoCommit(), ...whole, left }, machineNote), only, "with a save the box took");
  assert.equal(await saidOfFiles({ ...inNoCommit(), left }, machineNote), only, "without one");
  assert.equal(await saidOfFiles({ ...inNoCommit("a"), left }, machineNote), "1 file is in no commit (a). Not saved: these and sub; its workspace is kept until 2027-01-05.");
  assert.equal(
    await saidOfFiles({ ...inNoCommit("a"), ...whole, left }, machineNote),
    `Part of what it left is saved on the box until 2027-01-28. Not saved: sub; its workspace is kept until 2027-01-05. ${IGNORED}`,
  );
});

test("a path listed twice is counted once (a worker that sends it so)", async () => {
  assert.equal(await saidOfFiles(inNoCommit("a.txt", "a.txt"), machineNote), "1 file is in no commit (a.txt). Not saved; its workspace is kept until 2027-01-05.");
});

test("what was not sent to the machine is in the task's result", async () => {
  const w = world();
  const job = await start(w);
  const notSent = "Not sent to the machine: `deploy.sh` (it looks like it holds a secret).";
  await report(w, job, { notSent });
  assert.equal(texts(w).length, 1);
  assert.ok(texts(w)[0].split("\n").includes(notSent), texts(w)[0]);
});

test("a reviewer that only read, with no commits, ends right", async () => {
  const w = world();
  w.deps.gitRun = async (args) => ({ stdout: args.includes("--show-toplevel") ? `${REPO}\n` : "" });
  w.engine = w.newEngine();
  const job = await start(w, { name: "review the change" });
  const done = await report(w, job, { resultText: "Looks fine.", git: { branch: "job/review", baseSha: BASE, headSha: BASE, delivered: true, commits: 0, uncommitted: { count: 0, paths: [] } } });
  assert.equal(done.status, "done");
  assert.equal(done.filesChanged, 0);
  assert.equal(done.result, "Looks fine.");
});

test("never settled, stalled, timed out or judged lost by the box", async () => {
  _resetLostRuns();
  const w = world();
  const job = await start(w);
  w.sessions.set(job.childSessionID, { id: job.childSessionID, outcome: "succeeded", time: { idle: T0 + 1, updated: T0 } });
  assert.equal((await settleV2Job(job, w.deps)).settled, false);
  w.sessions.delete(job.childSessionID); // unread or unlisted means unknown, never gone
  for (const hours of [1, 13, 48]) {
    w.state.now = T0 + hours * 3_600_000;
    await w.engine.sweep();
    await w.engine.reconcileV2();
    await w.engine.observeRaw({ type: "session.execution.interrupted", data: { sessionID: job.childSessionID } });
  }
  assert.equal(w.job(job.id).status, "running");
  assert.equal(w.calls.abort.length, 0);
  assert.equal(texts(w).length, 0);
});

test("machine tasks don't count in the ten", async () => {
  const w = world();
  for (let i = 0; i < DEFAULT_MAX_RUNNING_JOBS + 2; i++) await start(w, { prompt: `task ${i}`, name: `task ${i}` });
  assert.equal(await w.engine.runningJobCount(), 0);
});

test("stop: asked through the machine, never an interrupt; the result ends it", async () => {
  const w = world();
  const listed = [];
  w.deps.listRunningShells = async (dir) => (listed.push(dir), []);
  w.deps.removeShell = async () => {};
  w.engine = w.newEngine();
  const job = await start(w);
  assert.equal((await w.engine.stopJob(job.id)).ok, true);
  assert.deepEqual(w.remote.named("stop"), [["stop", `${job.id}:1`]]);
  assert.equal(w.job(job.id).status, "running");
  assert.equal(w.job(job.id).stopRequested, true);
  assert.equal(w.calls.abort.length, 0);
  const done = await report(w, job, { outcome: "failed", endCode: "agent-failed", resultText: "", endReason: "the turn was interrupted" });
  assert.equal(done.status, "stopped");
  assert.equal(done.error, "stopped by user");
  assert.equal(done.stopOwed, undefined);
  assert.deepEqual(listed, [], "no per-command cleanup");
  assert.equal(done.endHead, HEAD);
  assert.equal(texts(w).length, 1);
});

test("stop that doesn't reach the machine fails and says why", async () => {
  const w = world();
  const job = await start(w);
  w.remote.fail.stop = "the coordinator is down";
  const res = await w.engine.stopOwnedJob(job.id, { sessionID: PARENT });
  assert.equal(res.ok, false);
  assert.match(res.error, /the coordinator is down/);
  assert.equal(w.job(job.id).status, "running");
  assert.equal(w.job(job.id).stopRequested, false);
});

test("pause and resume: parked by its result, resumed on the same session through the machine", async () => {
  const w = world();
  const job = await start(w);
  assert.equal((await w.engine.pauseJob(job.id)).ok, true);
  assert.deepEqual(w.remote.named("pause"), [["pause", `${job.id}:1`]]);
  const parked = await report(w, job, { outcome: "paused", endCode: "paused" });
  assert.equal(parked.status, "paused");
  assert.equal(parked.branch, "job/fix-the-bug");
  assert.equal(texts(w).length, 0);

  const res = await w.engine.resumeJob(job.id);
  assert.equal(res.ok, true, JSON.stringify(res));
  const resumed = w.job(job.id);
  assert.equal(resumed.status, "running");
  assert.equal(resumed.attempt, 2);
  assert.equal(resumed.childSessionID, job.childSessionID);
  assert.deepEqual(resumed.place, { on: "machine", key: `${job.id}:2`, tried: 2, onlyThere: false });
  assert.equal(resumed.launchState, "running");
  assert.equal(w.remote.named("nextRound").length, 1);
  assert.equal(w.calls.create.length + w.calls.send.length, 0);
  assert.equal((await report(w, resumed)).status, "done");
});

test("a resume the machine refuses leaves the task paused, with its old place", async () => {
  const w = world();
  const job = await start(w);
  await w.engine.pauseJob(job.id);
  await report(w, job, { outcome: "paused", endCode: "paused" });
  w.remote.refuse = "the daily limit";
  const res = await w.engine.resumeJob(job.id);
  assert.equal(res.ok, false);
  assert.match(res.error, /the daily limit/);
  assert.equal(w.job(job.id).status, "paused");
  assert.equal(w.job(job.id).attempt, 1);
  assert.equal(w.job(job.id).place.key, `${job.id}:1`);
  w.remote.refuse = null;
  assert.equal((await w.engine.resumeJob(job.id)).ok, true);
  assert.equal(w.job(job.id).place.key, `${job.id}:3`);
});

test("stop of a paused task, and delete (remove), reach the machine", async () => {
  const w = world();
  const job = await start(w);
  await w.engine.pauseJob(job.id);
  await report(w, job, { outcome: "paused", endCode: "paused" });
  assert.equal((await w.engine.stopJob(job.id)).ok, true);
  assert.equal(w.job(job.id).status, "stopped");
  assert.equal(w.remote.named("stop").length, 1);
  await settled();
  assert.equal((await w.engine.deleteJob(job.id)).ok, true);
  assert.equal(w.remote.named("remove").length, 1);
  assert.equal(w.job(job.id), undefined);
});

test("message: steered into a running machine task without asking the box's session list", async () => {
  const w = world();
  const job = await start(w);
  const res = await w.engine.deliverToTask(job.rootJobId, "use the other parser", { messageID: "msg_x" });
  assert.deepEqual(res, { delivery: "steer" });
  assert.deepEqual(w.calls.send, [{ sessionId: job.childSessionID, text: "use the other parser", delivery: "steer", messageID: "msg_x" }]);
});

test("follow-up: a round on the same session through the machine; a fresh one is told so", async () => {
  const w = world();
  const job = await start(w);
  await report(w, job);
  w.remote.fresh = true;
  const res = await w.engine.continueJob(job.id, { prompt: "also the lexer", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  const round = w.job(res.job.id);
  assert.deepEqual(round.place, { on: "machine", key: `${job.id}:2`, tried: 2 });
  assert.equal(round.childSessionID, job.childSessionID);
  assert.equal(round.attempt, 2);
  assert.equal(round.launchState, "running");
  assert.equal(w.remote.named("nextRound")[0][2].text, "also the lexer");
  assert.equal(w.calls.create.length + w.calls.addWorktree.length, 0);
  assert.equal(w.calls.send.length, 1);
  assert.match(w.calls.send[0].text, /earlier conversation isn't loaded/);
  assert.equal(w.job(job.id).supersededBy, round.id);
});

/** The rules a task is created with are what its machine gets: a follow-up, even long after, must carry them too. */
test("a follow-up after the store was tidied sends the machine the task's rules", async () => {
  const w = world();
  const job = await start(w);
  const first = job.permission;
  assert.ok(first.length > 0);
  w.job(job.id).launch.model = { providerID: "anthropic", modelID: "claude-sonnet-4-6" }; // (only such a task goes to a machine)
  await report(w, job);
  await w.engine.sweep();
  assert.equal(w.job(job.id).launch.text, undefined, "the sweep slimmed the record");
  const res = await w.engine.continueJob(job.id, { prompt: "also the lexer", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(w.job(res.job.id).permission, first);
});

// A follow-up of a handed-off task whose record lost its rules (tidied before they were kept).
const POLICY = { ...MODES.balanced, deploy: "never", publish: "ask" };
const PAGE = [validateEntry({ kind: "deploy", command: "scripts/deploy-web.sh", what: "x", file: "scripts/deploy-web.sh" })];
const MODEL = "anthropic/claude-sonnet-4-6";
function handedOffWorld() {
  const w = world();
  w.deps.autonomyPolicy = async () => POLICY;
  w.deps.projectActions = { forTask: async () => ({ entries: PAGE, promptEntries: PAGE }) };
  w.deps.listModels = async () => [{ providerID: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }];
  // the rules each follow-up is sent with (the machine is made from the record's)
  w.sent = [];
  const { nextRound } = w.remote;
  w.remote.nextRound = (job, opts) => (w.sent.push(job.permission), nextRound(job, opts));
  w.engine = w.newEngine();
  return w;
}
/** The box's own run of `job` ends well. */
async function endOnTheBox(w, job) {
  w.timelines.set(job.childSessionID, [{ type: "user", id: job.launch.messageId }]); // (its opening prompt arrived)
  w.say(job.childSessionID, "Rewrote the tokenizer.");
  w.finish(job.childSessionID, "succeeded");
  await settleV2Job(w.job(job.id), w.deps);
  await settled();
}

/** A follow-up round whose box is killed as the round is saved running, then restarted. */
async function killMidRound(w, job) {
  const restart = killAt(w, (next) => next.some((j) => j.attempt === 2 && j.launchState === "running"));
  await assert.rejects(w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT }), /killed/);
  restart();
}

const handOff = (w) => start(w, { agent: "agent-dev", specialist: true, autonomy: { load: async () => POLICY, check: () => null }, model: MODEL });
// (a task is refused an "ask" kind the same way as a "Never" one: it has no one to ask)
const refuses = (rules, command) => rules.some((r) => r.permission === "bash" && r.action === "deny" && r.pattern.includes(command));
const forget = (w, id, ...keys) => keys.forEach((k) => delete w.job(id)[k]);

test("a follow-up of a machine task whose rules are gone gets the rules of its first round, and none reach the machine empty", async () => {
  const w = handedOffWorld();
  const job = await handOff(w);
  const first = job.permission;
  assert.ok(refuses(first, "scripts/deploy-web.sh"), "the deploy Never is among them");
  assert.ok(refuses(first, "gh gist create"), "the publish ask is among them");
  await report(w, job);
  forget(w, job.id, "permission");
  const res = await w.engine.continueJob(job.id, { prompt: "also the lexer", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(w.job(res.job.id).permission, first);
  assert.deepEqual(w.sent, [first]);
});

test("a box task that moves to a machine without rules on its record is given its first round's, for the new session", async () => {
  const w = handedOffWorld();
  w.remote.refuse = "the machine limit";
  const job = await handOff(w);
  w.remote.refuse = null;
  await endOnTheBox(w, job);
  const first = w.job(job.id).permission;
  cleanWorktree(w, w.job(job.id));
  forget(w, job.id, "permission");
  const round = await follow(w, job.id);
  assert.equal(round.place.on, "machine");
  const moved = first.map((r) => ({ ...r, pattern: r.pattern.replaceAll(job.childSessionID, round.childSessionID) }));
  assert.deepEqual(w.job(round.id).permission, moved);
  assert.deepEqual(w.sent, [moved]);
});

test("with nothing to rebuild the rules from, the follow-up is refused and nothing is started", async () => {
  const w = handedOffWorld();
  const job = await handOff(w);
  await report(w, job);
  forget(w, job.id, "permission", "basePermission");
  const res = await w.engine.continueJob(job.id, { prompt: "also the lexer", sessionID: PARENT });
  assert.equal(res.ok, false);
  assert.match(res.error, /permission rules are no longer on record/);
  assert.equal(w.jobs.length, 1);
  assert.deepEqual(w.sent, []);
});

test("a round with no rules is never sent to a machine, also when it is sent again after a restart", async () => {
  const w = handedOffWorld();
  const job = await handOff(w);
  await report(w, job);
  await killMidRound(w, job);
  forget(w, w.jobs[1].id, "permission");
  const sent = w.sent.length;
  await w.engine.reconcileV2();
  assert.equal(w.sent.length, sent);
  assert.equal(w.jobs[1].status, "failed");
});

/** A result whose work is partly on the machine only: what follows it stays there. */
const UNSAVED = { git: { ...result().git, uncommitted: { count: 1, paths: ["left.txt"] } } };

test("a round the machine refuses is undone and never moves to the box while work is only on the machine", async () => {
  const w = world();
  const job = await start(w);
  await report(w, job, UNSAVED);
  w.remote.refuse = "the machine limit";
  const res = await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT });
  assert.equal(res.ok, false);
  assert.match(res.error, /the machine limit/);
  assert.equal(w.jobs.length, 1);
  assert.equal(w.job(job.id).supersededBy, undefined);
  assert.equal(w.calls.send.length + w.calls.addWorktree.length, 0);
});

test("a key is used once: after a refused follow-up the next one asks for a new number", async () => {
  const w = world();
  const job = await start(w);
  await report(w, job, UNSAVED);
  w.remote.refuse = "the machine limit";
  assert.equal((await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT })).ok, false);
  assert.equal(w.job(job.id).place.key, `${job.id}:1`);
  assert.equal(w.job(job.id).place.tried, 2);
  w.remote.refuse = null;
  const res = await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  const round = w.job(res.job.id);
  assert.deepEqual(round.place, { on: "machine", key: `${job.id}:3`, tried: 3 });
  assert.deepEqual(w.remote.named("nextRound").map((c) => c[1]), [`${job.id}:2`, `${job.id}:3`]);
  assert.equal((await report(w, round)).status, "done");
});

test("usage: a row is stored once, also after a restart; a key with no job is dropped", async () => {
  const w = world();
  const job = await start(w);
  const row = { id: 7, tokens: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 }, usd: 0.25 };
  await w.engine.remoteUsage(job.place.key, row);
  await w.engine.remoteUsage(job.place.key, row);
  w.engine = w.newEngine();
  await w.engine.remoteUsage(job.place.key, row);
  await w.engine.remoteUsage("nobody:1", row);
  assert.deepEqual(w.job(job.id).jobProgress.usage, { tokens: 15, costUsd: 0.25, costPartial: false });
  await report(w, job);
  await w.engine.remoteUsage(job.place.key, { ...row, id: 8 });
  assert.deepEqual(w.job(job.id).jobProgress.usage, { tokens: 30, costUsd: 0.5, costPartial: false });
});

test("a waiting message makes one round, however many calls", async () => {
  const w = world();
  const job = await start(w);
  await w.engine.remoteWaiting(job.id);
  assert.equal(w.jobs.length, 1, "still running: nothing to do");
  await report(w, job);
  await Promise.all([w.engine.remoteWaiting(job.id), w.engine.remoteWaiting(job.id)]);
  await w.engine.remoteWaiting(job.id);
  assert.equal(w.jobs.length, 2);
  assert.equal(w.remote.named("nextRound").length, 1);
});

test("engine-lost and machine-lost resume the task once", async () => {
  for (const endCode of ["engine-lost", "machine-lost"]) {
    const w = world();
    const resumed = [];
    w.deps.autoResume = async (job) => {
      resumed.push(job.id);
      const res = await w.engine.continueJob(job.id, { prompt: "go on", sessionID: PARENT, boxResume: true });
      assert.equal(res.ok, true, JSON.stringify(res));
    };
    w.engine = w.newEngine();
    const job = await start(w);
    await report(w, job, { outcome: "failed", endCode, resultText: "" });
    assert.equal(cutOffEnd(w.job(job.id)), true, `${endCode}: still read as cut off, so the tracker retries it`);
    await settled(() => w.jobs.length === 2 && w.jobs[1].launchState === "running");
    assert.deepEqual(resumed, [job.id], endCode);
    assert.equal(texts(w).length, 0, "the cut round's result waits for the resume");
    const round = w.jobs[1];
    assert.equal(round.place.key, `${job.id}:2`);
    await report(w, round, { outcome: "failed", endCode, resultText: "" });
    assert.equal(w.job(round.id).status, "failed");
    assert.equal(resumed.length, 1, "never a second time");
    assert.equal(texts(w).length, 1);
  }
});

test("a run lost to the engine whose record is complete and sent nothing is resumed", async () => {
  const w = world();
  const resumed = [];
  w.deps.autoResume = async (job) => void resumed.push(job.id);
  w.deps.mayRepeat = createRepeatGate({
    loadJobs: async () => w.jobs, folderExists: () => false, check: async () => ({ effect: "unknown" }), log: { log: () => {}, warn: () => {} },
    readHistory: async () => [{ content: [{ type: "tool", name: "read", state: { status: "completed", input: {}, output: "ok" } }] }],
  }).mayRepeat;
  w.engine = w.newEngine();
  const job = await start(w);
  await report(w, job, { outcome: "failed", endCode: "engine-lost", resultText: "", complete: true });
  await settled(() => resumed.length === 1);
  assert.deepEqual(resumed, [job.id]);
});

test("the opening text differs between box and machine only in where the task works", () => {
  const opening = (more) => buildJobPrompt({ prompt: "Fix it", worktree: "/wt/x", branch: "job/x", ...more }).split("\n");
  const box = opening({});
  const machine = opening({ worktree: null, branch: null, machine: true });
  assert.deepEqual(machine.filter((l) => !box.includes(l)), MACHINE_ONLY);
  const boxOnly = box.filter((l) => !machine.includes(l));
  assert.equal(boxOnly.length, 3);
  assert.match(boxOnly[0], /^You are working in an isolated git worktree at \/wt\/x, on branch job\/x\.$/);
  assert.match(boxOnly[1], /^Put scratch files in /);
  assert.equal(boxOnly[2], "All of it is deleted when the task ends; commit what must stay.");
});

const MEMORY_LINES =
  'A command that ends with "Killed" or exit code 137 probably ran out of this machine\'s memory: run fewer things at once, ' +
  "and if it still doesn't fit, say so in your report.\n" +
  "Add new commits; don't amend or rebase commits already made. " +
  "If a commit holds a secret or private file, don't publish the branch; say so in your result.\n";
for (const [wording, earlier] of [
  ["the first", FS_RUN_LINE + MEMORY_LINES],
  ["the next", FS_RUN_LINE],
  ["today's", ""],
]) {
  test(`a task started with ${wording} machine wording moves to the box without any of it`, async () => {
    const w = world();
    const job = await start(w);
    const record = w.job(job.id);
    record.launch.text = record.launch.text.replace(`${MACHINE_ONLY.join("\n")}\n`, `${MACHINE_ONLY.join("\n")}\n${earlier}`);
    assert.ok(record.launch.text.includes(earlier));
    await report(w, job, { outcome: "failed", endCode: "prepare-failed", endReason: "npm ci failed" });
    const sent = w.calls.send[0].text;
    assert.ok(sent.includes("isolated git worktree at /wt/fix-the-bug"));
    for (const gone of [...MACHINE_ONLY, "fs-run", "run fewer things", "amend or rebase", "private file"]) assert.ok(!sent.includes(gone), gone);
  });
}

test("prepare-failed on a first attempt runs once on the box, on the same record", async () => {
  const w = world();
  const job = await start(w);
  await report(w, job, { outcome: "failed", endCode: "prepare-failed", endReason: "npm ci failed" });
  const local = w.job(job.id);
  assert.equal(w.jobs.length, 1);
  assert.equal(local.status, "running");
  assert.equal(local.place, undefined);
  assert.equal(local.worktree, "/wt/fix-the-bug");
  assert.equal(local.childSessionID, job.childSessionID);
  assert.equal(local.launchState, "running");
  assert.equal(w.remote.named("remove").length, 1);
  assert.equal(w.calls.send.length, 1);
  assert.equal(countsTowardCap(local), true);
  assert.equal(texts(w).length, 0);
});

/** A machine that can't be prepared, and a server that dies (or fails) right after the machine is given up. */
async function cutOffGiveUp() {
  const w = world();
  const job = await start(w);
  const remove = w.remote.remove;
  w.remote.remove = async (j) => {
    await remove(j);
    w.remote.runs.delete(j.place.key);
    w.remote.remove = async (again) => {
      await remove(again);
      w.remote.runs.delete(again.place.key);
    };
    throw new Error("the server died");
  };
  await assert.rejects(report(w, job, { outcome: "failed", endCode: "prepare-failed" }), /the server died/);
  w.engine = w.newEngine(); // the restart; the given-up run sends no result again
  return { w, job };
}

test("a server that dies while giving up an unprepared machine goes on with the move after its restart", async () => {
  const { w, job } = await cutOffGiveUp();
  await w.engine.reconcileV2();
  await w.engine.reconcileV2();
  const local = w.job(job.id);
  assert.equal(local.launchState, "running");
  assert.equal(local.place, undefined);
  assert.equal(local.worktree, "/wt/fix-the-bug");
  assert.equal(w.calls.send.length, 1, "it runs on the box exactly once");
  assert.equal(w.remote.runs.size, 0, "no machine is left");
  w.timelines.set(local.childSessionID, [{ type: "user", id: "msg_1" }]); // (its opening prompt arrived)
  w.say(local.childSessionID, "Fixed on the box.");
  w.finish(local.childSessionID, "succeeded");
  await w.engine.reconcileV2();
  await w.engine.reconcileV2();
  await settled();
  assert.equal(w.job(job.id).status, "done");
  assert.equal(texts(w).length, 1, "exactly one result");
});

test("Stop while the move to the box is cut off ends the task; it never starts on the box", async () => {
  const { w, job } = await cutOffGiveUp();
  assert.equal((await w.engine.stopJob(job.id)).ok, true);
  await w.engine.reconcileV2();
  await w.engine.reconcileV2();
  await settled();
  assert.equal(w.job(job.id).status, "stopped");
  assert.equal(w.calls.send.length, 0);
  assert.equal(w.remote.runs.size, 0);
  assert.equal(texts(w).length, 1);
});

test("the other reasons end as today's end reasons", async () => {
  const cases = [
    [{ outcome: "timed_out", endCode: "time-limit" }, "failed", "time-limit", /reached its time limit/],
    [{ outcome: "failed", endCode: "stalled", endReason: "stalled — nothing happened" }, "failed", "stalled", /nothing happened/],
    [{ outcome: "failed", endCode: "usd-limit", endReason: "over $5" }, "failed", null, /over \$5/],
    [{ outcome: "failed", endCode: "launch-failed", endReason: "no model" }, "failed", null, /could not start: no model/],
    [{ outcome: "stopped", endCode: "stopped" }, "stopped", null, /stopped by user/],
  ];
  for (const [over, status, endReason, error] of cases) {
    const w = world();
    const job = await start(w);
    const done = await report(w, job, { resultText: "", ...over });
    assert.equal(done.status, status, over.endCode);
    assert.equal(done.endReason ?? null, endReason, over.endCode);
    assert.match(done.error, error);
    assert.equal(texts(w).length, 1);
  }
});

test("a machine's refused sign-in, refusal and plan limit are recorded typed, from the type the worker put before the message", async () => {
  const failed = async (over) => {
    const w = world();
    const job = await start(w);
    await w.deps.save((await w.deps.load()).map((j) => ({ ...j, model: "acme/large" })));
    return report(w, job, { outcome: "failed", endCode: "agent-failed", resultText: "", ...over });
  };
  const done = await failed({ endReason: "provider.auth: OAuth access token has expired" });
  assert.equal(done.error, "provider.auth: OAuth access token has expired");
  assert.deepEqual(done.failure, { type: "provider.auth", status: null, provider: "acme", model: "large", seatId: null });
  for (const type of ["provider.content-filter", "provider.quota"]) {
    assert.equal((await failed({ endReason: `${type}: the provider said no` })).failure?.type, type);
  }
  assert.equal((await failed({ endReason: "tool.execution: no" })).failure, undefined);
  // only what the worker itself reports as the turn's error: not the agent's words, nor another kind of end
  assert.equal((await failed({ endReason: null, resultText: "provider.auth: I could not push" })).failure, undefined);
  assert.equal((await failed({ endReason: "the sign-in said provider.auth: no" })).failure, undefined);
  assert.equal((await failed({ endCode: "launch-failed", endReason: "provider.auth: no" })).failure, undefined);
});

test("an interrupted turn: plain is failed 'interrupted'; a stored decision wins", async () => {
  const interrupted = { outcome: "failed", endCode: "agent-failed", endReason: "the turn was interrupted", resultText: "" };
  const w = world();
  const plain = await report(w, await start(w), interrupted);
  assert.equal(plain.status, "failed");
  assert.equal(plain.error, "interrupted");

  const w2 = world();
  // a fourth open question: the store captures no more, so the box's old path stores the decision and interrupts the turn
  w2.deps.taskQuestions = { capture: async () => ({ captured: false }), pendingSteer: async () => [], hasContinuePending: async () => false, waitingFor: () => [] };
  w2.engine = w2.newEngine();
  const job = await start(w2);
  await w2.engine.reconcileV2(); // (the live picture knows the job's session, as after any start)
  await w2.engine.sweep();
  const taken = await w2.engine.takeQuestion({ id: "frm_4", sessionID: job.childSessionID, title: "Which one?", fields: [{ key: "q", type: "string", title: "Which one?" }] });
  assert.equal(taken, true);
  assert.ok(w2.job(job.id).decision, "the question is stored");
  const asked = await report(w2, job, interrupted);
  assert.equal(asked.status, "done");
  assert.equal(asked.endedBlocked, true);
});

test("progress from the machine lands on the record", async () => {
  const w = world();
  const job = await start(w);
  await w.engine.remoteProgress(job.id, { label: "running the tests", milestones: [{ text: "parser fixed" }], todos: [] });
  const jp = w.job(job.id).jobProgress;
  assert.equal(jp.label, "running the tests");
  assert.deepEqual(jp.milestones.map((m) => m.text), ["parser fixed"]);
});

test("a tracked task's end reads a checkout of its own commit, never the person's folder", async () => {
  const seen = [];
  const w = world();
  w.deps.requestDelivery = { afterJobEnded: async (j) => seen.push([j.executionDirectory, j.childSessionID]) };
  w.engine = w.newEngine();
  const job = await start(w);
  const directory = statePath("request-checkouts", job.id);
  Object.assign(w.job(job.id), { requestTracking: { operationId: "op" }, executionDirectory: directory });
  await report(w, job);
  assert.deepEqual(seen[0], [directory, job.childSessionID]);
  assert.ok(w.calls.git.includes(`-C ${REPO} worktree add -q --force --detach ${directory} ${HEAD}`));
});

// A real repository with one commit on `main`, and a tracked task whose temporary checkout is its execution folder.
async function trackedInRealRepo(afterJobEnded) {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "evidence-repo-")));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const w = world();
  let ends = 0;
  w.deps.requestDelivery = { afterJobEnded: (j) => ((ends += 1), afterJobEnded(j)) };
  w.engine = w.newEngine();
  const job = await start(w);
  w.deps.gitRun = (args) => gitRun(args); // (only now: the launch was on the fake /repo)
  w.engine = w.newEngine();
  const directory = statePath("request-checkouts", job.id);
  Object.assign(w.job(job.id), { requestTracking: { operationId: "op" }, executionDirectory: directory, parentDirectory: repo, baseSha: git("rev-parse", "HEAD") });
  const sha = git("rev-parse", "HEAD");
  // the end goes on in the background: the result is recorded before it is delivered, and again before the cleanup
  const end = async () => {
    await report(w, w.job(job.id), { git: { branch: "main", baseSha: sha, headSha: sha, delivered: true, commits: 0, uncommitted: { count: 0, paths: [] } } });
    for (let i = 0; i < 500 && (ends < 2 || w.calls.synth.length === 0); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(w.calls.synth.length, 1, "the result reaches the chat");
    await w.engine.withRequestCheckout(job.id, () => {});
  };
  return { w, job: w.job(job.id), directory, repo, git, end, done: () => rm(repo, { recursive: true, force: true }) };
}

test("a tracked task whose evidence can't be recorded leaves no temporary checkout, and its result is still delivered", async () => {
  let existed = false;
  const t = await trackedInRealRepo(async (j) => {
    existed = existsSync(j.executionDirectory);
    throw new Error("snapshot failed");
  });
  try {
    await t.end();
    assert.equal(existed, true);
    assert.equal(existsSync(t.directory), false);
    assert.equal(t.git("worktree", "list").split("\n").length, 1);
  } finally {
    await t.done();
  }
});

test("a temporary checkout with uncommitted changes stays when the evidence can't be recorded", async () => {
  const t = await trackedInRealRepo(async (j) => {
    await writeFile(join(j.executionDirectory, "note.txt"), "not committed\n");
    throw new Error("snapshot failed");
  });
  try {
    await t.end();
    assert.equal(existsSync(join(t.directory, "note.txt")), true);
  } finally {
    await rm(t.directory, { recursive: true, force: true });
    await t.done();
  }
});

test("a round's end leaves the temporary checkout a later round of the task still uses", async () => {
  const t = await trackedInRealRepo(async () => {});
  try {
    t.w.jobs.push({ ...t.job, id: "job_later", rootJobId: t.job.id, childSessionID: "ses_later", status: "running" });
    await t.end();
    assert.equal(existsSync(t.directory), true);
  } finally {
    await rm(t.directory, { recursive: true, force: true });
    await t.done();
  }
});

test("a tracked task: a round's receipt starts where the last one ended, and a machine's own session id is remembered", async () => {
  const seen = [];
  const w = world();
  w.deps.requestDelivery = {
    afterJobEnded: async (j) => seen.push(["ended", j.executionDirectory, j.childSessionID]),
    reserveRound: () => ({ requestTracking: { operationId: "op2", request: {} }, inputHash: "h" }),
    jobPrepared: async (j) => seen.push(["prepared", j.executionDirectory, j.childSessionID]),
    releaseRound: () => {},
    queuedStarted: () => {},
  };
  w.engine = w.newEngine();
  const job = await start(w);
  const directory = statePath("request-checkouts", job.id);
  Object.assign(w.job(job.id), { requestTracking: { operationId: "op", request: {} }, executionDirectory: directory });
  await report(w, job);
  w.remote.session = "ses_on_the_machine";
  const res = await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(seen.at(-1), ["prepared", directory, job.childSessionID]);
  assert.ok(w.calls.git.includes(`-C ${REPO} worktree add -q --force --detach ${directory} ${HEAD}`));
  const round = w.job(res.job.id);
  assert.equal(round.childSessionID, "ses_on_the_machine");
  await report(w, round);
  assert.deepEqual(seen.at(-1), ["ended", directory, job.childSessionID], "recorded against the session the request reserved");
});

test("a tracked task whose machine can't be prepared gets its receipt again, on the worktree", async () => {
  const seen = [];
  const w = world();
  w.deps.requestDelivery = { jobPrepared: async (j) => seen.push(j.executionDirectory), afterJobEnded: async () => {} };
  w.engine = w.newEngine();
  const job = await start(w);
  Object.assign(w.job(job.id), { requestTracking: { operationId: "op" }, executionDirectory: statePath("request-checkouts", job.id) });
  await report(w, job, { outcome: "failed", endCode: "prepare-failed" });
  assert.deepEqual(seen, ["/wt/fix-the-bug"]);
});

test("a project whose notes can't be pinned is not sent to a machine", async () => {
  const w = world();
  w.deps.pinKnowledgeSession = async () => {
    throw new Error("no notes");
  };
  w.engine = w.newEngine();
  const res = await startJobEngine(input({ knowledgeProject: "proj" }), w.deps);
  assert.equal(res.ok, false);
  assert.match(res.error, /notes/);
  assert.equal(w.remote.named("launch").length, 0);
});

// ---- saved work over several rounds, on a real repository ----------------

/** A task whose project is a real repository: the box's folders, saves and clean-ups are real git, and so is what a machine sends. */
async function realSaved() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "saved-rounds-")));
  const repo = join(root, "repo");
  const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  const w = world();
  w.deps.resolveJobBase = async () => ({ ref: "origin/main", sha: base, source: "remote" });
  const job = await start(w, { parentDirectory: repo });
  w.deps.gitRun = (args, opts) => gitRun(args, opts); // (only now: the launch was on the fake /repo)
  w.deps.gitRemoveWorktree = (i) => gitRemoveWorktree(i, { git: gitRun });
  w.deps.pathExists = (p) => existsSync(p);
  w.deps.keptWork = createKeptWork({ git: gitRun });
  w.engine = w.newEngine();
  const branch = `fix-the-bug-${job.id}`;
  const ref = `refs/manta/kept/${job.id}`;
  /** The first round: on a machine that leaves what `mess` does, no commit delivered; its save is taken in by the box's own code. */
  async function machineRound(mess, over = () => ({})) {
    const machine = join(root, "machine");
    git(root, "clone", "-q", repo, machine);
    mess(machine);
    const { saveAnyway } = createSaveWork({ git: (args, opts) => gitRun(args, opts), addTimeoutMs: 60_000 });
    const state = await saveAnyway({ worktree: machine, taskId: job.id, savedAt: Date.now(), base, have: [base] });
    const bundle = join(root, "save.bundle");
    git(machine, "bundle", "create", "-q", bundle, ref, `^${base}`);
    const bundles = createBundles({ store: { tx: (fn) => fn(), getDelivered: () => null, putDelivered: () => {} }, repoDir: () => repo, tmpRoot: () => join(root, "tmp") });
    const { sha } = await bundles.keep(job.id, { key: `${job.id}:1`, params: { workdir: { localPath: repo, branch, baseSha: base } } }, createReadStream(bundle), state.sha, () => true);
    await report(w, job, { git: { branch, baseSha: base, headSha: base, delivered: true, commits: 0, uncommitted: { count: 1, paths: ["draft.txt"] }, kept: { sha }, ...over(machine) } });
    return sha;
  }
  return { w, job, repo, base, branch, ref, git, machineRound, done: () => rm(root, { recursive: true, force: true }) };
}

test("a box edit, and a deletion, stay the newest while an earlier machine's folder is held; after that a new machine is offered them", async (t) => {
  const s = await realSaved();
  t.after(s.done);
  const { w, git } = s;
  await s.machineRound((dir) => writeFileSync(join(dir, "draft.txt"), "v1\n"));
  w.remote.refuse = "no machine in time";
  const second = await follow(w, s.job.id);
  await settled();
  assert.equal(readFileSync(join(second.worktree, "draft.txt"), "utf8"), "v1\n");
  w.remote.refuse = null;
  w.remote.held = true; // the machine of round 1, with v1, is still there

  writeFileSync(join(second.worktree, "draft.txt"), "v2\n");
  await endOnTheBox(w, second);
  const asked = w.remote.named("nextRound").length;
  const third = await follow(w, second.id);
  await settled();
  assert.deepEqual([third.place, w.remote.named("nextRound").length], [undefined, asked]);
  assert.equal(readFileSync(join(third.worktree, "draft.txt"), "utf8"), "v2\n");

  rmSync(join(third.worktree, "draft.txt"));
  rmSync(join(third.worktree, "a.txt"));
  await endOnTheBox(w, third);
  const fourth = await follow(w, third.id);
  await settled();
  assert.deepEqual([fourth.place, existsSync(join(fourth.worktree, "a.txt"))], [undefined, false]);

  await endOnTheBox(w, fourth);
  w.remote.held = false;
  const fifth = await follow(w, fourth.id);
  assert.equal(fifth.place.on, "machine");
  assert.equal(fifth.place.offered, git(s.repo, "rev-parse", s.ref));
  assert.equal(git(s.repo, "ls-tree", "--name-only", fifth.place.offered), "", "the deletion is in what it is offered");
});

test("a workspace that can't be asked about keeps the round on the box", async () => {
  const { w, job } = await finishedOn("box");
  w.remote.holds = async () => {
    throw new Error("the coordinator is down");
  };
  const removed = w.calls.rmWorktree.length;
  const round = await follow(w, job.id);
  assert.deepEqual([round.place, w.remote.named("nextRound").length, w.calls.rmWorktree.length], [undefined, 0, removed]);
});

test("a save made on a side branch with nothing delivered: the task's branch starts at its own tip, and the save stays", async (t) => {
  const s = await realSaved();
  t.after(s.done);
  const { w, git } = s;
  let side;
  const sha = await s.machineRound((dir) => {
    git(dir, "checkout", "-q", "-b", "side");
    writeFileSync(join(dir, "side.txt"), "side\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "side");
    side = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "draft.txt"), "v1\n");
  });
  w.remote.refuse = "no machine in time";
  const round = await follow(w, s.job.id);
  await settled();
  assert.equal(git(s.repo, "rev-parse", s.branch), s.base);
  assert.equal(git(s.repo, "branch", "--contains", side), "", "the side commit is on no branch");
  assert.equal(git(s.repo, "rev-parse", s.ref), sha);
  assert.equal(existsSync(join(round.worktree, "draft.txt")), false);
  assert.ok(w.calls.send.at(-1).text.includes(`It is saved at ${s.ref}`));
});

test("a save at the task's own tip is restored on its branch, which did not exist on the box", async (t) => {
  const s = await realSaved();
  t.after(s.done);
  const { w, git } = s;
  await s.machineRound((dir) => writeFileSync(join(dir, "draft.txt"), "v1\n"));
  w.remote.refuse = "no machine in time";
  const round = await follow(w, s.job.id);
  await settled();
  assert.equal(git(round.worktree, "rev-parse", "--abbrev-ref", "HEAD"), s.branch);
  assert.equal(readFileSync(join(round.worktree, "draft.txt"), "utf8"), "v1\n");
});

// ---- a server killed at each moment ----------------------------------------

/** The server dies at the first write `when` matches: that write is lost, and so is every later one. */
function killAt(w, when) {
  const save = w.deps.save;
  let dead = false;
  w.deps.save = async (next) => {
    if (dead || when(next)) {
      dead = true;
      throw new Error("killed");
    }
    await save(next);
  };
  w.engine = w.newEngine(); // (an engine keeps the store it was built with)
  return () => {
    w.deps.save = save;
    w.engine = w.newEngine();
  };
}

test("killed after the record was written, or between the machine's answer and the write: one run", async () => {
  for (const answered of [false, true]) {
    const w = world();
    const launch = w.remote.launch;
    // (killed before the machine answered: the call never comes back to this process)
    if (!answered) w.remote.launch = async () => Promise.reject(new Error("killed"));
    const restart = killAt(w, (next) => next.some((j) => j.place));
    await assert.rejects(startJobEngine(input(), w.deps), /killed/);
    assert.equal(w.jobs[0].launchState, "placing");
    assert.equal(w.jobs[0].place, undefined);
    w.remote.launch = launch;
    restart();
    await w.engine.reconcileV2();
    await w.engine.reconcileV2();
    assert.equal(w.jobs[0].launchState, "running");
    assert.equal(w.jobs[0].place.on, "machine");
    assert.equal(w.remote.runs.size, 1, "the same key: one run");
    assert.equal(w.calls.addWorktree.length, 0);
  }
});

test("a result that beats the record's write is asked for again; the cancelled one of a refused ask is ignored", async () => {
  const w = world();
  const restart = killAt(w, (next) => next.some((j) => j.place));
  await assert.rejects(startJobEngine(input(), w.deps), /killed/);
  restart();
  const [job] = w.jobs;
  await assert.rejects(w.engine.remoteResult(job.id, 1, result()), /not recorded yet/);
  await w.engine.remoteResult(job.id, 1, result({ outcome: "stopped", endCode: "cancelled-before-start" }));
  assert.equal(w.jobs[0].status, "running");
});

test("killed while running, or after the result was stored but not handed on: nothing starts again, one result", async () => {
  const w = world();
  const job = await start(w);
  w.engine = w.newEngine();
  await w.engine.reconcileV2();
  assert.equal(w.remote.calls.length, 1);
  assert.equal(w.job(job.id).status, "running");

  const post = w.deps.postSynthetic;
  w.deps.postSynthetic = async () => {
    throw new Error("killed");
  };
  w.engine = w.newEngine();
  await report(w, job);
  assert.equal(w.job(job.id).completionDelivery, "pending");
  w.deps.postSynthetic = post;
  w.engine = w.newEngine();
  await w.engine.remoteResult(job.id, 1, result());
  await w.engine.reconcileV2();
  await w.engine.reconcileV2();
  assert.equal(texts(w).length, 1);
  assert.equal(w.remote.calls.length, 1);
});

test("killed before a round was sent: it is sent again under the same key", async () => {
  const w = world();
  const job = await start(w);
  await report(w, job);
  await killMidRound(w, job);
  await w.engine.reconcileV2();
  assert.equal(w.jobs[1].launchState, "running");
  assert.equal(w.remote.runs.size, 2, "one per attempt");
});

/** A task whose machine has been asked for and doesn't answer until `release()`; later asks are answered at once. */
async function askHeld(w) {
  const { launch } = w.remote;
  let release;
  w.remote.launch = async (...a) => {
    w.remote.launch = launch;
    await new Promise((r) => (release = r));
    return launch(...a);
  };
  const first = startJobEngine(input(), w.deps);
  await settled(() => release);
  return { first, release };
}

test("stopped while asking for a machine: whatever the ask made is stopped, also after a restart", async () => {
  const w = world();
  const { first, release } = await askHeld(w);
  await w.engine.stopJob(w.jobs[0].id);
  release();
  assert.equal((await first).ok, false);
  // given up, not only stopped: a stopped run keeps its machine
  assert.equal(w.remote.named("remove").length, 1);
  assert.equal(w.jobs[0].status, "stopped");
  assert.equal(w.calls.abort.length, 0);

  w.engine = w.newEngine();
  await w.engine.reconcileV2();
  assert.equal(w.jobs[0].launchState, "never_started");
});

test("a clean-up the coordinator never answers doesn't hold the settle pass: queued work starts, and it is tried again", async (t) => {
  const w = world();
  // stopped while the machine was asked, and giving its run up failed: left for the settle pass
  const launch = w.remote.launch;
  let release;
  w.remote.launch = async (...a) => {
    await new Promise((r) => (release = r));
    return launch(...a);
  };
  const remove = w.remote.remove;
  w.remote.remove = async () => {
    throw new Error("unreachable");
  };
  const first = startJobEngine(input(), w.deps);
  await settled(() => release);
  const { id } = w.jobs[0];
  await w.engine.stopJob(id);
  release();
  await first;
  assert.equal(w.job(id).launchState, "placing");

  let asked = 0;
  w.remote.remove = () => new Promise(() => asked++); // silent: no answer, ever
  // a task only the box can run, waiting while a slot is free
  w.jobs.push({ id: "waiting1", name: "waiting", prompt: "Look at it", status: "queued", queuedAt: T0, parentSessionID: PARENT, parentDirectory: REPO, childSessionID: "ses_waiting", completionMessageId: "msg_result", launch: { messageId: "msg_open" }, queued: { input: input({ isolation: "none", onBox: true }) } });
  const dir = await mkdtemp(join(tmpdir(), "delegate-remote-"));
  const storePath = join(dir, "jobs.json");
  await saveJobs(structuredClone(w.jobs), storePath);
  Object.assign(w.deps, { storePath, load: () => loadJobs(storePath), save: (jobs) => saveJobs(jobs, storePath) });
  const stored = async (jobId) => (await loadJobs(storePath)).find((j) => j.id === jobId);
  const until = async (check) => {
    for (const end = Date.now() + 3000; !(await check()); ) {
      assert.ok(Date.now() < end, "timed out");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const sweeper = startSweeper(w.deps, { intervalMs: 600_000, settleIntervalMs: 20 });
  t.after(async () => {
    sweeper.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  await until(async () => (await stored("waiting1")).launchState === "running");
  assert.ok(asked >= 1);
  assert.equal((await stored(id)).launchState, "placing");

  w.remote.remove = remove; // the coordinator answers again
  await until(async () => (await stored(id)).launchState === "never_started");
  assert.deepEqual(w.remote.named("remove"), [["remove", `${id}:1`]]);
});

test("a restart's repeated ask for a stopped task doesn't wait for the clean-up either", async () => {
  const w = world();
  const launch = w.remote.launch;
  w.remote.launch = async () => Promise.reject(new Error("killed"));
  const restart = killAt(w, (next) => next.some((j) => j.place));
  await assert.rejects(startJobEngine(input(), w.deps), /killed/);
  restart();
  let release;
  w.remote.launch = async (...a) => {
    await new Promise((r) => (release = r));
    return launch(...a);
  };
  w.remote.remove = () => new Promise(() => {});
  let done = false;
  void w.engine.reconcileV2().then(() => (done = true));
  await settled(() => release);
  await w.engine.stopJob(w.jobs[0].id);
  release();
  await settled(() => done);
  assert.equal(done, true);
});

test("workers turned off after a restart: a task that was still being placed goes on the box", async () => {
  const w = world();
  const restart = killAt(w, (next) => next.some((j) => j.place));
  await assert.rejects(startJobEngine(input(), w.deps), /killed/);
  w.deps.remote = undefined;
  restart();
  await w.engine.reconcileV2();
  assert.equal(w.jobs[0].launchState, "running");
  assert.equal(w.jobs[0].place, undefined);
  assert.equal(w.calls.send.length, 1);
});

test("a task that can't start on the box after all, with no call waiting, ends with its one result", async () => {
  for (const break_ of ["worktree", "session"]) {
    const w = world();
    const job = await start(w);
    const refuse = async () => {
      throw Object.assign(new Error(`${break_} refused`), { status: 400 });
    };
    if (break_ === "worktree") w.deps.gitAddWorktree = refuse;
    else w.deps.createChildSession = refuse;
    w.engine = w.newEngine();
    await report(w, job, { outcome: "failed", endCode: "prepare-failed" });
    assert.equal(w.job(job.id)?.status, "failed", break_);
    assert.match(w.job(job.id).error, new RegExp(`${break_} refused`));
    assert.equal(texts(w).length, 1);
  }
});

test("with workers off, a machine task's record can still be deleted", async () => {
  const w = world();
  const job = await start(w);
  await report(w, job);
  w.deps.remote = undefined;
  w.engine = w.newEngine();
  assert.equal((await w.engine.deleteJob(job.id)).ok, true);
  assert.equal(w.job(job.id), undefined);
});

test("publishing: a task on a machine names its own branch, while it is placed, after its result and in a follow-up", async () => {
  const w = world();
  const job = await start(w);
  const own = `fix-the-bug-${job.id}`; // the branch its machine was given (runs/remoteJobs.mjs)
  assert.equal(await w.engine.jobMachineBranch(job.childSessionID), own);
  // the machine already runs while the record still says it is being placed
  const { place, ...placing } = w.job(job.id);
  w.jobs[w.jobs.findIndex((j) => j.id === job.id)] = { ...placing, launchState: "placing" };
  assert.equal(await w.engine.jobMachineBranch(job.childSessionID), own);
  w.jobs[w.jobs.findIndex((j) => j.id === job.id)] = { ...placing, place, launchState: "running" };

  await report(w, job); // the branch its commits arrived on is now in the record
  assert.equal(await w.engine.jobMachineBranch(job.childSessionID), "job/fix-the-bug");
  const res = await w.engine.continueJob(job.id, { prompt: "One more fix", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(await w.engine.jobMachineBranch(job.childSessionID), "job/fix-the-bug");
});

test("publishing: a task on the box, or a session that is no task, names no branch", async () => {
  const w = world({ remote: undefined });
  w.deps.remote = undefined;
  const job = await start(w);
  assert.equal(await w.engine.jobMachineBranch(job.childSessionID), null);
  assert.equal(await w.engine.jobMachineBranch(PARENT), null);
});

// ---- machines add places: a box whose ten slots are taken still starts what a machine can take ----

/** `fakeRemote` with a limit of task machines and a say on which tasks they take. A run holds its place until `ended(key)`. */
function placedRemote({ max = 3, eligible = () => true } = {}) {
  const r = fakeRemote();
  const up = new Set();
  const launch = r.launch;
  r.ended = (key) => up.delete(key);
  r.up = up;
  r.free = async () => up.size < max;
  r.room = async (job) => (up.size >= max ? "full" : eligible(job) ? "yes" : "no");
  r.launch = async (job, opts) => {
    const answer = up.size >= max || !eligible(job) ? { accepted: false, why: "no" } : await launch(job, opts);
    if (answer.accepted) up.add(job.place.key);
    else r.calls.push(["refused", job.place.key]);
    return answer;
  };
  return r;
}
const boxTask = (i) => ({ id: `box${i}`, name: `box ${i}`, status: "running", origin: "delegate", launchState: "running", parentSessionID: "ses_other", childSessionID: `ses_box${i}`, completionOwner: "manta", engine: "v2" });
const fullBox = (remote) => world({ remote, jobs: Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => boxTask(i)) });
const ask = (w, over = {}) => startJobEngine(input({ queueIfFull: true, ...over }), w.deps);
const other = (n, over = {}) => ({ prompt: `Another piece of work, number ${n}`, name: `work ${n}`, ...over });
const onBox = (w) => w.jobs.filter(countsTowardCap).length;
const nothingOnTheBox = (w) => assert.equal(w.calls.create.length + w.calls.addWorktree.length + w.calls.send.length, 0, "no task started on the box");
const freeSlot = async (w) => {
  w.job("box0").status = "done";
  await w.engine.startQueued();
};

test("ten running on the box: a task a machine can take starts on a machine", async () => {
  const w = fullBox(placedRemote());
  const res = await ask(w);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.queued, undefined);
  const job = w.job(res.job.id);
  assert.equal(job.status, "running");
  assert.equal(job.launchState, "running");
  assert.equal(job.place.on, "machine");
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
  assert.equal(w.jobs.length, DEFAULT_MAX_RUNNING_JOBS + 1);
  nothingOnTheBox(w);
});

test("ten running on the box and no machine place: the task waits, as without machines", async () => {
  const w = fullBox(placedRemote({ max: 0 }));
  const res = await ask(w);
  assert.equal(res.queued, true);
  assert.equal(res.position, 1);
  assert.equal(w.job(res.job.id).status, "queued");
  assert.equal(w.remote.named("launch").length, 0);
  nothingOnTheBox(w);
});

test("a machine that refuses with the box full: back in the queue, one record, no error, not asked again at once", async () => {
  const remote = placedRemote();
  remote.refuse = "the machine could not be made";
  const w = fullBox(remote);
  const res = await ask(w);
  assert.deepEqual([res.ok, res.queued, res.position], [true, true, 1], JSON.stringify(res));
  const waiting = w.job(res.job.id);
  assert.deepEqual([waiting.status, waiting.noSlot], ["queued", undefined]);
  assert.equal(w.jobs.length, DEFAULT_MAX_RUNNING_JOBS + 1);
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
  await w.engine.startQueued();
  await settled();
  assert.equal(remote.named("launch").length, 1);
  assert.deepEqual(texts(w), []);
  nothingOnTheBox(w);

  remote.refuse = null;
  await freeSlot(w);
  const job = w.job(res.job.id);
  assert.equal(job.status, "running");
  assert.equal(job.childSessionID, waiting.childSessionID);
  assert.equal(job.completionMessageId, waiting.completionMessageId);
  // (the first key was given up: a second ask is a new run)
  assert.equal(job.place.key, `${job.id}:2`);
  assert.equal(w.jobs.length, DEFAULT_MAX_RUNNING_JOBS + 1);
});

test("a machine that can't be prepared with the box full: the task waits, never an eleventh on the box", async () => {
  const w = fullBox(placedRemote());
  const job = w.job((await ask(w)).job.id);
  await report(w, job, { outcome: "failed", endCode: "prepare-failed", endReason: "setup failed", git: undefined, resultText: "" });
  const waiting = w.job(job.id);
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.place, undefined);
  assert.equal(waiting.queuedAt, job.requeue.queuedAt);
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
  assert.deepEqual(w.remote.named("remove"), [["remove", `${job.id}:1`]]);
  assert.deepEqual(texts(w), []);
  nothingOnTheBox(w);

  w.remote.refuse = "still no machine";
  await freeSlot(w);
  assert.equal(w.job(job.id).status, "running");
  assert.equal(w.job(job.id).worktree, "/wt/fix-the-bug");
  assert.equal(w.calls.send.length, 1);
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
});

test("a queued task a machine can take passes older ones it can't, only onto a machine; a free slot goes to the oldest", async () => {
  const remote = placedRemote({ max: 0, eligible: (job) => !job.prompt.includes("number 1") });
  const w = fullBox(remote);
  const older = (await ask(w, other(1))).job.id;
  w.state.now += 1000;
  const younger = (await ask(w, other(2))).job.id;
  remote.room = async (job) => (job.prompt.includes("number 1") ? "no" : "yes");
  remote.launch = placedRemote({ eligible: (job) => !job.prompt.includes("number 1") }).launch;
  await w.engine.startQueued();
  assert.equal(w.job(younger).status, "running");
  assert.equal(w.job(younger).place.on, "machine");
  assert.equal(w.job(older).status, "queued");
  nothingOnTheBox(w);
  await freeSlot(w);
  assert.equal(w.job(older).status, "running");
  assert.equal(w.job(older).place, undefined);
});

test("a new task goes to a machine past queued ones only the box can run", async () => {
  const w = fullBox(placedRemote({ eligible: (job) => job.name !== "work-1" }));
  const older = await ask(w, other(1));
  assert.equal(older.queued, true);
  const younger = await ask(w, other(2));
  assert.equal(younger.queued, undefined);
  assert.equal(w.job(younger.job.id).place.on, "machine");
  assert.equal(w.job(older.job.id).status, "queued");
});

test("a freed machine place starts the next queued task", async () => {
  const remote = placedRemote({ max: 1 });
  const w = fullBox(remote);
  const first = w.job((await ask(w, other(1))).job.id);
  const second = await ask(w, other(2));
  assert.equal(second.queued, true);
  remote.ended(first.place.key);
  await report(w, first);
  await settled(() => w.job(second.job.id).status === "running");
  assert.equal(w.job(second.job.id).status, "running");
  assert.equal(w.job(second.job.id).place.on, "machine");
});

test("two launches at the same time don't pass the machine limit", async () => {
  const remote = placedRemote({ max: 1 });
  const w = fullBox(remote);
  const both = await Promise.all([ask(w, other(1)), ask(w, other(2))]);
  await settled();
  assert.equal(remote.up.size, 1);
  assert.deepEqual(both.map((r) => w.job(r.job.id).status).sort(), ["queued", "running"]);
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
  nothingOnTheBox(w);
});

test("workers off: a full box queues, and the record and the pass are as they were", async () => {
  const w = fullBox(undefined);
  delete w.deps.remote;
  const res = await ask(w);
  assert.equal(res.queued, true);
  for (const key of ["requeue", "noSlot", "placeAttempt", "place"]) assert.equal(key in w.job(res.job.id), false, key);
  assert.equal(await w.engine.startQueued(), 0);
  assert.deepEqual(w.calls.git, []);
  nothingOnTheBox(w);
});

// ---- a waiting task and the model it was asked with, through the real `room` of createRemoteJobs ----

const CLAUDE = "anthropic/claude-sonnet-4-6";
const MODELS = [{ providerID: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }, { providerID: "openai", id: "gpt-5", name: "GPT-5" }];

/** The real coordinator side over a fake link: the user's own server, and Freestyle when `freestyle`. `routes`: the server's release takes any provider's model. `machines.room`: the server's places. */
function realRemote({ freestyle = false, routes = false, limits = { machines: 0 } } = {}) {
  const machines = { room: 0, submits: [], answers: [], prepared: [] };
  const remote = createRemoteJobs({
    link: {
      prepare: async (p) => (machines.prepared.push(p.server?.id ?? "freestyle"), { ready: true }),
      capacity: async (_slug, server) => ({ ...(server?.route ? { routes } : {}), room: machines.room, machines: limits.machines, spentUsd: 0 }),
      submit: async (s) => (machines.submits.push(s), { ok: true, fresh: true }),
      holder: async () => null,
      remove: async () => ({ ok: true }),
    },
    engine: () => ({}),
    settings: () => (freestyle ? { enabled: true, projects: { p: { setup: "true" } }, agents: "all", maxMachines: 3, dailyUsd: 30 } : null),
    servers: async () => [{ id: "srv1", address: "https://box.example", addedAt: 1, state: "ready", readings: null }],
    home: "/home/me",
    projectOf: async () => "p",
    author: async () => ({ name: "n", email: "e@x" }),
    git: async () => `${BASE}\n`,
    loginFor: async () => ({ token: "box-login" }),
    packFor: async () => undefined,
    log: () => {},
    onLoginChange: () => {},
    liveRuns: async () => [],
    keyOfSession: async () => null,
  });
  const { room } = remote;
  remote.room = async (job) => {
    const answer = await room(job);
    machines.answers.push(answer);
    return answer;
  };
  return { remote, machines };
}
/** A full box; `boot` is the same box after a restart: the stored records, read back. */
function fullRealBox(over) {
  const { remote, machines } = realRemote(over);
  const withModels = (w) => ((w.deps.listModels = async () => MODELS), (w.engine = w.newEngine()), w);
  const boot = (w) => withModels(world({ remote, jobs: JSON.parse(JSON.stringify(w.jobs)) }));
  return { w: withModels(fullBox(remote)), machines, boot };
}

for (const restarted of [false, true]) {
  test(`box full: a waiting task that names a Claude model starts on the server, once, with its own ids and that model${restarted ? ", also after a restart" : ""}`, async () => {
    const box = fullRealBox();
    const { machines } = box;
    let { w } = box;
    const res = await ask(w, { model: CLAUDE });
    assert.equal(res.queued, true, JSON.stringify(res));
    await settled(); // (the pass the launch sets off has had its answer)
    const waited = { ...w.job(res.job.id) };
    assert.equal(machines.submits.length, 0, "the server has no place yet");
    if (restarted) w = box.boot(w);
    machines.room = 1;
    await w.engine.startQueued();
    await w.engine.startQueued();
    await settled();
    assert.equal(machines.submits.length, 1);
    const [{ jobId, server, params }] = machines.submits;
    assert.equal(server.id, "srv1");
    assert.deepEqual([jobId, params.session.id, params.session.prompt.messageId, params.session.model], [waited.id, waited.childSessionID, waited.launch.messageId, CLAUDE]);
    const job = w.job(waited.id);
    assert.deepEqual([job.status, job.place.on, job.childSessionID, job.completionMessageId], ["running", "machine", waited.childSessionID, waited.completionMessageId]);
    assert.equal(w.jobs.length, DEFAULT_MAX_RUNNING_JOBS + 1);
    nothingOnTheBox(w);
  });
}

test("box full: a waiting task that names another provider's model goes to the user's own server, or past one on an older release to Freestyle", async () => {
  for (const routes of [true, false]) {
    const { w, machines } = fullRealBox({ freestyle: true, routes });
    machines.room = 1;
    const res = await ask(w, { model: "openai/gpt-5", agent: "agent-dev" });
    await w.engine.startQueued();
    await settled();
    assert.equal(w.job(res.job.id).place?.on, "machine", JSON.stringify(res));
    assert.deepEqual(machines.submits.map((s) => [s.params.session.model, s.server?.id]), [["openai/gpt-5", routes ? "srv1" : undefined]]);
  }
});

test("box full: a tracker launch is answered as before", async () => {
  const { w, machines } = fullRealBox();
  machines.room = 1;
  for (const over of [{ model: "openai/gpt-5" }]) {
    assert.deepEqual(await startJobEngine(tracked(over), w.deps), { ok: false, error: CAP_ERROR, noMachine: true });
  }
  const res = await startJobEngine(tracked({ model: CLAUDE }), w.deps);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(machines.submits.map((s) => s.server.id), ["srv1"]);
});

/** A full box whose server dies while a machine is asked for one more task; `restart` brings it back. */
async function killedWhilePlacing(askFor) {
  const w = fullBox(placedRemote());
  w.deps.deferSettlement = (sid) => sid.startsWith("ses_box"); // (the box's ten are not this test's)
  const launch = w.remote.launch;
  w.remote.launch = async () => Promise.reject(new Error("killed"));
  const restart = killAt(w, (next) => next.some((j) => j.place));
  await assert.rejects(askFor(w), /killed/);
  w.remote.launch = launch;
  return { w, restart };
}

test("restart while a task is asked for with the box full: the same key is asked again, else it waits", async () => {
  for (const refuse of [null, "no machine"]) {
    const { w, restart } = await killedWhilePlacing(ask);
    const cut = w.jobs.at(-1);
    assert.equal(cut.launchState, "placing");
    w.remote.refuse = refuse;
    restart();
    await w.engine.reconcileV2();
    const job = w.job(cut.id);
    assert.deepEqual(w.remote.named("launch").map((c) => c[1]), [`${cut.id}:1`]);
    assert.equal(job.status, refuse ? "queued" : "running");
    assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
    assert.equal(w.jobs.length, DEFAULT_MAX_RUNNING_JOBS + 1);
    nothingOnTheBox(w);
  }
});

test("a queued task being asked for can't be paused, and one sent back to the queue can be stopped", async () => {
  const remote = placedRemote();
  const w = fullBox(remote);
  let answer;
  remote.launch = () => new Promise((resolve) => (answer = resolve));
  const pending = ask(w);
  await settled(() => answer);
  const id = w.jobs.at(-1).id;
  const paused = await w.engine.pauseJob(id);
  assert.equal(paused.ok, false);
  assert.equal(paused.error, "pause isn't available for this job");
  answer({ accepted: false, why: "no" });
  assert.equal((await pending).queued, true);
  assert.equal((await w.engine.stopJob(id)).ok, true);
  assert.equal(w.job(id), undefined);
  assert.deepEqual(texts(w), []);
});

test("a queued task with no base commit for a machine stays queued, and isn't worked out again at once", async () => {
  const w = fullBox(placedRemote());
  let asked = 0;
  w.deps.resolveJobBase = async () => {
    asked++;
    throw new Error("no default branch");
  };
  const res = await ask(w);
  assert.equal(res.queued, true);
  await settled();
  const before = asked;
  await w.engine.startQueued();
  await w.engine.startQueued();
  assert.equal(asked, before);
  assert.equal(w.job(res.job.id).status, "queued");
  nothingOnTheBox(w);
});

test("a task launched on a free slot that goes back to the queue is still the same task", async () => {
  const w = world({ remote: placedRemote() });
  const job = w.job((await ask(w)).job.id);
  w.jobs.push(...Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => boxTask(i)));
  await report(w, job, { outcome: "failed", endCode: "prepare-failed", git: undefined });
  const [waiting] = w.jobs.filter((j) => j.status === "queued");
  const ids = (j) => [j.id, j.rootJobId, j.childSessionID, j.completionMessageId, j.launch.messageId];
  assert.deepEqual(ids(waiting), ids(job));
  assert.equal(w.jobs.length, DEFAULT_MAX_RUNNING_JOBS + 1);
});

test("a queued task pinned to a code version keeps the pin when its machine refuses and the box starts it", async () => {
  const PIN = "c".repeat(40);
  const queued = {
    id: "pinned01", name: "pinned", prompt: "Review it", status: "queued", queuedAt: T0, launchState: "request-reserved", agent: "agent-dev",
    parentSessionID: PARENT, parentDirectory: REPO, childSessionID: "ses_pinned", completionMessageId: "msg_result", launch: { messageId: "msg_open" },
    requestTracking: { operationId: "op", attemptId: "att" }, requestCheckout: { commitSha: PIN },
    queued: { input: { parentSessionID: PARENT, parentDirectory: REPO, isolation: "worktree", name: "pinned", model: "anthropic/claude-sonnet-4-6" } },
  };
  const remote = placedRemote();
  remote.refuse = "no machine";
  const w = world({ remote, jobs: [queued] });
  const bases = [];
  const add = w.deps.gitAddWorktree;
  w.deps.gitAddWorktree = async (i) => (bases.push(i.base), add(i));
  w.deps.requestDelivery = { jobPrepared: async () => {}, queuedStarted: () => {} };
  w.engine = w.newEngine();
  await w.engine.startQueued();
  assert.equal(w.job("pinned01").status, "running");
  assert.deepEqual(bases, [PIN]);
});

const files = ["/home/me/.manta-uploads/p/kept/1/my clip.mp4"];

test("a task's attached files stay named on its record, at launch, from the queue and in its follow-up", async () => {
  assert.deepEqual((await start(world(), { attachedFiles: files })).attachedFiles, files);

  const remote = placedRemote({ max: 0 });
  const asked = [];
  remote.room = async (j) => (asked.push(j.attachedFiles), "no");
  const queuedIn = fullBox(remote);
  const queued = (await ask(queuedIn, { attachedFiles: files })).job;
  assert.deepEqual(queuedIn.job(queued.id).attachedFiles, files);
  await queuedIn.engine.startQueued();
  assert.ok(asked.length > 0);
  for (const seen of asked) assert.deepEqual(seen, files);

  const w = world();
  const job = await start(w, { attachedFiles: files });
  await report(w, job);
  const res = await w.engine.continueJob(job.id, { prompt: "again", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(w.job(res.job.id).attachedFiles, files);
});

// The `Result:` line (spec 2026-12-23-iphone-app.md C1) is taken at run end, redacted, and handed to the run table with the record.
async function endedRecord(w, run) {
  const ends = [];
  w.deps.afterJobEnded = async (job) => void ends.push(job);
  w.engine = w.newEngine();
  await run();
  await settled(() => ends.length > 0);
  return ends[0];
}

test("Result line: a task on a machine stores the last one, redacted before it is cut", async () => {
  const w = world();
  w.deps.redactText = async (text) => text.replaceAll("hunter2-hunter2", "[REDACTED]");
  const job = await endedRecord(w, async () => {
    const started = await start(w);
    await report(w, started, { resultText: `Result: old\nResult: hunter2-hunter2 ${"y".repeat(400)}\nBye.` });
  });
  assert.equal(job.resultLine, `[REDACTED] ${"y".repeat(400)}`.slice(0, 300));
});

test("Result line: none written, or no secret scanner to run it through, stores none", async () => {
  for (const [redactText, resultText] of [[async (t) => t, "I fixed it."], [async () => null, "Result: visible"], [undefined, "Result: visible"]]) {
    const w = world();
    w.deps.redactText = redactText;
    const job = await endedRecord(w, async () => report(w, await start(w), { resultText }));
    assert.equal(job.status, "done");
    assert.equal(job.resultLine, undefined);
  }
});

test("Result line: a secret scan that never answers leaves the line out and the task still ends", async () => {
  const w = world();
  w.deps.readLimitMs = 50;
  w.deps.redactText = () => new Promise(() => {});
  const job = await endedRecord(w, async () => report(w, await start(w), { resultText: "Result: visible" }));
  assert.equal(job.status, "done");
  assert.equal(job.resultLine, undefined);
});

test("Result line: a task on the box stores its own final message's", async () => {
  const w = world({ remote: undefined });
  w.deps.remote = undefined;
  w.deps.redactText = async (text) => text;
  const job = await endedRecord(w, async () => {
    const started = await start(w);
    w.timelines.set(started.childSessionID, [{ type: "user", id: "msg_1" }]); // (its opening prompt arrived)
    w.say(started.childSessionID, "Done.\nResult: You can now export a report.");
    w.finish(started.childSessionID, "succeeded");
    await settleV2Job(started, w.deps);
  });
  assert.equal(job.resultLine, "You can now export a report.");
});

test("a task's prompt asks for the Result line; a read-only one is not asked", () => {
  const ask = /a line of its own starting `Result: `/;
  assert.match(buildJobPrompt({ prompt: "p", worktree: "/wt/x", branch: "b" }), ask);
  assert.match(buildJobPrompt({ prompt: "p", worktree: null, branch: null, machine: true }), ask);
  assert.match(buildJobPrompt({ prompt: "p", worktree: null, branch: null }), ask);
  assert.doesNotMatch(buildJobPrompt({ prompt: "p", worktree: null, branch: null, readOnly: true }), ask);
  // the words the user can't use are named; a task with no repository hears nothing about git
  assert.match(buildJobPrompt({ prompt: "p", worktree: "/wt/x", branch: "b" }), /no branches, commits, file or test names/);
  assert.match(buildJobPrompt({ prompt: "p", worktree: null, branch: null }), /no file or test names/);
});

// ---- a tracker task takes a machine when the box has no slot ----

const tracked = (over = {}) => input({
  prompt: "Review the parser item",
  name: "review",
  parentSessionID: "ses_tracker",
  tracker: { itemId: "itm_1", labelId: "lbl_1", label: "needs review", round: 1, dispatchId: "dsp_1", project: "p", tries: 1 },
  premint: { jobId: "job_aaaaaaaa-0000-4000-8000-000000000001", childSessionId: `ses_${"a".repeat(32)}`, launchMessageId: `msg_${"a".repeat(32)}`, completionMessageId: `msg_${"b".repeat(32)}` },
  ...over,
});
const askTracker = (w, over) => startJobEngine(tracked(over), w.deps);
const leftNothing = (w, records = DEFAULT_MAX_RUNNING_JOBS) => {
  assert.equal(w.jobs.length, records);
  nothingOnTheBox(w);
  assert.equal(w.calls.window.length, 0);
};

test("tracker: with the box full a machine takes the task, and it uses no slot", async () => {
  const w = fullBox(placedRemote());
  const res = await askTracker(w);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.queued, undefined);
  const job = w.job(res.job.id);
  assert.deepEqual([job.status, job.launchState, job.place.on], ["running", "running", "machine"]);
  assert.equal(countsTowardCap(job), false);
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
  nothingOnTheBox(w);
});

test("tracker: with the box full and no machine place, it is refused for the cap and nothing is left", async () => {
  const w = fullBox(placedRemote({ max: 0 }));
  assert.deepEqual(await askTracker(w), { ok: false, error: CAP_ERROR });
  assert.equal(w.remote.named("launch").length, 0);
  leftNothing(w);
});

test("tracker: a machine that turns it down with the box full: refused for the cap, nothing left, and the next try is a new ask", async () => {
  const w = fullBox(placedRemote());
  w.remote.refuse = "the machine could not be made";
  const res = await askTracker(w);
  assert.deepEqual([res.ok, res.error], [false, CAP_ERROR], JSON.stringify(res));
  leftNothing(w);
  await askTracker(w, { tracker: { ...tracked().tracker, tries: 2 } });
  const keys = w.remote.named("launch").map((c) => c[1]);
  assert.equal(new Set(keys).size, 2, "a key is used once: " + keys.join(" "));
  leftNothing(w);
});

test("tracker: a queued chat task a machine could run goes first; one only the box can run does not", async () => {
  const remote = placedRemote({ max: 0 });
  const w = fullBox(remote);
  const chat = (await ask(w, other(1))).job.id;
  remote.room = async () => "yes";
  assert.deepEqual(await askTracker(w), { ok: false, error: CAP_ERROR });
  assert.deepEqual(remote.calls, [], "no machine was asked for the tracker's task");
  assert.equal(w.job(chat).status, "queued");

  remote.room = async (j) => (j.prompt.includes("number 1") ? "no" : "yes");
  remote.launch = placedRemote().launch.bind(null);
  const res = await askTracker(w);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.job(res.job.id).place.on, "machine");
});

test("tracker: its share of the box is full but a slot is free: a machine that turns it down does not give it that slot", async () => {
  const jobs = Array.from({ length: TRACKER_SHARE }, (_, i) => ({ ...boxTask(i), tracker: { itemId: "itm_9" } }));
  const w = world({ remote: placedRemote(), jobs });
  w.remote.refuse = "no";
  const res = await askTracker(w);
  assert.deepEqual([res.ok, res.error], [false, CAP_ERROR], JSON.stringify(res));
  leftNothing(w, TRACKER_SHARE);
});

test("tracker: a restart while its machine was asked, with the box full and the machine refusing, leaves nothing", async () => {
  const { w, restart } = await killedWhilePlacing(askTracker);
  w.remote.refuse = "no machine";
  restart();
  await w.engine.reconcileV2();
  leftNothing(w);
  assert.deepEqual(texts(w), []);
});

test("tracker: with machines on a full box does not hold its waiting launches back", async () => {
  const w = fullBox(placedRemote());
  assert.equal(await w.engine.trackerSlotFree(), "machine");
});

test("tracker: with no room anywhere the user is not asked to approve the task", async () => {
  const w = fullBox(placedRemote({ max: 0 }));
  const asked = [];
  // (a card that is shown is declined at once, so a wrong one fails the test instead of hanging it)
  w.deps.publish = (e) => {
    if (e.kind !== "delegate.approval.requested") return;
    asked.push(e);
    queueMicrotask(() => w.engine.decline(e.payload.id));
  };
  w.engine = w.newEngine();
  assert.deepEqual(await w.engine.startJobWithApproval({ ...tracked(), tools: [{ tool: "bash" }], trustMode: false }), { ok: false, error: CAP_ERROR });
  assert.equal(asked.length, 0);
  leftNothing(w);
});

test("tracker: an agent on a model no machine takes is refused before the user is asked to approve", async () => {
  const w = fullBox(placedRemote());
  // as the coordinator answers: machines run Claude models only (an unsaid one is taken for the box's)
  w.remote.room = async (job) => ((job.launch?.model?.providerID ?? "anthropic") === "anthropic" ? "yes" : "no");
  const asked = [];
  w.deps.publish = (e) => {
    if (e.kind !== "delegate.approval.requested") return;
    asked.push(e);
    queueMicrotask(() => w.engine.decline(e.payload.id));
  };
  w.engine = w.newEngine();
  const res = await w.engine.startJobWithApproval({ ...tracked({ model: "openai/gpt-5" }), tools: [{ tool: "bash" }], trustMode: false });
  assert.deepEqual(res, { ok: false, error: CAP_ERROR, noMachine: true });
  assert.equal(asked.length, 0);
});

/** A tracker engine over a real request store, launching into `w`'s job engine as the agents engine does, with an open step on each item. */
async function trackerOver(t, w, titles = ["Parser"]) {
  const launches = [];
  const dir = await mkdtemp(join(tmpdir(), "delegate-tracker-"));
  const path = join(dir, "state.sqlite");
  const setup = parseSetup(JSON.stringify({ labels: [{ name: "L1", handlers: ["h1"], next: [] }], rules: [] }));
  const make = () => {
    const store = createRequestStore({ path, now: () => w.state.now });
    const engine = createTrackerEngine({
      requestStore: store, setup: async () => setup, capabilities: async () => [{ slug: "h1", duties: ["handle L1"] }], now: () => w.state.now,
      autoKick: false, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn: () => {} },
      ensureTrackerSession: async () => "ses_tracker",
      ask: async () => ({ ok: false, code: "budget" }),
      jobById: async (id) => w.job(id) ?? null,
      slotFree: () => w.engine.trackerSlotFree(),
      launch: async (spec) => {
        launches.push(spec.itemId);
        const res = await startJobEngine(input({ prompt: spec.prompt, name: "tracked", parentSessionID: spec.trackerSessionId, premint: spec.ids, tracker: spec.tracker }), w.deps);
        return res.ok ? { ok: true, jobId: res.job.id } : { ok: false, code: "CAPACITY", noMachine: res.noMachine, error: res.error };
      },
    });
    return { store, engine };
  };
  let now = make();
  t.after(async () => {
    now.engine.stop();
    now.store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const you = { kind: "you", id: "user", project: "p" };
  const items = [];
  for (const title of titles) {
    const id = (await now.engine.file(you, { title, why: "broken" })).item.id;
    await now.engine.label(you, { item: id, add: ["L1"], note: "n" });
    items.push(id);
    w.state.now += 1;
  }
  const [item] = items;
  /** Dispatcher passes (each takes a few rows) until one launches nothing more. */
  const drain = async () => {
    let before;
    do {
      before = launches.length;
      await now.engine.dispatchDue();
    } while (launches.length > before);
  };
  return {
    items,
    launches,
    drain,
    /** The passes of a minute later, after `ended` other tasks' ends. */
    async minute(ended = 0) {
      w.state.now += 60_000;
      for (let i = 0; i < ended; i++) await now.engine.jobEnded({ id: "job_of_a_chat", status: "done" });
      await drain();
    },
    get engine() {
      return now.engine;
    },
    row: () => now.engine.dispatchRows(item)[0],
    item: () => now.engine.item(item),
    restart() {
      now.engine.stop();
      now.store.close();
      now = make();
    },
  };
}

const waiting = Array.from({ length: 200 }, (_, i) => `Waiting ${i}`);

for (const [limit, capacity] of [["machine", { machines: 3, spentUsd: 0 }], ["daily", { machines: 0, spentUsd: 30 }]]) {
  test(`tracker: box full and the machines at the ${limit} limit: 200 waiting rows cause no launch in an hour`, async (t) => {
    const remote = placedRemote({ max: 0 });
    const settings = () => ({ maxMachines: 3, dailyUsd: 30 });
    remote.free = createRemoteJobs({ link: { capacity: async () => capacity }, settings, onLoginChange: () => {} }).free;
    const tracker = await trackerOver(t, fullBox(remote), waiting);
    await tracker.drain();
    assert.equal(tracker.launches.length, 200, "each hears why once");
    for (let m = 1; m <= 60; m++) await tracker.minute(m % 10 === 0 ? 1 : 0);
    assert.equal(tracker.launches.length, 200);
  });
}

test("tracker: a machine is free and no machine may take 200 rows: each is tried once per 5 minutes, and the row behind them starts", async (t) => {
  const remote = placedRemote({ max: 100, eligible: (job) => job.prompt.includes("Eligible") });
  let full = true;
  const { room } = remote;
  remote.room = async (job) => (full ? "full" : room(job));
  remote.free = async () => !full;
  const tracker = await trackerOver(t, fullBox(remote), [...waiting, "Eligible"]);
  await tracker.drain();
  full = false;
  tracker.launches.length = 0;
  await tracker.minute();
  assert.equal(tracker.launches.length, 201);
  assert.equal(tracker.engine.dispatchRows(tracker.items.at(-1))[0].state, "launched");
  for (let m = 0; m < 4; m++) await tracker.minute(1);
  assert.equal(tracker.launches.length, 201);
  await tracker.minute(1);
  assert.equal(tracker.launches.length, 401);
});

for (const answer of ["refuses", "accepts"]) {
  test(`tracker: a restart while a machine is being found, which then ${answer}: the task is not lost and no retry is spent`, async (t) => {
    const w = fullBox(placedRemote());
    w.deps.deferSettlement = (sid) => sid.startsWith("ses_box");
    const tracker = await trackerOver(t, w);
    const launch = w.remote.launch;
    w.remote.launch = async () => Promise.reject(new Error("killed"));
    const revive = killAt(w, (next) => next.some((j) => j.place));
    await tracker.engine.dispatchDue();
    assert.equal(w.jobs.at(-1).launchState, "placing");
    assert.equal(tracker.row().state, "claimed");
    w.remote.launch = launch;
    w.remote.refuse = answer === "refuses" ? "no machine" : null;
    revive();
    tracker.restart();
    // the tracker looks first, while the record still says it is being placed
    await tracker.engine.recover();
    await w.engine.reconcileV2();
    await tracker.engine.recover();
    if (answer === "refuses") {
      assert.equal(w.jobs.length, DEFAULT_MAX_RUNNING_JOBS);
      assert.equal(tracker.row().state, "waiting");
      w.remote.refuse = null;
      await tracker.engine.dispatchDue();
    }
    assert.equal(tracker.row().state, "launched");
    assert.equal(tracker.row().relaunched, 0);
    assert.equal(tracker.item().held, null);
    assert.equal(w.jobs.length, DEFAULT_MAX_RUNNING_JOBS + 1);
    assert.equal(w.jobs.at(-1).place.on, "machine");
    assert.equal(w.jobs.at(-1).status, "running");
  });
}

/** The settle pass reads its list, then is held up on other tasks; `meanwhile` happens before it reaches the rest of the list. */
async function heldSettlePass(w, meanwhile) {
  let go;
  const held = new Promise((r) => (go = r));
  let reads = 0;
  w.deps.readSession = async () => (reads++, await held, { state: "unknown" });
  w.engine = w.newEngine(); // (an engine keeps the readers it was made with)
  const slow = [1, 2, 3, 4].map((i) => ({ id: `slow${i}`, name: `slow ${i}`, status: "running", origin: "delegate", launchState: "creating", submittedAt: null, parentSessionID: "ses_other", childSessionID: `ses_slow${i}`, completionOwner: "manta", engine: "v2" }));
  w.jobs.unshift(...slow);
  const pass = w.engine.reconcileV2();
  await settled(() => reads === slow.length);
  assert.equal(reads, slow.length);
  await meanwhile();
  go();
  await pass;
  await settled();
}

test("a settle pass whose list is older than the machine's answer leaves the placed task alone", async () => {
  const w = world();
  const { first, release } = await askHeld(w);
  const { id } = w.jobs[0];
  await heldSettlePass(w, async () => {
    release();
    assert.equal((await first).ok, true);
  });
  assert.equal(w.job(id).launchState, "running");
  assert.equal(w.remote.named("launch").length, 1);
  assert.equal(w.remote.named("remove").length, 0);
  await report(w, w.job(id));
  assert.equal(w.job(id).status, "done");
});

test("a settle pass whose list is older than a round's start does not send the round again", async () => {
  const w = world();
  const job = await start(w);
  await report(w, job);
  const { nextRound } = w.remote;
  let release;
  w.remote.nextRound = async (...a) => {
    await new Promise((r) => (release = r));
    return nextRound(...a);
  };
  const round = w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT });
  await settled(() => release);
  await heldSettlePass(w, async () => {
    w.remote.nextRound = nextRound;
    release();
    assert.equal((await round).ok, true);
    w.remote.refuse = "no machine in time";
  });
  assert.equal(w.jobs.find((j) => j.attempt === 2).status, "running");
  assert.equal(w.remote.named("nextRound").length, 1);
});

/** A record left running after its machine run was given up: no result will come. */
async function givenUp(over = {}) {
  const w = world();
  const job = await start(w);
  Object.assign(w.job(job.id), { launchState: "never_started", ...over });
  return { w, id: job.id };
}
const endedOnce = async (w, id, status) => {
  await w.engine.reconcileV2();
  await settled();
  assert.equal(w.job(id).status, status);
  assert.ok(w.job(id).finishedAt);
  assert.equal(texts(w).length, 1, "one result");
  assert.equal(w.remote.named("launch").length, 1);
  assert.equal(w.remote.named("nextRound").length + w.calls.create.length + w.calls.send.length, 0, "nothing runs again");
};

test("stop ends a task whose machine run was given up", async () => {
  const { w, id } = await givenUp();
  assert.equal((await w.engine.stopJob(id)).ok, true);
  assert.equal(w.job(id).status, "stopped");
  await endedOnce(w, id, "stopped");
});

test("a restart ends a task whose machine run was given up; one already asked to stop ends as stopped", async () => {
  for (const [over, status] of [[{}, "failed"], [{ stopRequested: true }, "stopped"]]) {
    const { w, id } = await givenUp(over);
    w.engine = w.newEngine();
    await w.engine.reconcileV2();
    await endedOnce(w, id, status);
  }
});

// ---- a task goes on: a lost machine, a follow-up days later, and between the box and a machine -------------------------------------

const follow = async (w, id, prompt = "also the lexer") => {
  const res = await w.engine.continueJob(id, { prompt, sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  return w.job(res.job.id);
};
/** The box's own Resume, as the server wires it, for a world whose machine sessions read as the coordinator answers them. */
function resumesThroughTheBox(w) {
  const handed = createHandedActions({
    jobOf: async (id) => w.job(id) ?? null,
    readSession: async () => ({ state: "found", directory: REPO }),
    pathExists: () => false,
    samePath: (a, b) => a === b,
    branchOf: async () => null,
    continueJob: (id, input) => w.engine.continueJob(id, input),
  });
  w.deps.autoResume = (job, { cut, sent }) => handed.resumeAfterRestart(job.id, cut, sent);
  w.engine = w.newEngine();
}
const cutStep = { type: "assistant", time: { created: T0 }, content: [{ type: "tool", id: "call_1", name: "shell", time: { ran: T0 }, state: { status: "running", input: { command: "npm run migrate" } } }] };

test("a machine lost mid-task: resumed once with the same task, branch and session; a second loss fails and tells the lead", async () => {
  const w = world();
  w.deps.redactText = async (text) => text;
  resumesThroughTheBox(w);
  const job = await start(w);
  // (a tracked task's record names a checkout of its own as its folder, never the machine session's)
  w.job(job.id).executionDirectory = "/state/request-checkouts/x";
  w.timelines.set(job.childSessionID, [cutStep]);
  w.remote.fresh = true;
  await report(w, job, { outcome: "failed", endCode: "machine-lost", resultText: "", git: null });
  await settled(() => w.jobs.length === 2 && w.jobs[1].launchState === "running");
  const round = w.jobs[1];
  assert.deepEqual([round.rootJobId, round.childSessionID, round.name, round.place.key], [job.id, job.childSessionID, job.name, `${job.id}:2`]);
  const [[, , { text }]] = w.remote.named("nextRound");
  assert.match(text, /npm run migrate/);
  assert.match(text, /Before running a command again/);
  assert.match(text, /machine/);
  assert.doesNotMatch(text, /OpenCode restarted/);
  assert.equal(texts(w).length, 0);
  await report(w, round, { outcome: "failed", endCode: "machine-lost", resultText: "", git: null });
  await settled(() => texts(w).length > 0);
  assert.equal(w.jobs.length, 2);
  assert.equal(w.job(round.id).status, "failed");
  assert.equal(texts(w).length, 1);
});

test("a lost task that resumes by itself carries the \"may still run there\" warning: in its instructions, and once in the chat", async () => {
  const warning = "The task may still run there until the server hears from this box.";
  const w = world();
  w.deps.redactText = async (text) => text;
  resumesThroughTheBox(w);
  const job = await start(w);
  w.remote.fresh = true;
  await report(w, job, { outcome: "failed", endCode: "machine-lost", resultText: "", git: null, note: warning });
  await settled(() => w.jobs.length === 2 && w.jobs[1].launchState === "running");
  const [[, , { text }]] = w.remote.named("nextRound");
  assert.ok(text.includes(warning), text);
  assert.equal(texts(w).length, 0);
  await report(w, w.jobs[1]);
  await settled(() => texts(w).length > 0);
  assert.equal(texts(w).length, 1);
  assert.equal(texts(w)[0].split(warning).length - 1, 1, texts(w)[0]);
  // a later round someone asks for is not warned again
  const later = await follow(w, w.jobs[1].id);
  await report(w, later);
  await settled(() => texts(w).length > 1);
  assert.ok(!texts(w)[1].includes(warning), texts(w)[1]);
});

test("a task the user stopped is never resumed, also when its machine is lost", async () => {
  const w = world();
  resumesThroughTheBox(w);
  const job = await start(w);
  await w.engine.stopJob(job.id);
  await report(w, job, { outcome: "failed", endCode: "machine-lost", resultText: "", git: null });
  assert.equal(w.job(job.id).status, "stopped");
  assert.equal(w.jobs.length, 1);
  assert.equal(w.remote.named("nextRound").length, 0);
});

test("a follow-up days later, on a new machine, is given the earlier conversation", async () => {
  const w = world();
  w.deps.listMessages = async () => [
    { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "Fix the bug in the parser" }] },
    { info: { id: "m2", role: "assistant" }, parts: [{ type: "text", text: "Rewrote the tokenizer." }] },
  ];
  w.engine = w.newEngine();
  const job = await start(w);
  await report(w, job);
  w.state.now += 3 * 86_400_000;
  w.remote.fresh = true;
  const round = await follow(w, job.id);
  assert.equal(round.childSessionID, job.childSessionID);
  const [{ text }] = w.calls.send;
  assert.match(text, /earlier conversation isn't loaded/);
  assert.match(text, /Fix the bug in the parser/);
  assert.match(text, /Rewrote the tokenizer/);
});

test("a summary that can't be read is said, not left out silently", async () => {
  const w = world();
  w.deps.listMessages = async () => {
    throw new Error("store down");
  };
  w.engine = w.newEngine();
  const job = await start(w);
  await report(w, job);
  w.remote.fresh = true;
  await follow(w, job.id);
  assert.match(w.calls.send[0].text, /No summary of it could be read/);
});

/** A task whose first round ran on the box (no machine took it) and has ended. */
async function ranOnTheBox(w) {
  w.remote.refuse = "the machine limit";
  w.deps.listModels = async () => [{ providerID: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }];
  // (only a task on a named Claude model ever goes to a machine)
  const job = await start(w, { model: "anthropic/claude-sonnet-4-6" });
  w.remote.refuse = null;
  await endOnTheBox(w, job);
  assert.equal(w.job(job.id).status, "done");
  return w.job(job.id);
}
/** A clean worktree on the task's branch, still on disk. */
function cleanWorktree(w, job, { status = "" } = {}) {
  const git = w.deps.gitRun;
  w.deps.pathExists = (p) => p === job.worktree || p === REPO;
  w.deps.gitRun = async (args) => {
    if (args.includes("status")) return { stdout: status };
    if (args.includes("symbolic-ref")) return { stdout: `refs/heads/${job.branch}\n` };
    return git(args);
  };
  w.engine = w.newEngine();
}

test("box round, then a machine round: the rules about the session's own files follow it to the new session", async () => {
  const w = world();
  const job = await ranOnTheBox(w);
  const rule = (session) => ({ permission: "external_directory", pattern: `/home/u/handed/sessions/${session}/*`, action: "allow" });
  w.job(job.id).permission = [...w.job(job.id).permission, rule(job.childSessionID)];
  cleanWorktree(w, job);
  const round = await follow(w, job.id);
  assert.notEqual(round.childSessionID, job.childSessionID);
  assert.deepEqual(round.permission.at(-1), rule(round.childSessionID));
});

test("box round, then a machine round: from the committed branch, on a new session that knows what was done", async () => {
  const w = world();
  const job = await ranOnTheBox(w);
  cleanWorktree(w, job);
  w.remote.fresh = true;
  const round = await follow(w, job.id);
  assert.equal(round.place.on, "machine");
  assert.equal(round.place.key, `${job.id}:2`);
  assert.notEqual(round.childSessionID, job.childSessionID);
  assert.equal(round.worktree, null);
  assert.equal(round.branch, job.branch);
  assert.deepEqual([w.calls.rmWorktree.at(-1).path, w.calls.rmWorktree.at(-1).force], [job.worktree, false]);
  const [[, , { text }]] = w.remote.named("nextRound");
  assert.match(text, /^also the lexer/);
  assert.match(text, /separate machine/);
  assert.match(text, /Rewrote the tokenizer/);
  assert.equal(w.calls.send.length, 1, "only the first round's own prompt; no second note");
  await report(w, round);
  const stale = await w.engine.continueJob(job.id, { prompt: "once more", sessionID: PARENT });
  assert.equal(stale.error, `that job has a newer run — use ${round.id}`);
});

const SAVED = "d".repeat(40);
/** The saved state of `job`'s task on the box, as `keptWork` answers it; `over`: what differs (`machine`: saved on one). */
function savedState(w, job, over = {}) {
  const s = { state: { ref: `refs/manta/kept/${job.rootJobId}`, sha: SAVED, head: BASE, branch: job.branch, ...over }, applied: [], retired: [], dropped: [] };
  w.deps.keptWork = {
    find: async (dir, taskId) => (taskId === job.rootJobId ? s.state : null),
    apply: async (worktree) => void s.applied.push(worktree),
    drop: async () => void (s.dropped.push(s.state.sha), (s.state = null)),
    retire: async () => void (s.retired.push(s.state.sha), (s.state = null)),
    remove: async () => {},
    blocker: async () => null,
    save: async () => null,
    removePackages: async () => false,
  };
  w.engine = w.newEngine();
  return s;
}
const added = (w) => w.calls.git.findLast((c) => c.includes("worktree add"));

test("work saved on the box goes with the follow-up to a machine", async () => {
  const { w, job } = await finishedOn("box");
  const saved = savedState(w, job);
  const round = await follow(w, job.id);
  assert.deepEqual([round.place?.on, round.place?.offered], ["machine", SAVED]);
  assert.equal(w.remote.named("nextRound").length, 1);
  assert.deepEqual([saved.applied, saved.retired, saved.dropped], [[], [], []], "sending it changes nothing about it");
});

test("a machine that can't take the saved work: the round goes back to the box, which puts it in the folder", async () => {
  const { w, job } = await finishedOn("box");
  const saved = savedState(w, job);
  w.remote.refuse = "its machine can't put saved files back";
  const round = await follow(w, job.id);
  await settled();
  assert.deepEqual([round.place, saved.applied], [undefined, [job.worktree]]);
  assert.match(w.calls.send.at(-1).text, /put back with its uncommitted work/);
  await secondOnTheBox(w, round);
});
/** The round that went to the box ends there, and the next follow-up is sent. */
async function secondOnTheBox(w, round) {
  await endOnTheBox(w, round);
  w.remote.refuse = "no machine in time";
  await follow(w, round.id, "and the docs");
  await settled();
  assert.match(w.calls.send.at(-1).text, /^(Note[^\n]*\n\n)?and the docs/);
}

test("a box that can't look for saved work keeps the round and its folder", async () => {
  const { w, job } = await finishedOn("box");
  savedState(w, job);
  w.deps.keptWork.find = async () => {
    throw new Error("git is broken");
  };
  const removed = w.calls.rmWorktree.length;
  const round = await follow(w, job.id);
  assert.deepEqual([round.place, w.remote.named("nextRound").length, w.calls.rmWorktree.length], [undefined, 0, removed]);
});

const savedGit = (over = {}) => ({ ...result().git, uncommitted: { count: 2, paths: ["a", "b"] }, kept: { sha: SAVED }, ...over });

/** A task whose round on a machine ended with `git`, its save (if any) on the box; then the next follow-up's machine refuses. */
async function savedOnMachine(git = savedGit(), over = {}) {
  const w = world();
  const job = await start(w);
  const saved = savedState(w, job, { head: HEAD, machine: true, ...over });
  await report(w, job, { git });
  w.remote.refuse = "no machine in time";
  w.deps.pathExists = (p) => p === REPO;
  w.engine = w.newEngine();
  return { w, job, saved };
}
const tipIs = (w, sha) => {
  const git = w.deps.gitRun;
  w.deps.gitRun = async (args) => (args.includes("for-each-ref") ? (w.calls.git.push(args.join(" ")), { stdout: `${sha}\n` }) : git(args));
  w.engine = w.newEngine();
};

test("a machine round whose whole save is on the box: the box takes the next round with the files", async () => {
  const { w, job, saved } = await savedOnMachine();
  assert.deepEqual([w.job(job.id).place.onlyThere, w.job(job.id).place.uncommitted], [false, true], "it still ended with uncommitted changes");
  tipIs(w, HEAD);
  const round = await follow(w, job.id);
  await settled();
  assert.equal(saved.applied.length, 1);
  assert.deepEqual([saved.retired, saved.dropped], [[SAVED], []], "commits only the save has stay reachable");
  assert.match(w.calls.send.at(-1).text, /put back with its uncommitted work/);
  await secondOnTheBox(w, round);
});

test("a save that is not whole, or holds commits that never arrived, keeps the round off the box", async () => {
  for (const over of [{ kept: { sha: SAVED, left: { count: 1, files: [] } } }, { delivered: false }, { kept: undefined }]) {
    const { w, job } = await savedOnMachine(savedGit(over));
    assert.equal(w.job(job.id).place.onlyThere, true, JSON.stringify(over));
    const res = await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT });
    assert.match(res.error, /no machine in time.*only on the machine/);
  }
});

test("work that nobody could see keeps the round off the box: a branch that can't be read, something a clean status hides", async () => {
  const clean = { uncommitted: { count: 0, paths: [] } };
  for (const over of [{ ...clean, headSha: null, delivered: false, commits: 0, kept: undefined }, { ...clean, kept: undefined, left: { count: 1, files: [{ path: "sub", bytes: 0 }] } }]) {
    const { w, job } = await savedOnMachine(savedGit(over));
    assert.equal(w.job(job.id).place.onlyThere, true, JSON.stringify(over));
    const res = await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT });
    assert.match(res.error, /no machine in time.*only on the machine/);
  }
});

test("a machine's save that names another branch is put on the task's own", async () => {
  for (const [tip, applied] of [[HEAD, 1], [LATER, 0]]) {
    const { w, job, saved } = await savedOnMachine(savedGit(), { branch: "main" });
    tipIs(w, tip);
    const round = await follow(w, job.id);
    await settled();
    assert.match(added(w), new RegExp(` ${w.job(job.id).branch}$`));
    assert.equal(saved.applied.length, applied);
    if (!applied) assert.ok(w.calls.send.at(-1).text.includes(saved.state.ref));
    await secondOnTheBox(w, round);
  }
});

test("a box folder that exists with a machine's unapplied save: it stays and the task is told where", async () => {
  for (const machine of [true, false]) {
    const { w, job } = await finishedOn("box");
    const saved = savedState(w, job, { machine });
    const round = await followOnTheBox(w, job.id);
    assert.deepEqual(saved.retired, machine ? [] : [SAVED]);
    assert.equal(w.calls.send.at(-1).text.includes(`It is saved at refs/manta/kept/${job.id}`), machine);
    await secondOnTheBox(w, round);
  }
});
const followOnTheBox = async (w, id) => {
  const res = await w.engine.continueJob(id, { prompt: "also the lexer", sessionID: PARENT, stayOnBox: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  await settled();
  return w.job(res.job.id);
};

test("a round that had the saved files and left nothing uncommitted lets the state go", async () => {
  const clean = result().git;
  const none = { ...clean, commits: 0, delivered: false };
  const cases = [
    ["applied", {}, true],
    ["there", { git: { restored: "there" } }, true],
    ["no commits", { git: { ...none, restored: "applied" } }, true],
    ["moved", { git: { restored: "moved" } }, false],
    ["failed", { git: { restored: "failed" } }, false],
    ["absent", { git: { restored: undefined } }, false],
    ["prepare-failed", { outcome: "failed", endCode: "prepare-failed" }, false],
    ["launch-failed", { outcome: "failed", endCode: "launch-failed" }, false],
    ["stopped before start", { outcome: "stopped", endCode: "cancelled-before-start" }, false],
    ["half restored", { git: { halfRestored: true } }, false],
    ["unknown count", { git: { uncommitted: undefined } }, false],
    ["uncommitted", { git: { uncommitted: { count: 1, paths: ["a"] } } }, false],
    ["undelivered", { git: { delivered: false } }, false],
    ["a save of its own", { git: { kept: { sha: LATER } } }, false],
    ["a newer state", {}, false, LATER],
  ];
  for (const [name, { git = {}, ...over }, gone, newer] of cases) {
    const { w, job } = await finishedOn("machine");
    const saved = savedState(w, job);
    const round = await follow(w, job.id);
    assert.equal(round.place.offered, SAVED, name);
    assert.deepEqual(saved.retired, [], `${name}: kept when sent`);
    if (newer) saved.state = { ...saved.state, sha: newer };
    await report(w, round, { ...over, git: { ...clean, restored: "applied", ...git } });
    assert.deepEqual(saved.retired, gone ? [SAVED] : [], name);
    w.remote.refuse = null;
    await follow(w, round.id, "and the docs");
    await settled();
    assert.equal(w.remote.named("nextRound").length, 2, `${name}: a second follow-up goes on`);
  }
});

test("letting go that fails loses nothing of the result", async () => {
  const { w, job } = await finishedOn("machine");
  savedState(w, job);
  w.deps.keptWork.retire = async () => {
    throw new Error("locked");
  };
  const round = await follow(w, job.id);
  const done = await report(w, round, { git: { ...result().git, restored: "applied" } });
  assert.equal(done.status, "done");
  assert.equal(texts(w).length, 2);
});

test("uncommitted work on the box keeps the follow-up on the box, and so do workers off", async () => {
  for (const change of [(w, job) => cleanWorktree(w, job, { status: " M src/a.js\n" }), (w, job) => (cleanWorktree(w, job), (w.remote.roomAnswer = "full"))]) {
    const w = world();
    const job = await ranOnTheBox(w);
    change(w, job);
    const removed = w.calls.rmWorktree.length;
    const round = await follow(w, job.id);
    assert.equal(round.place, undefined);
    assert.equal(round.childSessionID, job.childSessionID);
    assert.equal(round.worktree, job.worktree);
    assert.equal(w.remote.named("nextRound").length, 0);
    assert.equal(w.calls.send.at(-1).text, "also the lexer");
    assert.equal(w.calls.rmWorktree.length, removed);
  }
});

test("a machine that turns a box task's follow-up down leaves it on the box, on the same session", async () => {
  const w = world();
  const job = await ranOnTheBox(w);
  cleanWorktree(w, job);
  w.remote.refuse = "no machine in time";
  const round = await follow(w, job.id);
  await settled();
  assert.equal(round.place, undefined);
  assert.equal(round.childSessionID, job.childSessionID);
  assert.equal(round.worktree, job.worktree);
  assert.equal(w.calls.send.at(-1).text, "also the lexer");
});

test("machine round, then a box round when no machine takes it: the delivered branch, with what was done", async () => {
  const w = world();
  w.deps.listMessages = async () => [{ info: { id: "m1", role: "assistant" }, parts: [{ type: "text", text: "Rewrote the tokenizer." }] }];
  w.engine = w.newEngine();
  const job = await start(w);
  await report(w, job);
  w.remote.refuse = "the machine limit";
  const round = await follow(w, job.id);
  assert.equal(round.place, undefined);
  assert.equal(round.childSessionID, job.childSessionID);
  assert.ok(round.worktree, "a worktree of its own");
  assert.ok(w.calls.git.some((c) => c.includes("worktree add") && c.includes(round.branch)));
  assert.equal(w.calls.create.at(-1).id, job.childSessionID);
  assert.equal(w.remote.named("remove").length, 1, "the coordinator gives the session up");
  assert.match(w.calls.send.at(-1).text, /^also the lexer[\s\S]*Manta's box[\s\S]*Rewrote the tokenizer/);
});

test("two follow-ups at once make one round", async () => {
  for (const make of [async (w) => (await start(w).then((j) => report(w, j))), async (w) => ranOnTheBox(w).then((j) => (cleanWorktree(w, j), j))]) {
    const w = world();
    const job = await make(w);
    const both = await Promise.all(["one", "two"].map((prompt) => w.engine.continueJob(job.id, { prompt, sessionID: PARENT })));
    assert.deepEqual(both.map((r) => r.ok).sort(), [false, true]);
    assert.equal(w.jobs.length, 2);
  }
});

test("a tracked task that moves to a machine stays on its request: the round is recorded against the session the request holds", async () => {
  const seen = [];
  const w = world();
  w.deps.requestDelivery = {
    afterJobEnded: async (j) => seen.push(["ended", j.childSessionID]),
    reserveRound: (old) => (seen.push(["reserved", old.childSessionID]), { requestTracking: { operationId: `op${seen.length}`, request: {} }, inputHash: "h" }),
    jobPrepared: async (j) => seen.push(["prepared", j.childSessionID]),
    releaseRound: () => {},
    queuedStarted: () => {},
  };
  w.engine = w.newEngine();
  const job = await ranOnTheBox(w);
  Object.assign(w.job(job.id), { requestTracking: { operationId: "op", request: {} } });
  cleanWorktree(w, job);
  const moved = await follow(w, job.id);
  assert.equal(moved.place.on, "machine");
  await report(w, moved);
  const after = await follow(w, moved.id, "once more");
  await report(w, after);
  assert.deepEqual([...new Set(seen.map(([, sid]) => sid))], [job.childSessionID]);
  const steps = seen.map(([what]) => what).filter((what, i) => what !== seen[i - 1]?.[0]);
  assert.deepEqual(steps, ["reserved", "prepared", "ended", "reserved", "prepared", "ended"]);
});

test("after a box task went to a machine and no machine takes the next round, it goes on in its box session", async () => {
  const w = world();
  const job = await ranOnTheBox(w);
  cleanWorktree(w, job);
  const moved = await follow(w, job.id);
  await report(w, moved);
  w.remote.refuse = "the machine limit";
  const back = await follow(w, moved.id, "and the docs");
  await settled();
  assert.equal(back.place, undefined);
  assert.equal(back.childSessionID, job.childSessionID);
  assert.equal(back.worktree, job.worktree);
  assert.match(w.calls.send.at(-1).text, /^and the docs[\s\S]*Manta's box/);
});

test("a box task's follow-up that neither a machine nor the box, full by then, can take is undone, and the task is as it was", async () => {
  const w = world();
  const job = await ranOnTheBox(w);
  cleanWorktree(w, job);
  const before = structuredClone(w.job(job.id));
  w.remote.nextRound = async () => {
    for (let i = 0; i < 10; i++) w.jobs.push({ id: `busy-${i}`, status: "running", launchState: "running", startedAt: w.state.now, childSessionID: `ses_busy${i}` });
    return { accepted: false, why: "the machine limit" };
  };
  const res = await w.engine.continueJob(job.id, { prompt: "also the lexer", sessionID: PARENT });
  assert.equal(res.ok, false);
  assert.match(res.error, /the machine limit/);
  assert.deepEqual(w.job(job.id), before);
});

/** A finished task whose next follow-up a machine will be asked for: one that last ran on a machine, or on the box. */
async function finishedOn(where) {
  const w = world();
  if (where === "machine") {
    const job = await start(w);
    await report(w, job);
    return { w, job };
  }
  const job = await ranOnTheBox(w);
  cleanWorktree(w, job);
  // (the folder is gone once removed, and back once added again)
  let there = true;
  const { gitRemoveWorktree, gitRun } = w.deps;
  w.deps.pathExists = (p) => p === REPO || (there && p === job.worktree);
  w.deps.gitRemoveWorktree = async (i) => ((there = false), gitRemoveWorktree(i));
  w.deps.gitRun = async (args) => ((there ||= args.includes("add") && args.includes(job.worktree)), gitRun(args));
  w.engine = w.newEngine();
  return { w, job };
}
/** A follow-up whose machine turns it down, after `meanwhile(round)` was asked for while it was being placed. */
async function refusedWhile(where, meanwhile) {
  const { w, job } = await finishedOn(where);
  const before = { sends: w.calls.send.length, texts: texts(w).length };
  w.remote.nextRound = async (round) => {
    assert.equal((await meanwhile(w, round.id)).ok, true);
    return { accepted: false, why: "no machine in time" };
  };
  const res = await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT });
  await settled();
  return { w, job, res, round: w.jobs[1], sent: w.calls.send.length - before.sends, told: texts(w).length - before.texts };
}

test("a follow-up stopped while its machine refused it ends as stopped, unsent, with one result", async () => {
  for (const where of ["machine", "box"]) {
    const { w, res, round, sent, told } = await refusedWhile(where, (w, id) => w.engine.stopJob(id));
    assert.deepEqual([res.ok, round.status, sent, told, w.jobs.length], [false, "stopped", 0, 1, 2], where);
    assert.equal(round.place?.on, where === "machine" ? "machine" : undefined, "it ends where its session is");
  }
});

test("a follow-up paused while its machine refused it is parked, unsent, and can be resumed", async () => {
  for (const where of ["machine", "box"]) {
    const { w, job, res, round, sent, told } = await refusedWhile(where, (w, id) => w.engine.pauseJob(id));
    assert.deepEqual([res.ok, round.status, round.pauseRequested, sent, told], [true, "paused", false, 0, 0], where);
    if (where === "box") {
      assert.equal(round.childSessionID, job.childSessionID);
      assert.ok(w.calls.git.some((c) => c.includes("worktree add") && c.includes(job.worktree)), "its worktree is back");
    }
    w.remote.nextRound = async () => ({ accepted: true, sessionId: round.childSessionID });
    const resumed = await w.engine.resumeJob(round.id);
    assert.equal(resumed.ok, true, `${where}: ${JSON.stringify(resumed)}`);
  }
});

test("a follow-up paused while a machine that accepts it was being asked: the machine is told once it has it", async () => {
  for (const where of ["machine", "box"]) {
    const { w, job } = await finishedOn(where);
    w.remote.nextRound = async (round) => {
      assert.equal((await w.engine.pauseJob(round.id)).ok, true);
      w.remote.calls.length = 0; // (a pause sent before the machine had the run reaches nothing)
      return { accepted: true, sessionId: round.childSessionID };
    };
    const res = await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT });
    await settled();
    assert.equal(res.ok, true, `${where}: ${JSON.stringify(res)}`);
    assert.deepEqual(w.remote.named("pause"), [["pause", w.jobs[1].place.key]], where);
  }
});

test("a round that ends with no git report may have left work on its machine: it stays off the box", async () => {
  for (const endCode of ["worker-forgot", "worker-revoked"]) {
    const w = world();
    const job = await start(w);
    await report(w, job);
    const second = await follow(w, job.id);
    await report(w, second, { outcome: "failed", endCode, git: null });
    w.remote.refuse = "no machine in time";
    const res = await w.engine.continueJob(second.id, { prompt: "go on", sessionID: PARENT });
    assert.equal(res.ok, false, endCode);
    assert.deepEqual([w.calls.send.length, w.calls.create.length, w.remote.named("remove").length], [0, 0, 0], endCode);
  }
});

test("work left on a machine is still known after a pause, a resume and a cancel before start", async () => {
  const w = world();
  const job = await start(w);
  await report(w, job);
  const second = await follow(w, job.id);
  await report(w, second, { outcome: "paused", git: UNSAVED });
  assert.equal(w.job(second.id).status, "paused");
  const resumed = await w.engine.resumeJob(second.id);
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  await report(w, w.job(second.id), { outcome: "stopped", endCode: "cancelled-before-start", git: null });
  w.remote.refuse = "no machine in time";
  const res = await w.engine.continueJob(second.id, { prompt: "go on", sessionID: PARENT });
  assert.equal(res.ok, false);
  assert.deepEqual([w.calls.send.length, w.remote.named("remove").length], [0, 0]);
});

test("the summary a machine is given goes through the secret scanner first, or isn't sent", async () => {
  const marker = ["mk", T0.toString(36), "value"].join("-");
  const history = [
    { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "do it" }] },
    { info: { id: "m2", role: "assistant" }, parts: [{ type: "tool", tool: "shell", state: { status: "error", input: { command: `deploy --with ${marker}` }, error: `refused ${marker}` } }] },
  ];
  const scanners = [
    [async (t) => t.replaceAll(marker, "[REDACTED]"), /deploy --with \[REDACTED\]/],
    [async () => null, /No summary of it could be read/],
    [async () => Promise.reject(new Error("scanner down")), /No summary of it could be read/],
  ];
  for (const [redactText, expected] of scanners) {
    const { w, job } = await finishedOn("box");
    w.deps.listMessages = async () => history;
    w.deps.redactText = redactText;
    w.engine = w.newEngine();
    await follow(w, job.id);
    const [[, , { text }]] = w.remote.named("nextRound");
    assert.match(text, expected);
    assert.doesNotMatch(text + JSON.stringify(w.jobs), new RegExp(marker));
    if (String(expected).includes("No summary")) assert.doesNotMatch(text, /<transcript>/);
  }
});

test("a worktree something is still using is not removed: the follow-up stays on the box", async () => {
  const { w, job } = await finishedOn("box");
  w.deps.heldPaths = async () => ({ supported: true, paths: new Set([job.worktree]) });
  w.engine = w.newEngine();
  const removed = w.calls.rmWorktree.length;
  const round = await follow(w, job.id);
  assert.deepEqual([round.place, round.worktree, w.calls.rmWorktree.length - removed, w.remote.named("nextRound").length], [undefined, job.worktree, 0, 0]);
});

test("more time for a task on a machine is asked of the machines before it is recorded", async () => {
  const w = world();
  const job = await start(w);
  const asked = [];
  w.deps.remote.limits = async (to, limits) => void asked.push([to.place.key, limits.ceilingMs, w.job(job.id).ceilingMs]);
  const res = await w.engine.extendJob(job.id, { minutes: 30, reason: "almost there", sessionID: PARENT });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(asked, [[job.place.key, job.ceilingMs + 30 * 60_000, job.ceilingMs]]);
  assert.equal(w.job(job.id).ceilingMs, job.ceilingMs + 30 * 60_000);
});

// ---- failure recovery: owner review of the guard (#565, section 4) -----------------------------------------------------------------------
for (const queued of [false, true]) {
  test(`a box run recovery continues stays on the box with a machine free${queued ? ", also after waiting for a slot" : ""}`, async () => {
    const w = world();
    const first = await ranOnTheBox(w);
    cleanWorktree(w, first);
    w.remote.fresh = true;
    const busy = queued ? Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => ({ id: `busy${i}`, status: "running", childSessionID: `ses_busy${i}`, parentSessionID: PARENT, createdAt: T0 })) : [];
    w.jobs.push(...busy);
    const res = await w.engine.continueJob(first.id, { prompt: "carry on", sessionID: PARENT, requestedBy: "manta", queueIfFull: true, stayOnBox: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.queued === true, queued);
    if (queued) {
      for (const job of busy) w.jobs.splice(w.jobs.findIndex((j) => j.id === job.id), 1);
      await startQueued(w.deps);
    }
    const round = w.job(res.job.id);
    assert.deepEqual([round.status, round.place, round.childSessionID], ["running", undefined, first.childSessionID]);
    assert.equal(w.remote.named("nextRound").length, 0);
  });
}

for (const sent of [true, false]) {
  test(`a lost machine whose run ${sent ? "had finished a send is not resumed silently" : "had sent nothing is resumed"}, with recovery off`, async () => {
    const w = world();
    w.deps.redactText = async (text) => text;
    resumesThroughTheBox(w);
    const gate = createRepeatGate({
      loadJobs: async () => w.jobs, readHistory: async (sid) => w.timelines.get(sid) ?? [], folderExists: () => false, log: { log: () => {}, warn: () => {} },
      check: async () => ({ effect: "all", kind: "send", done: null, total: null, evidence: ["sent 10 of 10 digests"], files: [] }),
    });
    w.deps.mayRepeat = gate.mayRepeat;
    w.deps.sentBy = gate.sentBy;
    w.engine = w.newEngine();
    const job = await start(w);
    const finished = { type: "tool", id: "call_0", name: sent ? "shell" : "read", time: { ran: T0 }, state: { status: "completed", input: { command: sent ? "python send.py" : "ls" }, output: sent ? "sent 10 of 10 digests" : "a.txt" } };
    w.timelines.set(job.childSessionID, [{ type: "assistant", time: { created: T0 }, finish: "tool-calls", content: [finished] }]);
    await report(w, job, { outcome: "failed", endCode: "machine-lost", resultText: "", git: null });
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
      await w.engine.sweep();
    }
    assert.equal(w.remote.named("nextRound").length, sent ? 0 : 1);
    assert.equal(texts(w).length, sent ? 1 : 0, "the failure is reported");
  });
}

// ---- a round cut off before it reported its branch: its follow-ups go on on that branch, whatever they are called ------------------

/** The task's follow-ups go through the real `nextRound`: `submitted` is what a machine is given, `refs` the project's branches. */
function realRounds(w) {
  const submitted = [];
  const refs = new Map(); // branch -> its latest delivered commit
  const real = createRemoteJobs({
    link: {
      capacity: async () => ({ machines: 0, spentUsd: 0 }),
      submit: async ({ params }) => (submitted.push(params.workdir), w.remote.refuse ? { ok: false, code: "full", error: w.remote.refuse } : { ok: true }),
      abandon: async () => ({ ok: true }),
      login: async () => ({ ok: true }),
    },
    settings: () => ({ enabled: true, projects: { p: { setup: "true" } } }),
    home: "/home/me",
    projectOf: async () => "p",
    author: async () => ({ name: "n", email: "e@x" }),
    git: async (_dir, args) => {
      if (args[0] === "for-each-ref") return ""; // nothing was saved, which git says with no output
      const sha = refs.get(/^refs\/heads\/(.*)\^\{commit\}$/.exec(args.at(-1))?.[1]);
      if (!sha) throw new Error("no such branch");
      return `${sha}\n`;
    },
    loginFor: async () => ({ token: "t" }),
    packFor: async () => undefined,
    onLoginChange: () => {},
    liveRuns: async () => [],
    log: () => {},
  });
  w.remote.nextRound = real.nextRound;
  return { submitted, refs };
}

/** Round 1 is lost with its machine: nothing reported, but `commit` had been delivered on the branch it was given. */
async function cutOffFirstRound(w, commit) {
  const rounds = realRounds(w);
  w.deps.listModels = async () => [{ providerID: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }];
  const job = await start(w, { model: "anthropic/claude-sonnet-4-6" }); // (a machine is only given a named model)
  const branch = `fix-the-bug-${job.id}`;
  rounds.refs.set(branch, commit);
  await report(w, job, { outcome: "failed", endCode: "machine-lost", resultText: "", git: null });
  assert.equal(w.job(job.id).branch ?? null, null, "no branch was recorded");
  return { ...rounds, job, branch };
}
const followAs = async (w, id, name) => {
  const res = await w.engine.continueJob(id, { prompt: "go on", sessionID: PARENT, ...(name ? { name } : {}) });
  assert.equal(res.ok, true, JSON.stringify(res));
  await settled();
  return w.job(res.job.id);
};
const LATER = "c".repeat(40);

test("cut off with no branch: a follow-up under another title, and a third after a restart, go on on its branch from its latest commit", { timeout: 10_000 }, async () => {
  const w = world();
  const { submitted, refs, job, branch } = await cutOffFirstRound(w, HEAD);

  const second = await followAs(w, job.id, "finish the parser");
  assert.notEqual(second.name, job.name);
  assert.deepEqual([submitted.at(-1).branch, submitted.at(-1).baseSha], [branch, HEAD]);
  assert.equal(await w.engine.jobMachineBranch(second.childSessionID), branch);

  refs.set(branch, LATER);
  await report(w, second, { outcome: "failed", endCode: "machine-lost", resultText: "", git: null });
  w.engine = w.newEngine(); // the box restarts
  const third = await followAs(w, second.id, "tidy the lexer");
  assert.deepEqual([submitted.at(-1).branch, submitted.at(-1).baseSha], [branch, LATER]);
  assert.equal(await w.engine.jobMachineBranch(third.childSessionID), branch);
});

test("cut off with no branch: a follow-up under another title that goes on on the box uses the same branch", { timeout: 10_000 }, async () => {
  const w = world();
  const { job, branch } = await cutOffFirstRound(w, HEAD);
  w.remote.refuse = "no machine";

  const round = await followAs(w, job.id, "finish the parser");
  assert.equal(round.place, undefined, "it runs on the box");
  assert.equal(round.branch, branch);
  assert.ok(w.calls.git.some((c) => c.includes("worktree add") && c.endsWith(branch)), w.calls.git.join("\n"));
});

test("cut off with no branch: a follow-up under the same title goes on on its branch", { timeout: 10_000 }, async () => {
  const w = world();
  const { submitted, job, branch } = await cutOffFirstRound(w, HEAD);

  await followAs(w, job.id);
  assert.deepEqual([submitted.at(-1).branch, submitted.at(-1).baseSha], [branch, HEAD]);
});

test("a task the lead kept on the box never asks a machine: at its start, from the queue after a restart, and in its follow-ups", async () => {
  const w = world();
  const first = await start(w, { onBox: true });
  assert.equal(first.onBox, true);
  assert.equal(first.place, undefined);
  // the box is full: the next one waits for a slot, and a free machine does not take it
  for (let i = 1; i < DEFAULT_MAX_RUNNING_JOBS; i++) await start(w, { prompt: `task ${i}`, name: `task ${i}`, onBox: true });
  const res = await startJobEngine(input({ prompt: "one more", name: "one more", onBox: true, queueIfFull: true }), w.deps);
  assert.equal(res.queued, true, JSON.stringify(res));
  await startQueued(w.deps); // a later pass, from the stored record
  assert.deepEqual([w.job(res.job.id).status, w.job(res.job.id).onBox], ["queued", true]);
  // its follow-up, on a machine-capable box
  w.timelines.set(first.childSessionID, [{ type: "user", id: "msg_1" }]);
  w.say(first.childSessionID, "Fixed.");
  w.finish(first.childSessionID, "succeeded");
  await settleV2Job(first, w.deps);
  const round = await w.engine.continueJob(first.id, { prompt: "also the lexer", sessionID: PARENT, queueIfFull: true });
  assert.equal(round.ok, true, JSON.stringify(round));
  assert.equal(w.job(round.job.id).onBox, true);
  assert.equal(w.remote.named("launch").length + w.remote.named("nextRound").length, 0);
});

test("a follow-up the lead keeps on the box does not move to a machine, and stays on the box from then on", async () => {
  const w = world();
  w.remote.refuse = "full";
  const first = await start(w);
  w.remote.refuse = null;
  w.timelines.set(first.childSessionID, [{ type: "user", id: "msg_1" }]);
  w.say(first.childSessionID, "Fixed.");
  w.finish(first.childSessionID, "succeeded");
  await settleV2Job(w.job(first.id), w.deps);
  const before = w.remote.calls.length;
  const round = await w.engine.continueJob(first.id, { prompt: "also the lexer", sessionID: PARENT, onBox: true });
  assert.equal(round.ok, true, JSON.stringify(round));
  assert.deepEqual([w.job(round.job.id).onBox, w.job(round.job.id).place, w.remote.calls.length - before], [true, undefined, 0]);
});

// ---- what the task's machine had and used (spec §12) ----

const GB = 1024 ** 3;
const machineHealth = (over = {}) => ({
  v: 1,
  at: 1,
  size: { cpus: 2, memoryBytes: 4 * GB, diskBytes: 32 * GB },
  shared: false,
  now: { memoryBytes: GB, cpuPercent: 10, diskBytes: 8 * GB },
  peak: { memoryBytes: 2 * GB, cpuPercent: 88, diskBytes: 9 * GB },
  kills: { count: 0, calls: [] },
  ...over,
});
const ALL_WELL = "Machine: 2 CPU, 4 GB memory, 32 GB disk. Highest reading (one every 5 s, short peaks are missed): memory 2 GB, processor 88%, disk 9 GB. No memory kills.";
const machineLines = (text) => text.split("\n").filter((l) => l.startsWith("Machine"));

test("a done, a failed and a stopped task each carry the machine's line once, also read again after a restart", async () => {
  for (const over of [{}, { outcome: "failed", endCode: "agent-failed", endReason: "boom" }, { outcome: "stopped", endCode: "stopped" }]) {
    const w = world();
    const job = await start(w);
    if (over.outcome === "stopped") await w.engine.stopJob(job.id);
    const ended = await report(w, job, { ...over, machine: machineHealth() });
    assert.deepEqual(machineLines(texts(w)[0]), [ALL_WELL], ended.status);
    w.engine = w.newEngine(); // a restarted server reads the line from the record alone
    assert.deepEqual(machineLines(buildCompletionText(JSON.parse(JSON.stringify(w.job(job.id))))), [ALL_WELL]);
  }
});

test("a kill names the first line of the command it happened under, and nothing after it", async () => {
  const w = world();
  const job = await start(w);
  w.deps.listMessages = async () => [{ info: { role: "assistant" }, parts: [{ type: "tool", callID: "call_1", state: { input: { command: `npm test ${"x".repeat(100)}\nMARKER-second-line` } } }] }];
  w.engine = w.newEngine();
  await report(w, job, { machine: machineHealth({ kills: { count: 1, calls: [{ callIds: ["call_1"], at: 1 }] } }) });
  const [line] = machineLines(texts(w)[0]);
  assert.match(line, /1 process killed for lack of memory, while running: npm test x+…?$/);
  assert.ok(line.split("while running: ")[1].length <= 80);
  assert.ok(!JSON.stringify([texts(w), w.job(job.id).machine]).includes("MARKER"));
  assert.ok(JSON.stringify(w.job(job.id).machine).length < 1024);
});

// made-up keys
const LEAKS = [
  ["curl -u me:FAKEpass0123456 https://x.test", "FAKEpass0123456"],
  ["curl -H 'X-Api-Key: FAKEkey0123456789' https://x.test", "FAKEkey0123456789"],
  ["mysql -h db -pFAKEpass0123456 shop", "FAKEpass0123456"],
  [`echo ghp_${"a1B2".repeat(9)} | gh auth login`, `ghp_${"a1B2".repeat(9)}`],
  [`run sk-ant-api03-${"a1B2_".repeat(19)}AA now`, `sk-ant-api03-${"a1B2_".repeat(19)}AA`],
  ["deploy --with FAKE-stored-value-77", "FAKE-stored-value-77"],
];
const realScan = () => {
  const scanner = createSecretScanner({ secretValues: () => ["FAKE-stored-value-77"] });
  return async (text) => (await scanner.redact(text)).text;
};
const shellPart = (callID, command, state = {}) => ({ type: "tool", callID, state: { status: "completed", input: { command }, ...state } });
const oneKill = (...callIds) => machineHealth({ kills: { count: 1, calls: [{ callIds, at: 1 }] } });

/** A task whose machine reports a kill under `ids`, its conversation holding `parts`: → the machine's line and everything kept or sent. */
async function killed(parts, ids, deps = {}) {
  const w = world();
  const job = await start(w);
  Object.assign(w.deps, { listMessages: async () => [{ info: { role: "assistant" }, parts }] }, deps);
  w.engine = w.newEngine();
  await report(w, job, { machine: oneKill(...ids) });
  return { line: machineLines(texts(w)[0])[0], all: JSON.stringify([texts(w), w.job(job.id).machine]) };
}
const KILLED = "1 process killed for lack of memory";
const OTHERS = "(background or helper commands may have been running too)";

test("no secret of a killed command's line reaches the message or the record", async () => {
  for (const [command, secret] of LEAKS) {
    const { line, all } = await killed([shellPart("c1", command)], ["c1"], { redactText: realScan() });
    assert.ok(!all.includes(secret), `${command} → ${line}`);
    assert.ok(line.includes("[REDACTED]"), line);
  }
});

test("the whole command is scanned before it is cut", async () => {
  const { all } = await killed([shellPart("c1", `echo ${"x".repeat(65)} FAKE-stored-value-77`)], ["c1"], { redactText: realScan() });
  assert.ok(!all.includes("FAKE-st"), all);
});

test("with no secret scanner, or one that fails, the kill is counted and no command is shown", async () => {
  for (const redactText of [undefined, async () => null, async () => Promise.reject(new Error("no"))]) {
    const { line, all } = await killed([shellPart("c1", "npm test")], ["c1"], { redactText });
    assert.ok(line.endsWith(`${KILLED}.`), line);
    assert.ok(!all.includes("npm test"));
  }
});

test("a background command in the round: the line says others may have been running", async () => {
  for (const state of [{ input: { command: "npm test", background: true } }, { input: { command: "npm test" }, metadata: { status: "running" } }]) {
    const { line } = await killed([shellPart("c1", "npm test", state), shellPart("c2", "sleep 30")], ["c2"]);
    assert.ok(line.endsWith(`${KILLED}, while running: sleep 30 ${OTHERS}`), line);
  }
});

test("a helper's command isn't found in the conversation: the line says others may have been running", async () => {
  const { line } = await killed([shellPart("c2", "sleep 30")], ["helper_call", "c2"]);
  assert.ok(line.endsWith(`${KILLED}, while running: sleep 30 ${OTHERS}`), line);
  // nothing known: the count alone
  assert.ok((await killed([], ["helper_call"])).line.endsWith(`${KILLED}.`));
});

test("four commands between two readings are all named", async () => {
  const parts = [1, 2, 3, 4].map((n) => shellPart(`c${n}`, `step ${n}`));
  const { line } = await killed(parts, ["c1", "c2", "c3", "c4"]);
  assert.ok(line.endsWith(`${KILLED}, while these ran: step 1; step 2; step 3; step 4`), line);
});

test("a later kill with no command seen is not blamed on the earlier one without saying so", async () => {
  const { line } = await killed([shellPart("c1", "sleep 30")], ["c1"], {});
  assert.ok(line.endsWith("while running: sleep 30"), line);
  const w = world();
  const job = await start(w);
  w.deps.listMessages = async () => [{ info: { role: "assistant" }, parts: [shellPart("c1", "sleep 30")] }];
  w.engine = w.newEngine();
  await report(w, job, { machine: machineHealth({ kills: { count: 2, calls: [{ callIds: ["c1"], at: 1 }, { callIds: [], at: 2 }] } }) });
  assert.ok(machineLines(texts(w)[0])[0].endsWith(`while running: sleep 30 ${OTHERS}`), texts(w)[0]);
});

test("a machine lost mid-task leaves its last figures with their age; a high reading wakes nobody", async () => {
  const w = world();
  const job = await start(w);
  const full = machineHealth({ now: { memoryBytes: 4 * GB, cpuPercent: 100, diskBytes: 32 * GB } });
  await w.engine.remoteHealth(job.place.key, full);
  await w.engine.remoteHealth(`${job.id}:9`, machineHealth({ peak: { memoryBytes: 1, cpuPercent: 1, diskBytes: 1 } })); // another round's
  await settled();
  assert.equal(w.calls.synth.length, 0);
  assert.equal(w.job(job.id).status, "running");
  const [row] = await w.engine.listJobs({ sessionID: PARENT });
  assert.match(row.machineLine, /^Machine \(read \d+ s ago\): 2 CPU, .* Now: memory 4 GB, processor 100%, disk 32 GB\./);
  w.state.now += 3 * 60_000;
  await report(w, job, { outcome: "failed", endCode: "machine-lost", git: null });
  assert.match(machineLines(texts(w)[0])[0], /^Machine \(last heard 3 min before the end\): 2 CPU, .*memory 2 GB/);
});

test("an older worker says nothing: the line says there are no readings", async () => {
  const w = world();
  const job = await start(w);
  const [row] = await w.engine.listJobs({ sessionID: PARENT });
  assert.equal(row.machineLine, "Machine: no readings.");
  await report(w, job);
  assert.deepEqual(machineLines(texts(w)[0]), ["Machine: no readings."]);
});

test("a task on the box says its use isn't measured", () => {
  const text = buildCompletionText({ name: "n", status: "done", result: "ok", childSessionID: "ses_x" });
  assert.deepEqual(machineLines(text), ["Machine: the box. Use per task isn't measured there."]);
});

test("notes test: a sandbox round's row exists before the machine is asked, and late usage lands on it", async () => {
  const w = world();
  const state = await memState();
  const file = join(await mkdtemp(join(tmpdir(), "notes-trial-")), "notes-trial.json");
  await writeFile(file, JSON.stringify({ id: "t1", startsAt: T0 - 1000, endsAt: T0 + 86_400_000 }));
  w.deps.notesTrial = createNotesTrial({ db: () => state.db, now: () => T0, file });
  w.deps.afterJobEnded = (ended) => w.deps.notesTrial.roundEnded(ended);
  w.engine = w.newEngine();
  const row = () => ({ ...state.db.prepare("SELECT session_id, place, usd, tokens, ended_at FROM notes_trial").get() });
  const launch = w.remote.launch;
  let atLaunch;
  w.remote.launch = async (job, opts) => {
    atLaunch = row();
    return launch(job, opts);
  };
  const job = await start(w);
  assert.equal(atLaunch.session_id, job.childSessionID);
  assert.equal(atLaunch.place, "sandbox");

  await w.engine.remoteResult(job.id, 1, result());
  await w.engine.remoteUsage(job.place.key, { id: "u1", usd: 0.5, tokens: { input: 10, output: 5 } });
  assert.ok(row().ended_at);
  assert.equal(row().usd, 0.5);
  assert.equal(row().tokens, 15);
});

test("box full: with Freestyle full, a waiting task of another provider does not hold back a Claude task from a free own server, and starts later", async () => {
  const limits = { machines: 3 };
  const { w, machines } = fullRealBox({ freestyle: true, limits });
  machines.room = 0; // (both wait first)
  const gpt = await ask(w, other(1, { model: "openai/gpt-5", agent: "agent-dev" }));
  const claude = await ask(w, other(2, { model: CLAUDE, agent: "agent-dev" }));
  machines.room = 1;
  await w.engine.startQueued();
  await settled();
  assert.equal(w.job(claude.job.id).place?.on, "machine");
  assert.equal(w.job(gpt.job.id).status, "queued");
  assert.deepEqual(machines.submits.map((s) => [s.params.session.model, s.server?.id]), [[CLAUDE, "srv1"]]);
  limits.machines = 0;
  machines.room = 0;
  await w.engine.startQueued();
  await settled();
  assert.equal(w.job(gpt.job.id).place?.on, "machine", "a place on Freestyle freed");
  assert.deepEqual(machines.submits.map((s) => s.params.session.model), [CLAUDE, "openai/gpt-5"]);
});

// ---- a follow-up of a box task with the box full: a machine takes it, else it keeps its place in line ----

const fill = (w) => w.jobs.push(...Array.from({ length: DEFAULT_MAX_RUNNING_JOBS }, (_, i) => boxTask(i)));
/** A task finished on the box (clean, on its branch), then the box filled. `next`: the newest round's record. */
async function finishedWithBoxFull() {
  const { w, job } = await finishedOn("box");
  fill(w);
  w.deps.deferSettlement = (sid) => sid.startsWith("ses_box"); // (the box's ten are not this test's)
  w.engine = w.newEngine();
  const next = () => w.jobs.findLast((j) => j.continues === job.id);
  const sends = w.calls.send.length;
  return { w, job, next, sent: () => w.calls.send.length - sends };
}
const followQueued = async (w, id, extra = {}) => {
  const res = await w.engine.continueJob(id, { prompt: "also the lexer", sessionID: PARENT, queueIfFull: true, ...extra });
  assert.equal(res.ok, true, JSON.stringify(res));
  await settled(); // (the pass the call sets off)
  await settled();
  return res;
};
const rounds = (w, job) => w.jobs.filter((j) => j.continues === job.id);

test("box full, machine free: a box task's follow-up starts on a machine, once, on its branch, without a box slot", async () => {
  const { w, job, next, sent } = await finishedWithBoxFull();
  await followQueued(w, job.id);
  await w.engine.startQueued();
  await settled();
  const round = next();
  assert.deepEqual([round.status, round.launchState, round.place?.on, round.branch], ["running", "running", "machine", job.branch]);
  assert.deepEqual([round.noSlot, round.requeue, rounds(w, job).length, sent()], [undefined, undefined, 1, 0]);
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
  const [[, , { text }], ...more] = w.remote.named("nextRound");
  assert.match(text, /^also the lexer[\s\S]*Rewrote the tokenizer/);
  assert.equal(more.length, 0);
});

test("box full, the machine refuses the follow-up: it goes back to its place in line, then runs where there is room", async () => {
  const { w, job, next, sent } = await finishedWithBoxFull();
  w.remote.refuse = "no machine in time";
  const res = await followQueued(w, job.id);
  const waiting = next();
  assert.deepEqual([waiting.status, waiting.noSlot, waiting.place, waiting.childSessionID, waiting.worktree], ["queued", undefined, undefined, job.childSessionID, job.worktree]);
  assert.equal(waiting.queuedAt, res.job.queuedAt);
  assert.equal(w.job(job.id).supersededBy, waiting.id);
  assert.deepEqual([rounds(w, job).length, sent(), texts(w).length], [1, 0, 1], "only the first round's result was told");
  await w.engine.startQueued();
  assert.equal(w.remote.named("nextRound").length, 1, "not asked again at once");

  w.job("box0").status = "done";
  await w.engine.startQueued();
  await settled();
  const running = next();
  assert.deepEqual([running.status, running.place?.on], ["running", w.remote.refuse ? undefined : "machine"]);
  assert.deepEqual([running.childSessionID, running.worktree, sent()], [job.childSessionID, job.worktree, 1]);
  assert.equal(w.calls.send.at(-1).text, "also the lexer");
  assert.equal(rounds(w, job).length, 1);
});

test("a follow-up a machine refused asks under a new number the next time, and so does the round after it", async () => {
  const { w, job, next } = await finishedWithBoxFull();
  w.remote.refuse = "no machine in time";
  await followQueued(w, job.id);
  w.remote.refuse = null;
  w.state.now += 6 * 60_000;
  await w.engine.startQueued();
  await settled();
  assert.deepEqual(w.remote.named("nextRound").map((c) => c[1]), [`${job.id}:2`, `${job.id}:3`]);
  assert.equal(next().place.on, "machine");
  await w.engine.remoteResult(job.id, 3, result()); // (the coordinator reports a run under its key's number)
  await settled();
  await follow(w, next().id, "and the docs");
  assert.equal(w.remote.named("nextRound").at(-1)[1], `${job.id}:4`);
});

test("box full: a follow-up with uncommitted files, or kept on the box, waits for the box and no machine is asked", async () => {
  for (const extra of [{}, { onBox: true }, { stayOnBox: true }]) {
    const { w, job, next } = await finishedWithBoxFull();
    if (!Object.keys(extra).length) cleanWorktree(w, job, { status: " M src/a.js\n" });
    await followQueued(w, job.id, extra);
    await w.engine.startQueued();
    assert.equal(next().status, "queued", JSON.stringify(extra));
    assert.equal(w.remote.named("nextRound").length, 0);
  }
});

test("a follow-up stopped while a machine is looked for ends stopped, with one result, and is not sent again", async () => {
  for (const when of ["asking for room", "refused", "accepted"]) {
    const { w, job, next, sent } = await finishedWithBoxFull();
    let answers = 0;
    let stopped;
    const stop = () => (stopped = w.engine.stopJob(next().id));
    // (the first "room" is the queue's, before the round is taken out of the line: the second is the placing's own)
    // (a stop's clean-up waits for the placing to let go of the session, so only its record is awaited here)
    if (when === "asking for room") {
      w.remote.room = async () => {
        if (++answers === 2) {
          const { id } = next();
          void stop();
          await settled(() => w.job(id).status === "stopped");
        }
        return "yes";
      };
    }
    else {
      w.remote.nextRound = async (round) => {
        await stop(); // (on a machine by now: asked through it)
        return when === "refused" ? { accepted: false, why: "no machine in time" } : { accepted: true, sessionId: round.childSessionID };
      };
    }
    await followQueued(w, job.id);
    await w.engine.startQueued();
    await settled();
    assert.equal((await stopped)?.ok, true, when);
    assert.equal(rounds(w, job).length, 1, when);
    assert.equal(sent(), 0, when);
    if (when === "accepted") {
      assert.deepEqual(w.remote.named("stop").length > 0, true, when);
      continue; // the machine's result ends it
    }
    await settled();
    assert.equal(next().status, "stopped", when);
    assert.equal(texts(w).length, 2, when);
  }
});

test("restart while a follow-up is being placed: it is never an eleventh on the box", async () => {
  for (const [at, refuse] of [["before the place", null], ["before the place", "no"], ["after the place", null], ["after the place", "no"]]) {
    const label = `${at}, ${refuse ? "refused" : "accepted"}`;
    const { w, job, next, sent } = await finishedWithBoxFull();
    w.remote.roomAnswer = "no";
    await followQueued(w, job.id);
    w.remote.roomAnswer = "yes";
    w.state.now += 6 * 60_000;
    const nextRound = w.remote.nextRound;
    let restart;
    if (at === "before the place") restart = killAt(w, (jobs) => jobs.some((j) => j.continues && j.place));
    else {
      w.remote.nextRound = async () => Promise.reject(new Error("killed"));
      restart = killAt(w, (jobs) => jobs.some((j) => j.continues && j.status === "failed"));
    }
    await w.engine.startQueued().catch(() => {});
    await settled();
    assert.deepEqual([next().status, next().launchState, next().noSlot], ["running", "creating", true], label);
    w.remote.nextRound = nextRound;
    w.remote.refuse = refuse;
    restart();
    await w.engine.reconcileV2();
    await settled();
    if (at === "before the place" && !refuse) {
      // (it went back in line, and is asked about again after the usual pause)
      w.state.now += 6 * 60_000;
      await w.engine.startQueued();
      await settled();
    }
    assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS, label);
    assert.equal(sent(), 0, label);
    assert.equal(rounds(w, job).length, 1, label);
    assert.deepEqual([next().status, next().place?.on, next().noSlot], refuse ? ["queued", undefined, undefined] : ["running", "machine", undefined], label);
  }
});

test("a follow-up refused twice and then run on the box: the round after it asks under a number never used", async () => {
  const { w, job, next } = await finishedWithBoxFull();
  w.remote.refuse = "no machine in time";
  await followQueued(w, job.id);
  w.state.now += 6 * 60_000;
  await w.engine.startQueued();
  await settled();
  w.job("box0").status = "done";
  await w.engine.startQueued(); // (a slot: asked once more, as any round on the box, then run there)
  await settled();
  const round = next();
  assert.deepEqual([round.status, round.place], ["running", undefined]);
  const used = w.remote.named("nextRound").map((c) => Number(c[1].split(":")[1]));
  w.timelines.set(round.childSessionID, [{ type: "user", id: round.launch.messageId }]);
  w.say(round.childSessionID, "Did the lexer.");
  w.finish(round.childSessionID, "succeeded", w.state.now + 10);
  await settleV2Job(w.job(round.id), w.deps);
  await settled();
  w.remote.refuse = null;
  await follow(w, round.id, "and the docs");
  const asked = Number(w.remote.named("nextRound").at(-1)[1].split(":")[1]);
  assert.ok(asked > Math.max(...used), `asked ${asked} after ${used}`);
});

test("box full, own server only: a box task's follow-up starts on the server", async () => {
  const { remote, machines } = realRemote();
  const w = world({ remote });
  w.deps.listModels = async () => MODELS;
  w.engine = w.newEngine();
  const job = await start(w, { model: CLAUDE }); // (the server has no place yet: it runs on the box)
  await endOnTheBox(w, job);
  cleanWorktree(w, w.job(job.id));
  fill(w);
  machines.room = 1;
  await followQueued(w, job.id);
  const [round, ...more] = rounds(w, job);
  assert.deepEqual([round.status, round.place?.on, more.length], ["running", "machine", 0]);
  assert.deepEqual(machines.submits.map((s) => [s.server.id, s.params.session.id]), [["srv1", round.childSessionID]]);
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
});

// ---- a task that works in the project folder (read-only): a machine only while the folder holds nothing its commit doesn't ----

/** The project folder as git has it: its HEAD and what `status` lists. */
function folder(w, { head = BASE, status = "" } = {}) {
  const state = { head, status };
  const git = w.deps.gitRun;
  w.deps.gitRun = async (args) => {
    if (args.includes("status")) return (w.calls.git.push(args.join(" ")), { stdout: state.status });
    if (args.includes("rev-parse") && args.includes("HEAD")) return { stdout: `${state.head}\n` };
    return git(args);
  };
  w.engine = w.newEngine();
  return state;
}
const readOnly = { isolation: "none" };
const COPY_SAID = /fresh copy of the project at its latest commit: git-ignored files and files outside the project aren't here\..*end blocked, never "nothing found"/s;
const FOLDER_HEAD = "d".repeat(40);
const sentRounds = (w) => {
  const sent = [];
  const { nextRound } = w.remote;
  w.remote.nextRound = (job, opts) => (sent.push({ ...job }), nextRound(job, opts));
  return sent;
};
/** A read-only task that ran on the box (a machine turned it down) and finished. */
async function readOnBox(w) {
  w.remote.refuse = "the machine limit";
  w.deps.listModels = async () => MODELS;
  w.engine = w.newEngine();
  const job = await start(w, { ...readOnly, model: CLAUDE });
  w.remote.refuse = null;
  w.timelines.set(job.childSessionID, [{ type: "user", id: job.launch.messageId }]);
  w.say(job.childSessionID, "Read the parser.");
  w.finish(job.childSessionID, "succeeded");
  await settleV2Job(w.job(job.id), w.deps);
  await settled();
  assert.equal(w.job(job.id).status, "done");
  return w.job(job.id);
}
async function readOnMachine(w) {
  const job = await start(w, readOnly);
  assert.equal(job.place?.on, "machine");
  await report(w, job, { git: { branch: `${job.name}-${job.id}`, baseSha: BASE, headSha: BASE, delivered: true, commits: 0, uncommitted: { count: 1, paths: ["build.log"] } } });
  return w.job(job.id);
}

test("a read-only task goes to a machine from the folder's commit when git status there is empty", async () => {
  const w = world();
  folder(w, { head: FOLDER_HEAD });
  const local = world();
  local.deps.remote = undefined;
  const plain = await start(local, readOnly);
  const job = await start(w, readOnly);
  assert.equal(job.place?.on, "machine");
  assert.equal(job.worktree, null);
  assert.equal(w.calls.create.length + w.calls.addWorktree.length, 0);
  const [[, , opts]] = w.remote.named("launch");
  assert.equal(opts.baseCommit, FOLDER_HEAD);
  assert.ok(opts.prompt.startsWith(plain.launch.text), "the box's words first: nothing about committing");
  assert.match(opts.prompt.slice(plain.launch.text.length), COPY_SAID);
  assert.equal(job.launch.text, plain.launch.text, "not kept: the box would read it too");
  assert.deepEqual(opts.permission.slice(0, -1), plain.permission, "read-only on the machine too");
  assert.ok(w.calls.git.some((c) => c.includes("status --porcelain --untracked-files=all")), "untracked files count");
});

test("a cleared routine with no agent goes to a machine with the box's rules, the user's Never list last, and is told needsBox instead of ending blocked", async () => {
  for (const [access, isolation] of [["read", "none"], ["edit", "worktree"]]) {
    const over = { isolation, permission: buildRoutineRuleset(access), routine: { routineId: "r", runId: "u" } };
    const w = neverWorld();
    folder(w, { head: FOLDER_HEAD });
    const local = neverWorld();
    local.deps.remote = undefined;
    local.engine = local.newEngine();
    const plain = await start(local, over);
    const job = await start(w, over);
    assert.equal(job.place?.on, "machine", access);
    const [[, , opts]] = w.remote.named("launch");
    assert.deepEqual(opts.permission.slice(0, -1), plain.permission, `${access}: the same rules as on the box`);
    assert.ok(refuses(opts.permission, "scripts/deploy-web.sh"), `${access}: the deploy Never holds`);
    assert.equal(opts.permission.findLast((r) => ["*", "edit"].includes(r.permission) && r.pattern === "**").action, access === "read" ? "deny" : "allow");
    if (access === "read") {
      assert.match(opts.prompt, /aren't here\. If something you need is missing, call `routine_report` with `needsBox`, never "nothing found"/);
      assert.doesNotMatch(opts.prompt, /end blocked/);
    }
  }
});

test("a read-only task stays with a folder that holds work in no commit, or that can't be read", async () => {
  for (const status of ["?? notes.md\n", " M src/a.js\n", null]) {
    const w = world();
    folder(w, { status });
    if (status === null) {
      const git = w.deps.gitRun;
      w.deps.gitRun = async (args) => {
        if (args.includes("status")) throw new Error("git is busy");
        return git(args);
      };
      w.engine = w.newEngine();
    }
    const job = await start(w, readOnly);
    assert.equal(w.remote.calls.length, 0, String(status));
    assert.equal(job.place, undefined);
    assert.equal(job.executionDirectory, REPO);
  }
});

test("a read-only task a machine turns down runs in the folder", async () => {
  const w = world();
  w.remote.refuse = "the machine limit";
  const job = await start(w, readOnly);
  assert.equal(w.remote.named("launch").length, 1);
  assert.deepEqual([job.place, job.worktree, job.executionDirectory, w.calls.addWorktree.length, w.calls.send.length], [undefined, null, REPO, 0, 1]);
  assert.doesNotMatch(w.calls.send[0].text, COPY_SAID);
});

const architectTask = { ...readOnly, agent: "agent-architect", specialist: true, architect: { mode: "plan" }, autonomy: { load: async () => POLICY, check: () => null }, model: MODEL };

test("the Architect's task goes to a machine with the box's rules, and a later round keeps its stamp and rules", async () => {
  const local = handedOffWorld();
  local.deps.remote = undefined;
  local.engine = local.newEngine();
  const plain = await start(local, architectTask);
  const w = handedOffWorld();
  folder(w, { head: FOLDER_HEAD });
  const job = await start(w, architectTask);
  assert.equal(job.place?.on, "machine");
  assert.deepEqual([job.architect.mode, job.architect.rootJobId], ["plan", job.id]);
  const [[, , opts]] = w.remote.named("launch");
  assert.equal(opts.baseCommit, FOLDER_HEAD);
  const own = (rules, id) => JSON.parse(JSON.stringify(rules).replaceAll(id, "SELF"));
  assert.deepEqual(own(opts.permission.slice(0, -1), job.childSessionID), own(plain.permission, plain.childSessionID));
  assert.equal(opts.permission.findLast((r) => ["*", "bash"].includes(r.permission)).action, "deny");
  await report(w, job, { git: { branch: `${job.name}-${job.id}`, baseSha: FOLDER_HEAD, headSha: FOLDER_HEAD, delivered: true, commits: 0 } });
  const res = await w.engine.continueJob(job.id, { prompt: "also the brief", sessionID: PARENT, architect: { mode: "build" } });
  const round = w.job(res.job.id);
  assert.equal(round.place.on, "machine");
  assert.deepEqual([round.architect.mode, round.architect.rootJobId], ["build", job.id]);
  assert.equal(w.sent[0].findLast((r) => r.permission === "agent_propose").action, "allow");
});

test("the Architect's task in a folder with no commit stays on the box", async () => {
  const w = handedOffWorld();
  const git = w.deps.gitRun;
  w.deps.gitRun = async (args) => {
    if (args.includes("rev-parse")) throw new Error("not a git repository");
    return git(args);
  };
  w.engine = w.newEngine();
  const job = await start(w, architectTask);
  assert.equal(job.place, undefined);
  assert.equal(w.remote.calls.length, 0);
});

test("a read-only task's result from a machine names no branch, no files and nothing kept there", async () => {
  const w = world();
  const job = await readOnMachine(w);
  assert.deepEqual([job.status, job.branch, job.filesChanged, job.place.note, job.place.onlyThere], ["done", null, null, undefined, false]);
  assert.equal(texts(w).length, 1);
});

test("a later round of a read-only machine task starts from the folder's commit of now", async () => {
  const w = world();
  const state = folder(w);
  const job = await readOnMachine(w);
  state.head = FOLDER_HEAD;
  const sent = sentRounds(w);
  const round = await follow(w, job.id);
  assert.equal(round.place.on, "machine");
  assert.deepEqual(sent.map((j) => [j.endHead, j.branch]), [[FOLDER_HEAD, `${job.name}-${job.id}-2`]]);
  assert.equal(round.branch, undefined, "there is no such branch on the box");
});

test("a later round the folder or the machine keeps returns to the folder, not to a new worktree", async () => {
  for (const why of ["dirty", "refused"]) {
    const w = world();
    const state = folder(w);
    const job = await readOnMachine(w);
    if (why === "dirty") state.status = "?? fresh.md\n";
    else w.remote.refuse = "the machine limit";
    const sends = w.calls.send.length;
    const round = await follow(w, job.id);
    assert.deepEqual([round.place, round.worktree, round.branch, round.executionDirectory, round.status], [undefined, null, null, REPO, "running"], why);
    assert.equal(w.remote.named("nextRound").length, why === "dirty" ? 0 : 1);
    assert.equal(w.calls.addWorktree.length, 0);
    assert.equal(w.calls.send.length, sends + 1);
    assert.match(w.calls.send.at(-1).text, /in the project's folder/);
    assert.doesNotMatch(w.calls.send.at(-1).text, /worktree|branch/);
  }
});

test("a follow-up of a read-only box task goes to a machine when the folder is clean, else stays", async () => {
  for (const status of ["", "?? fresh.md\n"]) {
    const w = world();
    const state = folder(w);
    const job = await readOnBox(w);
    state.status = status;
    const round = await follow(w, job.id);
    if (status) {
      assert.deepEqual([round.place, round.childSessionID], [undefined, job.childSessionID]);
      assert.equal(w.remote.named("nextRound").length, 0);
    } else {
      assert.equal(round.place?.on, "machine");
      assert.equal(round.worktree, null);
      const [[, , { text }]] = w.remote.named("nextRound");
      assert.match(text, COPY_SAID);
      assert.doesNotMatch(text, /[Cc]ommit your work|your branch/);
    }
    assert.equal(w.calls.addWorktree.length, 0);
  }
});

test("box full: a waiting read-only task starts on a machine only once its folder is clean", async () => {
  const w = fullBox(fakeRemote());
  const state = folder(w, { status: "?? draft.md\n" });
  const res = await ask(w, readOnly);
  await settled();
  assert.equal(w.job(res.job.id).status, "queued");
  assert.equal(w.remote.named("launch").length, 0);
  state.status = "";
  w.state.now += 10 * 60_000;
  await w.engine.startQueued();
  await settled();
  assert.equal(w.job(res.job.id).place?.on, "machine");
  nothingOnTheBox(w);
});

// ---- a generic job (no named agent): the box gives it no rules of its own, a machine never runs without any ----

const generic = { isolation: undefined };
const allows = (rules, permission) => rules.some((r) => r.permission === permission && r.action === "allow");
function neverWorld() {
  const w = handedOffWorld();
  w.deps.projectActions.listed = async () => PAGE;
  return w;
}

test("a generic job goes to a machine under the standard worktree rules and the user's Never list", async () => {
  const w = neverWorld();
  const job = await start(w, generic);
  assert.equal(job.place?.on, "machine");
  const [[, , { permission }]] = w.remote.named("launch");
  assert.deepEqual(permission[0], { permission: "*", pattern: "**", action: "deny" });
  for (const tool of ["bash", "edit", "read", "git_publish", "question"]) assert.ok(allows(permission, tool), tool);
  assert.ok(refuses(permission, "scripts/deploy-web.sh"), "the deploy Never holds");
  assert.deepEqual(job.permission, permission.slice(0, -1), "kept on the record, for its next rounds");
});

test("a generic job's own grants go to the machine as they are, never widened", async () => {
  const w = world();
  const grants = [{ permission: "*", pattern: "**", action: "deny" }, { permission: "read", pattern: "**", action: "allow" }];
  const job = await start(w, { ...generic, permission: grants });
  assert.equal(job.place?.on, "machine");
  assert.deepEqual(w.remote.named("launch")[0][2].permission.slice(0, -1), grants);
});

test("a generic job a machine turns down runs on the box with the session rules it has today: none", async () => {
  const w = world();
  w.remote.refuse = "the agent is not listed";
  const job = await start(w, generic);
  assert.deepEqual([job.place, job.worktree, job.permission], [undefined, "/wt/fix-the-bug", null]);
  assert.deepEqual(w.calls.create[0].permission.filter((r) => r.permission !== "question"), []);
});

/** A generic job that ran on the box (the machine turned it down), finished and clean. */
async function genericOnBox(w) {
  w.remote.refuse = "the machine limit";
  w.deps.listModels = async () => MODELS;
  w.engine = w.newEngine();
  const job = await start(w, { ...generic, model: CLAUDE });
  w.remote.refuse = null;
  w.timelines.set(job.childSessionID, [{ type: "user", id: job.launch.messageId }]);
  w.say(job.childSessionID, "Rewrote the tokenizer.");
  w.finish(job.childSessionID, "succeeded");
  await settleV2Job(w.job(job.id), w.deps);
  await settled();
  cleanWorktree(w, w.job(job.id));
  return w.job(job.id);
}

test("a follow-up of a generic box job goes to a machine on its branch, under the standard rules", async () => {
  const w = world();
  const job = await genericOnBox(w);
  const sent = sentRounds(w);
  const round = await follow(w, job.id);
  assert.equal(round.place?.on, "machine");
  assert.ok(allows(sent[0].permission, "bash"));
  assert.deepEqual(w.job(round.id).permission, sent[0].permission);
});

test("a generic job from before its rules could be told apart stays on the box, and its follow-up is not refused", async () => {
  const w = world();
  const job = await genericOnBox(w);
  delete w.job(job.id).noOwnRules;
  const round = await follow(w, job.id);
  assert.deepEqual([round.place, round.status, w.remote.named("nextRound").length], [undefined, "running", 0]);
});

// ---- the lead's `onBox`, and what follows a routine's run ----

test("onBox keeps a generic job on the box", async () => {
  const w = world();
  const job = await start(w, { ...generic, onBox: true });
  assert.deepEqual([job.place, job.worktree, w.remote.calls.length], [undefined, "/wt/fix-the-bug", 0]);
});

test("a follow-up with onBox brings a generic job back from its machine", async () => {
  const { remote, machines } = realRemote();
  machines.room = 1;
  const w = world({ remote });
  w.deps.listModels = async () => MODELS;
  w.engine = w.newEngine();
  const job = await start(w, { ...generic, model: CLAUDE });
  assert.equal(job.place?.on, "machine");
  await report(w, job);
  const res = await w.engine.continueJob(job.id, { prompt: "open the pull request", sessionID: PARENT, onBox: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  const round = w.job(res.job.id);
  assert.deepEqual([round.place, round.onBox, round.worktree, round.status], [undefined, true, "//repo-job-fix-the-bug", "running"]);
  assert.equal(machines.submits.length, 1, "only the first round went out");
});

test("a follow-up to a routine's run on the box stays there, read-only or with no agent", async () => {
  const routine = { routineId: "r", runId: "u" };
  for (const over of [readOnly, generic]) {
    const w = world();
    folder(w);
    w.remote.refuse = "a routine";
    w.deps.listModels = async () => MODELS;
    w.engine = w.newEngine();
    const job = await start(w, { ...over, routine, model: CLAUDE });
    w.remote.refuse = null;
    w.timelines.set(job.childSessionID, [{ type: "user", id: job.launch.messageId }]);
    w.say(job.childSessionID, "Shall I send it?");
    w.finish(job.childSessionID, "succeeded");
    await settleV2Job(w.job(job.id), w.deps);
    await settled();
    if (over === generic) cleanWorktree(w, w.job(job.id));
    const round = await follow(w, job.id, "Yes, send it");
    assert.deepEqual([round.place, round.onBox], [undefined, true]);
    assert.equal(w.remote.named("nextRound").length, 0);
  }
});

test("Manta's delivery folder doesn't keep a read-only task on the box; any other untracked file does", async (t) => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "folder-repo-")));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", repo, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "src", "a.js"), "a\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  await mkdir(join(repo, ".manta-deliver"));
  await writeFile(join(repo, ".manta-deliver", "note.md"), "delivered\n");
  const offered = async (directory) => {
    const w = world();
    w.deps.gitRun = (args) => gitRun(args);
    w.engine = w.newEngine();
    await start(w, { ...readOnly, parentDirectory: directory });
    return w.remote.named("launch").length;
  };
  // (asked from a subfolder too: the folder left out is the repository's top one)
  assert.equal(await offered(repo), 1);
  assert.equal(await offered(join(repo, "src")), 1);
  await writeFile(join(repo, "plan.md"), "draft\n");
  assert.equal(await offered(repo), 0);
  assert.equal(await offered(join(repo, "src")), 0);
});

test("a follow-up paused while a machine refused it, the box full, then counts as a box task", async () => {
  const { w, job, next } = await finishedWithBoxFull();
  w.remote.nextRound = async (round) => {
    assert.equal((await w.engine.pauseJob(round.id)).ok, true);
    return { accepted: false, why: "no machine in time" };
  };
  await followQueued(w, job.id);
  await w.engine.startQueued();
  await settled();
  const round = next();
  assert.deepEqual([round.status, round.noSlot, round.requeue], ["paused", undefined, undefined]);
  assert.equal(countsTowardCap({ ...round, status: "running" }), true);
});

test("a tracked task's temporary checkout is made under MANTA_WORKTREE_ROOT, and one made before it was set is still read", async (t) => {
  t.after(() => delete process.env.MANTA_WORKTREE_ROOT);
  const seen = [];
  const w = world();
  w.deps.requestDelivery = { afterJobEnded: async (j) => seen.push(j.executionDirectory) };
  w.engine = w.newEngine();
  const old = await start(w);
  const before = statePath("request-checkouts", old.id);
  Object.assign(w.job(old.id), { requestTracking: { operationId: "op" }, executionDirectory: before });
  process.env.MANTA_WORKTREE_ROOT = "/data/wt";
  await report(w, old);
  assert.ok(w.calls.git.includes(`-C ${REPO} worktree add -q --force --detach ${before} ${HEAD}`), "the record's own folder");
  assert.deepEqual([...new Set(seen)], [before]);

  const next = await start(w, { prompt: "another thing", taskBrief: "another thing" });
  const directory = `/data/wt/.manta-request-checkouts/${next.id}`;
  Object.assign(w.job(next.id), { requestTracking: { operationId: "op2" }, executionDirectory: directory });
  await report(w, next);
  assert.ok(w.calls.git.includes(`-C ${REPO} worktree add -q --force --detach ${directory} ${HEAD}`));
});

// ---- a follow-up of a machine task that is to run on the box while the box is full: in line, like a box task's ----

/** A task finished on a machine with everything delivered, then the box filled. */
async function deliveredWithBoxFull({ over } = {}) {
  const w = world();
  w.deps.listMessages = async () => [{ info: { id: "m1", role: "assistant" }, parts: [{ type: "text", text: "Rewrote the tokenizer." }] }];
  w.deps.deferSettlement = (sid) => sid.startsWith("ses_box"); // (the box's ten are not this test's)
  w.engine = w.newEngine();
  const job = await start(w);
  await report(w, job, over);
  fill(w);
  return { w, job, next: () => w.jobs.findLast((j) => j.continues === job.id) };
}
/** Only what a restart reads back is left. */
function restarted(w) {
  w.jobs.splice(0, w.jobs.length, ...JSON.parse(JSON.stringify(w.jobs)));
  w.engine = w.newEngine();
}
const started = (w) => w.calls.create.length + w.calls.send.length + w.calls.addWorktree.length;
const later = async (w) => {
  w.state.now += 6 * 60_000;
  await w.engine.startQueued();
  await settled();
};

test("box full: a machine task's follow-up kept on the box waits in line, survives a restart, then runs on its delivered branch with what was done", async () => {
  const { w, job, next } = await deliveredWithBoxFull();
  w.jobs.push({ ...boxTask("older"), status: "queued", launchState: "queued", waitReason: null, queuedAt: T0 - 1, onBox: true, prompt: "older", queued: { input: { onBox: true } } });
  const res = await followQueued(w, job.id, { onBox: true });
  assert.deepEqual([res.queued, res.position, res.job.id], [true, 2, next().id]);
  assert.deepEqual([next().status, next().onBox, w.job(job.id).supersededBy], ["queued", true, next().id]);
  const again = await followQueued(w, job.id, { onBox: true });
  assert.deepEqual([again.queued, again.job.id], [true, next().id], "the same call again is the same round");
  assert.equal(w.remote.named("remove").length, 0, "its conversation is still there to be summed up");

  w.jobs.splice(w.jobs.findIndex((j) => j.id === "boxolder"), 1);
  restarted(w);
  await w.engine.reconcileV2();
  await later(w);
  assert.deepEqual([next().status, started(w), w.remote.named("nextRound").length], ["queued", 0, 0], "no slot, and no machine is asked");

  await freeSlot(w);
  await settled();
  const round = next();
  assert.deepEqual([round.status, round.place, round.branch, round.requeue, rounds(w, job).length], ["running", undefined, "job/fix-the-bug", undefined, 1]);
  assert.ok(w.calls.git.some((c) => c.includes("worktree add") && c.endsWith(` ${round.worktree} ${round.branch}`)));
  assert.equal(w.calls.send.length, 1);
  assert.match(w.calls.send[0].text, /^also the lexer[\s\S]*Manta's box[\s\S]*Rewrote the tokenizer/);
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
  assert.equal(w.remote.named("nextRound").length, 0);
});

test("box full, a machine turns its task's follow-up down: it waits, and a machine may take it later under a new number", async () => {
  const { w, job, next } = await deliveredWithBoxFull();
  w.remote.refuse = "the machine limit";
  const res = await followQueued(w, job.id);
  assert.deepEqual([res.queued, res.position, next().status, rounds(w, job).length, started(w)], [true, 1, "queued", 1, 0]);
  await w.engine.startQueued();
  assert.equal(w.remote.named("nextRound").length, 1, "not asked again at once");
  await later(w);
  assert.deepEqual([next().status, next().queuedAt], ["queued", res.job.queuedAt], "refused again: the same place in line");

  w.remote.refuse = null;
  await later(w);
  assert.deepEqual(w.remote.named("nextRound").map((c) => c[1]), [2, 3, 4].map((n) => `${job.id}:${n}`));
  const round = next();
  assert.deepEqual([round.status, round.place.key, round.noSlot, round.requeue, rounds(w, job).length, started(w)], ["running", `${job.id}:4`, undefined, undefined, 1, 0]);
  assert.equal(onBox(w), DEFAULT_MAX_RUNNING_JOBS);
});

test("box full, a machine turns its task's follow-up down: the box runs it once a slot is free", async () => {
  const { w, job, next } = await deliveredWithBoxFull();
  w.remote.refuse = "the machine limit";
  await followQueued(w, job.id);
  await freeSlot(w);
  await settled();
  assert.deepEqual([next().status, next().place, w.calls.send.length, rounds(w, job).length], ["running", undefined, 1, 1]);
  assert.match(w.calls.send[0].text, /Rewrote the tokenizer/);
});

test("box full, work only on the machine: a follow-up is refused for that, never put in line", async () => {
  for (const [extra, says] of [[{ onBox: true }, /only on the machine/], [{}, /the machine limit; .*only on the machine/]]) {
    const { w, job } = await deliveredWithBoxFull({ over: UNSAVED });
    w.remote.refuse = "the machine limit";
    const res = await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT, queueIfFull: true, ...extra });
    assert.equal(res.ok, false);
    assert.match(res.error, says);
    assert.doesNotMatch(res.error, /the lead kept it/);
    assert.deepEqual([rounds(w, job).length, w.job(job.id).supersededBy, started(w)], [0, undefined, 0]);
  }
});

test("box full, a call that can't wait: the follow-up is refused because the box is full, and the task is as it was", async () => {
  const { w, job } = await deliveredWithBoxFull();
  const res = await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT, onBox: true });
  assert.deepEqual([res.ok, res.status, res.error], [false, 409, `couldn't send to the job: ${CAP_ERROR}`]);
  assert.deepEqual([rounds(w, job).length, w.job(job.id).supersededBy, w.remote.named("remove").length], [0, undefined, 0]);
});

test("a machine task's waiting follow-up can be stopped: the task is given back, and its next round asks under an unused number", async () => {
  const { w, job, next } = await deliveredWithBoxFull();
  w.remote.refuse = "the machine limit";
  await followQueued(w, job.id);
  const told = texts(w).length;
  assert.equal((await w.engine.stopJob(next().id)).ok, true);
  assert.deepEqual([rounds(w, job).length, w.job(job.id).supersededBy, texts(w).length], [0, undefined, told]);
  w.remote.refuse = null;
  await follow(w, job.id, "and the docs");
  assert.deepEqual(w.remote.named("nextRound").map((c) => c[1]), [`${job.id}:2`, `${job.id}:3`]);
});

test("box full: a machine task's follow-up stopped while its machine turns it down ends stopped, with one result", async () => {
  const { w, job, next } = await deliveredWithBoxFull();
  const told = texts(w).length;
  w.remote.nextRound = async (round) => {
    assert.equal((await w.engine.stopJob(round.id)).ok, true);
    return { accepted: false, why: "no machine in time" };
  };
  await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT, queueIfFull: true });
  await settled();
  assert.deepEqual([next().status, next().requeue, texts(w).length - told, started(w)], ["stopped", undefined, 1, 0]);
});

test("box full: a machine task's follow-up cut off by a restart while it is being placed goes in line, once", async () => {
  for (const extra of [{}, { onBox: true }]) {
    const { w, job, next } = await deliveredWithBoxFull();
    w.remote.refuse = "the machine limit";
    const restart = killAt(w, (jobs) => jobs.some((j) => j.continues && j.status === "queued"));
    await w.engine.continueJob(job.id, { prompt: "more", sessionID: PARENT, queueIfFull: true, ...extra }).catch(() => {});
    assert.deepEqual([next().status, next().launchState], ["running", "creating"]);
    restart();
    restarted(w);
    await w.engine.reconcileV2();
    await settled();
    assert.deepEqual([next().status, rounds(w, job).length, started(w)], ["queued", 1, 0], JSON.stringify(extra));
    await freeSlot(w);
    await settled();
    assert.deepEqual([next().status, next().place, rounds(w, job).length, w.calls.send.length], ["running", undefined, 1, 1]);
  }
});

test("a machine task's waiting follow-up keeps its place when the box can't read its session at the start", async () => {
  const { w, job, next } = await deliveredWithBoxFull();
  await followQueued(w, job.id, { onBox: true });
  const { readSession } = w.deps;
  w.deps.readSession = async () => ({ state: "unknown" });
  w.engine = w.newEngine();
  await freeSlot(w);
  assert.deepEqual([next().status, rounds(w, job).length, started(w)], ["queued", 1, 0]);
  assert.match(next().startUnanswered, /couldn't read/);
  w.deps.readSession = readSession;
  w.engine = w.newEngine();
  await later(w);
  assert.deepEqual([next().status, w.calls.send.length], ["running", 1]);
});

test("a box task's follow-up a machine turned down, the box full by then, waits in line instead of being refused", async () => {
  const { w, job } = await finishedOn("box");
  const sends = w.calls.send.length;
  w.remote.nextRound = async () => (fill(w), { accepted: false, why: "the machine limit" });
  const res = await followQueued(w, job.id);
  const round = () => w.job(res.job.id);
  assert.deepEqual([res.queued, round().status, round().place, round().worktree, w.calls.send.length - sends], [true, "queued", undefined, job.worktree, 0]);
  w.remote.nextRound = async () => ({ accepted: false, why: "the machine limit" });
  await freeSlot(w);
  await settled();
  assert.deepEqual([round().status, round().childSessionID, round().worktree, w.calls.send.length - sends, rounds(w, job).length], ["running", job.childSessionID, job.worktree, 1, 1]);
});

test("box full: a tracked machine task's follow-up holds nothing of its request while it waits, and is recorded once it runs", async () => {
  const { w, job, next } = await deliveredWithBoxFull();
  const held = new Set();
  let n = 0;
  w.deps.requestDelivery = {
    afterJobEnded: async () => {},
    reserveRound: () => (held.add(`op${++n}`), { requestTracking: { operationId: `op${n}`, request: {} }, inputHash: "h" }),
    jobPrepared: async () => {},
    releaseRound: (op) => held.delete(op),
    queuedStarted: () => {},
  };
  Object.assign(w.job(job.id), { requestTracking: { operationId: "op", request: {} } });
  w.engine = w.newEngine();
  w.remote.refuse = "the machine limit";
  await followQueued(w, job.id);
  assert.deepEqual([next().status, next().requestTracking, n, held.size], ["queued", undefined, 1, 0]);
  await freeSlot(w);
  await settled();
  assert.deepEqual([next().status, next().requestTracking?.operationId, [...held]], ["running", "op2", ["op2"]]);
});

// ---- while the box still tries to fetch the files by itself, and what it finds ----

const TRIES_AGAIN = { retry: true, keptUntil: KEPT_UNTIL, note: machineNote.note };

test("while a try is still to come the lead is told so, with the workspace's date; without one nothing is promised", async () => {
  assert.equal(await saidOfFiles(inNoCommit("a", "b"), TRIES_AGAIN), "2 files are in no commit (a, b). Not saved yet: Manta tries again by itself; its workspace is kept until 2027-01-05.");
  // lost contact: nobody could look, so only the machine's own note is there
  assert.equal(await saidOfFiles({ uncommitted: undefined }, TRIES_AGAIN), `${machineNote.note} Not saved yet: Manta tries again by itself.`);
  const left = { count: 1, files: [{ path: "dump.bin", bytes: 2048 }] };
  assert.equal(
    await saidOfFiles({ ...inNoCommit("a", "dump.bin"), ...whole, left }, TRIES_AGAIN),
    `1 of 2 files is saved on the box until 2027-01-28. Not saved yet: dump.bin (2 KB). Manta tries again by itself; its workspace is kept until 2027-01-05. ${IGNORED}`,
  );
  // saved whole: nothing is left to try for
  assert.equal(await saidOfFiles({ ...inNoCommit("a"), ...whole }, TRIES_AGAIN), `The file it left is saved on the box until 2027-01-28; a follow-up starts with it. ${IGNORED}`);
  assert.doesNotMatch(await saidOfFiles(inNoCommit("a"), machineNote), /tries again/);
});

/** A task on a machine that ended with a file not saved and a try still to come, its result already posted. */
async function endedUnsaved() {
  const w = world();
  const job = await start(w);
  await report(w, job, { git: { ...result().git, ...inNoCommit("a") }, ...TRIES_AGAIN });
  assert.equal(w.job(job.id).completionDelivery, "delivered");
  return { w, job, key: w.job(job.id).place.key };
}

test("a late success updates the task's record and posts nothing", async () => {
  const { w, job, key } = await endedUnsaved();
  await w.engine.remoteRescued(key, { outcome: "saved", sha: "c".repeat(40), commitsElsewhere: false, deleteAt: KEPT_UNTIL });
  const now = w.job(job.id);
  assert.match(now.place.note, /^Manta has since saved what this task left: saved on the box at `c{40}` /);
  assert.equal(now.place.onlyThere, false);
  assert.equal(texts(w).length, 1, "only the result itself");
});

test("a final failure is told to the chat once, however often the news comes", async () => {
  const { w, job, key } = await endedUnsaved();
  const news = { outcome: "failed", left: 2, deleteAt: KEPT_UNTIL };
  await w.engine.remoteRescued(key, news);
  await w.engine.remoteRescued(key, news);
  const posts = w.calls.synth.slice(1);
  assert.equal(new Set(posts.map((p) => p.body.id)).size, 1, "one message: the same id each time");
  assert.equal(posts[0].body.text, `[background job "${job.name}": unsaved work]\n\nManta tried again by itself and couldn't save everything this task left. 2 of its files are still only there. What is missing is deleted with its workspace on 2027-01-05, unless the task is continued first.`);
  assert.doesNotMatch(w.job(job.id).place.note, /tries again/);
});
