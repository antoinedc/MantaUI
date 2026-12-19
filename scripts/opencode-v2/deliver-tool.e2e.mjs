#!/usr/bin/env node
// Probe for the `deliver` tool (work modes W6) on the REAL pinned OpenCode V2 binary, no API spend.
//
//   node scripts/opencode-v2/deliver-tool.e2e.mjs
//
// The real `manta` plugin runs inside a sandboxed opencode with a scripted stand-in for the model. The plugin talks to a small HTTP box whose
// `POST /api/artifacts/deliver` is the REAL route (src/server/requests/artifactToolRoutes.mjs) over the REAL artifact work (src/server/work/wiring.mjs: the
// deliver writer, the recorder, the book) on a real request store in a scratch folder. The box verifies the call by reading the sandbox's own
// transcript through src/server/opencode.mjs, exactly as in production.
//
// Asserts: the tool is offered to the model directly (not behind Code Mode); a scripted reply calls it and the artifact row APPEARS (project, kind,
// title, source, Ready, who made it); the text body is in a file, read back through artifacts:get, and not in the row; the result sentence reaches the
// model; a file inside the conversation's folder is copied to the outbox and recorded; the box's refusals (an http link, a path outside the folder, a
// conversation in no project) reach the model verbatim and record nothing; a forged call (the finished call's real ids, posted again) is refused.
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG); the box's state home is a scratch folder (MANTA_STATE_HOME). The live opencode
// (:4096) and manta-server (:8787) are never contacted.

import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scratch = await mkdtemp(join(tmpdir(), "deliver-e2e-"));
process.env.MANTA_STATE_HOME = join(scratch, "state"); // before any server module is loaded
await mkdir(process.env.MANTA_STATE_HOME, { recursive: true });

const { ensureBinary } = await import("./fetch-binary.mjs");
const { startSandbox } = await import("./sandbox.mjs");
const { createCheck, sandboxClient } = await import("./probe-kit.mjs");
const { startMockAnthropic } = await import("./mock-anthropic.mjs");
const oc = await import("../../src/server/opencode.mjs");
const { createRequestStore } = await import("../../src/server/requests/store.mjs");
const { createArtifactWork } = await import("../../src/server/work/wiring.mjs");
const { createArtifactToolRoutes } = await import("../../src/server/requests/artifactToolRoutes.mjs");
const { listOutbox } = await import("../../src/server/outbox.mjs");

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const TOKEN = "cd56".repeat(8);
const PROJECT = "envie";

const { results, check } = createCheck();
const j = (v) => JSON.stringify(v);

// ---- the scripted model: what it does is a function of the last user text and how many tool results followed it ----
const textOfMsg = (m) => (typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text)).join("\n");
const isResult = (m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result");
const PAD = "x".repeat(300);
const TEXT_INPUT = { kind: "text", title: "Release notes", body: `Fixed the upload bug.\n\n${PAD}\n\nShip it on Monday.` };
const PLANS = {
  "E2E deliver text": TEXT_INPUT,
  "E2E deliver file": { kind: "file", title: "The notes file", path: "notes.txt" },
  "E2E deliver http": { kind: "link", title: "Dashboard", url: "http://example.com/dash" },
  "E2E deliver outside": { kind: "file", title: "Escape", path: "/etc/hostname" },
  "E2E deliver unplaced": TEXT_INPUT,
};
const decideFn = (body) => {
  const msgs = body.messages ?? [];
  let last = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "user" && !isResult(msgs[i])) { last = i; break; }
  const text = last >= 0 ? textOfMsg(msgs[last]) : "";
  const input = Object.entries(PLANS).find(([k]) => text.startsWith(k))?.[1];
  const answered = msgs.slice(last + 1).filter(isResult).length;
  const name = input ? (body.tools ?? []).map((t) => t.name).find((n) => /(^|_)deliver$/.test(n)) : null;
  if (input && name && answered === 0) return { kind: "tool", name, input };
  return { kind: "text", text: "Noted." };
};

// ---- the box: the real route over the real artifact work, on a scratch request store ----
const store = createRequestStore({ path: join(scratch, "requests.sqlite") });
const handle = store.trackerHandle();
const enroll = (session, project) => {
  handle.run("INSERT INTO enrollment(id,root_session,project_slug,enabled,since_at) VALUES (?,?,?,1,1)", `enr_${session}`, session, project);
  handle.run("INSERT INTO session_scope(session_id,enrollment_id) VALUES (?,?)", session, `enr_${session}`);
};
const work = createArtifactWork({
  store, getMessage: (sid, mid) => oc.getMessage(sid, mid), listMessages: (sid, opts) => oc.listMessages(sid, opts), isUserAuthored: () => false,
  readSession: (sid, opts) => oc.readSession(sid, opts), ready: async () => {}, identify: async () => null, // only an enrolled conversation is in a project
  publish: () => {}, listFiles: async () => [], loadPages: () => [], pageUrl: () => null,
});
const respondJson = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const readJsonBody = async (req) => { let t = ""; for await (const c of req) t += c; return JSON.parse(t || "{}"); };
const routes = createArtifactToolRoutes({ deliveryCapture: null, readJsonBody, respondJson, getBaseUrl: () => "https://box.invalid", publish: () => {}, recorder: work.recorder, deliver: work.deliver });
const seen = [];
const box = createServer(async (req, res) => {
  const url = new URL(req.url, "http://box.invalid");
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return respondJson(res, 401, { error: "unauthorized" });
  if (url.pathname === "/api/artifacts/deliver") seen.push(url.pathname);
  if (await routes(req, res, url)) return;
  respondJson(res, 404, { error: "not found" }); // the plugin's other asks (lead brief, tool set…) fail open
});
await new Promise((r) => box.listen(0, "127.0.0.1", r));
const boxUrl = `http://127.0.0.1:${box.address().port}`;

const mock = await startMockAnthropic({ decideFn });
let sb;
try {
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    plugins: [PLUGIN_DIR],
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
    env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: boxUrl, MANTA_BOX_TOKEN: TOKEN },
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  oc._setApiBase(sb.url);
  const { api, newSession } = sandboxClient(sb);
  const say = async (sid, text) => {
    await api("POST", `/api/session/${sid}/prompt`, { text });
    await Promise.race([api("POST", `/api/experimental/session/${sid}/wait`), new Promise((_, rej) => setTimeout(() => rej(new Error(`turn timed out: ${text}`)), 60_000))]);
    return oc.listMessages(sid, { limit: 200 });
  };
  const reached = (from, needle) => mock.requests.slice(from).some((r) => JSON.stringify(r.body.messages).includes(needle));
  const rows = () => work.book.all({ includeOlder: true }).rows;

  const chat = await newSession();
  enroll(chat, PROJECT);
  await writeFile(join(sb.projectDir, "notes.txt"), "line one\nline two\n");

  // ---- text: the row appears ----
  let before = mock.requests.length;
  const after = await say(chat, "E2E deliver text");
  const offered = mock.requests.slice(before).flatMap((r) => (r.body.tools ?? []).map((t) => t.name));
  check("the deliver tool is offered to the model directly (a tool of its own, not behind Code Mode)", offered.some((n) => /(^|_)deliver$/.test(n)), j(offered));
  const call = after.flatMap((m) => m.parts ?? []).find((p) => p.type === "tool" && /deliver$/.test(p.tool));
  check("the model's call is a tool part named deliver with the model's own arguments", call?.state?.status === "completed" && call.state.input?.title === "Release notes", j(call?.state));
  const [row] = rows();
  check("the artifact row appeared: one text artifact in the producing conversation's project, from `deliver`, Ready", rows().length === 1 && row.kind === "text" && row.project === PROJECT && row.source === "deliver" && row.title === "Release notes" && row.ready === true && row.action === "copy", j(rows()));
  check("…made by the producing message's model", row?.model === "anthropic/claude-haiku-4-5", j(row));
  check("the preview is the body's first 240 characters", row?.preview === `Fixed the upload bug. ${PAD}`.slice(0, 240), j(row?.preview));
  const got = await work.book.get({ id: row.id });
  check("the body is in a file, read back through artifacts:get; the row holds none of it", got.body === TEXT_INPUT.body && got.availability === "available" && !JSON.stringify(handle.get("SELECT * FROM artifact WHERE id=?", row.id)).includes("Ship it on Monday"), j(got));
  const files = await readdir(join(process.env.MANTA_STATE_HOME, ".manta", "artifacts")).catch(() => readdir(join(process.env.MANTA_STATE_HOME, "artifacts")));
  check("exactly one body file was written", files.length === 1 && files[0] === `${row.id}.md`, j(files));
  check("the result sentence reached the model", reached(before, `Delivered \\"Release notes\\" (${row.id})`) || reached(before, `Delivered "Release notes" (${row.id})`), "");

  // ---- a file in the conversation's folder ----
  before = mock.requests.length;
  await say(chat, "E2E deliver file");
  const file = rows().find((r) => r.kind === "file");
  check("a file inside the conversation's folder is recorded as a download artifact", file?.title === "The notes file" && file.action === "download" && file.preview === "notes.txt" && file.ready === true, j(rows()));
  check("…and copied to the outbox", (await listOutbox()).some((f) => f.name === "notes.txt" && f.sessionID === chat), j(await listOutbox()));

  // ---- refusals reach the model and record nothing ----
  const count = rows().length;
  before = mock.requests.length;
  await say(chat, "E2E deliver http");
  check("an http link is refused with the box's sentence, which reaches the model", reached(before, "url must be an https address"), "");
  before = mock.requests.length;
  await say(chat, "E2E deliver outside");
  check("a path outside the folder is refused with the box's sentence", reached(before, "A delivered file must be inside this conversation's folder"), "");
  const loose = await newSession(); // not enrolled, and the registry knows no project for its folder
  before = mock.requests.length;
  await say(loose, "E2E deliver unplaced");
  check("a conversation in no project is told there is nowhere to deliver and to answer in its reply", reached(before, "isn't in a project, so there is nowhere to deliver this"), "");
  check("none of the three refusals recorded anything", rows().length === count, j(rows().map((r) => r.title)));

  // ---- a forged call: the finished call's real ids, posted again, are refused ----
  const finished = (await oc.listMessages(chat, { limit: 200 })).filter((m) => m.info.role === "assistant").find((m) => m.parts?.some((p) => p.type === "tool" && /deliver$/.test(p.tool) && p.state?.input?.title === "Release notes"));
  const part = finished.parts.find((p) => p.type === "tool" && /deliver$/.test(p.tool));
  const post = async (body) => { const res = await fetch(`${boxUrl}/api/artifacts/deliver`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  const replay = await post({ ...TEXT_INPUT, title: "Release notes", sessionID: chat, messageID: finished.info.id, callID: part.callID });
  const forged = await post({ ...TEXT_INPUT, title: "Forged", sessionID: chat, messageID: "msg_forged", callID: "call_forged" });
  check("a finished call can't be replayed, and a forged call id is refused (403)", replay.status === 403 && forged.status === 403, j([replay, forged]));
  check("…and neither recorded anything", rows().length === count, j(rows().length));
} catch (e) {
  check("probe ran to completion", false, e?.stack ?? String(e));
} finally {
  await sb?.stop();
  await mock.close();
  await new Promise((r) => box.close(r));
  store.close();
  await rm(scratch, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
