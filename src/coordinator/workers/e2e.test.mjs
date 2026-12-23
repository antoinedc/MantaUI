// The daemon's own core (journal on disk) against the real endpoint: a whole task over a real socket, with the link cut in the middle.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { HTTP, createJournal, createUlid, createWorkerCore, decode, encode, jobKey as daemonKey, nodeFs } from "../../shared/workerProtocol/index.mjs";
import { createToolHost } from "./tools.mjs";
import { createRig, until } from "./rig.mjs";

test("a task runs through the endpoint: offer, parts, a tool call, a cut link, one result", async (t) => {
  const served = [];
  let tools;
  const rig = await createRig(t, { forward: (c) => tools.callTool(c) });
  tools = createToolHost({ store: rig.store, forward: async (c) => (served.push(c), { status: 200, body: { ok: true } }) });
  const { credential } = await rig.enrol("w1", "freestyle-task", "j1");

  const journal = createJournal({ fs: nodeFs(), dir: join(rig.dir, "journal") });
  await journal.load();
  const steps = [];
  let ws;
  const core = createWorkerCore({
    journal, slots: 1, ulid: createUlid(),
    identity: { protocol: 1, build: "1.0.0", workerId: "w1", kind: "freestyle-task", credMode: "edge", os: "linux", arch: "x64", opencode: { version: "2", records: "opencode-2.0" } },
    setTimer: () => {}, clearTimer: () => {}, fatal: (e) => assert.fail(e),
    transmit: (f) => ws.readyState === ws.OPEN && ws.send(encode(f)),
    perform: (a) => (steps.push(a), new Promise((done) => a.signal?.addEventListener("abort", done) ?? done())),
  });
  await core.recover({ engine: "alive" });
  async function connect() {
    ws = new WebSocket(`ws://127.0.0.1:${rig.port}${HTTP.link}`, ["manta-worker.1"], { headers: { authorization: `Worker ${credential}` } });
    ws.on("message", (d) => void core.onFrame(decode(d.toString(), { requireAck: true }).frame));
    ws.on("close", () => core.offline());
    await new Promise((r) => ws.on("open", r));
    ws.send(encode(core.hello()));
  }
  const step = async (name) => {
    await until(() => steps.some((s) => s.step === name));
    return steps.find((s) => s.step === name);
  };

  const key = rig.core.submit({ jobId: "j1", attempt: 1, params: { kind: "job", convId: "conv-j1", projectId: "proj-1", workdir: { source: "bundle", branch: "task/j1", baseSha: rig.baseSha }, credMode: "edge", session: { id: "ses_1", agent: "dev", model: "m", ruleset: "job", prompt: { messageId: "msg_1", text: "go" } }, limits: { ceilingMs: 600000, stallMs: 60000 } } });
  await connect();
  await until(() => rig.core.linkState("w1") === "online");
  rig.core.offer(key, "w1");
  const jobKey = daemonKey({ jobId: "j1", attempt: 1, epoch: 1 });
  await step("prepare");
  await core.job(jobKey, "prepared");
  await step("launch");
  await core.job(jobKey, "launched");
  await until(() => rig.store.getRun(key).run.status === "running");

  await core.emit("conv.part", { convId: "conv-j1", sessionId: "ses_1", messageId: "msg_1", messageSeq: 1, partId: "msg_1:0", ordinal: 0, rev: 1, final: true, part: { id: "msg_1", type: "user", text: "go" } });
  const answered = await core.toolCall({ callId: "call-1", convId: "conv-j1", method: "POST", path: "/api/progress", payload: { sessionID: "someone-else", label: "half way" } });
  assert.deepEqual(answered, { status: 200, body: { ok: true } });
  assert.deepEqual(served[0].payload, { label: "half way", sessionID: "ses_1" });
  assert.deepEqual(rig.fatals, []);

  ws.terminate();
  await until(() => !core.hello().body.runs.length || ws.readyState === ws.CLOSED);
  await core.emit("conv.part", { convId: "conv-j1", sessionId: "ses_1", messageId: "msg_2", messageSeq: 2, partId: "msg_2:0", ordinal: 0, rev: 1, final: true, part: { id: "msg_2", type: "user", text: "offline" } });
  await connect();
  await until(() => rig.store.parts("conv-j1").length === 2);
  await core.job(jobKey, "outcome", { outcome: "done", resultText: "all good", version: core.messageVersion("conv-j1") });
  await step("finish");
  await core.job(jobKey, "finished", { git: { branch: "task/j1", baseSha: rig.baseSha, headSha: rig.baseSha, delivered: true, commits: 0 }, complete: true });
  await until(() => rig.results.length === 1);
  assert.equal(rig.results[0].outcome, "done");
  await until(() => journal.pending().length === 0);
  assert.equal(rig.store.db.prepare("SELECT count(*) AS n FROM session_message WHERE session_id = 'ses_1'").get().n, 2);
  ws.close();
});

test("off means off: importing the store and the endpoint creates no file, timer or output", (t) => {
  const home = mkdtempSync(join(tmpdir(), "manta-off-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const modules = ["../store/sqliteStore.mjs", "./gateway.mjs", "./packs.mjs", "./tools.mjs", "./bundles.mjs"].map((m) => JSON.stringify(new URL(m, import.meta.url).href));
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `for (const m of [${modules}]) await import(m); process.stdout.write(JSON.stringify(process.getActiveResourcesInfo().filter((r) => /Timeout|Immediate|TCP/.test(r))))`], {
    env: { ...process.env, MANTA_STATE_HOME: home, HOME: home }, cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8", timeout: 30000,
  });
  assert.equal(out, "[]");
  assert.deepEqual(readdirSync(home), []);
});
