import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { test } from "node:test";
import { LINK_HEADER } from "../link/common.mjs";
import { createRemoteJobs } from "./remoteJobs.mjs";
import { gitRemoveWorktree } from "../../server/local.mjs";
import { HEAD_HEADER } from "../../shared/workerProtocol/index.mjs";
import { createGit } from "../../worker/git.mjs";
import { commit, git as sh, makeRemote } from "../../worker/testServer.mjs";
import { createBundles } from "../workers/bundles.mjs";

const job = { id: "j1", name: "fix", agent: "agent-dev", isolation: "worktree", parentDirectory: "/repo", childSessionID: "ses_1", launch: { messageId: "msg_1" }, place: { on: "machine", key: "j1:1", tried: 1 } };
const opts = { model: { providerID: "anthropic", modelID: "claude-x", variant: "high" }, agent: "agent-dev", prompt: "go", baseCommit: "abc", permission: [{ permission: "*", pattern: "**", action: "deny" }, { permission: "external_directory", pattern: "/home/me/x/*", action: "allow" }] };

function setup(over = {}, extra = {}) {
  const calls = [];
  const link = {
    prepare: async () => ({ ready: true }),
    capacity: async () => ({ machines: 0, spentUsd: 0 }),
    submit: async (s) => (calls.push(["submit", s]), { ok: true, key: "j1:1", fresh: true }),
    holder: async () => null,
    abandon: async (key) => (calls.push(["abandon", key]), { ok: true }),
    stop: async (key) => calls.push(["stop", key]),
    ...over,
  };
  const engine = { remoteResult: async (...a) => calls.push(["result", ...a]) };
  const remote = createRemoteJobs({
    link,
    engine: () => engine,
    settings: () => ({ enabled: true, projects: { p: { setup: "npm ci" } }, agents: ["dev"], maxMachines: 3, dailyUsd: 30 }),
    home: "/home/me",
    projectOf: async () => "p",
    author: async () => ({ name: "n", email: "e@x" }),
    git: async (at, args) => (args[0] === "for-each-ref" ? "" : "tip\n"),
    loginFor: async () => ({ token: "box-login" }),
    packFor: async () => undefined,
    log: () => {},
    wait: () => new Promise((r) => setImmediate(r)),
    onLoginChange: () => {},
    liveRuns: async () => [],
    question: async (e) => void calls.push(["question", e]),
    conv: async (e) => void calls.push(["conv", e]),
    keyOfSession: async (id) => ({ ses_1: "j1:1", ses_2: "j2:3" })[id] ?? null,
    ...extra,
  });
  return { remote, calls, engine };
}

test("a launch submits the whole model, the author, and rules moved to the machine with no subagent", async () => {
  const { remote, calls } = setup();
  assert.deepEqual(await remote.launch(job, opts), { accepted: true, sessionId: "ses_1" });
  const { params, jobId, attempt } = calls[0][1];
  assert.deepEqual([jobId, attempt, params.session.model], ["j1", 1, "anthropic/claude-x#high"]);
  assert.deepEqual(params.workdir.author, { name: "n", email: "e@x" });
  assert.deepEqual(params.session.ruleset, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "external_directory", resource: "/home/manta-worker/x/*", effect: "allow" },
    { action: "external_directory", resource: "/home/me/x/*", effect: "allow" },
    // the task's checkout, by the project's path too
    { action: "external_directory", resource: "/repo", effect: "allow" },
    { action: "external_directory", resource: "/repo/*", effect: "allow" },
    { action: "subagent", resource: "*", effect: "deny" },
  ]);
});

test("a repeated launch submits the same run", async () => {
  const { remote, calls } = setup();
  assert.deepEqual(await remote.launch(job, opts), await remote.launch(job, opts));
  assert.deepEqual(calls[0][1], calls[1][1]);
});

test("a submission that does not answer in time is refused and abandoned", async () => {
  const { remote, calls } = setup({ submit: () => new Promise(() => {}) }, { launchMs: 30 });
  assert.deepEqual(await remote.launch(job, opts), { accepted: false, why: "no machine in time" });
  assert.equal(calls.some(([n, k]) => n === "abandon" && k === "j1:1"), true);
});

test("a refused or failing submission is abandoned; a box placement submits nothing", async () => {
  for (const submit of [async () => ({ ok: false, code: "no-snapshot", error: "none" }), async () => Promise.reject(new Error("link down"))]) {
    const { remote, calls } = setup({ submit });
    assert.equal((await remote.launch(job, opts)).accepted, false);
    assert.equal(calls[0][0], "abandon");
  }
  const { remote, calls } = setup({ capacity: async () => ({ machines: 3, spentUsd: 0 }) });
  assert.deepEqual(await remote.launch(job, opts), { accepted: false, why: "the machine limit" });
  // nothing is submitted; the key is given up, because a launch repeated after a restart may find its own run counted in the limit
  assert.deepEqual(calls, [["abandon", "j1:1"]]);
});

test("an account that takes no task: no machine is free, none is asked for", async () => {
  const { remote, calls } = setup({ capacity: async () => ({ machines: 0, spentUsd: 0, blocked: "refused" }) });
  assert.equal(await remote.free(), false);
  assert.equal(await remote.room(job), "full");
  assert.deepEqual(await remote.launch(job, opts), { accepted: false, why: "the account takes no task now (refused)" });
  assert.deepEqual(calls, [["abandon", "j1:1"]]);
});

test("every project and agent: a project without a recipe is submitted with nothing to set up, for a task and its next round", async () => {
  const all = () => ({ enabled: true, projects: "all", agents: "all", maxMachines: 3, dailyUsd: 30 });
  const { remote, calls } = setup({}, { settings: all });
  assert.equal(await remote.room(job), "yes");
  assert.equal((await remote.launch(job, opts)).accepted, true);
  assert.equal((await remote.nextRound({ ...job, place: { on: "machine", key: "j1:2" }, launch: { model: opts.model }, permission: [] }, { text: "again" })).accepted, true);
  assert.deepEqual(calls.map(([, s]) => s.params.workdir.setup), ["true", "true"]);
});

test("the next round is the next attempt, from the delivered tip", async () => {
  const { remote, calls } = setup();
  const answer = await remote.nextRound({ ...job, place: { on: "machine", key: "j1:2" }, launch: { model: opts.model }, permission: [] }, { text: "again" });
  assert.deepEqual(answer, { accepted: true, sessionId: "ses_1", fresh: true });
  assert.deepEqual([calls[0][1].attempt, calls[0][1].params.workdir.baseSha], [2, "tip"]);
});

test("a result is taken only when the engine stored it; stop names the run of the record", async () => {
  const { remote, calls, engine } = setup();
  const result = { jobId: "j1", attempt: 1 };
  engine.remoteResult = async () => Promise.reject(new Error("disk"));
  await assert.rejects(remote.handlers.result("j1:1", result), /disk/);
  await remote.stop({ ...job, place: { on: "machine", key: "j1:4" } });
  assert.deepEqual(calls, [["stop", "j1:4"]]);
});

test("the key of the record names the run in every call, also for a follow-up with its own job id", async () => {
  const { remote, calls } = setup({ pause: async (key) => calls.push(["pause", key]), remove: async (key) => calls.push(["remove", key]) });
  const follow = { ...job, id: "j9", attempt: 7, launch: { model: opts.model }, permission: [], place: { on: "machine", key: "j1:3", tried: 3 } };
  await remote.launch(follow, opts);
  await remote.nextRound(follow, { text: "again" });
  for (const [, sent] of calls) {
    assert.deepEqual([sent.jobId, sent.attempt, sent.params.convId, sent.params.session.prompt.messageId, sent.params.workdir.branch], ["j1", 3, "job-j1", "msg_j1_3", "fix-j1"]);
  }
  calls.length = 0;
  await remote.stop(follow);
  await remote.pause(follow);
  await remote.remove(follow);
  assert.deepEqual(calls, [["stop", "j1:3"], ["pause", "j1:3"], ["remove", "j1:3"]]);
});

test("the opening message of a run has the record's message id", async () => {
  const { remote, calls } = setup();
  await remote.nextRound({ ...job, id: "j9", launch: { model: opts.model, messageId: "msg_round" }, permission: [], place: { on: "machine", key: "j1:2" } }, { text: "again" });
  assert.equal(calls[0][1].params.session.prompt.messageId, "msg_round");
});

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (key) => ({ ...job, launch: { model: opts.model }, permission: [], place: { on: "machine", key } });

const turns = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

test("a machine that takes 100 s is waited for; after 135 s the launch goes to the box and the late run is abandoned", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let land;
  const { remote, calls } = setup({ submit: () => new Promise((r) => (land = () => r({ ok: true, fresh: true }))) });
  let answer;
  void remote.launch(job, opts).then((a) => (answer = a));
  await turns();
  t.mock.timers.tick(100_000);
  await turns();
  assert.equal(answer, undefined);
  land();
  await turns();
  assert.deepEqual(answer, { accepted: true, sessionId: "ses_1" });
  assert.deepEqual(calls.filter(([n]) => n === "abandon"), []);

  answer = undefined;
  void remote.launch(job, opts).then((a) => (answer = a));
  await turns();
  t.mock.timers.tick(135_000);
  await turns();
  assert.deepEqual(answer, { accepted: false, why: "no machine in time" });
  land();
  await turns();
  assert.deepEqual(calls.filter(([n]) => n === "abandon"), [["abandon", "j1:1"], ["abandon", "j1:1"]]);
});

test("a coordinator that doesn't say whether a project is ready is given up on after 45 s, not after a launch's whole wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { remote } = setup({ capacity: () => new Promise(() => {}) });
  let error;
  remote.room(job).catch((e) => (error = e.message));
  await turns();
  t.mock.timers.tick(45_000);
  await turns();
  assert.match(error, /did not answer in time/);
});

test("work that is late before the submission never submits", async () => {
  let release;
  const { remote, calls } = setup({}, { launchMs: 30, loginFor: () => new Promise((r) => (release = () => r({ token: "t" }))) });
  assert.deepEqual(await remote.launch(job, opts), { accepted: false, why: "no machine in time" });
  release();
  await pause(20);
  assert.deepEqual(calls.filter(([n]) => n === "submit"), []);
});

test("a round that lands late is abandoned by its own key only, never the newer round", async () => {
  let land;
  const { remote, calls } = setup(
    { submit: (s) => (s.attempt === 2 ? new Promise((r) => (land = () => r({ ok: true, fresh: false }))) : Promise.resolve({ ok: true, fresh: false })) },
    { launchMs: 30 },
  );
  assert.equal((await remote.nextRound(round("j1:2"), { text: "a" })).accepted, false);
  assert.equal((await remote.nextRound(round("j1:3"), { text: "b" })).accepted, true);
  land();
  await pause(20);
  assert.deepEqual(calls, [["abandon", "j1:2"], ["abandon", "j1:2"]]);
});

test("a usage row goes to the run it names, and is taken only when the engine stored it", async () => {
  const { remote, calls, engine } = setup();
  const row = { id: 7, jobId: "j1", attempt: 2, usd: 0.1 };
  engine.remoteUsage = async (...a) => calls.push(["usage", ...a]);
  await remote.handlers.usage(row);
  assert.deepEqual(calls, [["usage", "j1:2", row]]);
  engine.remoteUsage = async () => Promise.reject(new Error("disk"));
  await assert.rejects(remote.handlers.usage(row), /disk/);
});

/** A box login that can be renewed, a link that records what reached which run. */
function logins(over = {}, extra = {}) {
  const box = { token: "tok-1", renew: null };
  const sent = [];
  const s = setup(
    { login: async ({ key, token }) => sent.push([key, token]), ...over },
    { loginFor: async () => ({ token: box.token }), onLoginChange: (cb) => (box.renew = () => cb()), ...extra },
  );
  return { ...s, box, sent };
}

test("a renewed login goes to every live run, also one from before a restart, and to no ended one", async () => {
  const before = { ...job, launch: { model: opts.model }, place: { on: "machine", key: "j8:2" } };
  const { remote, box, sent, engine } = logins({}, { liveRuns: async () => [before] });
  engine.remoteResult = async () => {};
  await remote.launch(job, opts);
  box.token = "tok-2";
  box.renew();
  await pause(20);
  assert.deepEqual(sent.sort(), [["j1:1", "tok-2"], ["j8:2", "tok-2"]]);
  await remote.handlers.result("j1:1", { jobId: "j1", attempt: 1 });
  await remote.handlers.result("j8:2", { jobId: "j8", attempt: 2 });
  sent.length = 0;
  box.token = "tok-3";
  box.renew();
  await pause(20);
  assert.deepEqual(sent, []);
});

test("a login is retried with growing pauses until accepted, and the newest one wins", async () => {
  const pauses = [];
  let box;
  const taken = [];
  const s = logins(
    {
      login: async ({ token }) => {
        if (pauses.length === 2) box.token = "tok-3";
        if (pauses.length < 3) throw new Error("no running machine for that task");
        taken.push(token);
      },
    },
    { wait: async (ms) => void pauses.push(ms) },
  );
  box = s.box;
  await s.remote.launch(job, opts);
  box.token = "tok-2";
  box.renew();
  await pause(20);
  assert.deepEqual(pauses, [1000, 2000, 4000]);
  assert.deepEqual(taken, ["tok-3"]);
});

test("a login that changed while the machine was being made is sent once the run is accepted", async () => {
  const { remote, box, sent } = logins({ submit: async () => ((box.token = "tok-2"), { ok: true, fresh: true }) });
  await remote.launch(job, opts);
  await pause(20);
  assert.deepEqual(sent, [["j1:1", "tok-2"]]);
});

test("retrying a login ends with the run", async () => {
  let tries = 0;
  const { remote, box, engine } = logins({ login: async () => Promise.reject(new Error(`try ${++tries}`)) }, { wait: () => pause(2) });
  engine.remoteResult = async () => {};
  await remote.launch(job, opts);
  box.token = "tok-2";
  box.renew();
  await pause(20);
  assert.ok(tries > 1);
  await remote.handlers.result("j1:1", { jobId: "j1", attempt: 1 });
  await pause(10);
  const after = tries;
  await pause(30);
  assert.equal(tries, after);
});

test("a login value is in no log line and no refusal", async () => {
  const lines = [];
  const log = (l) => lines.push(l);
  const secret = "MARKER-login";
  const echo = async () => Promise.reject(new Error(`bad ${secret}`));
  for (const over of [{ submit: echo }, { submit: async () => ({ ok: false, code: "x", error: secret }) }]) {
    const { remote } = setup(over, { log, loginFor: async () => ({ token: secret }) });
    lines.push((await remote.launch(job, opts)).why);
  }
  const unreadable = setup({}, { log, loginFor: echo });
  lines.push((await unreadable.remote.launch(job, opts)).why);
  const { remote, box } = logins({ login: async ({ token }) => Promise.reject(new Error(`refused ${token}`)) }, { log, wait: () => pause(5) });
  await remote.launch(job, opts);
  box.token = secret;
  box.renew();
  await pause(20);
  assert.ok(lines.some((l) => l.includes("refused [login]")));
  assert.deepEqual(lines.filter((l) => l.includes(secret)), []);
  box.token = "tok-1"; // ends the retries: nothing left to send
});

/** The coordinator's engine answers (`sessions/remoteHost.mjs`), and a link that points at them. `answers[path]` missing = 500. */
async function engineAnswers(t, answers) {
  const server = createServer((req, res) => {
    const body = req.headers[LINK_HEADER] === "s" && answers[req.url];
    res.writeHead(body ? 200 : 500).end(JSON.stringify(body || {}));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { engine: () => ({ port: server.address().port, headers: { [LINK_HEADER]: "s" } }) };
}
const sessions = {
  sessions: [
    { id: "ses_1", parentID: "lead", running: true, closed: false },
    { id: "ses_2", parentID: "lead", running: false, closed: false },
    { id: "ses_gone", parentID: "lead", running: false, closed: true },
  ],
};
const answers = () => ({
  "/engine/_remote/pending": { questions: [{ id: "q1", sessionID: "ses_1" }], permissions: [{ id: "p1", sessionID: "ses_1" }], commands: [] },
  "/engine/_remote/sessions": sessions,
  "/engine/api/session/ses_1/inbox": { data: [] },
  "/engine/api/session/ses_2/inbox": { data: [{ id: "msg_w" }] },
});
const sorted = (calls) => calls.map((c) => JSON.stringify(c)).sort();
const status = (id, state) => ["conv", { kind: "status", status: { id, parentID: "lead", state } }];
const everything = () => [
  ["question", { ask: { askId: "q1", kind: "question", body: { id: "q1", sessionID: "ses_1" } } }],
  ["question", { ask: { askId: "p1", kind: "permission", body: { id: "p1", sessionID: "ses_1" } } }],
  status("ses_1", "busy"),
  status("ses_2", "idle"),
  status("ses_gone", "idle"),
  ["waiting", "j2"],
];

test("every connect reads what is sent only once and passes it to the live handlers", async (t) => {
  const { remote, calls, engine } = setup(await engineAnswers(t, answers()));
  engine.remoteWaiting = async (jobId) => void calls.push(["waiting", jobId]);
  for (const reconnect of [false, true]) {
    calls.length = 0;
    await remote.handlers.connected({ reconnect });
    assert.deepEqual(sorted(calls), sorted(everything()));
  }
});

test("an unread answer settles nothing and is read again", async (t) => {
  const served = {};
  const all = answers();
  let tries = 0;
  const { remote, calls, engine } = setup(await engineAnswers(t, served), {
    wait: async () => {
      // one answer more each time round, the unreadable list first
      tries++;
      if (tries === 2) {
        assert.deepEqual(calls, []);
        served["/engine/_remote/sessions"] = sessions;
        served["/engine/api/session/ses_1/inbox"] = {};
      }
      if (tries === 6) Object.assign(served, all);
      await pause(2);
    },
  });
  engine.remoteWaiting = async (jobId) => void calls.push(["waiting", jobId]);
  served["/engine/_remote/sessions"] = { sessions: "?" };
  await remote.handlers.connected({ reconnect: false });
  assert.deepEqual(sorted(calls), sorted(everything()));
});

test("a status heard live while the lists are read is not overwritten by the older answer", async (t) => {
  const link = await engineAnswers(t, answers());
  const { remote, calls, engine } = setup(link);
  engine.remoteWaiting = async () => {};
  const reading = remote.handlers.connected({ reconnect: true });
  await remote.handlers.conv({ kind: "status", status: { id: "ses_1", state: "idle" } });
  await reading;
  assert.deepEqual(
    calls.filter(([n, e]) => n === "conv" && e.status.id === "ses_1"),
    [["conv", { kind: "status", status: { id: "ses_1", state: "idle" } }]],
  );
});

test("progress and a waiting message reach the task named by the run's key", async () => {
  const { remote, calls, engine } = setup();
  engine.remoteProgress = async (...a) => calls.push(["progress", ...a]);
  engine.remoteWaiting = async (...a) => calls.push(["waiting", ...a]);
  await remote.handlers.progress({ key: "j1:3", progress: { label: "testing" } });
  await remote.handlers.waiting({ key: "j1:3", messageIds: ["m"] });
  assert.deepEqual(calls, [["progress", "j1", { label: "testing" }], ["waiting", "j1"]]);
});

test("pause and remove resolve when the coordinator has it, and fail when it does not", async () => {
  const taken = setup({ pause: async (key) => taken.calls.push(["pause", key]), remove: async (key) => taken.calls.push(["remove", key]) });
  await taken.remote.pause(job);
  await taken.remote.remove(job);
  assert.deepEqual(taken.calls, [["pause", "j1:1"], ["remove", "j1:1"]]);
  const down = async () => Promise.reject(new Error("link down"));
  const lost = setup({ pause: down, remove: down });
  await assert.rejects(lost.remote.pause(job), /link down/);
  await assert.rejects(lost.remote.remove(job), /link down/);
});

test("a next round that can't start is refused and gives up its own key only; the kept machine is never removed", async () => {
  for (const [over, extra, why] of [
    [{ submit: async () => ({ ok: false, code: "no-snapshot", error: "none" }) }, {}, /no-snapshot/],
    [{ submit: async () => Promise.reject(new Error("link down")) }, {}, /link down/],
    [{}, { projectOf: async () => null }, /not listed/],
    [{}, { packFor: async () => Promise.reject(new Error("no pack")) }, /no pack/],
  ]) {
    const { remote, calls } = setup({ ...over, remove: async (key) => calls.push(["remove", key]) }, extra);
    const answer = await remote.nextRound(round("j1:2"), { text: "again" });
    assert.equal(answer.accepted, false);
    assert.match(answer.why, why);
    assert.deepEqual(calls.filter(([n]) => n !== "submit"), [["abandon", "j1:2"]]);
  }
});

test("the definition goes with the pack as the machine's agent file, the box's home rewritten and nothing else", async () => {
  const definition = { description: "Dev", mode: "all", permission: { external_directory: { "/home/me/.manta/agents/dev/**": "allow" } }, prompt: "File: /home/me/.manta/agents/dev/skills/x/SKILL.md\nHome is /home/me. Not /home/meadow/a or /srv/home/me.\n" };
  const { remote, calls } = setup({}, { packFor: async () => ({ home: "/home/me", agent: "dev", definition }) });
  await remote.launch(job, opts);
  assert.deepEqual(calls[0][1].packSources.definition, {
    name: "agent-dev",
    text: '---\n{"description":"Dev","mode":"all","permission":{"external_directory":{"/home/manta-worker/.manta/agents/dev/**":"allow"}}}\n---\nFile: /home/manta-worker/.manta/agents/dev/skills/x/SKILL.md\nHome is /home/manta-worker. Not /home/meadow/a or /srv/home/me.\n',
  });
});

test("free: a machine is open only under both limits", async () => {
  for (const [capacity, open] of [[{ machines: 2, spentUsd: 29 }, true], [{ machines: 3, spentUsd: 0 }, false], [{ machines: 0, spentUsd: 30 }, false]]) {
    assert.equal(await setup({ capacity: async () => capacity }).remote.free(), open, JSON.stringify(capacity));
  }
});

test("free: a coordinator that fails or says nothing is no machine, said once per change", async () => {
  const lines = [];
  let capacity = () => new Promise(() => {});
  const { remote } = setup({ capacity: () => capacity() }, { askMs: 20, log: (line) => lines.push(line) });
  assert.deepEqual([await remote.free(), await remote.free()], [false, false]);
  capacity = async () => ({ machines: 0, spentUsd: 0 });
  assert.deepEqual([await remote.free(), await remote.free()], [true, true]);
  capacity = async () => Promise.reject(new Error("link down"));
  assert.equal(await remote.free(), false);
  assert.equal(lines.length, 3, lines.join("\n"));
  assert.match(lines[0], /did not answer in time/);
  assert.match(lines[2], /link down/);
});

test("room: whether a machine can take a queued task now, without submitting anything", async () => {
  const ask = (over, task = job, extra) => setup(over, extra).remote.room(task);
  assert.equal(await ask(), "yes");
  assert.equal(await ask({ capacity: async () => ({ machines: 3, spentUsd: 0 }) }), "full");
  assert.equal(await ask({ capacity: async () => ({ machines: 0, spentUsd: 30 }) }), "full");
  assert.equal(await ask({ prepare: async () => ({ ready: false }) }), "no");
  assert.equal(await ask({}, { ...job, agent: "agent-other" }), "no");
  assert.equal(await ask({}, { ...job, tracker: { itemId: "i" } }), "yes");
  await assert.rejects(ask({ capacity: () => new Promise(() => {}) }, job, { launchMs: 30 }), /did not answer in time/);
  const { remote, calls } = setup();
  await remote.room(job);
  assert.deepEqual(calls, []);
});

test("the daily limit counts the asking project's machine: too large for what is left goes to the box, and holds no other project back", async () => {
  // project "p"'s machine would pass the limit; the cheapest one would not
  const { remote, calls } = setup({ capacity: async (projectId) => ({ machines: 0, spentUsd: projectId === "p" ? 31 : 29 }) });
  assert.equal(await remote.room(job), "no", '"full" would stop the whole line');
  assert.equal(await remote.free(), true, "a machine is still open to another project");
  assert.equal((await remote.launch(job, opts)).accepted, false);
  assert.equal(calls.some(([n]) => n === "submit"), false, "nothing is prepared for it");
});

test("the same task goes to a machine whatever its text says", async (t) => {
  // real files of this computer: a placement that looked at the text would find them
  const dir = await mkdtemp(join(tmpdir(), "remote-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [dump, script, secret, kept] = await Promise.all(
    ["dump.sql", "deploy.sh", "token", "my clip.mp4"].map(async (name) => (await writeFile(join(dir, name), "x"), join(dir, name))),
  );
  for (const [name, over] of [
    ["an empty brief", { prompt: "" }],
    ["a brief naming box paths", { prompt: `copy ${dump} and fix it` }],
    ["a brief naming a personal script", { prompt: `run ${script}` }],
    ["a brief naming a secret", { prompt: `use the key in ${secret}` }],
    ["an attached file", { prompt: `look @${kept}`, attachedFiles: [kept] }],
  ]) {
    const { remote, calls } = setup();
    const task = { ...job, ...over };
    assert.equal(await remote.room(task), "yes", name);
    assert.deepEqual(await remote.launch(task, { ...opts, prompt: over.prompt }), { accepted: true, sessionId: "ses_1" }, name);
    assert.equal(calls.filter(([n]) => n === "submit").length, 1, name);
  }
});

test("a round that came back to a machine has a conversation of its own", async () => {
  const { remote, calls } = setup();
  await remote.nextRound({ ...round("j1:3"), place: { on: "machine", key: "j1:3", conv: "job-j1-3" } }, { text: "again" });
  assert.equal(calls[0][1].params.convId, "job-j1-3");
});

test("a pushed branch removed with its folder: the next round starts from the last round's commit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "remote-"));
  try {
    const [repo, origin, wt] = ["repo", "origin.git", "wt"].map((n) => join(dir, n));
    const git = (args) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const head = (at) => git(["-C", at, "rev-parse", "HEAD"]).trim();
    git(["init", "-q", "--bare", "-b", "main", origin]);
    git(["init", "-q", "-b", "main", repo]);
    git(["-C", repo, "commit", "-q", "--allow-empty", "-m", "base"]);
    git(["-C", repo, "remote", "add", "origin", origin]);
    git(["-C", repo, "push", "-q", "origin", "main"]);
    const baseSha = head(repo);
    git(["-C", repo, "worktree", "add", "-q", "-b", "task", wt]);
    git(["-C", wt, "commit", "-q", "--allow-empty", "-m", "round 1"]);
    git(["-C", wt, "push", "-q", "-u", "origin", "task"]);
    const endHead = head(wt);
    await gitRemoveWorktree({ path: wt, force: false }, { git: async (a) => ({ stdout: git(a) }) });
    assert.equal(git(["-C", repo, "branch", "--list", "task"]), "", "the branch went with its folder");
    const { remote, calls } = setup({}, { git: async (at, args) => git(["-C", at, ...args]) });
    await remote.nextRound({ ...job, parentDirectory: repo, branch: "task", baseSha, endHead, launch: { model: opts.model }, permission: [], place: { on: "machine", key: "j1:2" } }, { text: "again" });
    assert.equal(calls[0][1].params.workdir.baseSha, endHead);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a first round whose uploads all failed: the follow-up still gets its commit to the server", async () => {
  for (const more of [false, true]) {
    const dir = await mkdtemp(join(tmpdir(), "remote-"));
    try {
      const repo = join(dir, "server");
      const machineRepo = join(dir, "machine", "repo");
      const baseSha = (makeRemote(repo), sh(repo, "rev-parse", "HEAD"));
      const { remote, calls } = setup({}, { git: async (at, args) => sh(at, ...args) });
      // the machine's git, against the server's own bundle code
      const delivered = new Map();
      const bundles = createBundles({ store: { getDelivered: (k) => delivered.get(k), putDelivered: (k, v) => delivered.set(k, v), tx: (f) => f() }, repoDir: () => repo, tmpRoot: () => join(dir, "tmp") });
      let uploadsFail = true;
      let params;
      const api = async (path, init = {}) => {
        const run = { key: "j1", params };
        if (path.includes("base.bundle")) {
          const parts = [];
          await bundles.base(run, [], async (stream) => void parts.push(...(await stream.toArray())));
          return new Response(Buffer.concat(parts));
        }
        if (uploadsFail) return new Response("no", { status: 500 });
        await bundles.receive(run, Readable.fromWeb(init.body), init.headers[HEAD_HEADER], () => true);
        return new Response("{}");
      };
      const machine = createGit({ repo: machineRepo, api, tmp: join(dir, "machine", "tmp") });
      const round = async (attempt) => {
        params = calls.filter(([name]) => name === "submit").at(-1)[1].params;
        const { path } = await machine.checkout({ jobId: "j1", attempt, workdir: params.workdir });
        return () => machine.deliver({ jobId: "j1", attempt, path, branch: params.workdir.branch, baseSha: params.workdir.baseSha });
      };

      const task = { ...job, parentDirectory: repo, branch: "task", baseSha };
      await remote.launch(task, { ...opts, baseCommit: baseSha });
      const first = await round(1);
      const endHead = commit(machineRepo, "one.txt", "1");
      assert.equal((await first()).delivered, false);

      uploadsFail = false;
      await remote.nextRound({ ...task, endHead, launch: { model: opts.model }, permission: [], place: { on: "machine", key: "j1:2" } }, { text: "again" });
      const second = await round(2);
      if (more) commit(machineRepo, "two.txt", "2");
      assert.equal((await second()).delivered, true);
      assert.doesNotThrow(() => sh(repo, "merge-base", "--is-ancestor", endHead, "refs/heads/task"), more ? "with a new commit" : "without one");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// ---- the user's own servers (#486) ----

const GB = 1e9;
/** A server as `servers()` tells it: ready, with a little work, unless `over` says so. `running`: sets how it ranks. */
const view = (id, { running = 0, ...over } = {}) => ({ id, address: "https://box.example", addedAt: 1, state: "ready", readings: { running, max: 10, memoryAvailable: 8 * GB, memoryTotal: 16 * GB, load: 0, cores: 8 }, ...over });

/** Every `prepare`, `capacity` and `submit` the link gets. No Freestyle unless `settings` says so. */
function withServers(views, { link: over = {}, holder = null, ...extra } = {}) {
  const asked = [];
  const sent = [];
  const lines = [];
  const counted = [];
  const made = setup(
    {
      prepare: async (p) => (asked.push(["prepare", p.server?.id]), { ready: true }),
      capacity: async (_slug, server) => (asked.push(["capacity", server?.id]), { room: 1, machines: 0, spentUsd: 0 }),
      submit: async (x) => (asked.push(["submit", x.server?.id]), sent.push(x.server), { ok: true, fresh: true }),
      holder: async () => holder,
      ...over,
    },
    { settings: () => null, servers: async () => views(), started: (id, ok) => counted.push([id, ok]), log: (l) => lines.push(l), ...extra },
  );
  return { ...made, asked, sent, lines, counted };
}
const task = { ...job, launch: { model: opts.model } };
const roundTwo = { ...task, permission: [], place: { on: "machine", key: "j1:2" } };

test("a suitable task goes to a ready server first, and one line says where", async () => {
  const { remote, sent, lines } = withServers(() => [view("a")]);
  assert.equal(await remote.room(task), "yes");
  assert.equal((await remote.launch(task, opts)).accepted, true);
  assert.deepEqual(sent, [{ id: "a", address: "https://box.example" }]);
  assert.deepEqual(lines.filter((l) => l.includes("run j1:1")), ["[workers] run j1:1 goes to server a (score 0.41)"]);
});

test("the ready servers are asked best first; the first with the project prepared and a place takes it", async () => {
  const views = () => [view("busy", { running: 6 }), view("best"), view("second", { running: 1 }), view("full", { state: "full" })];
  const { remote, asked, lines } = withServers(views, {
    link: {
      prepare: async (p) => (asked.push(["prepare", p.server.id]), { ready: p.server.id !== "best" }),
      capacity: async (_slug, server) => ({ room: server.id === "second" ? 0 : 1 }),
    },
  });
  assert.equal((await remote.launch(task, opts)).accepted, true);
  assert.deepEqual(asked.filter(([n]) => n === "prepare").map(([, id]) => id), ["best", "second", "busy"]);
  const [line] = lines.filter((l) => l.includes("run j1:1"));
  assert.match(line, /goes to server busy .*passed over: full: full; best \(score [\d.]+\): the project is not prepared on the server; second \(score [\d.]+\): the server is full/);
});

test("no ready server: the task stays on the box, saying why each was passed over", async () => {
  const views = () => [view("a", { state: "unused", reason: "low_disk" }), view("b", { state: "updating" })];
  const { remote, asked } = withServers(views);
  assert.equal(await remote.free(), false);
  assert.equal(await remote.room(task), "no");
  assert.deepEqual(await remote.launch(task, opts), { accepted: false, why: "no server: a: low_disk; b: updating" });
  assert.deepEqual(asked, []);
});

test("one start attempt, then the box; only a start that failed counts against a server", async () => {
  for (const [submit, counted] of [
    [async () => Promise.reject(new Error("could not make it")), [["a", false]]],
    [async () => ({ ok: false, code: "full", error: "no room" }), []],
    [async () => ({ ok: true, fresh: true }), [["a", true]]],
  ]) {
    let submits = 0;
    const w = withServers(() => [view("a"), view("b", { running: 3 })], { link: { submit: async (x) => (submits++, submit(x)) } });
    await w.remote.launch(task, opts);
    assert.equal(submits, 1);
    assert.deepEqual(w.counted, counted);
  }
});

test("a free place on a ready server counts as a free machine", async () => {
  assert.equal(await withServers(() => [view("a")]).remote.free(), true);
  assert.equal(await withServers(() => [view("a")], { link: { capacity: async () => ({ room: 0 }) } }).remote.free(), false);
});

test("a follow-up is judged by the server that holds its workspace, whichever server is the unsafe one", async () => {
  for (const [unsafe, holder] of [["a", "a"], ["b", "a"], ["a", "b"], ["b", "b"]]) {
    const views = () => ["a", "b"].map((id) => view(id, id === unsafe ? { state: "unused", reason: "not_isolated" } : {}));
    const { remote, sent } = withServers(views, { holder });
    await remote.nextRound(roundTwo, { text: "again" });
    assert.deepEqual(sent, [{ id: holder, address: "https://box.example", ...(unsafe === holder ? { refuse: "the server's safety check failed" } : {}) }], `${unsafe} unsafe, ${holder} holds`);
  }
});

test("a follow-up is also sent to a holder that is full, preparing or low, and refused by one that takes nothing", async () => {
  const sentTo = async (state, reason) => {
    const { remote, sent } = withServers(() => [view("a", { state, reason }), view("b")], { holder: "a" });
    await remote.nextRound(roundTwo, { text: "again" });
    return sent[0].refuse === undefined;
  };
  for (const [state, reason] of [["ready"], ["full"], ["preparing"], ["unused", "low_memory"], ["unused", "low_disk"]]) assert.equal(await sentTo(state, reason), true, reason ?? state);
  for (const [state, reason] of [["removing"], ["unused", "clean_failed"], ["reconnecting"], ["unreachable"], ["updating"], ["unused", "starts_failed"]]) assert.equal(await sentTo(state, reason), false, reason ?? state);
});

test("a follow-up whose workspace nobody holds is placed as a new task", async () => {
  const { remote, sent } = withServers(() => [view("a", { state: "full" }), view("b")]);
  assert.equal((await remote.nextRound(roundTwo, { text: "again" })).accepted, true);
  assert.deepEqual(sent, [{ id: "b", address: "https://box.example" }]);
});

test("a follow-up of a Freestyle task is not sent to a server", async () => {
  const off = () => ({ enabled: false, projects: { p: { setup: "npm ci" } } });
  const { remote, sent } = withServers(() => [view("a")], { holder: "freestyle", settings: off });
  await remote.nextRound({ ...roundTwo, branch: "fix-j1" }, { text: "again" });
  assert.deepEqual(sent, [undefined]);
});

test("a task the lead kept on the box stays there, also from the queue and in its follow-up", async () => {
  const kept = { ...task, onBox: true };
  const settings = () => ({ enabled: true, projects: { p: { setup: "npm ci" } }, agents: ["dev"], maxMachines: 3, dailyUsd: 30 });
  for (const over of [{}, { settings }]) {
    const { remote, sent } = withServers(() => [view("a")], over);
    assert.equal(await remote.room(kept), "no");
    assert.deepEqual(await remote.launch(kept, opts), { accepted: false, why: "the lead kept it on the box" });
    assert.equal((await remote.nextRound({ ...roundTwo, onBox: true }, { text: "again" })).accepted, false);
    assert.deepEqual(sent, []);
  }
});

// ---- time limits: 45 s for a launch, 2.5 minutes for one that goes to the user's own server ----

const tick = () => new Promise((r) => setImmediate(r));
/** A launch or follow-up whose submission is answered after `ms` of mocked time. → what it answered, and the calls */
async function answeredAfter(t, ms, how, { own = true, freestyleHolds = false } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let land;
  let submits = 0;
  const counted = [];
  const { remote, calls } = setup(
    { submit: () => (submits++, new Promise((resolve) => (land = resolve))), holder: async () => (freestyleHolds ? "freestyle" : null), capacity: async () => ({ machines: 0, spentUsd: 0, room: 1 }) },
    own ? { servers: async () => [view("srv1")], started: (id, ok) => counted.push([id, ok]) } : {},
  );
  const followUp = { ...job, place: { on: "machine", key: "j1:2" }, launch: { model: opts.model }, permission: [] };
  let answer;
  void (how === "launch" ? remote.launch(job, opts) : remote.nextRound(followUp, { text: "again" })).then((a) => (answer = a));
  while (!land) await tick();
  t.mock.timers.tick(ms);
  await tick();
  land({ ok: true, fresh: true });
  while (!answer) await tick();
  return { accepted: answer.accepted, submits, abandoned: calls.filter(([n]) => n === "abandon").length, ...(counted.length ? { counted } : {}) };
}

for (const how of ["launch", "follow-up"]) {
  test(`a ${how} that goes to the user's own server has 2.5 minutes, then the box takes it once`, async (t) => {
    assert.deepEqual(await answeredAfter(t, 149_000, how), { accepted: true, submits: 1, abandoned: 0, counted: [["srv1", true]] });
    t.mock.timers.reset();
    assert.deepEqual(await answeredAfter(t, 150_000, how), { accepted: false, submits: 1, abandoned: 1, counted: [["srv1", false]] });
  });

  test(`a ${how} that does not go to a server has 135 s`, async (t) => {
    assert.deepEqual(await answeredAfter(t, 135_000, how, { own: false }), { accepted: false, submits: 1, abandoned: 1 });
  });
}

test("a follow-up of a Freestyle task has 135 s also with a server listed", async (t) => {
  assert.deepEqual(await answeredAfter(t, 135_000, "follow-up", { freestyleHolds: true }), { accepted: false, submits: 1, abandoned: 1 });
});

test("a rule about the box's home holds under both of its names", async () => {
  const { machineRules } = await import("./remoteJobs.mjs");
  const rules = machineRules([{ permission: "read", pattern: "/home/me/.manta-secrets/*", action: "deny" }, { permission: "read", pattern: "~/x", action: "deny" }], "/home/me");
  assert.deepEqual(rules.map((r) => r.resource), ["/home/manta-worker/.manta-secrets/*", "/home/me/.manta-secrets/*", "~/x", "/home/manta-worker/x", "/home/me/x", "*"]);
});

test("a machine's health reaches the server under the run's key", async () => {
  const { remote, calls, engine } = setup();
  engine.remoteHealth = async (...a) => calls.push(["health", ...a]);
  await remote.handlers.health({ key: "j1:3", health: { v: 1 } });
  assert.deepEqual(calls, [["health", "j1:3", { v: 1 }]]);
});

test("the user's number for a server goes with a launch and a follow-up there", async () => {
  const launch = withServers(() => [view("a", { maxTasks: 2 })]);
  await launch.remote.launch(task, opts);
  const followUp = withServers(() => [view("a", { maxTasks: 2 })], { holder: "a" });
  await followUp.remote.nextRound(roundTwo, { text: "again" });
  const sentServer = { id: "a", address: "https://box.example", maxTasks: 2 };
  assert.deepEqual([...launch.sent, ...followUp.sent], [sentServer, sentServer]);
});

// ---- a burst: places being taken count against the user's number ----

const later = { ...task, id: "j2", childSessionID: "ses_2", place: { ...task.place, key: "j2:1" } };
/** Two launches, the second asked while the first is still on its way (`at`: what holds it). → the servers they were sent to. */
async function overlapping({ servers, settings, at, taken = [] }) {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let arrived;
  const held = new Promise((resolve) => (arrived = resolve));
  let holding = true;
  const hold = async (step) => {
    if (step !== at || !holding) return;
    holding = false;
    arrived();
    await gate;
  };
  const sent = [];
  const { remote } = withServers(() => servers, {
    ...(settings ? { settings } : {}),
    packFor: async () => void (await hold("preparing")),
    link: {
      capacity: async (_slug, server) => (server ? { room: 1, machines: 0, spentUsd: 0, taken } : { machines: 0, spentUsd: 0 }),
      submit: async (x) => (sent.push(x.server?.id ?? "freestyle"), await hold("submitting"), { ok: true, fresh: true }),
    },
  });
  const first = remote.launch(task, opts);
  await held;
  const room = await remote.room(later);
  const second = await remote.launch(later, opts);
  release();
  assert.deepEqual([(await first).accepted, second.accepted], [true, true]);
  return { sent: sent.sort(), room };
}
const one = () => view("a", { maxTasks: 1 });
const listed = () => ({ enabled: true, projects: { p: { setup: "true" } }, agents: "all", maxMachines: 3, dailyUsd: 30 });

test("the launch overlapping the one that takes a server's last place goes to another server", async () => {
  for (const at of ["preparing", "submitting"]) {
    const { sent } = await overlapping({ servers: [one(), view("b", { running: 3 })], at });
    assert.deepEqual(sent, ["a", "b"], at);
  }
});

test("or to Freestyle", async () => {
  for (const at of ["preparing", "submitting"]) {
    const { sent } = await overlapping({ servers: [one()], settings: listed, at });
    // (a held launch may not have submitted yet: it is the server's all the same)
    assert.deepEqual(sent, ["a", "freestyle"], at);
  }
});

test("a place both on its way and already counted there is one place", async () => {
  const { sent } = await overlapping({ servers: [view("a", { maxTasks: 2 })], at: "submitting", taken: ["j1:1"] });
  assert.deepEqual(sent, ["a", "a"]);
});

// ---- a model other than Claude ----
// ---- the files an earlier round left uncommitted, saved on the box ----

const SAVED = "a".repeat(40);
const HEAD = "b".repeat(40);
/** The project's git with a saved state for task `j1`; `missing`: a commit that isn't there; `broken`: its reference can't be read. */
const gitWithSaved = ({ saved = true, missing = null, broken = false, asked = [] } = {}) => async (dir, args) => {
  asked.push([dir, ...args]);
  if (args[0] === "for-each-ref") {
    if (broken) throw Object.assign(new Error("Command failed"), { stderr: "fatal: not a git repository\n" });
    return saved && args.at(-1) === "refs/manta/kept/j1" ? `${SAVED}\n` : "";
  }
  if (args[0] === "cat-file" && args[2] === missing) throw new Error("git exited 1: ");
  if (args[0] === "log") return "unsaved work of task j1\n\nbranch: task/j1\n";
  return args[1] === `${SAVED}^1` ? `${HEAD}\n` : "tip\n";
};
const offered = (calls) => calls.find(([n]) => n === "submit")[1].params.workdir.kept;
/** A follow-up with its own job id: the saved state goes by the task's first one, which the run's key names. */
const again = { ...roundTwo, id: "j9" };

test("a follow-up is offered the saved files on a new sandbox and on a new own server; a first launch never", async () => {
  const sandbox = setup({}, { git: gitWithSaved() });
  assert.equal((await sandbox.remote.nextRound(again, { text: "on" })).accepted, true);
  assert.deepEqual(offered(sandbox.calls), { sha: SAVED, head: HEAD });

  const params = [];
  const own = withServers(() => [view("a")], { git: gitWithSaved(), link: { submit: async (x) => (params.push(x), { ok: true }) } });
  assert.equal((await own.remote.nextRound(again, { text: "on" })).accepted, true);
  assert.deepEqual([params[0].server.id, params[0].params.workdir.kept], ["a", { sha: SAVED, head: HEAD }]);

  const first = setup({}, { git: gitWithSaved() });
  assert.equal((await first.remote.launch(job, opts)).accepted, true);
  assert.equal(offered(first.calls), undefined);
});

test("no saved state, a commit that isn't there, or a read-only task: nothing is offered", async () => {
  for (const [name, git, over] of [["none", gitWithSaved({ saved: false }), {}], ["no state commit", gitWithSaved({ missing: SAVED }), {}], ["no head commit", gitWithSaved({ missing: HEAD }), {}], ["read-only", gitWithSaved(), { isolation: "none" }]]) {
    const { remote, calls } = setup({}, { git });
    assert.equal((await remote.nextRound({ ...again, ...over }, { text: "on" })).accepted, true, name);
    assert.equal("kept" in calls.find(([n]) => n === "submit")[1].params.workdir, false, name);
  }
});

test("the saved files can't be looked up: the round is not started on a machine without them", async () => {
  const { remote, calls } = setup({}, { git: gitWithSaved({ broken: true }) });
  const answer = await remote.nextRound(again, { text: "on" });
  assert.deepEqual(answer, { accepted: false, why: "its saved files can't be read: fatal: not a git repository" });
  assert.equal(calls.some(([n]) => n === "submit"), false);
});

test("a saved state whose commits git can't check refuses the round; it is not read as nothing saved", async () => {
  const inner = gitWithSaved();
  const git = async (dir, args) => {
    if (args[0] === "cat-file") throw new Error("git exited 128: fatal: loose object is corrupt");
    return inner(dir, args);
  };
  const { remote, calls } = setup({}, { git });
  assert.deepEqual(await remote.nextRound(again, { text: "on" }), { accepted: false, why: "its saved files can't be read: git exited 128: fatal: loose object is corrupt" });
  assert.equal(calls.some(([n]) => n === "submit"), false);
});

test("a task's workspace is held when anyone names one; a coordinator that can't say is no answer", async () => {
  for (const [holder, held] of [["freestyle", true], ["a", true], [null, false]]) assert.equal(await setup({ holder: async () => holder }).remote.holds("j1"), held, String(holder));
  await assert.rejects(setup({ holder: async () => Promise.reject(new Error("down")) }).remote.holds("j1"), /down/);
});

const ROUTE = { domain: "api.example.com", path: "/v1/chat/completions", headers: { "x-tenant": "tenant-secret-1", authorization: "Bearer key-secret-1" }, config: { providers: {} } };
const OTHER = { providerID: "acme", modelID: "m1" };
const followUp = (model = OTHER) => ({ ...job, launch: { model }, permission: [], place: { on: "machine", key: "j1:2" } });

test("a route is submitted as it is, and its config goes with the pack", async () => {
  const { remote, calls } = setup({}, { loginFor: async () => ROUTE, packFor: async () => ({ agent: "dev" }) });
  assert.equal((await remote.nextRound(followUp(), { text: "again" })).accepted, true);
  const sent = calls.find(([n]) => n === "submit")[1];
  assert.deepEqual(sent.login, ROUTE);
  assert.deepEqual(sent.packSources.config, ROUTE.config);
});

const other = { ...job, launch: { model: OTHER } };
/** Servers that say whether their release knows routes; Claude's capacity is asked without the question. */
const knowing = (knows) => ({ capacity: async (_slug, server) => ({ room: 1, machines: 0, spentUsd: 0, ...(server?.route ? { routes: knows(server.id) } : {}) }) });

test("any provider's task goes to an own server, from the queue, at launch and in a follow-up, its route with it", async () => {
  const w = withServers(() => [view("a")], { link: knowing(() => true), loginFor: async () => ROUTE });
  assert.equal(await w.remote.room(other), "yes");
  assert.equal((await w.remote.launch(other, { ...opts, model: OTHER })).accepted, true);
  assert.deepEqual(w.sent, [{ id: "a", address: "https://box.example" }]);
  for (const holder of ["a", null]) {
    const calls = [];
    const f = withServers(() => [view("a")], { holder, link: { ...knowing(() => true), submit: async (s) => (calls.push(s), { ok: true }) }, loginFor: async () => ROUTE });
    assert.equal((await f.remote.nextRound(followUp(), { text: "again" })).accepted, true);
    assert.deepEqual([calls[0].server.id, calls[0].login], ["a", ROUTE], String(holder));
  }
});

test("a server on an older release is passed over for other providers, takes Claude, and nothing counts against it", async () => {
  const w = withServers(() => [view("old"), view("new", { running: 5 })], { link: knowing((id) => id === "new"), loginFor: async () => ROUTE });
  await w.remote.launch(other, { ...opts, model: OTHER });
  await w.remote.launch(task, opts);
  assert.deepEqual(w.sent.map((s) => s.id), ["new", "old"]);
  assert.deepEqual(w.counted, [["new", true], ["old", true]]);
  const alone = withServers(() => [view("old")], { link: knowing(() => false), loginFor: async () => ROUTE });
  assert.equal(await alone.remote.room(other), "no");
  assert.equal(await alone.remote.room(task), "yes", "the Claude task behind it");
  assert.match((await alone.remote.launch(other, { ...opts, model: OTHER })).why, /takes Claude only until it updates itself/);
  assert.deepEqual(alone.counted, []);
});

test("a model that can't leave the box is not taken out of the queue for an own server", async () => {
  const stays = async () => Promise.reject(Object.assign(new Error("why it stays"), { stays: true }));
  const w = withServers(() => [view("a")], { link: knowing(() => true), loginFor: stays });
  assert.equal(await w.remote.room(other), "no");
  assert.deepEqual(await w.remote.launch(other, { ...opts, model: OTHER }), { accepted: false, why: "why it stays" });
  assert.deepEqual([w.sent, w.counted], [[], []]);
});

test("a running machine gets new header values, never a new address; the reason is logged once", async () => {
  let route = ROUTE;
  let renew;
  const sent = [];
  const lines = [];
  const { remote } = setup({ login: async (l) => sent.push(l) }, { loginFor: async () => route, onLoginChange: (cb) => (renew = cb), log: (l) => lines.push(l) });
  const renewed = async () => (renew(), await new Promise((r) => setTimeout(r, 20)));
  await remote.nextRound(followUp(), { text: "again" });
  await renewed();
  assert.deepEqual(sent, []);
  route = { ...ROUTE, headers: { authorization: "Bearer key-secret-2" } };
  await renewed();
  assert.deepEqual(sent, [{ key: "j1:2", ...route }]);
  for (const moved of [{ domain: "api.other.example" }, { path: "/v1/responses" }]) {
    route = { ...ROUTE, ...moved, headers: { authorization: "Bearer key-secret-3" } };
    await renewed();
    await renewed();
  }
  assert.equal(sent.length, 1);
  assert.equal(lines.filter((l) => /address changed/.test(l)).length, 1);
  assert.doesNotMatch(lines.join(" "), /key-secret/);
});

test("no header value of a route appears in the answer or the log", async () => {
  const lines = [];
  const echo = "tenant-secret-1 Bearer key-secret-1 key-secret-1";
  for (const submit of [async () => ({ ok: false, code: "x", error: echo }), async () => Promise.reject(new Error(echo))]) {
    const { remote } = setup({ submit }, { loginFor: async () => ROUTE, log: (l) => lines.push(l) });
    const answer = await remote.nextRound(followUp(), { text: "again" });
    assert.equal(answer.accepted, false);
    lines.push(answer.why);
  }
  assert.match(lines.join(" "), /\[login\]/);
  assert.doesNotMatch(lines.join(" "), /tenant-secret|key-secret/);
});

test("a model that can't go to a machine says its one reason", async () => {
  const { remote } = setup({}, { loginFor: async () => Promise.reject(Object.assign(new Error("its provider is signed in with an account, not an API key"), { stays: true })) });
  assert.deepEqual(await remote.nextRound(followUp(), { text: "again" }), { accepted: false, why: "its provider is signed in with an account, not an API key" });
});

test("a queued task whose model no machine can reach is not offered one", async () => {
  const { remote } = setup({}, { loginFor: async () => Promise.reject(new Error("x")) });
  assert.equal(await remote.room({ ...job, agent: "agent-dev", isolation: "worktree", launch: { model: OTHER } }), "no");
});

test("a queued task of another provider is offered a machine", async () => {
  const { remote } = setup({ capacity: async () => ({ machines: 0, spentUsd: 0 }), prepare: async () => ({ ready: true }) }, { loginFor: async () => ROUTE });
  assert.equal(await remote.room({ ...job, agent: "agent-dev", isolation: "worktree", launch: { model: OTHER } }), "yes");
});

test("a route's renewed token and a changed account reach a running machine with no word from the box", async () => {
  let headers = { authorization: "Bearer t1", "chatgpt-account-id": "a1" };
  const sent = [];
  const { remote, engine } = setup({ login: async (l) => sent.push(l.headers) }, { loginFor: async () => ({ ...ROUTE, headers }), routeCheckMs: 5 });
  engine.remoteResult = async () => {};
  await remote.nextRound(followUp(), { text: "go" });
  for (const next of [{ authorization: "Bearer t2", "chatgpt-account-id": "a1" }, { authorization: "Bearer t2", "chatgpt-account-id": "a2" }]) {
    headers = next;
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(sent.at(-1), next);
  }
  assert.equal(sent.length, 2, "an unchanged login is not sent again");
  await remote.handlers.result("j1:2", { jobId: "j1", attempt: 2 });
  headers = { authorization: "Bearer t3" };
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sent.length, 2, "nothing after the run ended");
});
