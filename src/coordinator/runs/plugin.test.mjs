// Seam 1 of docs/proposals/v3-briefs/M1-F-split.md, asked over the link as the server does, of the coordinator's real process.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { keyHash } from "../machines/account.mjs";
import { readFreestyleSandbox } from "../../server/sandboxes.mjs";
import { hourlyUsd } from "../machines/spend.mjs";
import { createRemoteJobs } from "./remoteJobs.mjs";
import { createBox, LOGIN, until } from "./rig.mjs";
import { leftOnlyThere } from "./recovery.mjs";
import { keepNamedFiles } from "../../server/promptAttachments.mjs";
import { createKeptWork } from "../../server/keptWork.mjs";
import { stateHome, uploadRoot } from "../../shared/paths.mjs";
import { startWorker } from "../../worker/index.mjs";
import { fakeEngine, fakeRunner } from "../../worker/testRunner.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LONG = { timeout: 60_000 };
const running = (box) => until(() => box.events.some((e) => e.type === "run" && e.status === "running"));
/** A box with a ready snapshot and `j1` submitted. → the box, and the answer */
async function submittedBox(t) {
  const box = await createBox(t);
  await box.ready();
  return { box, first: await box.submit() };
}
/** The task's turn ends and the server has its `count`th result. */
async function endRound(box, attempt = 1, { count = attempt, ...how } = {}) {
  await (await box.worker()).end("j1", attempt, how);
  await until(() => box.results.length === count);
}
/** Freestyle stops answering `op`; `start` gets as far as that. → `{ pending }`: what `start` will end with */
async function heldAt(box, op, start) {
  box.control({ hold: op });
  const pending = start().catch((e) => e);
  await until(() => box.machineLog().some((l) => l.op === "held"));
  return { pending };
}

test("prepare answers at once and builds in the background; capacity counts the machines and what the day can come to", LONG, async (t) => {
  const box = await createBox(t);
  const source = { projectId: "proj-1", repoDir: box.repo };
  assert.deepEqual(await box.link.prepare(source), { ready: false });
  assert.deepEqual(await box.link.prepare(source), { ready: false });
  await box.ready();
  assert.equal(box.account().creates.length, 1, "one build, no task machine");
  assert.equal(box.vms().length, 0);
  const before = await box.link.capacity();
  assert.equal(before.machines, 0);
  assert.equal((await box.submit()).ok, true);
  const after = await box.link.capacity();
  assert.equal(after.machines, 1);
  assert.ok(before.spentUsd > 0.1, `one more machine is counted: ${before.spentUsd}`);
  // the default machine, for the task's one hour and the 15 minutes of margin
  const cap = hourlyUsd({ cpu: 2, memoryGiB: 4, storageGiB: 32 }) * 1.25;
  assert.ok(Math.abs(after.spentUsd - before.spentUsd - cap) < 0.001, `the open machine counts up to its cap: ${before.spentUsd} → ${after.spentUsd}`);
});

test("capacity for a project counts one more machine of that project's size, not of the cheapest one", LONG, async (t) => {
  const box = await createBox(t, { settings: { projects: { "proj-1": { setup: "true" }, "proj-2": { setup: "true", cpu: 8, memoryGiB: 16 } } } });
  await box.ready("proj-1");
  await box.ready("proj-2");
  // a task's usual time limit and margin: 4 h 15 min; nothing is open, so the whole difference is the machine's size
  const extra = (hourlyUsd({ cpu: 8, memoryGiB: 16, storageGiB: 64 }) - hourlyUsd({ cpu: 2, memoryGiB: 4, storageGiB: 32 })) * 4.25;
  const [any, small, large] = await Promise.all([box.link.capacity(), box.link.capacity("proj-1"), box.link.capacity("proj-2")]);
  assert.ok(Math.abs(large.spentUsd - any.spentUsd - extra) < 0.001, `proj-2 counts its own size: ${any.spentUsd} → ${large.spentUsd}`);
  assert.ok(Math.abs(small.spentUsd - any.spentUsd) < 0.001, `proj-1 is the cheapest: ${any.spentUsd} → ${small.spentUsd}`);
});

test("submit without a snapshot: refused, nothing stored, nothing built", LONG, async (t) => {
  const box = await createBox(t);
  assert.deepEqual(await box.submit(), { ok: false, code: "no-snapshot", error: "no snapshot of the project is ready" });
  assert.deepEqual((await box.engine("/_remote/sessions")).body, { sessions: [] });
  assert.deepEqual(box.account().creates, []);
});

test("submit: a fresh machine; the same key again is the same answer, no second machine, and a finished run is not started again", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const [first, again] = await Promise.all([box.submit(), box.submit()]);
  assert.deepEqual(first, { ok: true, key: "j1:1", fresh: true });
  assert.deepEqual(again, first);
  assert.equal(box.vms().length, 1);
  const worker = await box.worker();
  // the launch's one timing line reaches the server, with the enrolment the coordinator's own endpoint saw
  await until(() => box.logs.some((l) => /^info run j1:1: machine ready in [\d.]+ s \(.*enrolled [\d.]+, engine [\d.]+\)$/.test(l)));
  await worker.end("j1", 1);
  await until(() => box.results.length === 1);
  await until(() => box.vms()[0].state === "paused");
  assert.deepEqual(await box.submit(), first);
  await sleep(300);
  assert.equal(box.vms()[0].state, "paused", "not woken for a finished run");
  assert.equal(box.results.length, 1);
});

test("attempt 2 wakes the kept machine", LONG, async (t) => {
  const { box } = await submittedBox(t);
  const [vm] = box.vms();
  await endRound(box);
  assert.deepEqual(await box.submit("j1", 2), { ok: true, key: "j1:2", fresh: false });
  assert.deepEqual(box.vms().map((v) => [v.id, v.state]), [[vm.id, "running"]]);
  await endRound(box, 2);
  assert.deepEqual(box.results.map((r) => [r.key, r.outcome]), [["j1:1", "done"], ["j1:2", "done"]]);
});

test("attempt 2 when the kept machine is gone: a new one, and the answer says so", LONG, async (t) => {
  const { box } = await submittedBox(t);
  const [vm] = box.vms();
  await endRound(box);
  box.control({ gone: [vm.id] });
  assert.deepEqual(await box.submit("j1", 2), { ok: true, key: "j1:2", fresh: true });
  const [next] = box.vms();
  assert.notEqual(next.id, vm.id);
  await (await box.worker(next.id)).end("j1", 2);
  await until(() => box.results.length === 2);
});

test("input the core refuses leaves no machine", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const params = { ...box.params("j1"), limits: {} };
  const refused = await box.link.submit({ jobId: "j1", attempt: 1, params, login: { token: "MARKER-t" } });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /offer/);
  assert.equal(box.vms().length, 0);
});

test("the process killed between submit and result: the same key is the same answer, one machine, one result", LONG, async (t) => {
  const { box, first } = await submittedBox(t);
  const worker = await box.worker();
  await running(box);
  await box.kill();
  assert.deepEqual(await box.submit(), first);
  assert.equal(box.vms().length, 1);
  await worker.end("j1", 1);
  await until(() => box.results.length >= 1, 20_000);
  await sleep(300);
  assert.equal(box.results.length, 1);
  assert.equal(box.account().creates.length, 2, "one build, one task machine");
});

test("the process killed while the machine was being made: the same key makes exactly one machine", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const { pending: lost } = await heldAt(box, "exec", () => box.submit()); // made, not yet enrolled
  await box.kill();
  await lost;
  box.control({});
  assert.deepEqual(await box.submit(), { ok: true, key: "j1:1", fresh: true });
  assert.equal(box.vms().length, 1);
  await endRound(box);
});

test("the process killed while the kept machine was being woken: the same key wakes it", LONG, async (t) => {
  const { box } = await submittedBox(t);
  const [vm] = box.vms();
  await endRound(box);
  const { pending: lost } = await heldAt(box, "startVm", () => box.submit("j1", 2));
  await box.kill();
  await lost;
  box.control({});
  assert.deepEqual(await box.submit("j1", 2), { ok: true, key: "j1:2", fresh: false });
  assert.deepEqual(box.vms().map((v) => v.id), [vm.id]);
  await endRound(box, 2);
});

test("no login reaches the process's files or logs", LONG, async (t) => {
  const { box } = await submittedBox(t);
  assert.doesNotMatch(`${readFileSync(join(box.dir, "machines.json"), "utf8")}${readFileSync(join(box.dir, "c.sqlite"), "latin1")}${box.logs.join("\n")}`, /MARKER/);
});

const gone404 = async (box, sessionId) => {
  const sessions = (await box.engine("/_remote/sessions")).body.sessions.map((s) => s.id);
  assert.ok(!sessions.includes(sessionId), `listed: ${sessions}`);
  assert.equal((await box.engine(`/api/session/${sessionId}`)).status, 404);
  assert.equal((await box.engine(`/api/session/${sessionId}/message`)).status, 404);
};
/** Gone for good: nothing of the run reaches the server, also after a restart. */
async function abandoned(box, key, sessionId) {
  await until(() => box.vms().length === 0);
  await gone404(box, sessionId);
  // the run is stopped, and its ending is not owed to anybody
  await until(() => box.sql("SELECT status FROM run WHERE key = ?", key)[0].status === "terminal");
  await until(() => box.sql("SELECT key FROM result WHERE delivered = 0").length === 0);
  await box.kill();
  await gone404(box, sessionId);
  await sleep(1500);
  assert.deepEqual(box.results, []);
  assert.deepEqual(box.events.filter((e) => e.type === "waiting" || (e.type === "run" && e.key === key && e.status === "terminal")), []);
  assert.equal(box.vms().length, 0);
}

test("abandon a running task: stopped, machine deleted, no result, session gone, also after a restart; repeatable", LONG, async (t) => {
  const { box } = await submittedBox(t);
  await running(box);
  assert.equal((await box.engine("/api/session/ses_j1")).status, 200);
  assert.deepEqual(await box.link.abandon("j1:1"), { ok: true });
  await abandoned(box, "j1:1", "ses_j1");
  assert.deepEqual(await box.link.abandon("j1:1"), { ok: true });
  assert.equal((await box.submit()).code, "abandoned", "the task runs on the box: never started here again");
  assert.equal(box.vms().length, 0);
});

test("abandon after a submit that failed: its 'cancelled before start' is swallowed", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  box.control({ fail: { createVm: "no capacity" } });
  await assert.rejects(box.submit());
  box.control({});
  assert.deepEqual(await box.link.abandon("j1:1"), { ok: true });
  await abandoned(box, "j1:1", "ses_j1");
});

test("abandon a key nobody submitted: ok, and it is never started", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  assert.deepEqual(await box.link.abandon("j9:1"), { ok: true });
  assert.deepEqual(await box.link.abandon("j9:1"), { ok: true });
  await box.kill();
  assert.equal((await box.submit("j9")).code, "abandoned");
  assert.equal(box.vms().length, 0);
});

test("abandon while the machine is being made: none is left", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const { pending: submitted } = await heldAt(box, "exec", () => box.submit());
  const answer = box.link.abandon("j1:1");
  await sleep(300);
  box.control({});
  assert.deepEqual(await answer, { ok: true });
  await submitted;
  await abandoned(box, "j1:1", "ses_j1");
});

test("abandon after the result kept the machine for unsaved files: it is deleted all the same", LONG, async (t) => {
  const { box } = await submittedBox(t);
  await endRound(box, 1, { left: ["website/og.png"] });
  assert.equal(box.vms()[0].state, "paused");
  assert.deepEqual(await box.link.abandon("j1:1"), { ok: true });
  await until(() => box.vms().length === 0);
  await gone404(box, "ses_j1");
});

test("the process killed during abandon: the machine is deleted after the restart and nothing is sent", LONG, async (t) => {
  const { box } = await submittedBox(t);
  await running(box);
  const { pending: lost } = await heldAt(box, "deleteVm", () => box.link.abandon("j1:1"));
  box.control({ hold: "getVm" }); // the restarted process can't finish before the next line
  await box.kill();
  await lost;
  box.control({});
  await abandoned(box, "j1:1", "ses_j1");
});

test("abandon while the server has not taken the result yet: it is not sent again", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  box.refusing = true;
  await box.submit();
  await endRound(box);
  await box.link.abandon("j1:1");
  box.refusing = false;
  await sleep(6000); // past the resend
  assert.equal(box.results.length, 1);
  assert.equal(box.sql("SELECT key FROM result WHERE delivered = 0").length, 0);
});

test("the process killed while abandon waited for the machine: it is deleted after the restart", LONG, async (t) => {
  const { box } = await submittedBox(t);
  await running(box);
  const { pending: refresh } = await heldAt(box, "updateRule", () => box.link.login({ key: "j1:1", token: "MARKER-next" })); // a login is being applied: the machine is busy
  const lost = box.link.abandon("j1:1").catch((e) => e);
  await until(() => box.sql("SELECT data FROM run WHERE key = 'j1:1'")[0].data.includes("abandoned"));
  (await box.worker()).down(); // and its machine says nothing that would end the run
  await box.kill();
  await Promise.all([refresh, lost]);
  box.control({});
  await abandoned(box, "j1:1", "ses_j1");
});

/** Round 1 ends with a file in no commit: its machine is kept. → the machine */
async function keptRound(box) {
  await box.ready();
  await box.submit();
  await endRound(box, 1, { left: ["website/og.png"] });
  return box.vms()[0];
}
const record = (box) => Object.values(JSON.parse(readFileSync(join(box.dir, "machines.json"), "utf8")).machines);
/** The machine is still there, paused, with its files noted; the next attempt wakes it. */
async function stillKept(box, vm, next) {
  await until(() => box.vms()[0]?.state === "paused" && record(box)[0].state === "paused");
  const [rec] = record(box);
  assert.equal(rec.keep, true);
  assert.match(rec.why, /website\/og\.png/);
  assert.ok(rec.deleteAt > Date.now() + 6 * 86_400_000);
  assert.deepEqual(await box.submit("j1", next), { ok: true, key: `j1:${next}`, fresh: false });
  assert.deepEqual(box.vms().map((v) => [v.id, v.state]), [[vm.id, "running"]]);
}

test("abandon a failed follow-up: the machine with uncommitted files stays, and the next attempt wakes it", LONG, async (t) => {
  const box = await createBox(t);
  const vm = await keptRound(box);
  box.control({ fail: { startVm: "freestyle is down" } });
  await assert.rejects(box.submit("j1", 2));
  box.control({});
  assert.deepEqual(await box.link.abandon("j1:2"), { ok: true });
  await stillKept(box, vm, 3);
});

test("abandon in the middle of the wake: the machine is paused again, not deleted", LONG, async (t) => {
  const box = await createBox(t);
  const vm = await keptRound(box);
  const { pending: submitted } = await heldAt(box, "startVm", () => box.submit("j1", 2));
  const answer = box.link.abandon("j1:2");
  await sleep(300);
  box.control({});
  assert.deepEqual(await answer, { ok: true });
  await submitted;
  await stillKept(box, vm, 3);
});

test("abandon a follow-up that is running: stopped, then the machine is paused again", LONG, async (t) => {
  const box = await createBox(t);
  const vm = await keptRound(box);
  await box.submit("j1", 2);
  await until(() => box.sql("SELECT status FROM run WHERE key = 'j1:2'")[0].status === "running");
  assert.deepEqual(await box.link.abandon("j1:2"), { ok: true });
  await until(() => box.sql("SELECT status FROM run WHERE key = 'j1:2'")[0].status === "terminal");
  await stillKept(box, vm, 3);
  assert.equal(box.results.length, 1);
});

test("the process killed during a wake that is then abandoned: the machine is still the job's", LONG, async (t) => {
  const box = await createBox(t);
  const vm = await keptRound(box);
  const { pending: lost } = await heldAt(box, "startVm", () => box.submit("j1", 2));
  const abandon = box.link.abandon("j1:2").catch((e) => e);
  await until(() => box.sql("SELECT data FROM run WHERE key = 'j1:2'")[0].data.includes('"abandoned"'));
  await box.kill();
  await Promise.all([lost, abandon]);
  box.control({});
  await stillKept(box, vm, 3);
});

test("remove with an older key acts on the job's machine, whichever attempt it last ran", LONG, async (t) => {
  const { box } = await submittedBox(t);
  await endRound(box);
  await box.submit("j1", 2);
  await endRound(box, 2);
  assert.equal(box.vms().length, 1);
  assert.equal(await box.link.holder("j1"), "freestyle"); // (with no servers of the user's own, too)
  assert.deepEqual(await box.link.remove("j1:1"), { ok: true });
  assert.equal(box.vms().length, 0);
  assert.equal(await box.link.holder("j1"), null);
});

test("remove stops a live run first: its result arrives, then its machine is deleted", LONG, async (t) => {
  const { box } = await submittedBox(t);
  await running(box);
  assert.deepEqual(await box.link.remove("j1:1"), { ok: true });
  await until(() => box.results.length === 1 && box.vms().length === 0);
  assert.equal(box.results[0].outcome, "stopped");
});

test("remove of a run that never reached its worker leaves no machine", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const { pending: submitted } = await heldAt(box, "exec", () => box.submit());
  assert.deepEqual(await box.link.remove("j1:1"), { ok: true });
  box.control({});
  await submitted;
  await until(() => box.results.length === 1 && box.vms().length === 0);
  assert.equal(box.results[0].note, undefined);
});

test("remove keeps a machine that holds files in no commit, and says so", LONG, async (t) => {
  const box = await createBox(t);
  const vm = await keptRound(box);
  const answer = await box.link.remove("j1:1");
  assert.match(answer.note, /website\/og\.png/);
  assert.deepEqual(box.vms().map((v) => v.id), [vm.id]);
});

const tokens = (box) => box.account().rules.map((r) => r.transform[0].headers.authorization);

test("a refreshed login refused because the machine is busy is tried again, and the newest one stays", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const { pending: submitted } = await heldAt(box, "exec", () => box.submit()); // the machine is still being made
  const first = box.link.login({ key: "j1:1", token: "MARKER-second" });
  await sleep(100);
  const second = box.link.login({ key: "j1:1", token: "MARKER-third" });
  await sleep(300);
  box.control({});
  await submitted;
  assert.deepEqual(await Promise.all([first, second]), [{ ok: true }, { ok: true }]);
  assert.deepEqual(tokens(box), ["Bearer MARKER-third"]);
  assert.doesNotMatch(`${readFileSync(join(box.dir, "machines.json"), "utf8")}${box.logs.join("\n")}`, /MARKER/);
});

test("abandon when the delete fails: ok at once, the machine still counts, and the sweep deletes it, one kept for unsaved files too", LONG, async (t) => {
  for (const left of [[], ["website/og.png"]]) {
    const { box } = await submittedBox(t);
    await endRound(box, 1, { left });
    box.control({ fail: { deleteVm: "freestyle is down" } });
    assert.deepEqual(await box.link.abandon("j1:1"), { ok: true });
    await until(() => box.logs.some((l) => l.includes("freestyle is down")));
    assert.equal(box.vms().length, 1);
    assert.equal((await box.link.capacity()).machines, 1);
    box.control({});
    await box.sweep();
    assert.equal(box.vms().length, 0);
    assert.equal((await box.link.capacity()).machines, 0);
  }
});

/** The server's half over the box's real link, with a task of project proj-1 to launch. */
function server(box) {
  const abandoned = [];
  const link = { ...box.link, abandon: async (key) => (abandoned.push(key), box.link.abandon(key)) };
  const remote = createRemoteJobs({
    link, engine: () => ({}), settings: () => ({ enabled: true, projects: "all", agents: "all", maxMachines: 3, dailyUsd: 30 }), home: "/home/me",
    projectOf: async () => "proj-1", author: async () => ({ name: "n", email: "e@x" }),
    git: async (dir, args) => execFileSync("git", ["-C", dir, ...args]).toString(), loginFor: async () => LOGIN, onLoginChange: () => {},
    liveRuns: async () => [], packFor: async () => undefined, log: () => {},
  });
  const launch = (id) => remote.launch(
    { id, name: id, agent: "agent-qa", isolation: "worktree", parentDirectory: box.repo, childSessionID: `ses_${id}`, launch: {}, place: { on: "machine", key: `${id}:1` } },
    { model: { providerID: "anthropic", modelID: "claude-x" }, agent: "agent-qa", prompt: "go", baseCommit: box.baseSha, permission: [] },
  );
  return { remote, abandoned, launch };
}

for (const [kind, answer, blocked] of [["refused", { status: 401 }, "refused"], ["full", { status: 429, code: "LIMIT_EXCEEDED" }, "full"], ["unknown", { status: 500 }, undefined]]) {
  test(`${kind} at the machine: the task goes to the box once, no machine is left, and the next one is held back only by a known refusal`, LONG, async (t) => {
    const box = await createBox(t);
    await box.ready();
    const s = server(box);
    box.control({ fail: { createVm: answer } });
    assert.equal((await s.launch("j1")).accepted, false);
    assert.deepEqual(s.abandoned, ["j1:1"]);
    assert.equal(box.vms().length, 0);
    assert.equal((await box.link.capacity()).blocked, blocked);
    // what the server is told, for Manta's message
    assert.deepEqual(box.events.filter((e) => e.type === "account").map((e) => e.why), blocked ? [blocked] : []);
    box.control({});
    assert.equal((await s.launch("j2")).accepted, !blocked);
    assert.equal(await s.remote.free(), !blocked);
  });

  test(`${kind} at the image build: the task goes to the box once and no machine is left`, LONG, async (t) => {
    const box = await createBox(t);
    box.control({ fail: { createVm: answer } });
    const s = server(box);
    assert.equal((await s.launch("j1")).accepted, false);
    assert.deepEqual(s.abandoned, ["j1:1"]);
    await until(() => box.logs.some((l) => /its snapshot is not built/.test(l)));
    assert.equal(box.account().vms.length, 0);
    assert.equal((await box.link.capacity()).blocked, blocked);
    assert.deepEqual(box.events.filter((e) => e.type === "account").map((e) => e.why), blocked ? [blocked] : []);
  });
}

/** The played machines say they know nothing beyond the first protocol, as a worker from before the Architect could leave the box does. */
const ARCHITECT = { model: { providerID: "anthropic", modelID: "claude-x" }, agent: "agent-architect", prompt: "go", permission: [] };

test("a new machine whose worker can't run the task: the launch is refused at its hello, the task goes to the box and the machine goes", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const s = server(box);
  const answer = await s.remote.launch(
    { id: "j1", name: "j1", agent: "agent-architect", isolation: "worktree", parentDirectory: box.repo, childSessionID: "ses_j1", launch: {}, place: { on: "machine", key: "j1:1" } },
    { ...ARCHITECT, baseCommit: box.baseSha },
  );
  assert.equal(answer.accepted, false);
  assert.match(answer.why, /version of Manta can't run/);
  assert.deepEqual(s.abandoned, ["j1:1"]);
  await until(() => box.vms().length === 0);
  assert.deepEqual(box.results, []);
});

test("a follow-up whose kept machine can't run it is refused too, and the machine keeps the task's files", LONG, async (t) => {
  const box = await createBox(t);
  const vm = await keptRound(box);
  const s = server(box);
  const answer = await s.remote.nextRound(
    { id: "j1", name: "j1", agent: "agent-architect", isolation: "worktree", parentDirectory: box.repo, childSessionID: "ses_j1", branch: "task/j1", baseSha: box.baseSha, permission: [], launch: { model: ARCHITECT.model }, place: { on: "machine", key: "j1:2", conv: "conv-j1" } },
    { text: "go on" },
  );
  assert.equal(answer.accepted, false);
  assert.match(answer.why, /version of Manta can't run/);
  assert.deepEqual(s.abandoned, ["j1:2"]);
  await until(() => box.vms()[0]?.state === "paused" && record(box)[0].state === "paused");
  assert.equal(box.vms()[0].id, vm.id);
  assert.equal(record(box)[0].keep, true);
  assert.equal(box.results.length, 1);
  // the task's conversation is still the one the first round wrote
  assert.deepEqual((await box.engine("/_remote/sessions")).body.sessions.map((x) => x.id), ["ses_j1"]);
});

/** `j1`'s follow-up, with a state the box saved for it on a reference of the project. → what was saved, and the launch's answer */
async function followUpWithSaved(box, s) {
  const git = async (args, { env } = {}) => ({ stdout: execFileSync("git", args, { env: { ...process.env, GIT_AUTHOR_NAME: "n", GIT_AUTHOR_EMAIL: "e@x", GIT_COMMITTER_NAME: "n", GIT_COMMITTER_EMAIL: "e@x", ...env }, encoding: "utf8", stdio: "pipe" }) });
  const folder = join(box.dir, "folder");
  execFileSync("git", ["-C", box.repo, "worktree", "add", "-q", "--detach", folder, box.baseSha]);
  writeFileSync(join(folder, "a.txt"), "not committed\n");
  assert.equal(await createKeptWork({ git }).save({ worktree: folder, taskId: "j1", savedAt: Date.now() }), null);
  const sha = execFileSync("git", ["-C", box.repo, "rev-parse", "refs/manta/kept/j1"]).toString().trim();
  const answer = await s.remote.nextRound(
    { id: "j1", name: "j1", agent: "agent-qa", isolation: "worktree", parentDirectory: box.repo, childSessionID: "ses_j1", branch: "task/j1", baseSha: box.baseSha, permission: [], launch: { model: { providerID: "anthropic", modelID: "claude-x" } }, place: { on: "machine", key: "j1:2", conv: "conv-j1" } },
    { text: "go on" },
  );
  return { kept: { sha, head: box.baseSha }, answer };
}
const offeredWorkdir = async (box, attempt) => {
  const worker = await box.worker();
  await until(() => [...worker.tasks.values()].some((a) => a.jobId === "j1" && a.attempt === attempt && a.step === "launch"));
  return JSON.parse(box.sql("select data from run where key = ?", `j1:${attempt}`)[0].data).params.workdir;
};

test("saved work and a worker without `kept`, on a new machine: refused at its hello, nothing waits and the machine goes", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const s = server(box);
  const { answer } = await followUpWithSaved(box, s);
  assert.equal(answer.accepted, false);
  assert.match(answer.why, /version of Manta can't run/);
  assert.deepEqual(s.abandoned, ["j1:2"]);
  await until(() => box.vms().length === 0);
  assert.equal((await box.link.liveRuns?.())?.length ?? 0, 0);
  assert.deepEqual(box.results, []);
});

test("saved work and a worker without `kept`, on the machine that has the task's folder: the round runs", LONG, async (t) => {
  const box = await createBox(t);
  const vm = await keptRound(box);
  const s = server(box);
  const { answer } = await followUpWithSaved(box, s);
  assert.equal(answer.accepted, true, answer.why);
  assert.deepEqual(box.vms().map((v) => [v.id, v.state]), [[vm.id, "running"]]);
  await endRound(box, 2);
  assert.equal("restored" in box.results[1].git, false);
});

/** `j1`'s first round ends with one file in no commit and `over` in its git report; the box has confirmed the save `confirmed`, if any. */
async function endedWith(t, over, confirmed = "c".repeat(40)) {
  const box = await createBox(t);
  box.knows = ["kept"];
  await box.ready();
  await box.submit();
  if (confirmed) {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(join(box.dir, "c.sqlite"));
    db.exec("pragma busy_timeout = 10000"); // (the coordinator is writing to it too)
    db.prepare("insert into delivery (run_key, head) values (?, ?)").run("kept:j1:1", confirmed);
    db.close();
  }
  box.finishGit = { uncommitted: { count: 1, paths: ["a.txt"] }, ...over };
  await endRound(box);
  await until(() => box.vms()[0]?.state === "paused" && record(box)[0].state === "paused");
  box.finishGit = null;
  return box;
}
/** A day later with no fetch made: what is not saved is listed by then. */
const unsavedList = async (box) =>
  (await readFreestyleSandbox({ settings: () => null, settingsFileThere: () => false, keyCopy: join(box.dir, "none"), publicUrl: () => "", stateFile: join(box.dir, "machines.json"), live: async () => null, taskOf: async () => null, now: () => Date.now() + 25 * HOURS, log: () => {} })).unsaved.count;
const HELD = { sha: "c".repeat(40) };
const HOURS = 3_600_000;

test("a task saved whole: its machine is kept the short time, is not listed as unsaved, and nothing is said of it", LONG, async (t) => {
  const box = await endedWith(t, { kept: HELD });
  const [rec] = record(box);
  assert.equal(rec.keep, false);
  assert.ok(rec.deleteAt <= Date.now() + 4 * HOURS && rec.deleteAt > Date.now() + 3 * HOURS);
  assert.equal(await unsavedList(box), 0);
  assert.equal(box.results[0].note, undefined);
});

for (const [what, over, confirmed] of [
  ["saved in part", { kept: { ...HELD, left: { count: 1, files: [{ path: "dump.bin", bytes: 1 }] } } }],
  ["not saved (also: a worker that saves nothing)", {}],
  ["a save the box never confirmed", { kept: HELD }, null],
  ["a claim that differs from the box's own", { kept: { sha: "d".repeat(40) } }],
  ["commits that were not delivered", { kept: HELD, delivered: false, commits: 1 }],
  ["something a clean status hides, with a confirmed save", { uncommitted: { count: 0, paths: [] }, kept: HELD, left: { count: 1, files: [{ path: "sub", bytes: 0 }] } }],
  ["something a clean status hides, without one", { uncommitted: { count: 0, paths: [] }, left: { count: 1, files: [{ path: "sub", bytes: 0 }] } }, null],
  ["a task branch that can't be read, nothing else seen", { uncommitted: { count: 0, paths: [] }, headSha: null, delivered: false }, null],
  ["a folder nobody could look through", { uncommitted: undefined }, null],
]) {
  test(`${what}: the machine is kept 7 days and listed, and the result says until when`, LONG, async (t) => {
    const box = await endedWith(t, over, confirmed);
    assert.equal(record(box)[0].keep, true);
    assert.equal(await unsavedList(box), 1);
    assert.ok(box.results[0].keptUntil > Date.now() + 6 * 86_400_000);
    assert.equal(box.results[0].keptUntil, record(box)[0].deleteAt);
  });
}

for (const gone of [false, true]) {
  test(`a follow-up of a task saved whole, ${gone ? "after its machine is gone: a new one" : "before its machine is gone: that one"} is offered the files`, LONG, async (t) => {
    const box = await endedWith(t, { kept: HELD });
    const [vm] = box.vms();
    if (gone) box.control({ gone: [vm.id] });
    const { kept, answer } = await followUpWithSaved(box, server(box));
    assert.equal(answer.accepted, true, answer.why);
    assert.equal(box.vms()[0].id === vm.id, !gone);
    assert.deepEqual((await offeredWorkdir(box, 2)).kept, kept);
  });
}

/** What a worker of before this release says of a folder it never opened, whatever is in it. */
const UNOPENED = { branch: null, baseSha: null, headSha: null, delivered: false, commits: 0, uncommitted: { count: 0, paths: [] } };

test("a reused workspace an older worker could not open is not taken for empty: 7 days, through removal and the box taking over", LONG, async (t) => {
  const box = await createBox(t);
  await keptRound(box);
  box.prepareFails = "the branch could not be opened";
  box.finishGit = UNOPENED;
  assert.equal((await box.submit("j1", 2)).fresh, false);
  await until(() => box.results.length === 2);
  await until(() => box.vms()[0]?.state === "paused" && record(box)[0].state === "paused");
  const [rec] = record(box);
  assert.equal(rec.keep, true);
  assert.ok(rec.deleteAt > Date.now() + 6 * 86_400_000);
  const result = box.results[1];
  assert.equal(result.endCode, "prepare-failed");
  assert.equal("uncommitted" in result.git, false, "nobody looked: nothing says it was clean");
  assert.match(result.note, /its uncommitted files could not be checked/);
  assert.equal(leftOnlyThere(result), true, "the box does not take the task over");
  await box.link.remove("j1:2");
  await box.sweep();
  assert.equal(box.vms().length, 1);
});

test("a new workspace that could not be prepared, and a reused one that opened and was saved whole, keep the short time", LONG, async (t) => {
  const box = await createBox(t);
  box.knows = ["kept"];
  await box.ready();
  box.prepareFails = "no such commit";
  box.finishGit = UNOPENED;
  await box.submit();
  await until(() => box.results.length === 1);
  await until(() => box.vms()[0]?.state === "paused" && record(box)[0].state === "paused");
  assert.equal(record(box)[0].keep, false);
  assert.deepEqual(box.results[0].git.uncommitted, { count: 0, paths: [] });

  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(join(box.dir, "c.sqlite"));
  db.exec("pragma busy_timeout = 10000"); // (the coordinator is writing to it too)
  db.prepare("insert into delivery (run_key, head) values (?, ?)").run("kept:j1:2", HELD.sha);
  db.close();
  box.prepareFails = null;
  box.finishGit = { uncommitted: { count: 1, paths: ["a.txt"] }, kept: HELD };
  assert.equal((await box.submit("j1", 2)).fresh, false);
  await endRound(box, 2);
  await until(() => box.vms()[0]?.state === "paused" && record(box)[0].state === "paused");
  assert.equal(record(box)[0].keep, false);
});

for (const restored of ["applied", "there", "moved", "failed"]) {
  test(`what became of the saved work reaches the server: ${restored}`, LONG, async (t) => {
    const box = await createBox(t);
    box.knows = ["kept"];
    await box.ready();
    const s = server(box);
    const { kept, answer } = await followUpWithSaved(box, s);
    assert.equal(answer.accepted, true, answer.why);
    assert.deepEqual((await offeredWorkdir(box, 2)).kept, kept);
    box.finishGit = { restored };
    await endRound(box, 2, { count: 1 });
    assert.equal(box.results[0].git.restored, restored);
  });
}

test("a half-restored folder: its machine is deleted, and the next follow-up starts fresh with the saved work offered again", LONG, async (t) => {
  const box = await createBox(t);
  box.knows = ["kept"];
  await box.ready();
  const s = server(box);
  const { kept, answer } = await followUpWithSaved(box, s);
  assert.equal(answer.accepted, true, answer.why);
  await offeredWorkdir(box, 2);
  const [first] = box.vms();
  box.finishGit = { halfRestored: true, uncommitted: undefined };
  await endRound(box, 2, { count: 1 });
  await until(() => box.vms().length === 0);
  assert.equal(box.results[0].note, undefined, "nothing is said to be only there");

  box.finishGit = null;
  const next = await s.remote.nextRound(
    { id: "j1", name: "j1", agent: "agent-qa", isolation: "worktree", parentDirectory: box.repo, childSessionID: "ses_j1", branch: "task/j1", baseSha: box.baseSha, permission: [], launch: { model: { providerID: "anthropic", modelID: "claude-x" } }, place: { on: "machine", key: "j1:3", conv: "conv-j1" } },
    { text: "again" },
  );
  assert.equal(next.accepted, true, next.why);
  assert.notEqual(box.vms()[0].id, first.id);
  const worker = await box.worker();
  await until(() => [...worker.tasks.values()].some((a) => a.attempt === 3 && a.step === "launch"));
  assert.deepEqual(JSON.parse(box.sql("select data from run where key = ?", "j1:3")[0].data).params.workdir.kept, kept);
});

test("a machine of a rewritten branch is kept, not deleted", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  await box.submit();
  box.finishGit = { uncommitted: undefined };
  await endRound(box);
  await until(() => box.vms()[0]?.state === "paused");
  assert.equal(record(box)[0].keep, true);
});

test("every project: one without a recipe gets its image and runs a task", LONG, async (t) => {
  const box = await createBox(t, { settings: { projects: "all" } });
  await box.ready("proj-9");
  assert.equal((await box.submit("j1", 1, { projectId: "proj-9" })).ok, true);
  assert.equal(box.vms().length, 1);
});

test("a key file written by hand that is not there: the account takes no task, and nothing is asked of it", LONG, async (t) => {
  const box = await createBox(t, { machines: { keyFile: "/nonexistent" } });
  assert.equal((await box.link.capacity()).blocked, "no-key");
  assert.deepEqual(await box.link.prepare({ projectId: "proj-1", repoDir: box.repo }), { ready: false });
  assert.deepEqual(await box.submit(), { ok: false, code: "blocked", error: "the account takes no task now (no-key)" });
  await sleep(1000); // a build would have started in the background
  assert.deepEqual(box.account().creates, []);
});

test("Manta's own key swapped for another account's while a task runs: its machine is still reached with the old one, then put aside", LONG, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-keys-"));
  const [keyFile, usedKeyFile] = [join(dir, "key"), join(dir, "key.used")];
  writeFileSync(keyFile, "MARKER-key-A");
  const box = await createBox(t, { machines: { keyFile, usedKeyFile } });
  await box.ready();
  await box.submit();
  writeFileSync(keyFile, "MARKER-key-B");
  box.control({ elsewhere: "MARKER-key-B" });
  assert.equal((await box.link.capacity()).blocked, "switching");
  assert.equal((await box.submit("j2")).code, "blocked");
  await endRound(box);
  await until(() => box.vms()[0].state === "paused");
  await until(async () => (await box.link.capacity()).blocked === undefined);
  assert.equal(readFileSync(usedKeyFile, "utf8"), "MARKER-key-B");
  assert.deepEqual(JSON.parse(readFileSync(join(box.dir, "machines.json"), "utf8")).machines, {});
  assert.equal(existsSync(join(box.dir, `machines.${keyHash("MARKER-key-A")}.json`)), true);
  const seen = readFileSync(join(box.dir, "machines.json"), "utf8") + box.logs.join("\n") + readFileSync(`/proc/${box.link.child().pid}/cmdline`, "utf8") + readFileSync(`/proc/${box.link.child().pid}/environ`, "utf8");
  assert.doesNotMatch(seen, /MARKER-key/);
});

const HOUR_MS = 3_600_000;
/** What the machine's own time cap was last set to, in seconds. */
const capOf = (box) => Object.assign({}, box.vms()[0].spec, ...box.vms()[0].patches).maxRunSeconds;

test("more time for a running task reaches its worker and its machine's own cap, and a worker that dials again is told", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const s = server(box);
  assert.equal((await s.launch("j1")).accepted, true);
  await running(box);
  const worker = await box.worker();
  const spent = (await box.link.capacity()).spentUsd;
  const before = capOf(box);
  await s.remote.limits({ place: { key: "j1:1" } }, { ceilingMs: 5 * HOUR_MS });
  await until(() => worker.limits.length === 1);
  assert.deepEqual(worker.limits.map((l) => l.ceilingMs), [5 * HOUR_MS]);
  assert.equal(before, 2 * 3600 + 900);
  assert.equal(capOf(box), 5 * 3600 + 900, "the task's time and the same margin");
  assert.ok((await box.link.capacity()).spentUsd > spent, "the longer run is counted");

  // its link drops: nothing is granted that it can't be told
  worker.down();
  await until(async () => !(await box.link.limits("j1:1", { ceilingMs: 5 * HOUR_MS })).ok);
  assert.equal((await box.link.limits("j1:1", { ceilingMs: 6 * HOUR_MS })).ok, false);
  assert.equal(capOf(box), 5 * 3600 + 900);
  const given = worker.limits.length;
  worker.up();
  await until(() => worker.limits.length > given);
  assert.equal(worker.limits.at(-1).ceilingMs, 5 * HOUR_MS);
});

test("more time the daily limit can't pay for is refused, and the task keeps its limit", LONG, async (t) => {
  const box = await createBox(t, { settings: { dailyUsd: 0.6 } });
  await box.ready();
  const s = server(box);
  assert.equal((await s.launch("j1")).accepted, true);
  await running(box);
  const worker = await box.worker();
  const before = capOf(box);
  await assert.rejects(s.remote.limits({ place: { key: "j1:1" } }, { ceilingMs: 12 * HOUR_MS }), /daily limit of \$0\.6/);
  assert.equal(capOf(box), before);
  await sleep(300);
  assert.deepEqual(worker.limits, []);
  await assert.rejects(s.remote.limits({ place: { key: "gone:1" } }, { ceilingMs: HOUR_MS }), /run is over/);
});

test("a given-up worker's machine is not woken again: the next round gets a new one", LONG, async (t) => {
  const { box } = await submittedBox(t);
  const [vm] = box.vms();
  await endRound(box);
  // as `giveUp` leaves it: the worker's credential revoked, its machine still recorded
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(join(box.dir, "c.sqlite"));
  db.exec("PRAGMA busy_timeout = 10000");
  const changed = db.prepare("UPDATE worker SET data = json_set(data, '$.link.status', 'revoked')").run().changes;
  db.close();
  assert.equal(changed, 1);
  await box.kill(); // the process reads the store again
  assert.equal((await box.submit("j1", 2)).fresh, true);
  assert.ok(box.vms().some((v) => v.id !== vm.id && v.state === "running"));
});

test("a failed wake whose delete fails too: giving the round up doesn't bring the machine back, and the next round gets a new one", LONG, async (t) => {
  const { box } = await submittedBox(t);
  const [vm] = box.vms();
  await endRound(box);
  await until(() => box.vms()[0].state === "paused");
  box.control({ fail: { startVm: "no start", deleteVm: "no delete" } });
  await assert.rejects(box.submit("j1", 2));
  await box.link.abandon("j1:2");
  await until(() => box.sql("SELECT status FROM run WHERE key = 'j1:2'")[0].status === "terminal");
  await sleep(500);
  assert.equal((await box.link.capacity()).machines, 1, "still counted as a machine to delete");
  box.control({});
  await box.sweep();
  assert.equal(box.vms().length, 0);
  assert.deepEqual(await box.submit("j1", 3), { ok: true, key: "j1:3", fresh: true });
  assert.notEqual(box.vms()[0].id, vm.id);
});

const saved = (box) => JSON.parse(readFileSync(join(box.dir, "machines.json"), "utf8"));
const used = (box) => Object.values(saved(box).usage.freestyle.days).reduce((sum, d) => ({ usd: sum.usd + d.usd, hours: sum.hours + d.hours }), { usd: 0, hours: 0 });

test("usage: preparing a project adds cost and no hours; a task's result ends its hours", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  await until(() => used(box).usd > 0);
  assert.equal(used(box).hours, 0);
  await box.submit();
  await endRound(box);
  const { hours } = used(box);
  assert.ok(hours > 0 && hours < 0.1, `the seconds it ran: ${hours}`);
  assert.equal(Object.values(saved(box).machines)[0].agentSince, undefined);
});

test("a provider that gets no answer is remembered from when, until it answers again; the account's pause says until when", LONG, async (t) => {
  const box = await createBox(t);
  await box.ready();
  const from = Date.now();
  box.control({ fail: { "*": { unanswered: true } } }); // every call: one answer, as to a background snapshot check, ends the outage
  await box.sweep();
  const since = saved(box).silent.freestyle;
  assert.ok(since >= from && since <= Date.now());
  await box.sweep();
  assert.equal(saved(box).silent.freestyle, since, "the first failure's time stays");
  box.control({});
  await box.sweep();
  assert.deepEqual(saved(box).silent, {});
  box.control({ fail: { createVm: { status: 429, code: "LIMIT_EXCEEDED" } } });
  await box.submit().catch(() => {});
  const capacity = await box.link.capacity();
  assert.equal(capacity.blocked, "full");
  assert.ok(capacity.until > Date.now());
});

test("a file attached to a task is on its machine, under the same path of the home folder, when the turn starts", LONG, async (t) => {
  // what an @agent task with a file does on the box: the upload is kept and the task's record lists the kept copy
  const uploaded = join(uploadRoot(), "p", "1", "my notes.txt");
  mkdirSync(dirname(uploaded), { recursive: true });
  writeFileSync(uploaded, "the attached words\n");
  const attachedFiles = [];
  const text = await keepNamedFiles(`read @${uploaded}`, [uploaded], "ses_attach", attachedFiles);
  const [kept] = attachedFiles;

  const machine = mkdtempSync(join(tmpdir(), "manta-attached-machine-"));
  const seen = [];
  let worker;
  const box = await createBox(t, {
    accept: { min: "0.0.0", max: "999.0.0" },
    // the real worker daemon, with a stand-in engine
    play: ({ code }, url) => {
      const dir = join(machine, ".manta-worker", "default");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "enroll.json"), JSON.stringify({ url, code, kind: "freestyle-task", vmId: "vm-1", workerId: "ignored" }));
      const script = async () => void seen.push(readFileSync(join(machine, relative(stateHome(), kept)), "utf8"));
      worker = startWorker({ dir, home: machine, loopbackPort: 0, pollMs: 100, log: () => {}, createEngine: fakeEngine(join(machine, "engine.json")), createRunner: fakeRunner({ script }) });
      return { down() {}, up() {}, close() {} };
    },
  });
  t.after(async () => {
    await worker?.stop();
    rmSync(machine, { recursive: true, force: true });
  });
  await box.ready();
  const remote = createRemoteJobs({
    link: box.link, engine: () => ({}), settings: () => ({ enabled: true, projects: "all", agents: "all", maxMachines: 3, dailyUsd: 30 }), home: stateHome(),
    projectOf: async () => "proj-1", author: async () => ({ name: "n", email: "e@x" }),
    git: async (dir, args) => execFileSync("git", ["-C", dir, ...args]).toString(), loginFor: async () => LOGIN, onLoginChange: () => {},
    liveRuns: async () => [], packFor: async () => ({ home: stateHome(), agent: "qa" }), log: () => {},
  });
  const answer = await remote.launch(
    { id: "j1", name: "j1", agent: "agent-qa", isolation: "worktree", parentDirectory: box.repo, childSessionID: "ses_j1", launch: {}, place: { on: "machine", key: "j1:1" }, attachedFiles },
    { model: { providerID: "anthropic", modelID: "claude-x" }, agent: "agent-qa", prompt: text, baseCommit: box.baseSha, permission: [] },
  );
  assert.equal(answer.accepted, true, answer.why);
  await until(() => box.results.length === 1, 30_000);
  assert.deepEqual(seen, ["the attached words\n"]);
  assert.equal(box.results[0].notSent, undefined);
});

test("a worker too old to receive an attached file: the task still runs there, and its result names the file", LONG, async (t) => {
  const file = join(uploadRoot(), "p", "2", "old.txt");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "words\n");
  // one the box itself leaves out, so there is a line already
  const outside = join(stateHome(), "outside.txt");
  writeFileSync(outside, "words\n");
  // the played daemon says it knows nothing beyond the first protocol
  const box = await createBox(t);
  await box.ready();
  const remote = createRemoteJobs({
    link: box.link, engine: () => ({}), settings: () => ({ enabled: true, projects: "all", agents: "all", maxMachines: 3, dailyUsd: 30 }), home: stateHome(),
    projectOf: async () => "proj-1", author: async () => ({ name: "n", email: "e@x" }),
    git: async (dir, args) => execFileSync("git", ["-C", dir, ...args]).toString(), loginFor: async () => LOGIN, onLoginChange: () => {},
    liveRuns: async () => [], packFor: async () => ({ home: stateHome(), agent: "qa" }), log: () => {},
  });
  const answer = await remote.launch(
    { id: "j1", name: "j1", agent: "agent-qa", isolation: "worktree", parentDirectory: box.repo, childSessionID: "ses_j1", launch: {}, place: { on: "machine", key: "j1:1" }, attachedFiles: [file, outside] },
    { model: { providerID: "anthropic", modelID: "claude-x" }, agent: "agent-qa", prompt: "go", baseCommit: box.baseSha, permission: [] },
  );
  assert.equal(answer.accepted, true, answer.why);
  await endRound(box);
  assert.equal(box.results[0].notSent, "Not sent to the machine: `~/outside.txt` (attached from outside the uploads folder), `~/.manta-uploads/p/2/old.txt` (the machine's software is too old to receive it).");
});

test("giving up a follow-up that had started keeps the conversation hidden, also after a later run that never started", LONG, async (t) => {
  const { box } = await submittedBox(t);
  const shown = async () => (await box.engine("/_remote/sessions")).body.sessions.map((s) => s.id);
  await endRound(box);
  await until(() => box.vms()[0].state === "paused");
  assert.equal((await box.submit("j1", 2)).ok, true);
  const worker = await box.worker();
  await until(() => [...worker.tasks.values()].some((a) => a.attempt === 2 && a.step === "launch"));
  await box.link.abandon("j1:2"); // its machine may still be writing
  assert.deepEqual(await shown(), []);
  await until(() => box.vms()[0]?.state === "paused" || !box.vms().length);
  box.control({ fail: { startVm: "freestyle is down", createVm: "freestyle is down" } });
  await assert.rejects(box.submit("j1", 3));
  await box.link.abandon("j1:3");
  assert.deepEqual(await shown(), []);
});
