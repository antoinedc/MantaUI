// The tools that hand over files, pages and pictures, from a task's machine and from the box: the same answer and the same stored
// artifact. The machine's side is the real loopback and upload, over the real gateway; the box's side is the real route handlers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import test from "node:test";
import { HTTP } from "../../shared/workerProtocol/index.mjs";
import { outboxRoot, statePath } from "../../shared/paths.mjs";
import { createToolFiles } from "../../worker/files.mjs";
import { createLoopback } from "../../worker/loopback.mjs";
import { dispatch as mediaDispatch } from "../../server/media.mjs";
import { registerPage, unregisterPage, listPages } from "../../server/servePage.mjs";
import { registerWidget } from "../../server/widgets.mjs";
import { publishPlanBundle } from "../../server/planRender.mjs";
import { pushArtifact } from "../../server/outbox.mjs";
import { createArtifactToolRoutes } from "../../server/requests/artifactToolRoutes.mjs";
import { registerDeliverables } from "../../server/requests/deliverableCapture.mjs";
import { createDeliverables } from "../../server/requests/deliverables.mjs";
import { createDeliver } from "../../server/work/deliver.mjs";
import { FILE_HEADER } from "../link/common.mjs";
import { createRig } from "./rig.mjs";
import { createToolHost } from "./tools.mjs";

const BASE = "https://box.example";
const sha = (data) => createHash("sha256").update(data).digest("hex");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const HTML = '<!doctype html><title>Report</title><img src="chart.png"><p data-feedback="a" data-feedback-ask="ok?">hi</p>';

async function world(t, { sessionId = "ses_j1", tracked = false } = {}) {
  const rig = await createRig(t);
  const task = await rig.task("w1", "j1");

  // ---- the box's server: the real handlers ----
  const rows = [];
  const written = { bodies: new Map(), pages: new Map() };
  const transcript = { input: null };
  const deliver = createDeliver({
    book: { record: (row) => (rows.push(row), { row, created: true }) },
    recorder: { bindProducer: async () => ({ project: "p", scope: "p", forUser: true }) },
    listMessages: async (sessionID) => [{ info: { id: "msg_1", role: "assistant", sessionID }, parts: [{ type: "tool", tool: "deliver", callID: "call_1", state: { status: "running", input: transcript.input } }] }],
    sessionFolder: async () => rig.repo,
    pushFile: pushArtifact,
    writeBody: async (id, text) => written.bodies.set(id, text), removeBody: async () => {},
    writePage: async (id, html) => written.pages.set(id, html), removePage: async () => {},
  });
  const captured = [];
  let deliveryCapture = null;
  if (tracked) {
    const store = createDeliverables({ root: join(rig.dir, "receipts") });
    const registration = registerDeliverables({
      store, onReceipt: async () => {}, authenticate: () => null, authorizeReceipt: async () => ({}), getAuthEpoch: () => "", getBaseUrl: () => BASE,
      verifyInvocation: async ({ input, sessionID, messageID, callID }) => (captured.push(input), { producer: { sessionId: sessionID, messageId: messageID, callId: callID, attemptId: null, executionId: null } }),
    });
    deliveryCapture = registration.captureHooks;
    t.after(() => registration.dispose());
    captured.store = store;
  }
  const readJsonBody = async (req) => JSON.parse(Buffer.concat(await req.toArray()).toString("utf8"));
  const respondJson = (res, status, body) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
  const fileOf = (req) => (req.headers[FILE_HEADER] ? decodeURIComponent(req.headers[FILE_HEADER]) : undefined);
  const tools = createArtifactToolRoutes({ readJsonBody, respondJson, getBaseUrl: () => BASE, publish: () => {}, deliveryCapture, deliver, fileOf, pages: { registerPage, unregisterPage, listPages } });
  const media = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (await tools(req, res, url)) return;
    const body = await readJsonBody(req);
    let out;
    if (url.pathname === "/api/media") out = await mediaDispatch(body.action, body, { publish: (p) => media.push(p), pending: new Map(), readFrom: fileOf(req), home: "/" }); // (the sandbox's state folder is not under $HOME)
    else if (url.pathname === "/api/widgets") out = await registerWidget({ ...body, sessionId: body.sessionID, messageId: body.messageID }, { baseUrl: BASE });
    else if (url.pathname === "/api/plan-render") {
      const copy = fileOf(req);
      out = await publishPlanBundle({ sessionID: body.sessionID, file: copy ?? body.file, sessionDir: copy ? dirname(copy) : rig.repo, ref: "" }, { baseUrl: BASE });
    }
    respondJson(res, out.ok ? 200 : 400, out);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  const api = `http://127.0.0.1:${server.address().port}`;
  const send = async ({ method, path, payload, file }) => {
    const r = await fetch(`${api}${path}`, { method, headers: file ? { [FILE_HEADER]: encodeURIComponent(file) } : {}, body: payload && JSON.stringify(payload) });
    return { status: r.status, body: await r.json() };
  };

  // ---- the machine: its own folder, the real loopback and upload ----
  const machine = join(rig.dir, "machine");
  mkdirSync(machine);
  const shared = new Map(); // name → content: a file the box and the machine both have, until the machine's call reaches the box
  const restore = () => shared.forEach((data, name) => (writeFileSync(join(rig.repo, name), data), writeFileSync(join(machine, name), data)));
  // as in life, when the server answers a machine's call it can read neither the machine's folder nor the task's files in its own
  const forward = (c) => {
    for (const name of shared.keys()) for (const dir of [rig.repo, machine]) rmSync(join(dir, name), { force: true });
    return send(c);
  };
  const host = createToolHost({ store: rig.store, files: rig.files, forward });
  const uploads = [];
  const toolFiles = createToolFiles({
    folder: machine,
    api: (path, init) => (uploads.push(path), fetch(`http://127.0.0.1:${rig.port}${path}`, { ...init, headers: { ...init.headers, authorization: `Worker ${task.credential}` } })),
  });
  const loopback = createLoopback({
    ready: null, ulid: () => "01", flush: async () => {}, deliver: async () => {}, fetchCopy: async () => ({}), rootConversation: () => "conv-j1",
    conversationOf: async () => "conv-j1",
    prepareFile: (_convId, pathname, payload) => toolFiles.prepare({ jobId: "j1", attempt: 1 }, pathname, payload),
    core: { toolCall: (c) => host.callTool({ workerId: "w1", runKey: "j1:1", convId: c.convId, method: c.method, path: c.path, payload: c.payload }) },
  });
  const address = await loopback.listen(0);
  t.after(() => loopback.close());

  const both = (name, data) => (shared.set(name, data), restore());
  const IDS = { sessionID: sessionId, messageID: "msg_1", callID: "call_1" };
  /** The same tool call made on the box and on the machine; `make(folder)` gives the model's arguments. */
  async function call(path, make, { method = "POST" } = {}) {
    const run = async (folder, ask) => {
      const args = make(folder);
      transcript.input = Object.fromEntries(Object.entries(args).filter(([k]) => !["sessionID", "messageID", "callID"].includes(k)));
      return ask(method === "GET" ? undefined : { ...args, ...IDS });
    };
    restore();
    const box = await run(rig.repo, (payload) => send({ method, path, payload }));
    const remote = await run(machine, async (payload) => {
      const r = await fetch(`${address}${path}`, { method, body: method === "GET" ? undefined : JSON.stringify(payload) });
      return { status: r.status, body: await r.json() };
    });
    return { box, remote };
  }
  const onMachine = async (path, payload) => {
    const r = await fetch(`${address}${path}`, { method: "POST", body: JSON.stringify({ sessionID: sessionId, messageID: "msg_1", callID: "call_1", ...payload }) });
    return { status: r.status, body: await r.json() };
  };
  return { address, host, rig, task, machine, both, call, onMachine, rows, written, media, uploads, captured, IDS };
}

/** A stored row without what is new for every delivery. */
const stable = ({ id, sourceKey, createdAt, expiresAt, payload, ...row }) => {
  const { pageId, bodyFile, ...rest } = payload;
  return { ...row, payload: rest };
};

test("deliver: a file, a page with images next to it, text, a report and a link are stored as the box stores them", async (t) => {
  const w = await world(t);
  w.both("data.csv", "a,b\n1,2\n");
  w.both("page.html", HTML);
  w.both("chart.png", PNG);
  for (const args of [
    { kind: "file", title: "Data", path: "data.csv" },
    { kind: "page", title: "Page", path: "page.html" },
    { kind: "text", title: "Note", body: "hello" },
    { kind: "report", title: "Read me", body: "# hi" },
    { kind: "link", title: "Docs", url: "https://example.com/" },
  ]) {
    const { box, remote } = await w.call("/api/artifacts/deliver", () => args);
    assert.equal(box.status, 200, args.kind);
    assert.deepEqual({ ...remote.body, id: 0 }, { ...box.body, id: 0 }, args.kind);
    assert.equal(remote.status, 200);
    const [a, b] = w.rows.splice(0);
    assert.deepEqual(stable(b), stable(a), args.kind);
  }
  const [boxPage, remotePage] = [...w.written.pages.values()];
  assert.equal(remotePage.toString(), boxPage.toString());
  assert.equal(readFileSync(join(outboxRoot(), "ses_j1", "data.csv"), "utf8"), "a,b\n1,2\n");
});

test("deliver: an absolute path on the machine is delivered too, and only the machine's copy is read", async (t) => {
  const w = await world(t);
  writeFileSync(join(w.machine, "only-there.txt"), "from the machine");
  const { box, remote } = await w.call("/api/artifacts/deliver", (folder) => ({ kind: "file", title: "T", path: join(folder, "only-there.txt") }));
  assert.equal(box.status, 400);
  assert.equal(remote.status, 200);
  assert.equal(readFileSync(w.rows[0].payload.path, "utf8"), "from the machine");
});

test("send_file: the same answer and the same file in the mailbox", async (t) => {
  const w = await world(t);
  w.both("out.csv", "1,2,3\n");
  const { box, remote } = await w.call("/api/outbox/push", (folder) => ({ filePath: join(folder, "out.csv"), ttlHours: 2, notify: false }));
  assert.equal(remote.status, 200);
  const row = ({ mtime, expiresAt, ...r }) => r;
  assert.deepEqual(row(remote.body.row), row(box.body.row));
  assert.ok(Math.abs(remote.body.row.expiresAt - box.body.row.expiresAt) < 5000);
  assert.equal(readFileSync(remote.body.row.path, "utf8"), "1,2,3\n");
});

test("send_file of a tracked task: the call is verified against the machine's path, the receipt holds the uploaded bytes", async (t) => {
  const w = await world(t, { tracked: true });
  writeFileSync(join(w.machine, "only-there.csv"), "x\n");
  const r = await w.onMachine("/api/outbox/push", { filePath: join(w.machine, "only-there.csv"), notify: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(w.captured[0].path, join(w.machine, "only-there.csv"));
  const receipt = w.captured.store.forProducer({ sessionId: "ses_j1", messageId: "msg_1", callId: "call_1" });
  assert.deepEqual([receipt.label, receipt.sha256, receipt.state], ["only-there.csv", sha("x\n"), "ready"]);
});

test("serve_page, list_pages and stop_page: the same answers and the same page, images next to it or not", async (t) => {
  const w = await world(t);
  w.both("page.html", HTML);
  w.both("chart.png", PNG);
  const { box, remote } = await w.call("/api/serve-page", (folder) => ({ subdomain: "preview", filePath: join(folder, "page.html"), ttlHours: 0 }));
  assert.deepEqual(remote, box);
  assert.equal(readFileSync(statePath("pages", "preview", "index.html"), "utf8"), HTML);
  const list = await (await w.call("/api/serve-page", () => ({}), { method: "GET" })).remote;
  assert.deepEqual(list.body.pages.map((p) => p.url), [`${BASE}/pages/preview`]);
  // stop_page as the add-on calls it: the session in the address, without which the machine can't place the call
  const stopped = await fetch(`${w.address}/api/serve-page?subdomain=preview&sessionID=ses_j1`, { method: "DELETE" });
  assert.deepEqual(await stopped.json(), { deleted: true });
});

test("media: saved from bytes or a file, then shown and sent from the box's copy; a machine file shown is kept on the box", async (t) => {
  const w = await world(t);
  w.both("shot.png", PNG);
  for (const make of [
    () => ({ action: "save", data: PNG.toString("base64"), filename: "made.png" }),
    (folder) => ({ action: "save", sourcePath: join(folder, "shot.png") }),
  ]) {
    const { box, remote } = await w.call("/api/media", make);
    assert.equal(box.status, 200);
    assert.deepEqual(remote, box);
    assert.deepEqual(readFileSync(remote.body.path), PNG);
    const shown = await w.onMachine("/api/media", { action: "show", path: remote.body.path, title: "t" });
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    assert.equal(shown.body.path, remote.body.path);
    assert.equal((await w.onMachine("/api/outbox/push", { filePath: remote.body.path })).status, 200);
  }
  const { box, remote } = await w.call("/api/media", (folder) => ({ action: "show", path: join(folder, "shot.png") }));
  const { path: boxPath, ...boxBody } = box.body;
  const { path: remotePath, ...remoteBody } = remote.body;
  assert.deepEqual(remoteBody, boxBody);
  assert.equal(remotePath, join(outboxRoot(), "ses_j1", "shot.png"));
  assert.deepEqual(readFileSync(remotePath), PNG);
  const begun = await w.call("/api/media", () => ({ action: "begin", kind: "image" }));
  assert.equal(begun.remote.status, 200);
  assert.ok(begun.remote.body.handle);
});

test("widgets: the same answer and the same stored document", async (t) => {
  const w = await world(t);
  const { box, remote } = await w.call("/api/widgets", () => ({ html: HTML, title: "W", width: 500, height: 300 }));
  assert.equal(remote.status, 200);
  const stored = (r) => readFileSync(statePath("widgets", r.body.id, "index.html"), "utf8");
  assert.equal(stored(remote), stored(box));
});

test("plan_render: the plan file of the machine is published", async (t) => {
  const w = await world(t);
  w.both("plan.html", "<!doctype html><title>Plan</title><section id=\"a\" data-title=\"A\"><p>step</p></section>");
  const { box, remote } = await w.call("/api/plan-render", () => ({ file: "plan.html" }));
  assert.deepEqual(remote, box);
});

test("refused: a path outside the task's folder, a link that points outside it, a folder, and a file over the limit", async (t) => {
  const w = await world(t);
  writeFileSync(join(w.rig.dir, "outside.txt"), "no");
  symlinkSync(join(w.rig.dir, "outside.txt"), join(w.machine, "link.txt"));
  symlinkSync(w.rig.dir, join(w.machine, "up"));
  for (const path of [join(w.rig.dir, "outside.txt"), "../outside.txt", "link.txt", join(w.machine, "up", "outside.txt"), "up/outside.txt"]) {
    const r = await w.onMachine("/api/outbox/push", { filePath: path });
    assert.equal(r.status, 403, path);
    assert.match(r.body.error, /not inside this task's folder/, path);
  }
  mkdirSync(join(w.machine, "dir"));
  assert.match((await w.onMachine("/api/outbox/push", { filePath: "dir" })).body.error, /not a regular file/);
  assert.match((await w.onMachine("/api/outbox/push", { filePath: "nope.txt" })).body.error, /No file/);
  assert.equal(w.uploads.length, 0);
  const small = createToolFiles({ folder: w.machine, maxBytes: 2, api: async () => assert.fail("nothing is sent") });
  writeFileSync(join(w.machine, "big"), "123");
  await assert.rejects(small.prepare({ jobId: "j1", attempt: 1 }, "/api/outbox/push", { filePath: "big" }), /limit/);
});

test("refused: bytes that don't match their hash, another run's file, and another conversation's mailbox", async (t) => {
  const w = await world(t);
  const other = await w.rig.task("w2", "j2");
  const put = (job, credential, name, body) => w.rig.http("PUT", HTTP.file.replace(":jobId", job).replace(":attempt", "1").replace(":sha256", name), { credential, body, headers: { "content-length": String(body.length) } });
  const data = Buffer.from("secret of run two");
  assert.equal((await put("j1", w.task.credential, sha("something else"), data)).status, 400);
  assert.equal(await w.rig.files.take("j1:1", sha("something else"), "a"), null);
  assert.equal((await put("j2", other.credential, sha(data), data)).status, 200);
  const r = await w.host.callTool({ workerId: "w1", runKey: "j1:1", convId: "conv-j1", method: "POST", path: "/api/outbox/push", payload: { filePath: "a", mantaFile: sha(data) } });
  assert.equal(r.status, 400, "run one names run two's upload");
  assert.equal(await w.rig.files.take("j1:1", sha(data), "a"), null);
  mkdirSync(join(outboxRoot(), "ses_other"), { recursive: true });
  writeFileSync(join(outboxRoot(), "ses_other", "theirs.txt"), "theirs");
  assert.equal((await w.onMachine("/api/outbox/push", { filePath: join(outboxRoot(), "ses_other", "theirs.txt") })).status, 400);
  assert.equal((await put("j2", w.task.credential, sha(data), data)).status, 403, "another run's route costs the credential");
});

test("an upload over the limit is refused and nothing of it is kept", async (t) => {
  const w = await world(t);
  await assert.rejects(
    w.rig.files.receive("j1:1", "a".repeat(64), (async function* () {})()).then(() => {}),
    /hash/,
  );
  const tiny = (await import("./files.mjs")).createRunFiles({ dir: join(w.rig.dir, "tiny"), maxBytes: 3 });
  const { Readable } = await import("node:stream");
  await assert.rejects(tiny.receive("j1:1", sha("1234"), Readable.from([Buffer.from("1234")])), /size limit/);
  assert.deepEqual(readdirSync(join(w.rig.dir, "tiny", "j1%3A1")), []);
});
