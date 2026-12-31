// The box fetches what an ended task's machine still holds: the coordinator's real process over the fake Freestyle, with the script
// that goes to the machine run on a real folder with real Git.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readFreestyleSandbox } from "../../server/sandboxes.mjs";
import { KNOWS } from "../../shared/workerProtocol/knows.mjs";
import { createGit } from "../../worker/git.mjs";
import { createBox, LOGIN, until } from "./rig.mjs";

const LONG = { timeout: 90_000 };
const HOURS = 3_600_000;
const run = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const stateFile = (box) => join(box.dir, "machines.json");
const state = (box) => JSON.parse(readFileSync(stateFile(box), "utf8"));
const record = (box) => Object.values(state(box).machines)[0];
const fetches = (box) => box.machineLog().filter((l) => l.op === "fetch").length;
const paused = (box) => until(() => box.vms()[0]?.state === "paused" && record(box).state === "paused" && !record(box).fetching);
const saved = (box) => run(box.repo, "for-each-ref", "--format=%(objectname)", "refs/manta/kept/j1");
const savedFile = (box, path) => execFileSync("git", ["-C", box.repo, "show", `refs/manta/kept/j1:${path}`]);
const listed = async (box, { paused: taskPaused = false, now = Date.now } = {}) =>
  (await readFreestyleSandbox({ settings: () => null, settingsFileThere: () => false, keyCopy: join(box.dir, "none"), publicUrl: () => "", stateFile: stateFile(box), live: async () => null, taskOf: async () => ({ title: "t", project: "p", paused: taskPaused }), now, log: () => {} })).unsaved.count;

/** What is on the machine's disk: the project at the task's base, on the task's branch, with what `plant` leaves in it. */
function sandbox(box, vmId, plant = (dir) => writeFileSync(join(dir, "left.bin"), Buffer.from([0, 1, 2, 255, 10, 13]))) {
  const dir = join(box.dir, "sandbox", vmId);
  mkdirSync(join(box.dir, "sandbox"), { recursive: true });
  rmSync(dir, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", box.repo, dir]);
  run(dir, "checkout", "-q", "-b", "task/j1", box.baseSha);
  plant(dir);
  return dir;
}

/** `j1` ends with a file in no commit that its worker (of an older release: it saves nothing) left there. */
async function ended(t, { plant, settings, git = {}, knows = null } = {}) {
  const box = await createBox(t, { settings });
  box.knows = knows;
  await box.ready();
  await box.submit();
  box.finishGit = { uncommitted: { count: 1, paths: ["left.bin"] }, ...git };
  await (await box.worker()).end("j1", 1);
  await until(() => box.results.length === 1);
  await paused(box);
  await until(() => box.sql("select count(*) as n from result where delivered = 0")[0].n === 0);
  box.finishGit = null;
  const [vm] = box.vms();
  sandbox(box, vm.id, plant);
  return { box, vm };
}
const tried = async (box, n) => {
  await box.sweep();
  await until(() => fetches(box) === n);
  await until(() => !record(box).fetching);
  await paused(box);
};
/** An hour later, as far as the machine's record tells; the coordinator starts again, and sweeps as it does at each start. */
async function changed(box, change) {
  const data = state(box);
  change(Object.values(data.machines)[0]);
  writeFileSync(stateFile(box), JSON.stringify(data));
  await box.kill();
}
const anHourLater = (rec) => (rec.rescue.at -= HOURS);

test("saved at the first try: the file is on the box, the machine goes the short time, the task is not listed, and the server is told", LONG, async (t) => {
  const { box, vm } = await ended(t);
  assert.equal(box.results[0].retry, true, "the result says a try is still to come");
  assert.equal(await listed(box), 0, "not listed while Manta still tries by itself");
  await tried(box, 1);
  await until(() => box.rescued.length === 1);
  assert.deepEqual([...savedFile(box, "left.bin")], [0, 1, 2, 255, 10, 13]);
  const rec = record(box);
  assert.deepEqual([rec.keep, rec.rescue.done, rec.rescue.tries], [false, "saved", 1]);
  assert.ok(rec.deleteAt <= Date.now() + 4 * HOURS);
  assert.equal(await listed(box, { now: () => Date.now() + 3 * HOURS }), 0);
  assert.deepEqual([box.rescued[0].key, box.rescued[0].outcome, box.rescued[0].sha, box.rescued[0].commitsElsewhere], ["j1:1", "saved", saved(box), false]);
  // the worker was never started for it
  assert.equal(box.machineLog().filter((l) => l.op === "start" && l.vmId === vm.id).length, 0);
  await box.sweep();
  assert.equal(fetches(box), 1, "and never again");
});

test("a sandbox paused by an older release (no end time, nothing of a fetch in its record) is fetched too", LONG, async (t) => {
  const { box } = await ended(t);
  await changed(box, (rec) => delete rec.endedAt);
  await until(() => fetches(box) === 1);
  await until(() => record(box).rescue?.done === "saved");
  assert.ok(saved(box));
});

test("failed once, saved at the second try an hour later", LONG, async (t) => {
  const { box, vm } = await ended(t);
  rmSync(join(box.dir, "sandbox", vm.id), { recursive: true }); // nothing to look through
  await tried(box, 1);
  assert.deepEqual([record(box).keep, record(box).rescue.done, saved(box)], [true, undefined, ""]);
  assert.equal(record(box).rescue.why, "no code in its folder");
  assert.equal(await listed(box), 0);
  sandbox(box, vm.id);
  await box.sweep();
  assert.equal(fetches(box), 1, "not before an hour has passed");
  await changed(box, anHourLater);
  await until(() => record(box).rescue?.done === "saved");
  assert.equal(record(box).rescue.tries, 2);
  assert.ok(saved(box));
});

test("failed twice: listed, told once, kept its 7 days, and no third try", LONG, async (t) => {
  const { box, vm } = await ended(t);
  const { deleteAt } = record(box);
  rmSync(join(box.dir, "sandbox", vm.id), { recursive: true });
  await tried(box, 1);
  await changed(box, anHourLater);
  await until(() => record(box).rescue?.done === "failed");
  await paused(box);
  await until(() => box.rescued.length === 1);
  assert.equal(await listed(box), 1);
  assert.equal(await listed(box, { paused: true }), 0, "a paused task isn't listed as ended");
  assert.deepEqual([box.rescued[0].outcome, record(box).keep, record(box).deleteAt], ["failed", true, deleteAt]);
  await box.sweep();
  await box.kill();
  await box.sweep();
  assert.deepEqual([fetches(box), box.rescued.length, record(box).rescue.tries], [2, 1, 2]);
});

test("a partial save isn't treated as whole: what fits is on the box, the machine stays", LONG, async (t) => {
  const { box } = await ended(t, {
    plant(dir) {
      writeFileSync(join(dir, "small.txt"), "kept\n");
      // over the 200 MB a save takes; a hole, so it costs no disk
      execFileSync("truncate", ["-s", "210M", join(dir, "dump.bin")]);
    },
  });
  await tried(box, 1);
  assert.equal(savedFile(box, "small.txt").toString(), "kept\n");
  assert.deepEqual([record(box).keep, record(box).rescue.done], [true, undefined]);
  await changed(box, anHourLater);
  await until(() => record(box).rescue?.done === "failed");
  await until(() => box.rescued.length === 1);
  assert.deepEqual([box.rescued[0].outcome, box.rescued[0].left, record(box).rescue.why], ["failed", 1, "1 of its files could not be saved"]);
});

test("commits the box doesn't have are saved, and the machine stays for them", LONG, async (t) => {
  const { box } = await ended(t, {
    git: { commits: 1, delivered: false },
    plant(dir) {
      writeFileSync(join(dir, "c.txt"), "c\n");
      run(dir, "add", "c.txt");
      run(dir, "-c", "user.name=n", "-c", "user.email=e@x", "commit", "-qm", "c");
    },
  });
  await tried(box, 1);
  assert.equal(savedFile(box, "c.txt").toString(), "c\n");
  assert.deepEqual([record(box).keep, record(box).rescue.done], [true, "saved"]);
  assert.equal(await listed(box, { now: () => Date.now() + 25 * HOURS }), 0);
});

test("over the daily limit it waits and spends no try; listed after a day; fetched once there is room", LONG, async (t) => {
  const projects = { "proj-1": { setup: "true" } };
  const { box } = await ended(t);
  await box.link.settings({ projects, maxMachines: 3, dailyUsd: 0.000001 });
  await box.sweep();
  await box.sweep();
  assert.deepEqual([fetches(box), record(box).rescue, box.vms()[0].state], [0, undefined, "paused"]);
  assert.equal(await listed(box), 0);
  assert.equal(await listed(box, { now: () => Date.now() + 25 * HOURS }), 1, "no try could be made for a day");
  await box.link.settings({ projects, maxMachines: 3, dailyUsd: 30 });
  await tried(box, 1);
  assert.equal(record(box).rescue.done, "saved");
});

test("the key removed: nothing is tried; put back: fetched", LONG, async (t) => {
  const dir = join(tmpdir(), `dev-mantaui-rescue-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [keyFile, usedKeyFile] = [join(dir, "key"), join(dir, "key.used")];
  writeFileSync(keyFile, "MARKER-key-A");
  const box = await createBox(t, { machines: { keyFile, usedKeyFile } });
  await box.ready();
  await box.submit();
  box.finishGit = { uncommitted: { count: 1, paths: ["left.bin"] } };
  await (await box.worker()).end("j1", 1);
  await until(() => box.results.length === 1);
  await paused(box);
  box.finishGit = null;
  sandbox(box, box.vms()[0].id);
  rmSync(keyFile);
  await box.sweep().catch(() => {});
  await box.sweep().catch(() => {});
  assert.deepEqual([fetches(box), record(box).rescue], [0, undefined]);
  writeFileSync(keyFile, "MARKER-key-A");
  await tried(box, 1);
  assert.equal(record(box).rescue.done, "saved");
});

test("a follow-up arriving during a fetch goes first: the fetch is given up, no try counted, and the round runs on that machine", LONG, async (t) => {
  const { box, vm } = await ended(t);
  box.control({ hold: "writeFile" });
  await box.sweep();
  await until(() => box.machineLog().some((l) => l.op === "held"));
  const next = box.submit("j1", 2);
  await until(() => Object.keys(state(box).machines)[0] === "j1:2");
  box.control({});
  assert.deepEqual(await next, { ok: true, key: "j1:2", fresh: false });
  assert.deepEqual(box.vms().map((v) => [v.id, v.state]), [[vm.id, "running"]]);
  assert.deepEqual([record(box).rescue, record(box).fetching, fetches(box), saved(box)], [undefined, undefined, 0, ""]);
});

test("a restart in the middle of a try: the machine is paused again, the try counts, and the second one saves", LONG, async (t) => {
  const { box } = await ended(t);
  const { deleteAt } = record(box);
  box.control({ hold: "writeFile" });
  await box.sweep();
  await until(() => box.machineLog().some((l) => l.op === "held"));
  assert.equal(box.vms()[0].state, "running");
  await box.kill();
  box.control({});
  await paused(box);
  assert.deepEqual([record(box).rescue.tries, record(box).keep, record(box).deleteAt], [1, true, deleteAt]);
  await changed(box, anHourLater);
  await until(() => record(box).rescue?.done === "saved");
  assert.equal(record(box).rescue.tries, 2);
});

test("an error on the way pauses the machine again, and its folder of the fetch is removed", LONG, async (t) => {
  const { box } = await ended(t);
  box.control({ fail: { writeFile: "the machine stopped answering MARKER-output" } });
  await box.sweep();
  await until(() => record(box).rescue?.tries === 1 && !record(box).fetching);
  await paused(box);
  assert.equal(record(box).keep, true);
  assert.ok(box.account().vms.find((v) => v.slug.includes("-task-")).execs.some((e) => /^pkill .*rm -rf \/var\/tmp\/manta-rescue$/.test(e.command)));
  assert.match(record(box).rescue.why, /^sending the saving script failed after \d+ s \(Error\)$/);
  assert.match(box.logs.join("\n"), /not wholly saved \(try 1 of 2\): sending the saving script failed after/);
  assert.doesNotMatch(box.logs.join("\n"), /MARKER-output/);
});

test("a restart after the machine's own time cap paused it mid-try: it no longer counts as running", LONG, async (t) => {
  const { box } = await ended(t);
  box.control({ hold: "writeFile" });
  await box.sweep();
  await until(() => box.machineLog().some((l) => l.op === "held"));
  const account = box.account();
  account.vms.find((v) => v.slug.includes("-task-")).state = "paused";
  writeFileSync(join(box.dir, "account.json"), JSON.stringify(account));
  await box.kill();
  box.control({});
  await until(() => !record(box).fetching);
  assert.equal((await box.link.capacity()).machines, 0);
});

test("another task's follow-up takes the place a fetch holds: the fetch is given up and spends no try", LONG, async (t) => {
  const { box, vm } = await ended(t);
  // a second task, ended with nothing left
  await box.submit("j2");
  await until(() => box.vms().length === 2);
  await (await box.worker(box.vms().find((v) => v.id !== vm.id).id)).end("j2", 1);
  await until(() => box.results.length === 2);
  await until(() => box.vms().every((v) => v.state === "paused"));
  await box.link.settings({ projects: { "proj-1": { setup: "true" } }, maxMachines: 1, dailyUsd: 30 });
  box.control({ hold: "writeFile" });
  await box.sweep();
  await until(() => box.machineLog().some((l) => l.op === "held"));
  const next = box.submit("j2", 2);
  await until(() => Object.keys(state(box).machines).includes("j2:2"));
  box.control({});
  assert.equal((await next).ok, true);
  const first = Object.values(state(box).machines).find((r) => r.runKey === "j1:1");
  assert.deepEqual([first.rescue, first.fetching, first.keep, box.vms().find((v) => v.id === vm.id).state], [undefined, undefined, true, "paused"]);
});

test("while the account takes nothing, it waits and spends no try", LONG, async (t) => {
  const { box } = await ended(t);
  box.control({ fail: { createVm: { status: 429, code: "LIMIT_EXCEEDED" } } });
  await box.submit("j2").catch(() => {});
  box.control({});
  assert.equal((await box.link.capacity()).blocked, "full");
  await box.sweep();
  await box.sweep();
  assert.deepEqual([fetches(box), record(box).rescue], [0, undefined]);
  // (the pause is in memory: a start of the coordinator ends it)
  await box.kill();
  await until(() => record(box).rescue?.done === "saved");
});

// ---- what must never end as "nothing left" ----

const commitIn = (dir, name) => {
  writeFileSync(join(dir, name), `${name}\n`);
  run(dir, "add", name);
  run(dir, "-c", "user.name=n", "-c", "user.email=e@x", "commit", "-qm", name);
  return run(dir, "rev-parse", "HEAD");
};
const LIMIT = 7 * 24 * HOURS;
const kept7 = (box) => record(box).keep === true && record(box).deleteAt > Date.now() + LIMIT - HOURS;

test("a task branch that is gone is not a clean workspace: kept 7 days, never 'nothing left'", LONG, async (t) => {
  const { box } = await ended(t, {
    plant(dir) {
      commitIn(dir, "draft.txt");
      run(dir, "checkout", "-q", "-B", "other", "HEAD~1");
      run(dir, "branch", "-q", "-D", "task/j1");
    },
  });
  await tried(box, 1);
  assert.equal(record(box).rescue.why, "the task's own branch is gone from the machine");
  assert.deepEqual([record(box).rescue.done, kept7(box)], [undefined, true]);
});

test("a task branch that is gone, with a file left too: the file is saved and the machine still stays", LONG, async (t) => {
  const { box } = await ended(t, {
    plant(dir) {
      run(dir, "checkout", "-q", "-B", "other");
      run(dir, "branch", "-q", "-D", "task/j1");
      writeFileSync(join(dir, "left.bin"), "x\n");
    },
  });
  await tried(box, 1);
  assert.equal(savedFile(box, "left.bin").toString(), "x\n");
  assert.deepEqual([record(box).rescue.done, kept7(box)], [undefined, true]);
});

test("commits the result called undelivered and that the workspace no longer shows are not 'nothing left'", LONG, async (t) => {
  const { box } = await ended(t, { git: { commits: 1, delivered: false, headSha: "d".repeat(40), uncommitted: { count: 0, paths: [] } }, plant: () => {} });
  await tried(box, 1);
  assert.equal(record(box).rescue.why, "commits that never reached the box are not in its folder");
  assert.deepEqual([record(box).rescue.done, kept7(box)], [undefined, true]);
});

test("an ordinary folder that was looked through and is clean ends as nothing left", LONG, async (t) => {
  const { box } = await ended(t, { plant: () => {} });
  await tried(box, 1);
  assert.deepEqual([record(box).rescue.done, record(box).keep, saved(box)], ["saved", false, ""]);
});

test("commits of a side branch are saved", LONG, async (t) => {
  let side;
  const { box } = await ended(t, {
    plant(dir) {
      run(dir, "checkout", "-q", "-b", "side");
      side = commitIn(dir, "side.txt");
      run(dir, "checkout", "-q", "task/j1");
    },
  });
  await tried(box, 1);
  assert.equal(record(box).rescue.done, "saved");
  assert.ok(run(box.repo, "rev-list", "--parents", "-n", "1", `${saved(box)}^2`).split(" ").includes(side));
});

// ---- a save made while this one was on its way stays the one follow-ups load ----

for (const [what, before, during] of [
  ["changed", true, "other"],
  ["removed", true, ""],
  ["newly created", false, "other"],
  ["unchanged", true, null],
]) {
  test(`the saved state ${what} while the bundle is on its way`, LONG, async (t) => {
    const { box } = await ended(t);
    const ref = "refs/manta/kept/j1";
    /** A saved state shaped as the box's own: parents HEAD and the index's commit. */
    const state_ = (note) => {
      const commitTree = (...parents) => run(box.repo, "-c", "user.name=n", "-c", "user.email=e@x", "commit-tree", `${box.baseSha}^{tree}`, ...parents.flatMap((p) => ["-p", p]), "-m", note);
      return commitTree(box.baseSha, commitTree(box.baseSha));
    };
    const [older, other] = [state_("older"), state_("other")];
    // (dated before the task ended, as an earlier round's is)
    if (before) run(box.repo, "update-ref", ref, older);
    const data = state(box);
    Object.values(data.machines)[0].endedAt = Date.now() + HOURS;
    writeFileSync(stateFile(box), JSON.stringify(data));
    await box.kill();
    box.control({ hold: "stream" });
    await box.sweep();
    await until(() => box.machineLog().some((l) => l.op === "held"));
    if (during === "other") run(box.repo, "update-ref", ref, other);
    else if (during === "") run(box.repo, "update-ref", "-d", ref);
    box.control({});
    await until(() => record(box).rescue?.tries === 1 && !record(box).fetching);
    await paused(box);
    if (during === null) assert.equal(savedFile(box, "left.bin").length, 6);
    else assert.equal(saved(box), during === "" ? "" : other);
    assert.equal(record(box).rescue.done, during === null ? "saved" : undefined);
  });
}

test("placement sees the place a fetch holds as free, and a new task gets it", LONG, async (t) => {
  const { box, vm } = await ended(t);
  await box.link.settings({ projects: { "proj-1": { setup: "true" } }, maxMachines: 1, dailyUsd: 30 });
  const before = (await box.link.capacity()).spentUsd;
  box.control({ hold: "writeFile" });
  await box.sweep();
  await until(() => box.machineLog().some((l) => l.op === "held"));
  const during = await box.link.capacity();
  assert.equal(during.machines, 0);
  assert.ok(Math.abs(during.spentUsd - before) < 0.005, `the fetch's ten minutes are not counted against a task: ${before} → ${during.spentUsd}`);
  const next = box.submit("j2", 1);
  await until(() => Object.keys(state(box).machines).includes("j2:1"));
  box.control({});
  const answer = await next;
  assert.equal(answer.ok, true, JSON.stringify(answer) + box.logs.join("\n"));
  await until(() => !record(box).fetching);
  assert.deepEqual([record(box).rescue, box.vms().find((v) => v.id === vm.id).state, (await box.link.capacity()).machines], [undefined, "paused", 1]);
});

// ---- a follow-up that goes back to the folder the save was taken from ----

/** A follow-up of `j1` offered the saved state, as the server offers it. → the parameters its worker got */
async function followUp(box, attempt) {
  const params = box.params("j1", attempt);
  params.workdir.kept = { sha: saved(box), head: box.baseSha };
  assert.equal((await box.link.submit({ jobId: "j1", attempt, params, login: LOGIN })).ok, true);
  const worker = await box.worker();
  const given = () => [...worker.tasks.values()].find((a) => a.attempt === attempt && a.params);
  await until(given);
  return given().params;
}

for (const [age, knows] of [["a current", [...KNOWS]], ["an older", null]]) test(`${age} worker's follow-up in the rescued folder is given nothing to apply and reports the files there; after a deletion it ends clean`, LONG, async (t) => {
  const { box, vm } = await ended(t, { knows });
  await tried(box, 1);
  const folder = join(box.dir, "sandbox", vm.id);
  const params = await followUp(box, 2);
  const real = createGit({ repo: folder, api: async () => assert.fail("nothing is fetched"), tmp: join(box.dir, "tmp") });
  const out = await real.checkout({ jobId: "j1", attempt: 2, workdir: params.workdir });
  assert.equal(out.restored, undefined, "nothing applied, and no failure to report");
  assert.equal(params.workdir.kept, undefined);
  rmSync(join(folder, "left.bin")); // the follow-up deletes it
  await (await box.worker()).end("j1", 2);
  await until(() => box.results.length === 2);
  assert.deepEqual([box.results[1].git.restored, box.results[1].git.uncommitted.count], ["there", 0]);
});

test("a follow-up whose preparation failed says nothing of the files, and the next one still gets none to apply", LONG, async (t) => {
  const { box } = await ended(t, { knows: [...KNOWS] });
  await tried(box, 1);
  box.prepareFails = "the install failed";
  await followUp(box, 2);
  await until(() => box.results.length === 2);
  assert.equal(box.results[1].git?.restored, undefined);
  box.prepareFails = null;
  await paused(box);
  assert.equal((await followUp(box, 3)).workdir.kept, undefined);
});

test("a state saved after the rescue is given to the follow-up as usual", LONG, async (t) => {
  const { box } = await ended(t, { knows: [...KNOWS] });
  await tried(box, 1);
  const newer = run(box.repo, "-c", "user.name=n", "-c", "user.email=e@x", "commit-tree", `${box.baseSha}^{tree}`, "-p", box.baseSha, "-m", "newer");
  run(box.repo, "update-ref", "refs/manta/kept/j1", newer);
  assert.equal((await followUp(box, 2)).workdir.kept.sha, newer);
});

test("what the Servers page lists: tries used up, or no try possible for a day since the end or the last one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-listed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const ago = (hours) => now - hours * HOURS;
  for (const [what, over, paused, expected] of [
    ["none yet, just ended", { endedAt: ago(1) }, false, 0],
    ["none possible for a day", { endedAt: ago(25) }, false, 1],
    ["one just failed", { endedAt: ago(25), rescue: { tries: 1, at: ago(1) } }, false, 0],
    ["the next blocked for a day", { endedAt: ago(30), rescue: { tries: 1, at: ago(25) } }, false, 1],
    ["used up", { endedAt: ago(2), rescue: { tries: 2, at: ago(1), done: "failed" } }, false, 1],
    ["saved", { endedAt: ago(30), rescue: { tries: 1, at: ago(29), done: "saved" } }, false, 0],
    ["a paused task", { endedAt: ago(30), rescue: { tries: 2, at: ago(29), done: "failed" } }, true, 0],
  ]) {
    const file = join(dir, "machines.json");
    writeFileSync(file, JSON.stringify({ machines: { "j1:1": { state: "paused", keep: true, deleteAt: now + HOURS, ...over } }, builds: {} }));
    assert.equal(await listed({ dir }, { paused, now: () => now }), expected, what);
  }
});
