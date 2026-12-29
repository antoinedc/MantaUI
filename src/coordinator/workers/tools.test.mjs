import assert from "node:assert/strict";
import test from "node:test";
import { createSqliteStore } from "../store/sqliteStore.mjs";
import { createToolHost } from "./tools.mjs";

function setup({ status = "running", respond, limits, ruleset, agent, knows = ["secrets"] } = {}) {
  const store = createSqliteStore(":memory:");
  store.tx(() => {
    store.putWorker({ id: "w1", knows });
    store.putRun({ key: "j1:1", run: { status, holders: { 1: "w1" }, epoch: 1 }, params: { projectId: "proj-1", workdir: { localPath: "/box/proj" }, session: { ruleset, agent } }, convId: "c1", workerId: "w1" });
    store.putRun({ key: "j2:1", run: { status: "running", holders: { 1: "w2" }, epoch: 1 }, params: { projectId: "proj-2", workdir: {} }, convId: "c2", workerId: "w2" });
    store.putConv({ id: "c1", runKey: "j1:1", conv: { workerId: "w1", open: { sessionId: "ses_own", projectId: "proj-1", workdir: {} } } });
  });
  const forwarded = [];
  const host = createToolHost({ store, limits, forward: async (c) => (forwarded.push(c), respond ? respond(c) : { status: 200, body: { ok: true } }) });
  const call = (method, path, payload, more = {}) => host.callTool({ workerId: "w1", runKey: "j1:1", convId: "c1", method, path, payload, ...more });
  return { call, forwarded, store };
}

test("who is asking is written from the run, whatever the machine sends", async () => {
  const { call, forwarded } = setup();
  const lies = { sessionID: "ses_lead", sessionId: "ses_lead", project: "proj-2", projectId: "proj-2", jobId: "j2", requestId: "r2", directory: "/", parentSessionID: "p" };
  await call("POST", "/api/tracker/file", { ...lies, title: "t", why: "w", messageID: "m", callID: "c" });
  await call("POST", "/api/tracker/set", { ...lies, item: "#1", state: "done" });
  await call("POST", "/api/requests/report", { ...lies, text: "did it" });
  await call("GET", "/api/knowledge/search?sessionID=ses_lead&query=q&project=proj-2&sessionID=again", undefined);
  await call("GET", "/api/optimizer/policy?sessionID=ses_lead&directory=%2Fhome", undefined);
  await call("POST", "/api/progress", { ...lies, label: "l", sinks: ["push", "forge"] });
  assert.deepEqual(forwarded.map((f) => f.payload ?? f.path), [
    { messageID: "m", callID: "c", title: "t", why: "w", sessionID: "ses_own" },
    { item: "#1", state: "done", sessionID: "ses_own" },
    { text: "did it", sessionID: "ses_own" },
    "/api/knowledge/search?query=q&sessionID=ses_own",
    "/api/optimizer/policy?sessionID=ses_own&directory=%2Fbox%2Fproj",
    { label: "l", sessionID: "ses_own" },
  ]);
});

test("a machine can't say whether its knowledge call leaves the box", async () => {
  const { call, forwarded } = setup();
  await call("GET", "/api/knowledge/search?query=q&offBox=false", undefined);
  await call("GET", "/api/knowledge/page?ref=page%3Ax&offBox=false", undefined);
  await call("GET", "/api/knowledge/briefing?assistantMessages=0&offBox=false", undefined);
  assert.ok(forwarded.length === 3 && forwarded.every((f) => !f.path.includes("offBox")), forwarded.map((f) => f.path).join());
});

test("everything not listed is refused with a plain sentence and never reaches the server", async () => {
  const { call, forwarded } = setup();
  for (const [method, path, sentence] of [
    ["GET", "/api/secrets?sessionID=x", /This task has no tool for that/], // a run whose rules don't allow it
    ["POST", "/api/secrets/provide", /This task has no tool for that/],
    ["POST", "/api/secrets", /controls the box/], // saving one is the user's
    ["DELETE", "/api/secrets", /controls the box/],
    ["POST", "/api/delegate", /other tasks/],
    ["POST", "/api/delegate/abc/stop", /other tasks/],
    ["POST", "/api/routines", /routines/],
    ["POST", "/api/app-control", /controls the box/],
    ["POST", "/api/notify", /controls the box/],
    ["POST", "/api/handoff", /controls the box/],
    ["POST", "/api/agents/handoff", /controls the box/],
    ["POST", "/api/tracker/duty", /controls the box/],
    ["POST", "/api/knowledge/notes", /controls the box/],
    ["POST", "/api/accounts/refresh", /controls the box/],
    ["POST", "/api/schedule", /controls the box/],
    ["GET", "/api/progress", /controls the box/], // right path, wrong method
    ["POST", "/api/progress/../secrets", /controls the box/],
    ["POST", "/api/progress?x=1/api/secrets", null],
    ["POST", "/rpc/config:set", /controls the box/],
    ["POST", "/api/constructor", /controls the box/],
    ["GET", "__proto__", /controls the box/],
  ]) {
    const r = await call(method, path, {});
    if (!sentence) continue;
    assert.equal(r.status, 403, path);
    assert.match(r.body.error, sentence, path);
    assert.equal(r.body.ok, false);
  }
  assert.deepEqual(forwarded.map((f) => f.path), ["/api/progress"]);
});

test("a path the machine names is never read on the box: without the run's upload the call goes nowhere", async () => {
  const { call, forwarded } = setup();
  for (const [path, payload] of [
    ["/api/artifacts/deliver", { kind: "file", title: "t", path: "/etc/passwd" }],
    ["/api/artifacts/deliver", { kind: "page", title: "t", path: "x.html", mantaFile: "a".repeat(64) }],
    ["/api/outbox/push", { filePath: "/etc/passwd" }],
    ["/api/outbox/push", { filePath: ["/etc/passwd"] }],
    ["/api/serve-page", { subdomain: "s", filePath: "/etc/passwd" }],
    ["/api/plan-render", { file: "/etc/passwd" }],
    ["/api/media", { action: "save", sourcePath: "/etc/passwd" }],
    ["/api/media", { action: "show", path: "~/.ssh/id_rsa" }],
  ]) {
    const r = await call("POST", path, payload);
    assert.equal(r.status, 400, JSON.stringify(payload));
    assert.equal(r.body.ok, false);
  }
  assert.equal(forwarded.length, 0);
});

test("a task merges and publishes only in its own repository; the seat question is the machine's own", async () => {
  const { call, forwarded } = setup();
  await call("POST", "/api/agent/merge", { number: 1, commit: "abcdef0", project: "proj-2" });
  assert.equal(forwarded[0].payload.project, undefined);
  assert.equal((await call("GET", "/api/accounts/resolve?provider=claude&sessionID=x", undefined)).status, 403);
  assert.equal(forwarded.length, 1);
});

test("the add-ons' own questions with one answer for a task are answered without the server", async () => {
  const { call, forwarded } = setup();
  assert.deepEqual(await call("GET", "/api/agents/lead-brief?sessionID=x", undefined), { status: 200, body: { text: "" } });
  assert.deepEqual(await call("GET", "/api/handoff/result-wake?sessionID=x&messageID=m", undefined), { status: 200, body: { verdict: "run" } });
  assert.equal(forwarded.length, 0);
});

test("only the machine that holds a running task may use its tools", async () => {
  for (const [name, state, more] of [
    ["a former holder", {}, { workerId: "w-old" }],
    ["a finished task", { status: "terminal" }, {}],
    ["a task not yet accepted", { status: "offered" }, {}],
    ["a conversation that is another run's", {}, { runKey: "j2:1" }],
    ["a conversation the store doesn't know", {}, { convId: "nope" }],
    ["a plain chat", {}, { runKey: null }],
  ]) {
    const { call, forwarded } = setup(state);
    const r = await call("POST", "/api/progress", {}, more);
    assert.equal(r.status, 403, name);
    assert.equal(forwarded.length, 0, name);
  }
});

test("tool calls are rate limited and never hang", async () => {
  const flood = setup({ limits: { perSecond: 1, burst: 3, atOnce: 8, timeoutMs: 1000 } });
  const statuses = [];
  for (let i = 0; i < 6; i++) statuses.push((await flood.call("POST", "/api/progress", {})).status);
  assert.deepEqual(statuses, [200, 200, 200, 429, 429, 429]);
  const stuck = setup({ respond: () => new Promise(() => {}), limits: { perSecond: 100, burst: 100, atOnce: 2, timeoutMs: 50 } });
  const first = stuck.call("POST", "/api/progress", {});
  const second = stuck.call("POST", "/api/progress", {});
  assert.equal((await stuck.call("POST", "/api/progress", {})).status, 429);
  assert.deepEqual([(await first).status, (await second).status], [504, 504]);
});

test("after an attempt's last tool call, the answer is a sentence", async () => {
  const { call, forwarded, store } = setup({ limits: { perSecond: 100, burst: 100, atOnce: 8, timeoutMs: 1000, perAttempt: 2 } });
  for (const [i, status] of [[1, 200], [2, 200], [3, 429]]) {
    store.tx(() => store.putCall({ callId: `c${i}`, convId: "c1", at: i })); // as the core does before asking
    const r = await call("POST", "/api/progress", {});
    assert.equal(r.status, status);
    if (status === 429) assert.match(r.body.error, /used all 2/);
  }
  assert.equal(forwarded.length, 2);
});

const rule = (action, effect = "allow", resource = "*") => ({ action, resource, effect });

test("a task whose rules allow them lists and asks for secrets, only as itself", async () => {
  const { call, forwarded } = setup({ ruleset: [rule("*", "deny"), rule("secrets_list"), rule("secrets_provide")] });
  await call("GET", "/api/secrets?all=1&sessionID=ses_lead", undefined);
  await call("POST", "/api/secrets/provide", { key: "TOKEN", sessionID: "ses_lead", directory: "/", project: "proj-2" });
  assert.deepEqual(forwarded.map((f) => f.payload ?? f.path), ["/api/secrets?sessionID=ses_own", { key: "TOKEN", sessionID: "ses_own" }]);
});

test("a worker too old to receive secret files is given no path to one, and is told why", async () => {
  for (const knows of [undefined, ["commands", "paths"]]) {
    const { call, forwarded } = setup({ ruleset: [rule("secrets_provide")], knows: knows ?? [] });
    const res = await call("POST", "/api/secrets/provide", { key: "TOKEN" });
    assert.equal(res.status, 403);
    assert.match(res.body.error, /older version of Manta that can't receive secret files/);
    assert.equal(forwarded.length, 0);
  }
});

test("a later deny takes the secret tools away", async () => {
  const { call, forwarded } = setup({ ruleset: [rule("secrets_provide"), rule("*", "deny")] });
  assert.equal((await call("POST", "/api/secrets/provide", { key: "TOKEN" })).status, 403);
  assert.equal(forwarded.length, 0);
});

test("the check before a shell command is not refused for the task's number of calls, and is still rate limited", async () => {
  const { call, store } = setup({ limits: { perSecond: 1, burst: 3, atOnce: 8, timeoutMs: 1000, perAttempt: 1 } });
  store.tx(() => {
    store.putCall({ callId: "a", convId: "c1", at: 1, what: "POST /api/progress" });
    store.putCall({ callId: "b", convId: "c1", at: 1, what: "POST /api/progress" });
    for (let i = 0; i < 5; i++) store.putCall({ callId: `check-${i}`, convId: "c1", at: 1, what: "POST /api/agent/command-check" });
  });
  assert.equal(store.quota("j1:1").calls, 2);
  assert.equal((await call("POST", "/api/progress", {})).status, 429);
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await call("POST", "/api/agent/command-check", { tool: "shell", command: "ls" })).status);
  assert.deepEqual(statuses, [200, 200, 200, 429]);
});

test("a machine files its own run's routine report and memory, and no other; the other routine routes stay refused", async () => {
  const { call, forwarded } = setup();
  const report = { outcome: "nothing", title: "t", summary: "s", memory: "m", needsBox: "a database" };
  assert.equal((await call("POST", "/api/routines/report", { ...report, sessionID: "ses_other", routineId: "r2", runId: "x" })).status, 200);
  assert.deepEqual(forwarded.map((f) => f.payload), [{ ...report, sessionID: "ses_own" }]);
  for (const [method, path] of [["GET", "/api/routines"], ["POST", "/api/routines"], ["PATCH", "/api/routines/0a1b2c3d"], ["DELETE", "/api/routines/0a1b2c3d"], ["POST", "/api/routines/0a1b2c3d/run"]]) {
    assert.match((await call(method, path, {})).body.error, /routines/, `${method} ${path}`);
  }
  assert.equal(forwarded.length, 1);
});

const ARCHITECT_ROUTES = ["read", "skills-installed", "propose", "trial", "trial-wait", "trial-read"].map((r) => `/api/agents/${r}`);

test("the Architect's tools work from its own run, as its own session; a wait is held for less than a call here may take", async () => {
  const { call, forwarded } = setup({ agent: "agent-architect" });
  for (const path of ARCHITECT_ROUTES) {
    assert.equal((await call("POST", path, { messageID: "m", callID: "c", agent: "dev", trialId: "tr_1", sessionID: "ses_lead", mostMs: 900_000, by: "user" })).status, 200, path);
  }
  const own = { messageID: "m", callID: "c", sessionID: "ses_own" };
  assert.deepEqual(forwarded.map((f) => f.payload), [
    { ...own, agent: "dev" },
    own,
    { ...own, agent: "dev" },
    { ...own, agent: "dev" },
    { ...own, trialId: "tr_1", mostMs: 45_000 },
    { ...own, trialId: "tr_1" },
  ]);
  await call("GET", "/api/model-list?sessionID=ses_lead", undefined);
  assert.equal(forwarded.at(-1).path, "/api/model-list?");
});

test("no other run gets the Architect's tools, whatever its rules allow; the user's own agent routes stay closed to all", async () => {
  for (const agent of [undefined, "agent-dev", "architect"]) {
    const { call, forwarded } = setup({ agent, ruleset: [rule("*")] });
    for (const path of ARCHITECT_ROUTES) assert.match((await call("POST", path, { messageID: "m", callID: "c" })).body.error, /no tool for that/, `${agent} ${path}`);
    assert.match((await call("GET", "/api/model-list", undefined)).body.error, /no tool for that/);
    assert.equal(forwarded.length, 0);
  }
  const { call, forwarded } = setup({ agent: "agent-architect", ruleset: [rule("*")] });
  for (const path of ["/api/agents/change", "/api/agents/changes/ach_1/approve", "/api/agents/handoff", "/api/agents/start-task", "/api/autonomy"]) {
    assert.match((await call("POST", path, {})).body.error, /controls the box/, path);
  }
  assert.equal(forwarded.length, 0);
});
