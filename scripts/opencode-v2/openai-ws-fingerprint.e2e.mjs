#!/usr/bin/env node
// Also the proof for tracker #63 (docs/reviews/2026-12-16-fix-design-codex-ws-seat-signing.md): the plugin signs the WebSocket handshake
// (`experimental.ws.handshake`) with the conversation's Codex seat. The mock records the sha12 of each handshake's `authorization`.
//
// Sandbox proof for token-savings 7 (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, AC7.2): on the PINNED OpenCode V2 binary an
// OpenAI (ChatGPT Codex) session's primary requests travel over a WebSocket, the plugin's `experimental.ws.send` / `.receive` hooks see
// them, and the request fingerprint log gets one line per request WITH the response's cached / uncached tokens.
//
//   node scripts/opencode-v2/openai-ws-fingerprint.e2e.mjs
//
// A mock Responses WebSocket server (the `ws` package) stands in for chatgpt.com; a harness plugin re-points the handshake at it. FAKE
// credentials only; HTTP(S) to anywhere but loopback goes to a dead proxy. The live opencode (:4096) and manta-server (:8787) are never contacted.

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startFakeMantaServer } from "./fake-manta-server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLAUDE_MAX = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta-claude-max");
const MODEL = "gpt-6.2-sol";
const TOKEN = "ef56".repeat(8);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const FAKE_JWT = `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: "sandbox-acct", chatgpt_plan_type: "plus" }, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 1200)}` : ""}`);
};

// ---- the mock Responses WebSocket ----
const sha12 = (token) => createHash("sha256").update(token).digest("hex").slice(0, 12);
const frames = []; // every frame: { j: parsed body, conn: index into `conns` }
const attempts = []; // every handshake the mock saw, accepted or not: { auth: sha12 of the bearer token, acct: the account header (a duplicate shows as "a, b") }
const conns = []; // the accepted ones
const REFUSED = sha12("seat-z-token"); // a handshake signed with this token is refused: the session falls back to HTTP
let n = 0;
const wss = new WebSocketServer({
  host: "127.0.0.1",
  port: 0,
  verifyClient: ({ req }) => {
    const a = { auth: sha12(String(req.headers.authorization ?? "").replace(/^Bearer /, "")), acct: req.headers["chatgpt-account-id"] ?? null };
    attempts.push(a);
    req.attempt = a;
    return a.auth !== REFUSED;
  },
});
await new Promise((r) => wss.once("listening", r));
wss.on("connection", (ws, req) => {
  const conn = conns.length;
  conns.push(req.attempt);
  ws.on("message", (data) => {
    const text = data.toString();
    let j = null;
    try { j = JSON.parse(text); } catch { /* recorded as null */ }
    frames.push({ j, conn });
    const id = `resp_${++n}`;
    const msg = { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] };
    const send = (e) => ws.send(JSON.stringify(e));
    const base = { id, object: "response", model: MODEL, output: [] };
    send({ type: "response.created", response: { ...base, status: "in_progress" } });
    send({ type: "response.output_item.added", output_index: 0, item: { ...msg, status: "in_progress", content: [] } });
    send({ type: "response.output_text.delta", output_index: 0, item_id: msg.id, content_index: 0, delta: "ok" });
    send({ type: "response.output_item.done", output_index: 0, item: msg });
    send({ type: "response.completed", response: { ...base, status: "completed", output: [msg], usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 3, total_tokens: 1003 } } });
  });
});
const wsUrl = `ws://127.0.0.1:${wss.address().port}`;

const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
// Where the fake seat service puts each conversation: session id -> seat id (absent: the live login).
const placement = new Map();
const SEATS = { "seat-x": { token: "seat-x-token", account: "acct-x" }, "seat-y": { token: "seat-y-token", account: "acct-y" }, "seat-z": { token: "seat-z-token", account: "acct-z" } };
const seatFile = (id) => join(sb.root, "home", ".manta-secrets", "accounts", "codex", id, "auth.json");
const fake = await startFakeMantaServer({
  token: TOKEN,
  handle: ({ method, pathname, query }) => {
    if (method !== "GET" || pathname !== "/api/accounts/resolve" || query.get("provider") !== "codex") return undefined;
    const seat = placement.get(query.get("sessionID"));
    return seat ? { status: 200, body: { seatId: seat, live: false, credentialFile: seatFile(seat) } } : undefined;
  },
});
const dir = await mkdtemp(join(tmpdir(), "openai-ws-"));
const shapesFile = join(dir, "shapes.jsonl");
const sb = await startSandbox({
  binary,
  config: { provider: { openai: { models: { [MODEL]: {} } } }, agent: {} },
  plugins: [{ src: CLAUDE_MAX, name: "manta-claude-max" }, { src: join(HERE, "harness-ws-redirect-plugin.ts"), name: "zzz-harness-ws-redirect.ts" }],
  env: {
    HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
    MANTA_WS_REDIRECT: wsUrl, MANTA_WS_SHAPES: shapesFile, MANTA_SERVER_URL: fake.url, MANTA_BOX_TOKEN: TOKEN, MANTA_CLAUDE_MAX_DEBUG: "1",
  },
});
const api = async (method, path, body) => {
  const r = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
};
const lines = async (file) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
try {
  const deadline = Date.now() + 30_000;
  let method;
  while (Date.now() < deadline && !method) {
    const r = await api("GET", "/api/integration/openai").catch(() => null);
    method = r?.data?.methods?.find((m) => m.type === "oauth");
    if (!method) await new Promise((r) => setTimeout(r, 500));
  }
  await api("POST", "/api/credential", { integrationID: "openai", activate: true, value: { type: "oauth", methodID: "chatgpt-browser", access: FAKE_JWT, refresh: "sandbox-refresh", expires: Date.now() + 3_600_000, metadata: { accountID: "sandbox-acct" } } });
  for (const [id, seat] of Object.entries(SEATS)) {
    await mkdir(dirname(seatFile(id)), { recursive: true });
    await writeFile(seatFile(id), JSON.stringify({ openai: { type: "oauth", access: seat.token, accountId: seat.account, expires: Date.now() + 3_600_000 } }));
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const newSession = async (seat) => {
    const id = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "openai", id: MODEL } })).data.id;
    if (seat) placement.set(id, seat);
    return id;
  };
  /** One prompt; returns the frames the mock received for it (a session on a refused seat gets none: it falls back to HTTP). */
  const turn = async (session, text, { expectFrame = true } = {}) => {
    const before = frames.length;
    await api("POST", `/api/session/${session}/prompt`, { text });
    const until = Date.now() + (expectFrame ? 40_000 : 5_000);
    while (Date.now() < until && frames.length < before + 1) await sleep(300);
    await sleep(1500); // the line is written once the response is complete
    return frames.slice(before);
  };
  const session = await newSession(null); // the live login: this box's shape (one Codex seat that IS OpenCode's own login)
  for (const text of ["say ok", "say ok again"]) await turn(session, text);
  const fpFile = join(sb.root, "home", ".manta", "request-fingerprints.jsonl");
  const fp = await lines(fpFile);
  const shapes = await lines(shapesFile);
  console.log(`[shapes] ${shapes.slice(0, 4).map((s) => JSON.stringify(s)).join("\n[shapes] ")}`);
  console.log(`[fingerprints] ${fp.map((l) => JSON.stringify(l)).join("\n[fingerprints] ")}`);
  check("the mock WebSocket received the session's primary requests (they do not use HTTP)", frames.length >= 2, `${frames.length} frames`);
  check("the frame hook hands over the frame as a string", shapes.some((s) => s.hook === "send" && s.frameType === "string"), JSON.stringify(shapes.filter((s) => s.hook === "send")));
  check("the event carries sessionID, agent and model", shapes.some((s) => s.hook === "send" && s.sessionID === "string" && s.agent !== undefined && s.model), JSON.stringify(shapes.find((s) => s.hook === "send")));
  const mine = fp.filter((l) => l.sid === session && l.prov === "openai");
  check("one fingerprint line per WebSocket request, provider openai, kind primary", mine.length >= 2 && mine.every((l) => l.kind === "primary" && l.model === MODEL), JSON.stringify(mine));
  check("each line carries the response's cached and uncached tokens (900 read, 100 uncached)", mine.length >= 2 && mine.every((l) => l.out?.cr === 900 && l.out?.in === 100), JSON.stringify(mine.map((l) => l.out)));
  check("the lines carry the context fields (proc, gen, agent)", mine.every((l) => typeof l.proc === "number" && typeof l.gen === "number" && typeof l.agent === "string"), JSON.stringify(mine[0]));
  check("the file holds no message text", !(await readFile(fpFile, "utf8")).includes("say ok"));
  const log = await readFile(sb.logPath, "utf8").catch(() => "");
  const hs = shapes.find((x) => x.hook === "handshake");
  console.log(`[handshake shape] ${JSON.stringify(hs)}`);
  check("the handshake event carries the session id and the model", hs?.sessionID === "string" && hs?.model, JSON.stringify(hs));

  // ---- gate 3: the live login is untouched and the socket survives from turn to turn ----
  const OWN = sha12(FAKE_JWT);
  const liveFrames = frames.filter((f) => f.conn === frames[0].conn);
  check("live login: the handshake carries OpenCode's own token and account, unchanged", conns[frames[0].conn]?.auth === OWN && conns[frames[0].conn]?.acct === "sandbox-acct", JSON.stringify(conns[frames[0].conn]));
  check("live login: both turns use ONE socket, the second as a continuation (no rotation)", liveFrames.length >= 2 && !!liveFrames[1].j?.previous_response_id && !liveFrames[0].j?.previous_response_id, JSON.stringify(frames.map((f) => [f.conn, Object.keys(f.j ?? {}).includes("previous_response_id")])));
  check("live login: the frame log says live", mine.every((l) => l.seat === "live"), JSON.stringify(mine.map((l) => l.seat)));

  // ---- gate 2: two seats, then a move ----
  const a = await newSession("seat-x");
  const b = await newSession("seat-y");
  const [a1] = await turn(a, "seat a one");
  const [b1] = await turn(b, "seat b one");
  const auth = (f) => conns[f.conn];
  check("conversation A on seat X: the handshake carries X's token and X's account (one header)", auth(a1)?.auth === sha12(SEATS["seat-x"].token) && auth(a1)?.acct === "acct-x", JSON.stringify(auth(a1)));
  check("conversation B on seat Y: the handshake carries Y's token and Y's account", auth(b1)?.auth === sha12(SEATS["seat-y"].token) && auth(b1)?.acct === "acct-y", JSON.stringify(auth(b1)));
  check("neither is OpenCode's own login", ![auth(a1)?.auth, auth(b1)?.auth].includes(OWN));
  const [a2] = await turn(a, "seat a two");
  check("A's second turn keeps its socket and is a continuation", a2?.conn === a1?.conn && !!a2?.j?.previous_response_id, JSON.stringify([a1?.conn, a2?.conn, a2?.j?.previous_response_id]));
  placement.set(a, "seat-y");
  await sleep(31_000); // the plugin's placement cache lives 30 s
  const [a3] = await turn(a, "seat a three");
  check("after the move to seat Y, A's next turn opens a NEW socket signed with Y's token", !!a3 && a3.conn !== a2?.conn && auth(a3)?.auth === sha12(SEATS["seat-y"].token) && auth(a3)?.acct === "acct-y", JSON.stringify([a2?.conn, a3?.conn, auth(a3)]));
  check("and sends a full frame, not a continuation", !!a3 && !a3.j?.previous_response_id, JSON.stringify(Object.keys(a3?.j ?? {})));

  // ---- gate 4: the WebSocket is refused, the session falls back to HTTP: signed with the SAME seat ----
  const d = await newSession("seat-z");
  await turn(d, "seat z", { expectFrame: false });
  const untilHttp = Date.now() + 30_000;
  const httpSigned = () => log2.split("\n").filter((l) => l.includes("[manta-claude-max] signed ") && l.includes(d));
  let log2 = "";
  while (Date.now() < untilHttp) {
    log2 = await readFile(sb.logPath, "utf8").catch(() => "");
    if (httpSigned().length) break;
    await sleep(1000);
  }
  check("the mock refused the handshake signed with seat Z's token (so the session fell back)", attempts.some((x) => x.auth === REFUSED), JSON.stringify(attempts));
  check("the HTTP fallback of that conversation is signed with seat Z too", httpSigned().some((l) => l.includes(`"tokenSha12":"${REFUSED}"`) && l.includes('"seatId":"seat-z"')), httpSigned().join("\n"));
  check("no token is ever logged", !log2.includes("seat-x-token") && !log2.includes("seat-y-token") && !log2.includes("seat-z-token"));
  check("the plugin reported no hook registration error", !log.includes("ws_hook_error"), log.split("\n").filter((l) => l.includes("ws_hook_error")).join("\n"));
} catch (e) {
  check("sandbox ran", false, e.stack ?? e.message);
} finally {
  await sb.stop();
  await fake.stop?.();
  wss.close();
  await rm(dir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n${failed.length} of ${results.length} checks FAILED` : `\nall ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
