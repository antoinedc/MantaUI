#!/usr/bin/env node
// Writes `recording.json`, what every answer shape of remoteHost.mjs comes from: one scripted task on a real OpenCode 2.6.7 (the real
// daemon and runner, the coordinator's real endpoint and store, a scripted model), with a subagent, a long output, an image, a question,
// queued messages, a running command, a permission request and a failed turn. It keeps three things:
//   stored  what the coordinator's store held, at three moments (question open, task over, permission open)
//   engine  what the engine itself answered at those moments, request by request
//   server  what today's server functions (src/server/opencode.mjs) made of the engine, for the parity test
// Run on Freestyle (it downloads OpenCode), then copy the file back:
//   node --import ./scripts/testSandbox.mjs --test src/coordinator/sessions/record.e2e.mjs
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "../../../scripts/opencode-v2/fetch-binary.mjs";
import { startMockAnthropic } from "../../../scripts/opencode-v2/mock-anthropic.mjs";
import { createEngine } from "../../worker/engine.mjs";
import { until } from "../workers/rig.mjs";
import { createJoinRig, sid, startWorker, submitScript } from "../join/rig.mjs";
import { serverReads } from "./serverReads.fixture.mjs";

const OUT = fileURLToPath(new URL("./recording.json", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ALLOW = [{ action: "*", resource: "*", effect: "allow" }];
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";

const shell = (command, extra = {}) => ({ name: "shell", input: { command, description: "x", ...extra } });
const questions = [{ header: "Pick", question: "which one?", options: [{ label: "one", description: "first" }, { label: "two", description: "second" }] }];
const scripts = {
  record: [
    shell("seq 1 20000"),
    { name: "subagent", input: { agent: "general", description: "report", prompt: "SCRIPT[child] report" } },
    shell("sleep 30; echo CHECK", { background: true }),
    { name: "question", input: { questions } },
    "all done",
  ],
  child: [shell("echo from-the-child"), "reported"],
  fail: ["never"],
  perm: [shell("echo asked"), "done"],
};
function decide(body) {
  if (!(body.tools ?? []).some((t) => t.name === "shell")) return { kind: "text", text: "a title" };
  const name = /SCRIPT\[([\w-]+)\]/.exec(JSON.stringify(body.messages[0]))?.[1];
  const turn = body.messages.filter((m) => m.role === "assistant").length;
  const steps = scripts[name] ?? ["ok"];
  const step = steps[Math.min(turn, steps.length - 1)];
  return typeof step === "string" ? { kind: "text", text: step } : { kind: "tool", name: step.name, input: step.input };
}

const cleanups = [];
let rig, mock, daemon, binary, engine, api;

before(async () => {
  binary = await ensureBinary();
  mock = await startMockAnthropic({ decideFn: decide });
  ({ rig } = await createJoinRig({ after: (f) => cleanups.push(f) }));
  daemon = await startWorker(rig, { binary, mockUrl: mock.url });
});

after(async () => {
  await daemon?.stop();
  await mock?.close();
  for (const f of cleanups.reverse()) await f();
});

const submit = (job, ruleset) => submitScript(rig, job, { ruleset });
const result = (job) => until(() => rig.results.some((r) => r.key === `${job}:1`), 90000).catch((e) => Promise.reject(new Error(`${e.message}\n${daemon.log.join("").slice(-4000)}`)));
const asks = (job) => rig.store.getConv(`conv-${job}`)?.conv.asks ?? [];

/** The engine's own answer, kept with its status. */
async function ask(into, method, path, body) {
  const res = await fetch(`${api.url}${path}`, { method, headers: { authorization: `Basic ${Buffer.from(`opencode:${api.password}`).toString("base64")}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const text = await res.text();
  const answer = { status: res.status, body: text ? JSON.parse(text) : null };
  into[`${method} ${path}`] = answer;
  return answer;
}
/** The coordinator's content, as `load` in the tests puts it back into a store. */
function stored(...jobs) {
  const ids = jobs.flatMap((job) => [`conv-${job}`, ...rig.store.convsOf("w1").filter((c) => c.parent === `conv-${job}`).map((c) => c.id)]);
  return {
    convs: ids.map((id) => rig.store.getConv(id)),
    runs: jobs.map((job) => rig.store.getRun(`${job}:1`)),
    parts: ids.flatMap((id) => rig.store.parts(id)),
  };
}
async function capture(sessionIds) {
  const answers = {};
  await ask(answers, "GET", "/api/session/active");
  await ask(answers, "GET", "/api/form");
  await ask(answers, "GET", "/api/permission/request");
  await ask(answers, "GET", `/api/shell?location%5Bdirectory%5D=${encodeURIComponent(directory)}`);
  for (const id of sessionIds) {
    const base = `/api/session/${id}`;
    for (const path of [base, `${base}/inbox`, `${base}/form`, `${base}/permission`, `/api/session?parentID=${id}&limit=100`]) await ask(answers, "GET", path);
    const first = await ask(answers, "GET", `${base}/message?limit=2&order=desc`);
    if (first.body.cursor?.next) await ask(answers, "GET", `${base}/message?limit=2&cursor=${encodeURIComponent(first.body.cursor.next)}`);
    const all = await ask(answers, "GET", `${base}/message?limit=200&order=asc`);
    await ask(answers, "GET", `${base}/message?limit=200&order=desc&type=assistant`);
    await ask(answers, "GET", `${base}/message/${all.body.data[0].id}`);
  }
  return answers;
}
let directory;

test("record", { timeout: 300000 }, async () => {
  const recording = { engine: {}, stored: {}, server: {} };
  submit("record");
  await until(() => asks("record").length === 1, 90000).catch((e) => Promise.reject(new Error(`${e.message}\n${daemon.log.join("").slice(-4000)}`)));
  engine = createEngine({ binary, env: { HOME: daemon.home, PATH: process.env.PATH }, cwd: daemon.home, logFile: join(rig.dir, "unused.log") });
  assert.ok(await engine.attach(), "the engine answers");
  api = daemon.serviceFile();
  const root = sid("record");
  const child = rig.store.convsOf("w1").find((c) => c.parent === "conv-record").conv.open.sessionId;
  directory = (await ask({}, "GET", `/api/session/${root}`)).body.data.location.directory;

  // two messages the running turn has not taken yet: one with a picture
  rig.core.conv("conv-record", "prompt", { messageId: "msg_queued_picture", parts: [{ type: "text", text: "look at this" }, { type: "file", uri: PNG, name: "dot.png" }] });
  rig.core.conv("conv-record", "prompt", { messageId: "msg_queued_text", parts: [{ type: "text", text: "and this" }] });
  await until(() => false, 3000).catch(() => {});
  recording.engine.asking = await capture([root, child]);
  const waiting = recording.engine.asking[`GET /api/session/${root}/inbox`].body.data.map((i) => i.id);
  assert.ok(waiting.includes("msg_queued_picture"), `${waiting}\n${daemon.log.join("").slice(-4000)}`);
  recording.stored.asking = stored("record");
  recording.server.asking = await serverReads(api, [root, child], { message: "msg_first_record" });

  rig.core.conv("conv-record", "answer", { askId: asks("record")[0].askId, answer: { answer: { q0: "two" } } });
  await result("record");

  mock.setFaults([{ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "scripted refusal" } } }]);
  submit("fail");
  await result("fail");
  mock.setFaults([]);
  await sleep(2000);
  recording.engine.over = await capture([root, child, sid("fail")]);
  recording.stored.over = stored("record", "fail");
  recording.server.over = await serverReads(api, [root, child, sid("fail")], { message: "msg_queued_picture" });

  submit("perm", [...ALLOW, { action: "shell", resource: "*", effect: "ask" }]);
  await until(() => asks("perm").length === 1, 60000);
  recording.engine.permission = await capture([sid("perm")]);
  recording.stored.permission = stored("perm");

  // what the engine answers to writes, on a session of our own
  const writes = (recording.engine.writes = {});
  const own = "ses_writes0000000000000000000";
  await ask(writes, "POST", "/api/session", { id: own, location: { directory }, agent: "build", model: { providerID: "anthropic", id: "claude-haiku-4-5" } });
  await ask(writes, "POST", `/api/session/${own}/prompt`, { id: "msg_w1", text: "SCRIPT[none] hi", resume: false });
  writes.again = await ask({}, "POST", `/api/session/${own}/prompt`, { id: "msg_w1", text: "SCRIPT[none] hi", resume: false });
  await ask(writes, "POST", `/api/session/${own}/synthetic`, { id: "msg_w2", text: "a note", description: "note", resume: false });
  await ask(writes, "POST", `/api/session/${own}/interrupt?resume=false`);
  await ask(writes, "DELETE", `/api/session/${own}`);
  await ask(writes, "GET", `/api/session/${own}`);
  await ask(writes, "GET", "/api/session/ses_nothing000000000000000000/message");
  await ask(writes, "GET", `/api/session/${root}/message/msg_nothing`);
  const form = recording.engine.asking[`GET /api/session/${root}/form`].body.data[0];
  await ask(writes, "POST", `/api/session/${root}/form/${form.id}/reply`, { answer: { q0: "one" } });

  writeFileSync(OUT, `${JSON.stringify({ root, child, fail: sid("fail"), perm: sid("perm"), directory, localPath: rig.repo, ...recording })}\n`);
});
