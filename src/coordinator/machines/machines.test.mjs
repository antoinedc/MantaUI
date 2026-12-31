import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCoordinatorCore, memStore } from "../../shared/workerProtocol/index.mjs";
import { createFakeFreestyle } from "./fakeFreestyle.mjs";
import { createFreestyleProvider } from "./freestyle.mjs";
import { createMachines } from "./machines.mjs";
import { hourlyUsd, worstCase } from "./spend.mjs";
import { openState } from "./state.mjs";
import { usageNow } from "./usage.mjs";

const HOUR = 3600000;
const LOGIN = { token: "MARKER-model-token" };
const CODE = "MARKER-enrol-code";

// `acquireMs` is a real clock that a busy machine can use up: wide here, so a launch that should succeed does; a test that waits for it to
// run out passes its own short one.
function world({ settings = {}, hello = true, ...options } = {}) {
  const w = { t: Date.parse("2026-12-23T10:00:00Z"), runs: {}, logs: [], coreCalls: [], file: join(mkdtempSync(join(tmpdir(), "d-m-")), "machines.json"), settings: { maxMachines: 3, dailyUsd: 30, ...settings } };
  w.f = createFakeFreestyle({ now: () => w.t });
  const core = options.core ?? { addWorker: (a) => w.coreCalls.push(["add", a]), worker: (id, name) => w.coreCalls.push([name, id]) };
  if (hello) w.f.hooks.exec = (vmId, command, o) => void (o?.stdin && setImmediate(() => w.m.onWorker("online", JSON.parse(o.stdin).workerId)));
  w.boot = () => {
    w.m = createMachines({
      provider: createFreestyleProvider({ client: w.f.client, box: "box-1", loginRetryMs: 1, runningLimit: options.runningLimit, log: (level, msg) => w.logs.push(`${level} ${msg}`) }), core, state: openState(w.file), settings: () => w.settings, enrol: async () => ({ url: "https://box.example", code: CODE }),
      lookup: async (runKey) => w.runs[runKey] ?? null,
      images: { ready: (p) => (p === "none" ? null : { id: "sh-base", cpu: 8, memoryGiB: 16, storageGiB: 64 }), sweep: async () => {} },
      now: () => w.t, acquireMs: 20_000, log: (level, msg) => w.logs.push(`${level} ${msg}`), ...options,
    });
    return w.m;
  };
  w.boot();
  w.acquire = (runKey = "job-1:1", extra = {}) => w.m.acquire({ runKey, projectId: "proj", login: LOGIN, limitMs: 2 * HOUR, ...extra });
  w.vm = () => [...w.f.vms.values()][0];
  w.saved = () => JSON.parse(readFileSync(w.file, "utf8"));
  return w;
}
const SAVED = { branch: "b", baseSha: "a", headSha: "c", delivered: true, commits: 1, uncommitted: { count: 0, paths: [] } };
const LEFT = { ...SAVED, uncommitted: { count: 5, paths: ["src/a.js", "src/b.js"] } };
const foreign = (w, slug, metadata) => w.f.api.createVm({ slug, metadata });

test("acquire: a machine from the project's snapshot with its limits, its login rule and an enrol code on standard input", async () => {
  const w = world();
  const r = await w.acquire();
  const vm = w.vm();
  assert.equal(r.vmId, vm.id);
  assert.match(vm.slug, /^manta-task-[0-9a-z]{12}$/);
  assert.deepEqual(vm.spec.metadata, { owner: "manta", box: "box-1", run: "job-1:1" });
  assert.equal(vm.spec.snapshotId, "sh-base");
  assert.equal(vm.spec.ttlSeconds, 30 * 3600);
  assert.equal(vm.spec.maxRunSeconds, 2 * 3600 + 900);
  assert.equal(vm.spec.tls.rules[0].match.path.exact, "/v1/messages");
  assert.deepEqual(vm.spec.firewall.rules, [{ action: "allow", source: {}, destination: { public: true } }]);
  const [check, { command, stdin }] = vm.execs;
  assert.match(check.command, /api\.anthropic\.com\/v1\/messages/, "the login is checked before the worker is enrolled");
  assert.equal(vm.execs.length, 2);
  assert.deepEqual(JSON.parse(stdin), { url: "https://box.example", code: CODE, kind: "freestyle-task", vmId: vm.id, workerId: r.workerId });
  assert.doesNotMatch(command, /MARKER/);
  assert.deepEqual(w.coreCalls[0], ["add", { id: r.workerId, kind: "freestyle-task", lostAfterMs: 2.5 * HOUR, jobId: "job-1" }]);
});

// ---- the login is checked from inside the machine before its worker may make a call ----
const NOT_ADDED = "HTTP status 401, address 192.0.2.7";
const isRepair = (command) => command.includes("manta-names");
/** The check command answers each of `answers` in turn, then "" (passed); everything else as the world does. */
function loginAnswers(w, ...answers) {
  const exec = w.f.hooks.exec;
  w.f.hooks.exec = (vmId, command, o) => (command.includes("api.anthropic.com") && !isRepair(command) ? (answers.shift() ?? "") : exec?.(vmId, command, o));
}
const commands = (w) => w.f.calls.filter(([n]) => n === "exec").map(([, , command]) => command);
const workerStarts = (w) => commands(w).filter((c) => /systemctl (enable -q --now|start) manta-worker/.test(c)).length;

test("a machine whose calls leave without the login is deleted, its worker never started, and the error says so", async () => {
  const w = world();
  loginAnswers(w, NOT_ADDED, NOT_ADDED, NOT_ADDED);
  await assert.rejects(w.acquire(), { message: `the model login is not added to this machine's calls (${NOT_ADDED})` });
  assert.equal(commands(w).length, 3, "three tries and nothing else");
  assert.equal(workerStarts(w), 0);
  assert.equal(w.f.vms.size, 0);
  assert.deepEqual(w.saved().machines, {});
});

const NO_NAMES = "HTTP status 000, address ";
test("a new machine that reaches nothing by name is repaired and used", async () => {
  const w = world();
  loginAnswers(w, NO_NAMES, NO_NAMES);
  await w.acquire();
  assert.equal(w.f.calls.filter(([n]) => n === "createVm").length, 1);
  assert.equal(commands(w).filter(isRepair).length, 1);
  assert.equal(workerStarts(w), 1);
  assert.ok(w.logs.some((l) => /its name lookup is repaired/.test(l)));
});

test("one the repair doesn't help is deleted and another one is made; after eight the launch fails", async () => {
  const w = world();
  loginAnswers(w, ...Array(6).fill(NO_NAMES));
  const { vmId } = await w.acquire();
  assert.equal(w.f.calls.filter(([n]) => n === "createVm").length, 3);
  assert.deepEqual([...w.f.vms.keys()], [vmId], "the faulty ones are gone");
  assert.equal(workerStarts(w), 1);

  const none = world();
  loginAnswers(none, ...Array(30).fill(NO_NAMES));
  await assert.rejects(none.acquire(), /can't reach the model's address/);
  assert.equal(none.f.calls.filter(([n]) => n === "createVm").length, 8);
  assert.equal(none.f.vms.size, 0);
  assert.deepEqual(none.saved().machines, {});
});

test("a woken machine gets its earlier repair again, for the login it has now, before the login is checked", async () => {
  const w = world();
  const { workerId } = await w.acquire();
  await w.m.pause("job-1:1", { keep: true, git: LEFT });
  w.f.calls.length = 0;
  w.f.hooks.startVm = () => void setImmediate(() => w.m.onWorker("online", workerId));
  await w.m.resume("job-1:1", { runKey: "job-1:2", login: { domain: "models.example", path: "/v1/chat", headers: { authorization: "Bearer x" } }, limitMs: HOUR });
  const [first, second] = commands(w);
  assert.match(first, /^\[ -e \S+manta-names\.conf \] \|\| exit 0\n/, "nothing happens on a machine that never needed it");
  assert.match(first, /models\.example # manta-names/);
  assert.match(second, /^r=\$\(curl/);
});

test("a check that passes on the second try starts the worker once", async () => {
  const w = world();
  loginAnswers(w, NOT_ADDED);
  await w.acquire();
  assert.equal(commands(w).length, 3);
  assert.equal(workerStarts(w), 1);
});

for (const [what, keep, git, left] of [["with nothing unsaved is deleted", false, SAVED, 0], ["with unsaved work is paused again, not deleted", true, LEFT, 1]]) {
  test(`a woken machine whose calls leave without the login gets no worker; one ${what}`, async () => {
    const w = world();
    await w.acquire();
    await w.m.pause("job-1:1", { keep, git });
    w.f.calls.length = 0;
    loginAnswers(w, NOT_ADDED, NOT_ADDED, NOT_ADDED);
    await assert.rejects(w.m.resume("job-1:1", { runKey: "job-1:2", login: LOGIN, limitMs: HOUR }), /model login is not added/);
    assert.equal(workerStarts(w), 0);
    assert.equal(w.f.vms.size, left);
    if (left) assert.equal(w.vm().state, "paused");
  });
}

test("neither the login nor the enrol code reaches the file or the log", async () => {
  const w = world();
  await w.acquire();
  await w.m.pause("job-1:1", { keep: false, git: SAVED });
  assert.doesNotMatch(readFileSync(w.file, "utf8") + w.logs.join("\n"), /MARKER/);
});

test("no hello in time: acquire fails and removes what it made", async () => {
  const w = world({ hello: false, acquireMs: 300 });
  await assert.rejects(w.acquire(), /no machine within/);
  assert.equal(w.f.vms.size, 0);
  assert.equal(w.f.rules.size, 0);
  assert.deepEqual(w.saved().machines, {});
  assert.equal(w.coreCalls.at(-1)[0], "gone");
});

test("a create that fails leaves nothing", async () => {
  const w = world();
  w.f.hooks.createVm = () => { throw new Error("boom"); };
  await assert.rejects(w.acquire(), /boom/);
  assert.equal(w.f.vms.size, 0);
  assert.deepEqual(w.saved().machines, {});
});

test("a create that answers after the deadline: the late machine is deleted", async () => {
  const w = world({ acquireMs: 300 });
  let release;
  w.f.hooks.createVm = () => new Promise((r) => (release = r));
  await assert.rejects(w.acquire(), /no machine within/);
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(w.f.vms.size, 0);
});

test("a create that answers twice (made the machine, then an error): the machine is deleted", async () => {
  const w = world();
  const create = w.f.client.createVm;
  w.f.client.createVm = async (spec) => {
    await create(spec);
    return create(spec);
  };
  await assert.rejects(w.acquire(), /slug taken/);
  assert.equal(w.f.vms.size, 0);
});

test("the server dies between create and record: the sweep of the next one ends clean", async () => {
  const w = world({ hello: false, acquireMs: 500 }); // (its timer outlives the test)
  const create = w.f.client.createVm;
  w.f.client.createVm = async (spec) => {
    await create(spec);
    return new Promise(() => {}); // the answer never arrives in this process
  };
  w.acquire().catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(w.f.vms.size, 1);
  assert.equal(w.saved().machines["job-1:1"].vmId, null);
  await w.boot().sweep();
  assert.equal(w.f.vms.size, 0);
  assert.deepEqual(w.saved().machines, {});
});

test("a Freestyle that doesn't answer at all doesn't hold the launch", async () => {
  const w = world({ acquireMs: 300 });
  w.f.hooks.listVms = () => new Promise(() => {});
  await assert.rejects(w.acquire(), /no machine within/);
  assert.equal(w.f.calls.filter(([n]) => n === "createVm").length, 0);
});

test("refused without a snapshot, and before anything exists when the login is missing", async () => {
  const w = world();
  await assert.rejects(w.acquire("job-1:1", { projectId: "none" }), /no snapshot/);
  await assert.rejects(w.acquire("job-1:1", { login: {} }), /login/);
  assert.equal(w.f.calls.filter(([n]) => n === "createVm").length, 0);
});

test("at most maxMachines at once, also when two are asked for together", async () => {
  const w = world({ settings: { maxMachines: 1 } });
  const results = await Promise.allSettled([w.acquire("a:1"), w.acquire("b:1")]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.match(results.find((r) => r.status === "rejected").reason.message, /limit of 1 task machines/);
});

test("ten running machines are left free on the account", async () => {
  const w = world({ runningLimit: 40 });
  w.f.api.others = 30;
  await assert.rejects(w.acquire(), /account/);
  w.f.api.others = 29;
  await w.acquire();
});

test("over the daily limit acquire refuses, counting what open machines may still cost", async () => {
  // 2 h 15 min of an 8 / 16 machine is $1.19
  const w = world({ settings: { dailyUsd: 2 } });
  await w.acquire("a:1");
  await assert.rejects(w.acquire("b:1"), /daily limit of \$2/);
  w.t += 10 * 60000;
  await w.m.pause("a:1", { keep: false, git: SAVED }); // ran 10 minutes: $0.09
  await w.acquire("b:1");
});

test("after a result with nothing left on it the machine is paused and Freestyle itself deletes it after 4 h", async () => {
  const w = world();
  await w.acquire();
  w.t += HOUR;
  const r = await w.m.pause("job-1:1", { keep: false, git: SAVED });
  const vm = w.vm();
  assert.equal(vm.state, "paused");
  assert.deepEqual(vm.patches.at(-1), { autoDeleteSeconds: 4 * 3600, ttlSeconds: 3600 + 4 * 3600 + 6 * 3600 });
  assert.equal(r.note, null);
  assert.deepEqual(w.coreCalls.slice(-2).map((c) => c[0]), ["pause", "paused"]);
  w.runs["job-1:1"] = { live: false, git: SAVED };
  w.t += 4 * HOUR - 1;
  await w.m.sweep();
  assert.equal(w.f.vms.size, 1);
  w.t += 1;
  await w.m.sweep();
  assert.equal(w.f.vms.size, 0);
});

for (const [what, keep, git, left] of [["with nothing left on it is deleted after 4 h", false, SAVED, 0], ["with work left on it is kept", true, LEFT, 1]]) {
  test(`a machine paused before the keep time became shorter, ${what}`, async () => {
    const w = world();
    await w.acquire();
    await w.m.pause("job-1:1", { keep, git });
    const old = w.saved();
    old.machines["job-1:1"].deleteAt = w.t + 24 * HOUR;
    writeFileSync(w.file, JSON.stringify(old));
    w.boot();
    w.runs["job-1:1"] = { live: false, git };
    w.t += 4 * HOUR;
    await w.m.sweep();
    assert.equal(w.f.vms.size, left);
  });
}

test("a paused machine stays paused: its worker and open connections are ended first (Freestyle wakes a machine on their traffic), and a resume starts the worker", async () => {
  const w = world();
  const first = await w.acquire();
  await w.m.pause("job-1:1", { keep: true, git: LEFT });
  const order = () => w.f.calls.filter(([n]) => ["exec", "pauseVm", "startVm"].includes(n)).map(([n, , command]) => (n !== "exec" ? n : isRepair(command) ? "repair again" : command.includes("api.anthropic.com") ? "login check" : command.split(" >")[0])).slice(2);
  // the secret files go once the worker is stopped: the folder itself stays for the engine that is left running
  assert.deepEqual(order(), ["systemctl stop manta-worker && if [ -d /run/manta-secrets-manta-worker ]; then find /run/manta-secrets-manta-worker -mindepth 1 -delete; fi && ss -K -tn state established", "pauseVm"]);
  w.f.hooks.startVm = () => void setImmediate(() => w.m.onWorker("online", first.workerId));
  await w.m.resume("job-1:1", { login: LOGIN, limitMs: HOUR });
  assert.deepEqual(order().slice(2), ["startVm", "repair again", "login check", "systemctl start manta-worker"]);
});

test("why a machine is kept names no file the box holds a whole save of", async () => {
  const w = world();
  await w.acquire();
  const { note } = await w.m.pause("job-1:1", { git: { ...LEFT, commits: 1, delivered: false, kept: { sha: "c".repeat(40) } } });
  assert.match(note, /^Not everything this task made is saved: its commits could not be sent back\. /);
});

test("a lone commit on another branch is not called a file", async () => {
  const w = world();
  await w.acquire();
  const { note } = await w.m.pause("job-1:1", { git: { ...SAVED, uncommitted: { count: 1, paths: ["1 commit on branch scratch"] } } });
  assert.match(note, /^Not everything this task made is saved: it has 1 commit on branch scratch, not on the task's branch\. Its workspace is kept paused until /);
});

/** Nothing seen, and yet not known to be nothing. */
const UNKNOWN = [
  ["a task branch that can't be read", { ...SAVED, branch: "task/j1", headSha: null, delivered: false, commits: 0 }],
  ["something a clean status hides", { ...SAVED, left: { count: 1, files: [{ path: "sub", bytes: 0 }] } }],
];
for (const [what, git] of UNKNOWN) {
  test(`${what}: kept by the removal of a running machine and by the sweep`, async () => {
    for (const how of [(w) => w.m.remove("job-1:1"), (w) => w.m.sweep()]) {
      const w = world();
      await w.acquire();
      w.runs["job-1:1"] = { live: false, git };
      await how(w);
      assert.equal(w.vm().state, "paused");
      assert.equal(w.saved().machines["job-1:1"].keep, true);
    }
  });
}

for (const [what, keep, git] of [["a clean one", false, SAVED], ["one kept for uncommitted files", true, LEFT]]) {
  test(`a machine that woke after its pause is paused again by the sweep, delete date and reason unchanged: ${what}`, async () => {
    const w = world();
    await w.acquire();
    const first = await w.m.pause("job-1:1", { keep, git });
    const before = w.saved().machines["job-1:1"];
    w.runs["job-1:1"] = { live: false, git };
    w.t += HOUR + 1234;
    w.vm().state = "running"; // Freestyle woke it
    await w.m.sweep();
    assert.equal(w.vm().state, "paused");
    const after = w.saved().machines["job-1:1"];
    assert.deepEqual([after.deleteAt, after.keep, after.why], [first.deleteAt, keep, before.why]);
    const left = Math.ceil((first.deleteAt - w.t) / 1000);
    assert.equal(w.vm().patches.at(-1).autoDeleteSeconds, left, "Freestyle's own timer ends at the same date");
  });
}

test("uncommitted files: kept paused 7 days, the note names them, then deleted", async () => {
  const w = world();
  await w.acquire();
  const r = await w.m.pause("job-1:1", { keep: true, git: LEFT });
  assert.match(r.note, /5 files are in no commit \(src\/a\.js, src\/b\.js and 3 more\)/);
  assert.match(r.note, /kept paused until 2026-12-30/);
  assert.equal(w.vm().patches.at(-1).autoDeleteSeconds, 7 * 86400);
  assert.ok(w.vm().patches.at(-1).ttlSeconds >= 7 * 86400);
  w.runs["job-1:1"] = { live: false, git: LEFT };
  w.t += 7 * 24 * HOUR;
  await w.m.sweep();
  assert.equal(w.f.vms.size, 0);
});

test("a result nobody could check (synthetic) or commits not sent back keep the machine, also when only the sweep sees it", async () => {
  for (const [git, said] of [[null, /could not be checked/], [{ ...SAVED, delivered: false }, /could not be sent back/], [{ ...SAVED, uncommitted: undefined }, /could not be checked/]]) {
    const w = world();
    await w.acquire();
    w.runs["job-1:1"] = { live: false, git };
    await w.m.sweep();
    assert.equal(w.vm().patches.at(-1).autoDeleteSeconds, 7 * 86400);
    assert.match((await w.m.pause("job-1:1", { git })).note, said);
  }
});

test("dropping the task doesn't delete a machine that still holds work, paused or not yet", async () => {
  for (const paused of [true, false]) {
    const w = world();
    await w.acquire();
    w.runs["job-1:1"] = { live: false, git: LEFT };
    if (paused) await w.m.pause("job-1:1", { keep: true, git: LEFT });
    const r = await w.m.remove("job-1:1");
    assert.equal(w.f.vms.size, 1);
    assert.equal(w.vm().state, "paused");
    assert.match(r.note, /in no commit/);
  }
});

test("a kept machine woken for a follow-up that never got submitted is paused again, not deleted as unknown", async () => {
  const w = world();
  const first = await w.acquire();
  await w.m.pause("job-1:1", { keep: true, git: LEFT });
  w.f.hooks.startVm = () => void setImmediate(() => w.m.onWorker("online", first.workerId));
  await w.m.resume("job-1:1", { runKey: "job-1:2", login: LOGIN, limitMs: HOUR });
  w.t += 10 * 60000;
  await w.m.sweep();
  assert.equal(w.f.vms.size, 1);
  assert.equal(w.vm().state, "paused");
});

test("two tasks given more time at once can't both take the last of the day; a clear no gives the cost back, an unclear one doesn't", async () => {
  const w = world();
  await w.acquire("a:1");
  await w.acquire("b:1");
  const cost = (key) => w.saved().machines[key].billing.maxRunSeconds;
  w.settings.dailyUsd = 4.5;
  const got = await Promise.allSettled([w.m.extend("a:1", 5 * HOUR), w.m.extend("b:1", 5 * HOUR)]);
  assert.deepEqual(got.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.match(got.find((r) => r.reason).reason.message, /daily limit/);
  w.settings.dailyUsd = 30;
  const old = cost("b:1");
  const { updateVm } = w.f.client;
  w.f.client.updateVm = async () => { throw Object.assign(new Error("no"), { status: 401 }); };
  await assert.rejects(w.m.extend("b:1", 6 * HOUR));
  assert.equal(cost("b:1"), old);
  w.f.client.updateVm = async () => { throw new Error("timed out"); };
  await assert.rejects(w.m.extend("b:1", 6 * HOUR));
  assert.equal(cost("b:1"), 6 * 3600 + 900);
  w.f.client.updateVm = updateVm;
});

test("a paused machine's disk and saved memory count against the daily limit", async () => {
  const w = world({ settings: { dailyUsd: 2 } });
  await w.acquire("a:1");
  await w.m.pause("a:1", { keep: false, git: SAVED });
  const rec = w.saved().machines["a:1"];
  assert.deepEqual([rec.billing.cpu, rec.billing.memoryGiB, rec.billing.storageGiB, rec.billing.maxRunSeconds], [0, 0, 80, 4 * 3600]);
  w.t += 3 * HOUR; // $0.02 of storage
  await w.m.remove("a:1");
  assert.equal(w.saved().days["2026-12-23"].toFixed(4), "0.0206");
});

test("revoked before every delete, gone after it", async () => {
  const w = world();
  const { workerId } = await w.acquire();
  let before;
  w.f.hooks.deleteVm = () => (before = w.coreCalls.slice(-1));
  await w.m.remove("job-1:1");
  assert.deepEqual(before, [["revoke", workerId]]);
  assert.deepEqual(w.coreCalls.slice(-2), [["revoke", workerId], ["gone", workerId]]);
});

test("a silent link: Freestyle is asked at once and again while it stays silent; a machine that isn't there is gone", async () => {
  const w = world({ probeMs: 20 });
  const { workerId } = await w.acquire();
  const asked = () => w.f.calls.filter(([n]) => n === "getVm").length;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  w.m.onWorker("unreachable", workerId);
  assert.equal(asked(), 1);
  await wait(70);
  assert.ok(asked() >= 3);
  assert.equal(w.saved().machines["job-1:1"].state, "running", "silent but there: kept");
  w.f.hooks.getVm = () => { throw new Error("api down"); };
  await wait(30);
  assert.match(w.logs.join(), /api down/);
  delete w.f.hooks.getVm;
  await w.f.api.deleteVm(w.vm().id);
  await wait(50);
  assert.deepEqual(w.coreCalls.at(-1), ["gone", workerId]);
  const after = asked();
  await wait(60);
  assert.equal(asked(), after, "no more asking");
});

test("asking stops when the worker is heard again", async () => {
  const w = world({ probeMs: 20 });
  const { workerId } = await w.acquire();
  w.m.onWorker("unreachable", workerId);
  w.m.onWorker("online", workerId);
  await new Promise((r) => setTimeout(r, 30));
  const asked = w.f.calls.filter(([n]) => n === "getVm").length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(w.f.calls.filter(([n]) => n === "getVm").length, asked);
});

test("with the real coordinator core: the worker is registered for the task, and a deleted machine's credential is dead", async () => {
  const store = memStore();
  const core = createCoordinatorCore({ store, transmit: () => {}, close: () => {}, host: {}, accept: { min: "0.0.0", max: "9.0.0" }, desired: { build: "x", sha256: "x", url: "x" }, kinds: ["freestyle-task"], setTimer: () => {}, clearTimer: () => {} });
  const w = world({ core });
  const { workerId } = await w.acquire();
  assert.equal(store.getWorker(workerId).jobId, "job-1");
  await w.m.remove("job-1:1");
  assert.equal(store.getWorker(workerId).link.status, "revoked");
});

test("a follow-up goes back to its paused machine under its new run, with the seat's new token and a fresh time limit", async () => {
  const w = world();
  const first = await w.acquire("job-1:1");
  await w.m.pause("job-1:1", { keep: false, git: SAVED });
  w.t += HOUR;
  w.f.hooks.startVm = () => void setImmediate(() => w.m.onWorker("online", first.workerId));
  const r = await w.m.resume("job-1:1", { runKey: "job-1:2", login: { token: "tok-new" }, limitMs: HOUR });
  assert.deepEqual(r, first);
  assert.equal(w.vm().state, "running");
  assert.equal([...w.f.rules.values()][0].transform[0].headers.authorization, "Bearer tok-new");
  assert.deepEqual(w.vm().patches.at(-1), { autoDeleteSeconds: -1, maxRunSeconds: 3600 + 900, ttlSeconds: 3600 + 30 * 3600, metadata: { run: "job-1:2" } });
  assert.deepEqual(Object.keys(w.saved().machines), ["job-1:2"]);
});

test("a follow-up of another job is refused: the machine was made for one", async () => {
  const w = world();
  await w.acquire("job-1:1");
  await w.m.pause("job-1:1", { keep: false, git: SAVED });
  await assert.rejects(w.m.resume("job-1:1", { runKey: "job-2:1", login: LOGIN, limitMs: HOUR }), /made for job-1/);
});

test("a wake with no hello: a machine with nothing unsaved is deleted; one kept for unsaved work is paused again on its old terms and wakes later", async () => {
  for (const keep of [false, true]) {
    const store = memStore();
    const core = createCoordinatorCore({ store, transmit: () => {}, close: () => {}, host: {}, accept: { min: "0.0.0", max: "9.0.0" }, desired: { build: "x", sha256: "x", url: "x" }, kinds: ["freestyle-task"], setTimer: () => {}, clearTimer: () => {} });
    const w = world({ core, acquireMs: 300 });
    const { workerId, vmId } = await w.acquire();
    // the worker's hello at the coordinator: its link is online, as a real one's is before its first result
    core.onFrame(core.connected(workerId), { v: 1, type: "hello", body: { protocol: 1, build: "1.0.0", workerId, kind: "freestyle-task", credMode: "local", os: "", arch: "", capacity: { slots: 1, ptys: 0 }, opencode: { version: "2", records: "r" }, lastAck: 0, runs: [], convs: [], ptys: [] } });
    assert.equal(core.linkState(workerId), "online");
    await w.m.pause("job-1:1", { keep, git: keep ? LEFT : SAVED });
    const { deleteAt } = w.saved().machines["job-1:1"];
    w.t += HOUR;
    await assert.rejects(w.m.resume("job-1:1", { runKey: "job-1:2", login: LOGIN, limitMs: HOUR }), /no machine within .*worker/);
    assert.equal(w.f.vms.has(vmId), keep);
    if (!keep) {
      assert.deepEqual(w.saved().machines, {});
      assert.equal(core.linkState(workerId), "revoked");
      continue;
    }
    assert.equal(w.saved().machines["job-1:2"].deleteAt, deleteAt);
    assert.equal(core.linkState(workerId), "paused");
    w.f.hooks.startVm = () => void setImmediate(() => w.m.onWorker("online", workerId));
    assert.equal((await w.m.resume("job-1:2", { runKey: "job-1:3", login: LOGIN, limitMs: HOUR })).vmId, vmId);
  }
});

test("remove deletes at once (branch merged or dropped), and isGone says so", async () => {
  const w = world();
  await w.acquire();
  assert.equal(await w.m.isGone("job-1:1"), false);
  await w.m.remove("job-1:1");
  assert.equal(w.f.vms.size, 0);
  assert.equal(await w.m.isGone("job-1:1"), true);
});

test("sweep: a live run keeps its machine; a finished one is paused; an unknown one is deleted after a short grace", async () => {
  const w = world();
  await w.acquire("live:1");
  await w.acquire("done:1");
  await w.acquire("unknown:1");
  w.runs["live:1"] = { live: true };
  w.runs["done:1"] = { live: false, git: null };
  await w.m.sweep();
  assert.equal(w.f.vms.size, 3, "a run not yet submitted is not deleted");
  assert.equal(w.saved().machines["live:1"].state, "running", "a live run is not paused");
  assert.equal(w.saved().machines["done:1"].state, "paused");
  assert.equal(w.saved().machines["done:1"].keep, true);
  w.t += 10 * 60000;
  await w.m.sweep();
  assert.deepEqual(Object.keys(w.saved().machines).sort(), ["done:1", "live:1"]);
  assert.equal(w.f.vms.size, 2);
});

test("sweep: a live run whose machine is gone is told at once", async () => {
  const w = world();
  const { workerId } = await w.acquire();
  w.runs["job-1:1"] = { live: true };
  await w.f.api.deleteVm(w.vm().id);
  await w.m.sweep();
  assert.deepEqual(w.coreCalls.at(-1), ["gone", workerId]);
  assert.deepEqual(w.saved().machines, {});
});

test("only machines with both the slug and this box's id are ever deleted", async () => {
  const w = world();
  const ours = { owner: "manta", box: "box-1" };
  await foreign(w, "manta-task-otherbox", { owner: "manta", box: "box-2" });
  await foreign(w, "manta-task-nometa", {});
  await foreign(w, "ronda-abc", ours);
  await foreign(w, "", ours);
  await foreign(w, "manta-task-orphan", ours);
  await w.m.sweep();
  assert.deepEqual([...w.f.vms.values()].map((v) => v.slug), ["manta-task-otherbox", "manta-task-nometa", "ronda-abc", ""]);
});

test("a record pointing at a machine that isn't ours is never deleted through remove", async () => {
  const w = world();
  await w.acquire();
  w.vm().metadata = { owner: "manta", box: "box-2" };
  await w.m.remove("job-1:1");
  assert.equal(w.f.vms.size, 1);
});

test("a delete that fails is kept and tried again by the sweep", async () => {
  const w = world();
  await w.acquire();
  w.f.hooks.deleteVm = () => { throw new Error("api down"); };
  await assert.rejects(w.m.remove("job-1:1"), /api down/);
  delete w.f.hooks.deleteVm;
  await w.m.sweep();
  assert.equal(w.f.vms.size, 0);
});

// ---- a login that arrives while the machine is being worked on ----
const bearers = (w) => [...w.f.rules.values()].map((r) => r.transform[0].headers.authorization);
/** Holds the fake's `op` until the returned function is called. */
function held(w, op) {
  let release;
  const gate = new Promise((r) => (release = r));
  w.f.hooks[op] = () => gate;
  return () => (delete w.f.hooks[op], release());
}

test("a login during a resume waits for it and is then applied", async () => {
  const w = world();
  const { workerId } = await w.acquire();
  w.f.hooks.exec = (_vm, command) => void (command === "systemctl start manta-worker" && setImmediate(() => w.m.onWorker("online", workerId)));
  await w.m.pause("job-1:1", { keep: false, git: SAVED });
  const go = held(w, "startVm");
  const resumed = w.m.resume("job-1:1", { runKey: "job-1:2", login: { token: "tok-of-the-resume" }, limitMs: HOUR });
  const applied = w.m.login("job-1:2", { token: "tok-newer" });
  setTimeout(go, 20);
  await resumed;
  assert.equal(await applied, true);
  assert.deepEqual(bearers(w), ["Bearer tok-newer"]);
});

test("of several logins that wait, the newest is applied and all are answered with it; the sweep is waited for too", async () => {
  const w = world();
  await w.acquire();
  const go = held(w, "updateRule");
  const first = w.m.login("job-1:1", { token: "tok-1" });
  await new Promise((r) => setTimeout(r, 5)); // the first is now replacing the rule
  const waiting = [w.m.login("job-1:1", { token: "tok-2" }), w.m.login("job-1:1", { token: "tok-3" })];
  setTimeout(go, 20);
  assert.deepEqual(await Promise.all([first, ...waiting]), [true, true, true]);
  assert.deepEqual(bearers(w), ["Bearer tok-3"]);
  assert.equal(w.f.calls.filter(([n]) => n === "updateRule").length, 2);

  w.runs["job-1:1"] = { live: true, git: null };
  const swept = held(w, "getVm");
  w.f.api.listVms = async () => ({ vms: [], busy: 0 }); // the sweep has to ask for the machine itself
  const sweep = w.m.sweep();
  await new Promise((r) => setTimeout(r, 20));
  const during = w.m.login("job-1:1", { token: "tok-4" });
  setTimeout(swept, 20);
  assert.equal(await during, true);
  await sweep;
});

test("a login that waited for a resume that failed is answered as a failure", async () => {
  const w = world();
  await w.acquire();
  await w.m.pause("job-1:1", { keep: false, git: SAVED });
  w.f.hooks.startVm = () => new Promise((_, reject) => setTimeout(reject, 20, new Error("freestyle is down")));
  const resumed = assert.rejects(w.m.resume("job-1:1", { login: LOGIN, limitMs: HOUR }), /freestyle is down/);
  assert.equal(await w.m.login("job-1:1", { token: "tok-newer" }), false);
  await resumed;
});

/** An account that takes `limit` machines, resting ones included. */
function limited(w, limit) {
  w.f.hooks.createVm = () => {
    if (w.f.vms.size >= limit) throw Object.assign(new Error("limit"), { status: 429, code: "LIMIT_EXCEEDED" });
  };
}
const rests = async (w, runKey, git) => {
  await w.acquire(runKey);
  await w.m.pause(runKey, { git, keep: git !== SAVED });
  w.runs[runKey] = { live: false, git };
  w.t += 1000;
};
const runsOf = (w) => [...w.f.vms.values()].map((v) => v.spec.metadata.run).sort();

test("a full account: the machine resting longest with nothing unsaved goes, and the new one is made", async () => {
  const w = world();
  await rests(w, "unsaved:1", LEFT);
  await rests(w, "old:1", SAVED);
  await rests(w, "new:1", SAVED);
  limited(w, 3);
  await w.acquire("job-1:1");
  assert.deepEqual(runsOf(w), ["job-1:1", "new:1", "unsaved:1"]);
  assert.deepEqual(Object.keys(w.saved().machines).sort(), ["job-1:1", "new:1", "unsaved:1"]);
});

test("a full account with one resting machine with unsaved work and one without: only the second goes; with only the first, nothing goes", async () => {
  const w = world();
  await rests(w, "unsaved:1", LEFT);
  await rests(w, "saved:1", SAVED);
  limited(w, 2);
  await w.acquire("job-1:1");
  assert.deepEqual(runsOf(w), ["job-1:1", "unsaved:1"]);
  await w.m.pause("job-1:1", { git: LEFT, keep: true });
  await assert.rejects(w.acquire("job-2:1"), /limit/);
  assert.deepEqual(runsOf(w), ["job-1:1", "unsaved:1"]);
  assert.deepEqual(Object.keys(w.saved().machines).sort(), ["job-1:1", "unsaved:1"]);
});

test("a full account: a resting machine with a live run, or being worked on, is not taken; a second 'full' is the answer", async () => {
  const w = world({ jobLive: (jobId) => jobId === "followed", acquireMs: 300 });
  await rests(w, "followed:1", SAVED);
  await rests(w, "live:1", SAVED);
  await rests(w, "busy:1", SAVED);
  w.runs["live:1"] = { live: true };
  let release;
  w.f.hooks.startVm = () => new Promise((r) => (release = r));
  const waking = w.m.resume("busy:1", { runKey: "busy:2", login: LOGIN, limitMs: HOUR }).catch(() => {});
  while (!release) await new Promise((r) => setTimeout(r, 1));
  limited(w, 3);
  await assert.rejects(w.acquire("job-1:1"), /limit/);
  assert.deepEqual(runsOf(w), ["busy:1", "followed:1", "live:1"]);
  release();
  await waking;
});

test("a full account that stays full after a delete: one machine goes, not every one", async () => {
  const w = world();
  await rests(w, "old:1", SAVED);
  await rests(w, "new:1", SAVED);
  limited(w, 0);
  await assert.rejects(w.acquire("job-1:1"), /limit/);
  assert.deepEqual(runsOf(w), ["new:1"]);
});

// the saved states of making room: the victim marked for deletion, then the victim gone with the new one only recorded
for (const cut of ["deleteVm", "createVm"]) {
  test(`a restart while room is made, held at ${cut}: the same machines in the end`, async () => {
    const w = world({ acquireMs: 2000 });
    await rests(w, "unsaved:1", LEFT);
    await rests(w, "saved:1", SAVED);
    limited(w, 2);
    const full = w.f.hooks.createVm;
    let creates = 0;
    if (cut === "createVm") w.f.hooks.createVm = async (...a) => (++creates === 2 ? new Promise(() => {}) : full(...a));
    else w.f.hooks.deleteVm = () => new Promise(() => {});
    w.acquire("job-1:1").catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    delete w.f.hooks.deleteVm;
    w.f.hooks.createVm = full;
    w.boot();
    await w.m.sweep();
    await w.acquire("job-1:1");
    assert.deepEqual(runsOf(w), ["job-1:1", "unsaved:1"]);
    assert.deepEqual(Object.keys(w.saved().machines).sort(), ["job-1:1", "unsaved:1"]);
    w.m.stop();
  });
}

// ---- the step a late machine was at, and the one timing line ----
const NEVER = () => new Promise(() => {});
const timing = (w) => w.logs.filter((l) => / machine (ready in|after) /.test(l));
/** Lets everything that waits on no mocked timer happen. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
/** → `{ done, error, machine }` of an acquire, filled in when it ends. */
function started(promise) {
  const run = { done: false };
  promise.then(
    (machine) => Object.assign(run, { done: true, machine }),
    (e) => Object.assign(run, { done: true, error: e.message }),
  );
  return run;
}
const enrolled = (w) => w.m.onWorker("enrolled", JSON.parse(w.vm().execs.find((e) => e.stdin).stdin).workerId);
const online = (w) => w.m.onWorker("online", JSON.parse(w.vm().execs.find((e) => e.stdin).stdin).workerId);

test("a new machine that is too late says which step it was at, and is removed", async () => {
  for (const [hook, step] of [["createVm", "making it"], ["listRules", "checking it"], ["exec", "starting its worker"], [null, "waiting for its worker"]]) {
    const w = world({ hello: false, acquireMs: 100 });
    if (hook) w.f.hooks[hook] = NEVER;
    await assert.rejects(w.acquire(), (e) => e.message.endsWith(`(${step})`));
    assert.equal(w.f.vms.size, 0);
  }
});

test("an account that never answers: too late while asking it, and nothing is recorded or made", async () => {
  const w = world({ acquireMs: 100 });
  w.f.hooks.listVms = NEVER;
  await assert.rejects(w.acquire(), { message: "no machine within 0.1 s (asking the account)" });
  assert.equal(w.f.calls.filter(([n]) => n === "createVm").length, 0);
  assert.throws(() => w.saved(), /ENOENT/);
  assert.deepEqual(timing(w).map((l) => l.replace(/after [\d.]+ s/, "after N s")), ["warn run job-1:1: no machine after N s"]);
});

test("a worker that enrolled and never said hello: too late while waiting for its engine", async () => {
  const w = world({ hello: false, acquireMs: 100 });
  w.f.hooks.exec = (_vm, _command, o) => void (o?.stdin && setImmediate(() => w.m.onWorker("enrolled", JSON.parse(o.stdin).workerId)));
  await assert.rejects(w.acquire(), { message: "no machine within 0.1 s (waiting for its engine)" });
  assert.equal(w.f.vms.size, 0);
});

test("the second make after a full account is 'making it' again", async () => {
  const w = world({ acquireMs: 100 });
  await rests(w, "old:1", SAVED);
  let creates = 0;
  w.f.hooks.createVm = () => {
    if (++creates === 1) throw Object.assign(new Error("limit"), { status: 429, code: "LIMIT_EXCEEDED" });
    return NEVER();
  };
  await assert.rejects(w.acquire("job-1:1"), { message: "no machine within 0.1 s (making it)" });
});

test("a new machine has 90 s: a hello at 25 s gives the task its machine, one still missing at 90 s is refused once and the machine deleted", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  for (const late of [false, true]) {
    const w = world({ hello: false, acquireMs: undefined });
    const run = started(w.acquire());
    await settle();
    t.mock.timers.tick(25_000);
    await settle();
    assert.equal(run.done, false);
    if (!late) online(w);
    else t.mock.timers.tick(65_000);
    await settle();
    assert.equal(run.done, true);
    assert.equal(run.error, late ? "no machine within 90 s (waiting for its worker)" : undefined);
    assert.equal(w.f.vms.size, late ? 0 : 1);
    assert.equal(w.f.calls.filter(([n]) => n === "deleteVm").length, late ? 1 : 0);
  }
});

/** Each step of a launch takes its part of mocked time: account 0.3 s, made 0.6, checked 0.2, started 1.1. */
function slowSteps(t, w) {
  w.f.hooks.listVms = () => t.mock.timers.tick(300);
  w.f.hooks.createVm = () => t.mock.timers.tick(600);
  w.f.hooks.listRules = () => t.mock.timers.tick(200);
  w.f.hooks.exec = (_vm, _command, o) => void (o?.stdin && t.mock.timers.tick(1100));
}

test("a new machine that is ready writes one line with each step's time, and one that fails one with the steps reached", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const w = world({ hello: false, acquireMs: undefined });
  slowSteps(t, w);
  const run = started(w.acquire());
  await settle();
  t.mock.timers.tick(1400);
  enrolled(w);
  t.mock.timers.tick(3600);
  online(w);
  await settle();
  assert.equal(run.error, undefined);
  assert.deepEqual(timing(w), ["info run job-1:1: machine ready in 7.2 s (account 0.3, made 0.6, checked 0.2, started 1.1, enrolled 1.4, engine 3.6)"]);

  const failed = world({ hello: false, acquireMs: undefined });
  slowSteps(t, failed);
  const late = started(failed.acquire());
  await settle();
  t.mock.timers.tick(87_800);
  await settle();
  assert.equal(late.error, "no machine within 90 s (waiting for its worker)");
  assert.deepEqual(timing(failed), ["warn run job-1:1: no machine after 90.0 s (account 0.3, made 0.6, checked 0.2, started 1.1)"]);
  assert.doesNotMatch([...w.logs, ...failed.logs].join("\n"), /MARKER|box\.example/);
});

test("a machine that is ready after 40 s is used; one made after 90 s is deleted the moment it arrives", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const w = world({ hello: false, acquireMs: undefined });
  const run = started(w.acquire());
  await settle();
  t.mock.timers.tick(40_000);
  await settle();
  assert.equal(run.done, false, "still waiting for it");
  online(w);
  await settle();
  assert.equal(run.error, undefined);
  assert.equal(w.f.vms.size, 1);

  const slow = world({ acquireMs: undefined });
  let release;
  slow.f.hooks.createVm = () => new Promise((r) => (release = r));
  const late = started(slow.acquire());
  await settle();
  t.mock.timers.tick(90_000);
  await settle();
  assert.match(late.error, /no machine within 90 s \(making it\)/);
  release();
  await settle();
  assert.equal(slow.f.vms.size, 0);
});

test("a wake writes one line with its own steps, ready or not", async (t) => {
  const w = world({ acquireMs: undefined });
  const { workerId } = await w.acquire();
  await w.m.pause("job-1:1", { keep: true, git: LEFT });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  w.f.hooks.updateRule = () => t.mock.timers.tick(400);
  w.f.hooks.startVm = () => t.mock.timers.tick(900);
  w.f.hooks.exec = undefined;
  w.logs.length = 0;
  const run = started(w.m.resume("job-1:1", { runKey: "job-1:2", login: LOGIN, limitMs: HOUR }));
  await settle();
  t.mock.timers.tick(2000);
  w.m.onWorker("online", workerId);
  await settle();
  assert.equal(run.error, undefined);
  assert.deepEqual(timing(w), ["info run job-1:2: machine ready in 3.3 s (prepared 0.4, started 0.9, engine 2.0)"]);

  await w.m.pause("job-1:2", { keep: true, git: LEFT });
  w.logs.length = 0;
  const late = started(w.m.resume("job-1:2", { runKey: "job-1:3", login: LOGIN, limitMs: HOUR }));
  await settle();
  t.mock.timers.tick(88_700);
  await settle();
  assert.equal(late.error, "no machine within 90 s (waiting for its worker)");
  assert.deepEqual(timing(w), ["warn run job-1:3: no machine after 90.0 s (prepared 0.4, started 0.9)"]);
});

// The provider's usage ledger (usage.mjs), as the machines write it.
function ledgered() {
  const w = world();
  writeFileSync(w.file, JSON.stringify({ usage: { freestyle: { from: 0, days: {} } } }));
  w.boot();
  w.used = () => usageNow(w.saved(), "freestyle", w.t).days.reduce((sum, d) => ({ usd: sum.usd + d.usd, hours: sum.hours + d.hours }), { usd: 0, hours: 0 });
  // the machine takes a while to be made: that is start-up, not agent hours
  w.f.hooks.createVm = () => void (w.t += HOUR / 4);
  return w;
}
const close = (got, want) => assert.ok(Math.abs(got - want) < 1e-9, `${got} is not ${want}`);

test("usage: agent hours run from the ready worker to the result, not while starting up or paused", async () => {
  const w = ledgered();
  await w.acquire();
  w.t += HOUR;
  w.m.worked("job-1:1"); // the result
  w.t += HOUR / 10; // a slow pause
  await w.m.pause("job-1:1", { keep: false, git: SAVED });
  w.t += 2 * HOUR;
  close(w.used().hours, 1);
  w.m.worked("job-1:1"); // a result delivered again adds nothing
  close(w.used().hours, 1);
});

test("usage: a machine paused without a result stops counting there; its cost is the limit's, apart from paused storage", async () => {
  const w = ledgered();
  await w.acquire();
  w.t += HOUR;
  await w.m.pause("job-1:1", { keep: false, git: SAVED });
  close(w.used().hours, 1);
  const days = Object.values(w.saved().days).reduce((a, b) => a + b, 0);
  close(w.used().usd, days);
});

test("usage: a restart in the middle of a run loses and doubles nothing; a woken machine counts again from ready", async () => {
  const w = ledgered();
  const first = await w.acquire();
  w.t += HOUR;
  w.boot();
  w.t += HOUR / 2;
  await w.m.pause("job-1:1", { keep: false, git: SAVED });
  w.boot();
  close(w.used().hours, 1.5);
  w.t += 3 * HOUR;
  w.f.hooks.startVm = () => void setImmediate(() => w.m.onWorker("online", first.workerId));
  await w.m.resume("job-1:1", { runKey: "job-1:2", login: LOGIN, limitMs: 2 * HOUR });
  w.t += HOUR;
  w.m.worked("job-1:2");
  close(w.used().hours, 2.5);
});

test("usage: a machine past its time limit stops counting", async () => {
  const w = ledgered();
  await w.acquire(); // 2 h and 15 min of margin, from when it was made: a quarter of an hour of that was start-up
  w.t += 10 * HOUR;
  close(w.used().hours, 2);
  w.m.worked("job-1:1");
  close(w.used().hours, 2);
});

test("usage: with a damaged ledger, repeated clean-up books a machine's spend once", async () => {
  const w = world();
  writeFileSync(w.file, JSON.stringify({ usage: { freestyle: { from: 0, days: null } } }));
  w.boot();
  await w.acquire();
  w.t += 10 * HOUR; // nobody knows its run: the sweep deletes it, billed up to its cap of 2 h 15
  for (let i = 0; i < 3; i++) await w.m.sweep().catch(() => {});
  assert.deepEqual(w.saved().machines, {});
  const booked = Object.values(w.saved().days).reduce((a, b) => a + b, 0);
  close(booked, hourlyUsd({ cpu: 8, memoryGiB: 16, storageGiB: 64 }) * 2.25);
});

test("a follow-up arriving as a try is starting, before the machine is woken, goes first and no try is counted", async () => {
  let asked = 0;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let fetched = 0;
  const w = world({
    fetchLeft: async () => (fetched++, { done: false }),
    // the sweep asks about the run first, then the try
    lookup: async () => (++asked === 2 && (await gate), { live: false, git: LEFT }),
  });
  const { workerId } = await w.acquire();
  await w.m.pause("job-1:1", { git: LEFT });
  w.f.hooks.startVm = () => void setImmediate(() => w.m.onWorker("online", workerId));
  asked = 0;
  await w.m.sweep();
  while (asked < 2) await new Promise((resolve) => setImmediate(resolve));
  const next = w.m.resume("job-1:1", { runKey: "job-1:2", login: LOGIN, limitMs: HOUR });
  release();
  await next;
  const rec = w.saved().machines["job-1:2"];
  assert.deepEqual([rec.state, rec.rescue, rec.fetching, fetched], ["running", undefined, undefined, 0]);
});

test("a cleanup command that fails puts none of its output in the log, at the pause nor when the sweep pauses again", async () => {
  const w = world();
  await w.acquire();
  const enrols = w.f.hooks.exec;
  w.f.hooks.exec = (vmId, command, o) => {
    if (command.startsWith("systemctl stop manta-worker")) throw Object.assign(new Error("freestyle exec failed with status 1: MARKER-output"), { exit: 1 });
    return enrols(vmId, command, o);
  };
  await w.m.pause("job-1:1", { git: LEFT });
  w.vm().state = "running"; // Freestyle woke it
  await w.m.sweep();
  assert.equal(w.vm().state, "paused");
  assert.ok(w.logs.some((l) => /may not stay paused.*status 1/.test(l)), w.logs.join("\n"));
  assert.doesNotMatch(w.logs.join("\n"), /MARKER-output/);
});

// ---- a pause that fails after a fetch ----

/** Two ended tasks with work left, and a fetch that saves whatever it is asked for. */
async function twoEnded(extra = {}) {
  const fetchLeft = async (rec) => {
    w.fetched.push(rec.runKey);
    await w.f.client.startVm(rec.vmId);
    return { done: true, sha: "5".repeat(40), commitsElsewhere: false };
  };
  const w = world({ fetchLeft, ...extra });
  w.fetched = [];
  w.runs = {};
  for (const key of ["job-1:1", "job-2:1"]) {
    await w.acquire(key);
    await w.m.pause(key, { git: LEFT });
    w.runs[key] = { live: false, git: LEFT };
  }
  return w;
}
const settled = async () => {
  for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve));
};
const up = (w) => [...w.f.vms.values()].filter((v) => v.state === "running").length;

test("a pause that fails after a fetch: no other fetch starts, the outcome is kept over a restart, and is told exactly once", async () => {
  const w = await twoEnded();
  const pauseVm = w.f.client.pauseVm;
  let down = true;
  w.f.client.pauseVm = async (id) => {
    if (down) throw new Error("freestyle did not answer");
    return pauseVm(id);
  };
  await w.m.sweep();
  await settled();
  const news = () => Object.values(w.saved().news ?? {});
  assert.deepEqual([w.fetched, up(w)], [["job-1:1"], 1]);
  const stored = w.saved().machines["job-1:1"];
  assert.deepEqual([stored.keep, stored.rescue.done, stored.deleteAt], [false, "saved", w.t + 4 * HOUR]);
  assert.deepEqual(news().map((n) => [n.key, n.outcome, n.sha, n.deleteAt]), [["job-1:1", "saved", "5".repeat(40), w.t + 4 * HOUR]]);

  w.boot(); // started again, the provider still not answering
  await w.m.sweep().catch(() => {});
  await settled();
  assert.deepEqual([w.fetched, up(w)], [["job-1:1"], 1]);

  down = false;
  await w.m.sweep();
  await settled();
  const first = w.saved().machines["job-1:1"];
  assert.deepEqual([first.fetching, first.keep, first.deleteAt, w.fetched, up(w)], [undefined, false, w.t + 4 * HOUR, ["job-1:1", "job-2:1"], 0]);
  assert.deepEqual(news().map((n) => n.key).sort(), ["job-1:1", "job-2:1"]);
});

test("a pause that fails after the last try failed: the machine keeps its 7 days, and the failure is told once", async () => {
  const w = world({ fetchLeft: async () => ({ done: false }) });
  w.runs = {};
  await w.acquire();
  await w.m.pause("job-1:1", { git: LEFT });
  w.runs["job-1:1"] = { live: false, git: LEFT };
  const data = w.saved();
  const { deleteAt } = data.machines["job-1:1"];
  data.machines["job-1:1"].rescue = { tries: 1, at: w.t - 2 * HOUR }; // the first try failed
  writeFileSync(w.file, JSON.stringify(data));
  w.boot();
  const pauseVm = w.f.client.pauseVm;
  w.f.client.pauseVm = async () => {
    throw new Error("freestyle did not answer");
  };
  await w.m.sweep();
  await settled();
  w.f.client.pauseVm = pauseVm;
  w.boot();
  await w.m.sweep();
  await w.m.sweep();
  await settled();
  const rec = w.saved().machines["job-1:1"];
  assert.deepEqual([rec.fetching, rec.keep, rec.deleteAt, rec.rescue.done, up(w)], [undefined, true, deleteAt, "failed", 0]);
  assert.deepEqual(Object.values(w.saved().news).map((n) => [n.key, n.outcome]), [["job-1:1", "failed"]]);
});

// ---- a fetch gives way to new work ----

/** Two ended tasks and a fetch that stays under way until it is given up. */
async function fetching() {
  const w = await twoEnded({
    fetchLeft: async (rec, { signal }) => {
      w.fetched.push(rec.runKey);
      await w.f.client.startVm(rec.vmId);
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  let most = 0;
  const startVm = w.f.client.startVm;
  const createVm = w.f.client.createVm;
  const counting = (op) => async (...args) => {
    const out = await op(...args);
    most = Math.max(most, up(w));
    return out;
  };
  Object.assign(w.f.client, { startVm: counting(startVm), createVm: counting(createVm) });
  w.most = () => most;
  return w;
}

test("a new task takes the place a fetch holds, over a backlog: the fetch is not counted and no other one gets in first", async () => {
  const w = await fetching();
  w.settings.maxMachines = 1;
  await w.m.sweep();
  await settled();
  await w.acquire("job-3:1");
  await settled();
  assert.deepEqual([w.fetched, w.saved().machines["job-1:1"].rescue, w.saved().machines["job-2:1"].rescue], [["job-1:1"], undefined, undefined]);
  assert.deepEqual([w.most(), up(w)], [1, 1]);
});

test("a new task takes the money a fetch holds of the daily limit, and the limit is not passed", async () => {
  const w = await fetching();
  // room for the new task's hour and margin, not for that and the fetch's ten minutes
  const size = { cpu: 8, memoryGiB: 16, storageGiB: 64 };
  w.t += 13 * HOUR; // an hour before midnight: little of the day is left to count for what rests
  const resting = worstCase(w.saved().days, Object.values(w.saved().machines).map((r) => r.billing), w.t);
  w.settings.dailyUsd = resting + hourlyUsd(size) * 1.25 + hourlyUsd(size) / 12;
  const limit = w.settings.dailyUsd;
  await w.m.sweep();
  await settled();
  await w.acquire("job-3:1", { limitMs: HOUR });
  await settled();
  assert.deepEqual([w.fetched, w.saved().machines["job-1:1"].rescue, up(w)], [["job-1:1"], undefined, 1]);
  assert.ok(worstCase(w.saved().days, Object.values(w.saved().machines).map((r) => r.billing), w.t) <= limit);
});

test("a follow-up takes a machine whose pause after its fetch failed, also at a limit of one", async () => {
  const w = await twoEnded();
  w.settings.maxMachines = 1;
  const pauseVm = w.f.client.pauseVm;
  w.f.client.pauseVm = async () => {
    throw new Error("freestyle did not answer");
  };
  await w.m.sweep();
  await settled();
  w.f.client.pauseVm = pauseVm;
  const [{ workerId }] = Object.values(w.saved().machines);
  w.f.hooks.startVm = () => void setImmediate(() => w.m.onWorker("online", workerId));
  await w.m.resume("job-1:1", { runKey: "job-1:2", login: LOGIN, limitMs: HOUR });
  assert.deepEqual([w.saved().machines["job-1:2"].state, up(w)], ["running", 1]);
});

// ---- a machine started again to fetch what its task left is quiet ----

/** One paused machine, and what the account is asked while its work is fetched (`at`: a start, a power-off, the saving script). */
async function fetched({ startFails = false, cutOff = 0 } = {}) {
  const w = world();
  await w.acquire();
  await w.m.pause("job-1:1", { git: LEFT });
  const at = [];
  const login = () => [...w.f.rules.values()][0].transform[0].headers.authorization;
  let starts = 0;
  w.f.hooks.startVm = () => {
    at.push(`start with ${login()}`);
    if (++starts === 2 && startFails) throw new Error("freestyle did not answer");
  };
  w.f.hooks.exec = (_id, command) => {
    if (/systemctl poweroff/.test(command)) {
      at.push("power off");
      if (cutOff-- > 0) throw Object.assign(new Error("cut off"), { exit: null });
    }
    if (/pkill -KILL -u manta-worker/.test(command) && /install -d/.test(command)) at.push("kill what is left");
    if (/rescueSave\.mjs$/.test(command)) return at.push("save"), '{"looked":true,"nothing":true}';
    return "";
  };
  const provider = createFreestyleProvider({ client: w.f.client, box: "box-1", loginRetryMs: 1, offSeenMs: 1 });
  const vmId = w.vm().id;
  const ask = { files: { "saveWork.mjs": Buffer.from("x") }, input: {}, limitMs: 600_000, forMs: 24 * HOUR, ageMs: 1000, signal: new AbortController().signal, receive: async () => "received" };
  const got = provider.fetchWork(vmId, ask);
  return { w, at, login, provider, vmId, got };
}

test("nothing of the task goes on when its work is saved: no model login, a fresh boot, and the next wake puts the login back", async () => {
  const { w, at, login, provider, vmId, got } = await fetched();
  assert.equal(await got, "received");
  assert.deepEqual(at, ["start with Bearer none", "power off", "start with Bearer none", "kill what is left", "save"]);
  await provider.wake(vmId, { limitMs: HOUR, ageMs: 1000, tag: "job-1:2", login: LOGIN, ready: () => {} });
  assert.equal(login(), `Bearer ${LOGIN.token}`);
});

test("a machine that wakes too slowly to be switched off is asked again", async () => {
  const { at, got } = await fetched({ cutOff: 1 });
  assert.equal(await got, "received");
  assert.deepEqual(at, ["start with Bearer none", "power off", "power off", "start with Bearer none", "kill what is left", "save"]);
});

test("a try that leaves the machine switched off: it is at rest all the same", async () => {
  const { w, provider, vmId, got } = await fetched({ startFails: true });
  await assert.rejects(got, /did not answer/);
  assert.equal(w.vm().state, "stopped");
  await provider.rest(vmId, { forMs: 24 * HOUR, ageMs: 1000, expiring: () => {}, unsure: () => {} });
});
