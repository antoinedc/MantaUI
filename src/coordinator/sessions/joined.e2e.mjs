#!/usr/bin/env node
// The two halves joined: the server's own readers and writers (opencode.mjs with sessionHost.mjs) on a task that runs on a real daemon and
// OpenCode 2.6.7 behind the coordinator's process. Read, live events, a question, a link cut, an interrupt, a coordinator restart.
// Run on Freestyle: node --import ./scripts/testSandbox.mjs --test src/coordinator/sessions/joined.e2e.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "../../../scripts/opencode-v2/fetch-binary.mjs";
import { startMockAnthropic } from "../../../scripts/opencode-v2/mock-anthropic.mjs";
import * as server from "../../server/opencode.mjs";
import { startCoordinator } from "../link/client.mjs";
import { createSessionHost } from "../link/sessionHost.mjs";
import { until } from "../link/load.mjs"; // it awaits its check
import { commit, git } from "../workers/rig.mjs";
import { questionStep, shellStep as shell, startDaemon } from "./daemon.fixture.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SID = `ses_${"joined".padEnd(26, "0")}`;
// "echo two" ends during the cut; a message is only taken up between two commands, so "echo three" ends well after the link is back
const steps = [shell("sleep 2; echo one"), questionStep, shell("sleep 8; echo two"), shell("sleep 45; echo three"), shell("sleep 600"), { kind: "text", text: "done" }];
const decide = (body) => (!(body.tools ?? []).some((t) => t.name === "shell") ? { kind: "text", text: "a title" } : steps[Math.min(body.messages.filter((m) => m.role === "assistant").length, steps.length - 1)]);

const cleanups = [];
const sockets = new Set();
const seen = []; // what reached the server, in order
const localAsked = []; // what was asked of the box's own engine
let cut = false;
let coordinator, host, daemon, mock, repo, baseSha;

before(async () => {
  const binary = await ensureBinary();
  mock = await startMockAnthropic({ decideFn: decide });
  const dir = mkdtempSync(join(tmpdir(), "manta-joined-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  repo = join(dir, "project");
  execFileSync("git", ["init", "--quiet", "-b", "main", repo]);
  baseSha = commit(repo, "a.txt");
  const forge = join(dir, "forge");
  git(dir, "clone", "--quiet", repo, forge);

  const front = createServer((req, res) => {
    if (cut) return req.socket.destroy();
    if (req.url.startsWith("/worker/")) return coordinator.pipeHttp(req, res);
    res.end(JSON.stringify({ ok: true })); // the server's API, for the add-ons' tools
  });
  front.on("upgrade", (req, socket, head) => {
    if (cut) return socket.destroy();
    sockets.add(socket);
    coordinator.pipeUpgrade(req, socket, head);
  });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  const port = front.address().port;
  cleanups.push(() => (front.closeAllConnections(), front.close()));

  coordinator = startCoordinator({
    config: { dbPath: join(dir, "c.sqlite"), logDir: join(dir, "logs"), tmpDir: join(dir, "tmp"), api: `http://127.0.0.1:${port}`, accept: { min: "0.0.0", max: "99.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" }, plugin: fileURLToPath(new URL("./plugin.fixture.mjs", import.meta.url)), enrol: { workerId: "w1", jobId: "joined", file: join(dir, "code") } },
    handlers: {
      conv: (e) => {
        if (e.kind === "status" || e.kind === "event") seen.push(e.kind === "status" ? { kind: "status", ...e.status } : { kind: "event", type: e.event.event.type, session: e.event.event.data?.sessionID });
        return host.conv(e);
      },
      result: (key, r) => void seen.push({ kind: "result", ...r }),
      connected: (at) => host.connected(at),
    },
    fetchForge: async () => ({ repo: forge, branch: "main" }),
    scanner: { snapshot: () => ({}) },
    log: (l, m) => l !== "info" && process.stderr.write(`[coordinator] ${m}\n`),
  });
  cleanups.push(() => coordinator.close());
  host = createSessionHost({ engine: () => coordinator.engine(), onEvent: () => {}, onResync: async (ids) => void seen.push({ kind: "resync", ids }) });
  server._setOcTransport(async (url) => {
    localAsked.push(url);
    return new Response(JSON.stringify({ data: url.endsWith("/session/active") ? {} : [] }), { headers: { "content-type": "application/json" } });
  });
  server.setSessionHost(host);
  await coordinator.ready();

  const code = readFileSync(join(dir, "code"), "utf8");
  daemon = startDaemon({ dir, binary, mockUrl: mock.url, url: `http://127.0.0.1:${port}`, code, kind: "freestyle-task" });
});

after(async () => {
  await daemon?.stop();
  server.setSessionHost(null);
  server._setOcTransport(null);
  await mock?.close();
  for (const f of cleanups.reverse()) await f();
});

const wait = (what, check, ms = 60000) => until(check, ms).catch(() => assert.fail(`${what}\n${JSON.stringify(seen.slice(-15))}\n${daemon.log.join("").slice(-3000)}`));
const running = async () => (await server.listActiveSessionIds()).includes(SID);
const tools = async () => (await server.listRawTimeline(SID)).flatMap((r) => r.content ?? []).filter((c) => c.type === "tool");
const note = (m) => console.log(`[joined] ${m}`);

test("read, live events, a question, a link cut, an interrupt, a restart", { timeout: 300000 }, async () => {
  await coordinator.submit({
    jobId: "joined",
    attempt: 1,
    params: {
      kind: "job", convId: "conv-joined", projectId: "proj-1", credMode: "local",
      workdir: { source: "bundle", branch: "task/joined", baseSha, localPath: repo, author: { name: "Owner", email: "owner@example.com" } },
      session: { id: SID, agent: "build", model: "anthropic/claude-haiku-4-5", ruleset: [{ action: "*", resource: "*", effect: "allow" }], title: "joined", prompt: { messageId: "msg_first", text: "go" } },
      limits: { ceilingMs: 3600000, stallMs: 900000 },
    },
  });

  await wait("the session is known and running", async () => host.owns(SID) && (await running()), 90000);
  await wait("a question", async () => (await server.listQuestions()).length === 1);
  const first = seen.findIndex((e) => e.kind === "status" && e.id === SID);
  const event = seen.findIndex((e) => e.kind === "event" && e.session === SID);
  assert.ok(first >= 0 && event > first, `the status before the first event (${first}, ${event}) ${JSON.stringify(seen.slice(0, 12))}`);
  note(`live events so far: ${[...new Set(seen.filter((e) => e.kind === "event").map((e) => e.type))].join(" ")}`);

  const read = await server.readSession(SID);
  assert.deepEqual([read.state, read.session.title, read.session.directory], ["found", "joined", repo]);
  assert.ok((await server.listMessages(SID, { view: true })).length >= 2);
  const [question] = await server.listQuestions(SID);
  await server.replyQuestion({ requestId: question.id, sessionId: SID, answers: [["two"]] });
  await wait("the turn goes on after the answer", async () => (await tools()).some((t) => t.name === "shell" && JSON.stringify(t.state.input).includes("echo two")));
  note("question listed, answered, turn went on");

  // the link to the machine is cut: reads work, the task still counts as running, a message is taken and waits
  cut = true;
  for (const s of sockets) s.destroy();
  const before = await server.listRawTimeline(SID);
  assert.ok(await running());
  await server.sendPrompt({ sessionId: SID, text: "and this, sent during the cut", messageID: "msg_cut" });
  assert.deepEqual((await server.listInbox(SID)).map((i) => i.id), ["msg_cut"]);
  await sleep(15000);
  assert.ok(await running(), "still running as last heard");
  const resyncs = () => seen.filter((e) => e.kind === "resync");
  assert.equal(resyncs().length, 0);
  cut = false;
  await wait("the server is told to read again once the machine is back", () => resyncs().length === 1);
  assert.deepEqual(resyncs()[0].ids, [SID]);
  // the command ended while nobody heard: it reads as ended by the time the server is told
  assert.equal((await tools()).find((t) => JSON.stringify(t.state.input).includes("echo two")).state.status, "completed");
  await wait("the message arrives after the cut", async () => (await server.listRawTimeline(SID)).some((r) => r.id === "msg_cut"), 60000);
  const afterCut = await server.listRawTimeline(SID);
  assert.ok(afterCut.length > before.length);
  assert.equal(new Set(afterCut.map((r) => r.id)).size, afterCut.length, "nothing twice");
  note(`link cut: ${before.length} records during it, ${afterCut.length} after, none twice`);

  // the coordinator's process is killed: the server reads the lists again and resyncs
  const old = coordinator.child().pid;
  const dialled = sockets.size;
  process.kill(old, "SIGKILL");
  await wait("the coordinator is back", () => coordinator.child().pid !== old && coordinator.engine(), 30000);
  // once for the server's new connection, once for the machine's return
  await wait("the server resyncs", () => resyncs().length === 3, 30000);
  assert.deepEqual(seen.filter((e) => e.kind === "resync").at(-1).ids, [SID]);
  await wait("running after the restart", running, 30000);
  note("coordinator restart: session still known, listed running");

  await wait("the long command", async () => (await tools()).some((t) => JSON.stringify(t.state.input).includes("sleep 600") && t.state.status === "running"));
  // the restarted coordinator holds live events and commands only once the machine is back (an interrupt sent before would wait for it)
  await wait("the machine is back", () => sockets.size > dialled);
  // live events are asked for again every 5 s
  await sleep(7000);
  const command = (await tools()).find((t) => t.state.status === "running").state.metadata?.shellID;
  assert.ok(command, "the running command has an id");
  await assert.rejects(server.readShellOutput({ shellID: command, sessionId: SID }), /output stays on its machine/);
  await server.interruptSession(SID);
  await wait("the turn is reported over", async () => !(await running()), 60000);
  await wait("its end is read", async () => (await server.readLastTurnEnd(SID))?.outcome === "interrupted", 30000);
  note("interrupt: turn ended as interrupted");
  await wait("the task's result", () => seen.some((e) => e.kind === "result"), 90000);
  const result = seen.find((e) => e.kind === "result");
  assert.ok(seen.slice(seen.findLastIndex((e) => e.kind === "resync")).some((e) => e.kind === "event"), "live events after the restart");
  note(`task result: ${result.outcome} ${result.endCode ?? ""}`);
  assert.deepEqual(localAsked.filter((u) => u.includes(SID)), [], "nothing about the remote session went to the box's engine");
});
