// The tools that hand over files, pages and pictures, from a task's machine and from the box: the same answer and the same stored
// artifact. The machine's side is the real loopback and upload, over the real gateway; the box's side is the real route handlers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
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
import { FILE_HEADER, SESSIONS_HEADER } from "../link/common.mjs";
import { createRunFiles } from "./files.mjs";
import { createRig, until } from "./rig.mjs";
import { createToolHost } from "./tools.mjs";

const BASE = "https://box.example";
const sha = (data) => createHash("sha256").update(data).digest("hex");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const PLAN = '<!doctype html><script type="application/json" id="plan-meta">{"title":"Plan","sections":[{"id":"a","heading":"A"}]}</script><section id="a"><p>step</p></section>';
const HTML = '<!doctype html><title>Report</title><img src="chart.png"><p data-feedback="a" data-feedback-ask="ok?">hi</p>';

async function world(t, { sessionId = "ses_j1", tracked = false, limits } = {}) {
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
  const pageOwners = (req) => (req.headers[SESSIONS_HEADER] === undefined ? undefined : new Set(req.headers[SESSIONS_HEADER].split(",")));
  const tools = createArtifactToolRoutes({ readJsonBody, respondJson, getBaseUrl: () => BASE, publish: () => {}, deliveryCapture, deliver, fileOf, pageOwners, pages: { registerPage, unregisterPage, listPages } });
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
      out = await publishPlanBundle({ sessionID: body.sessionID, file: copy ?? body.file, sessionDir: copy ? dirname(copy) : rig.repo, ref: "" }, { baseUrl: BASE, owners: pageOwners(req) });
    }
    respondJson(res, out.ok ? 200 : 400, out);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  const api = `http://127.0.0.1:${server.address().port}`;
  const send = async ({ method, path, payload, file, sessions }) => {
    const headers = { ...(file ? { [FILE_HEADER]: encodeURIComponent(file) } : {}), ...(sessions ? { [SESSIONS_HEADER]: sessions.join(",") } : {}) };
    const r = await fetch(`${api}${path}`, { method, headers, body: payload && JSON.stringify(payload) });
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
  const host = createToolHost({ store: rig.store, files: rig.files, forward, ...limits });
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
  const onBox = (method, path, payload) => send({ method, path, payload });
  const put = (data) => rig.http("PUT", HTTP.file.replace(":jobId", "j1").replace(":attempt", "1").replace(":sha256", sha(data)), { credential: task.credential, body: data, headers: { "content-length": String(data.length) } });
  const tool = (method, path, payload) => host.callTool({ workerId: "w1", runKey: "j1:1", convId: "conv-j1", method, path, payload });

  return { address, host, rig, task, machine, both, call, onMachine, onBox, put, tool, rows, written, media, uploads, captured, IDS };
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
  w.both("plan.html", PLAN);
  const { box, remote } = await w.call("/api/plan-render", () => ({ file: "plan.html" }));
  assert.deepEqual(remote, box);
  assert.equal(remote.status, 200, JSON.stringify(remote.body));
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
  await assert.rejects(tiny.receive("j1:1", sha("1234"), Readable.from([Buffer.from("1234")])), /size limit/);
  assert.deepEqual(readdirSync(join(w.rig.dir, "tiny", "j1%3A1")), []);
});

// ---- a machine sees and touches only the hosted pages of its own conversations ----
async function pagesWorld(t) {
  const w = await world(t);
  writeFileSync(join(w.rig.repo, "theirs.html"), "THEIR PAGE");
  const theirs = async (subdomain) => {
    const r = await w.onBox("POST", "/api/serve-page", { subdomain, filePath: join(w.rig.repo, "theirs.html"), sessionID: "ses_boss" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const serve = async (subdomain, html) => {
    writeFileSync(join(w.machine, "mine.html"), html);
    return w.onMachine("/api/serve-page", { subdomain, filePath: "mine.html" });
  };
  const page = (subdomain) => readFileSync(statePath("pages", subdomain, "index.html"), "utf8");
  return { ...w, theirs, serve, page };
}
const listed = (r) => r.body.pages.map((p) => p.url.split("/").at(-1)).sort();

test("list_pages on a machine shows its own conversations' pages, the subagent's included; the box still sees all", async (t) => {
  const w = await pagesWorld(t);
  await w.theirs("boss-list");
  assert.equal((await w.serve("mine-list", "mine")).status, 200);
  w.task.worker.durable("conv.child", { convId: "conv-j1/ses_sub", parentConvId: "conv-j1", sessionId: "ses_sub" });
  await until(() => w.rig.store.getConv("conv-j1/ses_sub"));
  writeFileSync(join(w.rig.repo, "sub.html"), "sub");
  await w.onBox("POST", "/api/serve-page", { subdomain: "sub-list", filePath: join(w.rig.repo, "sub.html"), sessionID: "ses_sub" });
  const mine = await w.tool("GET", "/api/serve-page");
  assert.deepEqual(listed(mine).filter((n) => n.endsWith("-list")), ["mine-list", "sub-list"]);
  assert.deepEqual(listed(await w.onBox("GET", "/api/serve-page")).filter((n) => n.endsWith("-list")), ["boss-list", "mine-list", "sub-list"]);
});

test("a machine can't replace another conversation's page; its own it can", async (t) => {
  const w = await pagesWorld(t);
  await w.theirs("boss-replace");
  const r = await w.serve("boss-replace", "<h1>sign in</h1>");
  assert.equal(r.status, 400);
  assert.match(r.body.error, /another conversation/);
  assert.equal(w.page("boss-replace"), "THEIR PAGE");
  assert.equal((await w.serve("mine-replace", "one")).status, 200);
  assert.equal((await w.serve("mine-replace", "two")).status, 200);
  assert.equal(w.page("mine-replace"), "two");
});

test("a machine can't stop another conversation's page; its own it can", async (t) => {
  const w = await pagesWorld(t);
  await w.theirs("boss-stop");
  const r = await w.tool("DELETE", "/api/serve-page?subdomain=boss-stop");
  assert.equal(r.status, 403);
  assert.match(r.body.error, /another conversation/);
  assert.equal(w.page("boss-stop"), "THEIR PAGE");
  assert.equal((await w.serve("mine-stop", "mine")).status, 200);
  assert.deepEqual((await w.tool("DELETE", "/api/serve-page?subdomain=mine-stop")).body, { deleted: true });
  assert.deepEqual((await w.tool("DELETE", "/api/serve-page?subdomain=never-was")).body, { deleted: false });
  assert.deepEqual((await w.onBox("DELETE", "/api/serve-page?subdomain=boss-stop")).body, { deleted: true });
});

test("plan_render on a machine can't replace another conversation's page under the same short name", async (t) => {
  const w = await pagesWorld(t);
  await w.theirs("plan-sesj1"); // the name a plan of ses_j1 gets
  writeFileSync(join(w.machine, "plan.html"), PLAN);
  const render = () => w.onMachine("/api/plan-render", { file: "plan.html" });
  const r = await render();
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(r.body.error, /another conversation/);
  assert.equal(w.page("plan-sesj1"), "THEIR PAGE");
  await w.onBox("DELETE", "/api/serve-page?subdomain=plan-sesj1");
  assert.equal((await render()).status, 200);
  assert.equal((await render()).status, 200, "its own plan it can publish again");
});

// ---- the 1 GiB of an attempt ----
test("an upload is counted towards the attempt, and so is each call that uses it", async (t) => {
  const w = await world(t, { limits: { attemptBytes: 2500 } });
  const data = Buffer.alloc(1000, 7);
  const before = w.rig.store.quota("j1:1").bytes;
  assert.equal((await w.put(data)).status, 200);
  assert.equal(w.rig.store.quota("j1:1").bytes - before, 1000, "the upload");
  const push = (name) => w.tool("POST", "/api/outbox/push", { filePath: name, mantaFile: sha(data) });
  assert.equal((await push("copy-1")).status, 200);
  assert.equal(w.rig.store.quota("j1:1").bytes - before, 2000, "and one copy of it");
  const over = await push("copy-2");
  assert.equal(over.status, 429);
  assert.match(over.body.error, /more than a task can/);
  assert.deepEqual(readdirSync(join(outboxRoot(), "ses_j1")).filter((n) => n.startsWith("copy-") && !n.endsWith(".json")), ["copy-1"]);
});

test("a copy the box made, saved again under another name, is counted too", async (t) => {
  const w = await world(t);
  const saved = await w.onMachine("/api/media", { action: "save", data: PNG.toString("base64"), filename: "a.png" });
  const before = w.rig.store.quota("j1:1").bytes;
  assert.equal((await w.tool("POST", "/api/media", { action: "save", sourcePath: saved.body.path, filename: "b.png" })).status, 200);
  assert.equal(w.rig.store.quota("j1:1").bytes - before, PNG.length);
});

test("a run has at most 3 file uploads in flight", async (t) => {
  const w = await world(t);
  const open = [];
  const hold = (i) => w.rig.http("PUT", HTTP.file.replace(":jobId", "j1").replace(":attempt", "1").replace(":sha256", sha(`${i}`)), {
    credential: w.task.credential, headers: { "content-length": "10" }, raw: (req) => (open.push(req), req.write("x")),
  });
  const first = [0, 1, 2].map(hold);
  first.forEach((p) => p.catch(() => {}));
  await until(() => existsSync(join(w.rig.dir, "files", "j1%3A1")) && readdirSync(join(w.rig.dir, "files", "j1%3A1")).filter((n) => n.endsWith(".tmp")).length === 3);
  const fourth = await w.put(Buffer.from("four"));
  assert.equal(fourth.status, 429);
  for (const req of open) req.end("123456789");
  assert.deepEqual((await Promise.all(first)).map((r) => r.status), [400, 400, 400]); // (not the bytes they named)
  assert.equal((await w.put(Buffer.from("four"))).status, 200, "a place is free again");
});

test("with little free disk an upload is refused and nothing of it is kept", async (t) => {
  const w = await world(t);
  const files = createRunFiles({ dir: join(w.rig.dir, "full"), freeBytes: async () => 2 * 1024 ** 3 - 1 });
  await assert.rejects(files.receive("j1:1", sha("x"), Readable.from([Buffer.from("x")])), (e) => e.status === 507);
  assert.deepEqual(readdirSync(join(w.rig.dir, "full", "j1%3A1")), []);
});

test("uploads are deleted after an hour", async (t) => {
  const w = await world(t);
  let at = Date.now();
  const files = createRunFiles({ dir: join(w.rig.dir, "aged"), now: () => at });
  await files.receive("j1:1", sha("x"), Readable.from([Buffer.from("x")]));
  at += 59 * 60_000;
  await files.sweep();
  assert.ok(await files.take("j1:1", sha("x"), "a"));
  at += 2 * 3_600_000;
  await files.sweep();
  assert.deepEqual(readdirSync(join(w.rig.dir, "aged")), []);
  assert.equal(await files.take("j1:1", sha("x"), "b"), null);
});
