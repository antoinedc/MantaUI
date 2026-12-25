// The conversation archive (#93) against a REAL sandboxed OpenCode and a scripted model: the real mover takes the conversations out, every
// read the archive answers is compared with what OpenCode answered before, and the return is made by the real code. Run it on a throwaway machine, and at
// every OpenCode version bump (the import is experimental):  node scripts/opencode-v2/history-archive.e2e.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { mergeV2Config } from "../../src/server/upgradeV2Prepare.mjs";

const state = mkdtempSync(join(tmpdir(), "history-archive-e2e-"));
process.env.MANTA_STATE_HOME = state;
const MOCK_PORT = "7393";
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scripts = new URL("../../docs/reviews/2026-12-22-server-load/", import.meta.url);
writeFileSync("/tmp/bench-src.txt", readFileSync(new URL("../../src/server/agents.mjs", import.meta.url)).subarray(0, 200_000));
const mock = spawn("node", [new URL("mock-model.mjs", scripts).pathname], { env: { ...process.env, PORT: MOCK_PORT, WARM: "4", WARM_KB: "4" }, stdio: "ignore" });
process.on("exit", () => mock.kill());

const config = { ...JSON.parse(mergeV2Config("").text), provider: { anthropic: { options: { baseURL: `${MOCK}/v1`, apiKey: "mock" } } }, permission: { "*": "allow" } };
delete config.instructions;
const sb = await startSandbox({ binary: await ensureBinary(), config, env: { ANTHROPIC_API_KEY: "mock" }, dirs: ["gone", "many"] });
process.env.MANTA_OPENCODE_PASSWORD = sb.password;
const dbFile = readdirSync(sb.root, { recursive: true }).map(String).find((f) => /opencode[^/]*\.db$/.test(f));
const dbPath = join(sb.root, dbFile);
process.env.MANTA_OPENCODE_DB = dbPath;

const oc = await import("../../src/server/opencode.mjs");
const { createHistoryArchive } = await import("../../src/server/historyArchive.mjs");
const { archivePath } = await import("../../src/server/historyArchiveFile.mjs");
const { createHistoryMover } = await import("../../src/server/historyMover.mjs");
const { runArchiveWrite } = await import("../../src/server/historyArchiveWorker.mjs");
const { runDbTask } = await import("../../src/server/dbOffload.mjs");
const { _shutdownOffload } = await import("../../src/server/dbOffload.mjs");
oc._setApiBase(sb.url);

const failures = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` ${JSON.stringify(detail).slice(0, 600)}`}`);
  if (!ok) failures.push(name);
};

/** A request straight to OpenCode. */
const engine = (url, init) => fetch(url, { ...init, headers: { ...init?.headers, authorization: sb.auth, ...(init?.body ? { "content-type": "application/json" } : {}) } });
const direct = async (method, path, body) => {
  const r = await engine(sb.url + path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const must = async (method, path, body) => {
  const r = await direct(method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
};

const announced = [];
const events = [];
const history = createHistoryArchive({ onDeleted: (id) => announced.push(id) });
oc.setHistoryArchive(history);
const stopEvents = oc.subscribeEvents((raw) => {
  if (!history.swallows(raw) && /^session\.(created|deleted)$/.test(raw.type)) events.push(`${raw.type} ${raw.data.sessionID}`);
});
/** A request through the seam. */
const seam = async (method, path, body) => {
  const r = await history.request(sb.url + path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }, engine);
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};

await sleep(500);
await fetch(`${MOCK}/go`);
await fetch(`${MOCK}/stop`);
const model = { providerID: "anthropic", id: "claude-haiku-4-5" };
const create = async (title, extra) => (await must("POST", "/api/session", { model, title, location: { directory: sb.projectDir }, ...extra })).data.id;
const quiet = async () => {
  await sleep(1200);
  for (let i = 0; i < 90 && Object.keys((await must("GET", "/api/session/active")).data).length; i++) await sleep(500);
};
const ask = async (id, text) => {
  await must("POST", `/api/session/${id}/prompt`, { text });
  await quiet();
};
let turn = 0;
const start = async (title, extra) => {
  const id = await create(title, extra);
  await ask(id, `BENCH-h${turn++} Do the scripted steps.`);
  return id;
};
const users = async (id) => (await must("GET", `/api/session/${id}/message?type=user&order=asc`)).data.map((m) => m.id);

const C = {};
C.plain = await start("plain", { metadata: { manta: { kind: "e2e" } } });
C.compacted = await start("compacted");
await must("POST", `/api/session/${C.compacted}/compact`, {});
await quiet();
await ask(C.compacted, "And after the compaction?");
C.reverted = await start("revert committed");
await ask(C.reverted, "Second question.");
await must("POST", `/api/session/${C.reverted}/revert/stage`, { messageID: (await users(C.reverted))[1] });
await must("POST", `/api/session/${C.reverted}/revert/commit`, {});
C.source = await start("fork source");
await ask(C.source, "Second question.");
C.fork = (await must("POST", `/api/session/${C.source}/fork`, { before: (await users(C.source))[1] })).data.id;
await ask(C.fork, "In the fork.");
C.parent = await start("parent");
C.child = await start("child", { parentID: C.parent });
C.grandchild = await create("grandchild", { parentID: C.child });
// its own agent, model and permission rules: all three must survive the round trip
C.restricted = await start("restricted", { agent: "plan", model: { providerID: "anthropic", id: "claude-haiku-4-5" }, permissions: [{ action: "bash", resource: "*", effect: "deny" }] });
C.gone = await start("folder gone", { location: { directory: sb.dirs.gone } });
rmSync(sb.dirs.gone, { recursive: true, force: true });
// a long one, and more conversations in one folder than a page holds
const info = (await must("GET", `/api/session/${C.plain}`)).data;
C.long = `ses_${"a".repeat(22)}`;
await must("POST", "/api/experimental/session/import", {
  info: { ...info, id: C.long, title: "long" },
  messages: Array.from({ length: 130 }, (_, i) => ({ id: `msg_long${String(i).padStart(6, "0")}`, type: i % 3 ? "synthetic" : "user", text: `m${i}`, time: { created: info.time.created + i } })),
  location: info.location,
});
const many = [];
for (let i = 0; i < 60; i++) many.push(await create(`many ${i}`, { location: { directory: sb.dirs.many } }));

// ---- what OpenCode answers while it holds them ----
async function walk(path, limit) {
  const pages = [];
  let cursor = null;
  for (let i = 0; i < 300; i++) {
    const [base, query = ""] = path.split("?");
    const q = new URLSearchParams(query);
    if (limit) q.set("limit", limit);
    if (cursor) {
      q.set("cursor", cursor);
      q.delete("order");
    }
    const r = await seam("GET", `${base}?${q}`);
    pages.push(r.body.data);
    cursor = r.body.cursor?.next;
    if (!cursor || r.body.data.length === 0) break;
  }
  return pages;
}
async function reads(id) {
  const s = `/api/session/${id}`;
  const newest = (await seam("GET", `${s}/message?limit=3`)).body;
  const older = newest.cursor.next ? (await seam("GET", `${s}/message?limit=3&cursor=${newest.cursor.next}`)).body : null;
  const some = (await seam("GET", `${s}/message?order=asc`)).body.data;
  return {
    session: await seam("GET", s),
    default: await seam("GET", `${s}/message`),
    ascending: await seam("GET", `${s}/message?order=asc`),
    largest: await seam("GET", `${s}/message?limit=200`),
    users: await seam("GET", `${s}/message?type=user`),
    pages: await walk(`${s}/message`, 7),
    pagesAsc: await walk(`${s}/message?order=asc`, 7),
    pagesTyped: await walk(`${s}/message?type=synthetic`, 4),
    newest,
    older,
    back: older?.cursor.previous ? (await seam("GET", `${s}/message?limit=3&cursor=${older.cursor.previous}`)).body : null,
    one: some.length ? await seam("GET", `${s}/message/${some[some.length - 1].id}`) : null,
    none: await seam("GET", `${s}/message/msg_nothing`),
    badCursor: await seam("GET", `${s}/message?cursor=abc`),
    badLimit: (await seam("GET", `${s}/message?limit=201`)).status,
    inbox: await seam("GET", `${s}/inbox`),
    form: await seam("GET", `${s}/form`),
    permission: await seam("GET", `${s}/permission`),
    children: await seam("GET", `/api/session?parentID=${id}&limit=100`),
  };
}
const before = {};
for (const [name, id] of Object.entries(C)) before[name] = await reads(id);
const context = async (id) => (await must("GET", `/api/session/${id}/context`)).data;
const contexts = {};
for (const [name, id] of Object.entries(C)) contexts[name] = await context(id);
const manyDir = `/api/session?directory=${encodeURIComponent(sb.dirs.many)}`;
const manyBefore = (await walk(manyDir)).flat();
const manyDefault = (await seam("GET", manyDir)).body.data.length;

// ---- into the archive: the real mover, a fortnight and a day later ----
const ids = [...Object.values(C), ...many];
const columns = (id) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT agent, model, permission FROM session_v2 WHERE id = ?").get(id);
  } finally {
    db.close();
  }
};
// (OpenCode's import writes the default model variant out; its API reports the same model either way, checked below)
const comparable = (r) => ({ ...r, model: r.model && JSON.stringify({ variant: "default", ...JSON.parse(r.model) }, ["id", "providerID", "variant"]) });
const settings = Object.fromEntries(Object.entries(C).map(([name, id]) => [name, columns(id)]));
check("the restricted conversation has its own rules", settings.restricted.permission !== null && settings.restricted.agent === "plan", settings.restricted);
events.length = 0;
const moverLines = [];
const mover = createHistoryMover({
  dbPath: () => dbPath,
  read: runDbTask,
  write: runArchiveWrite,
  archive: history,
  readProtected: async () => new Set(),
  chainOf: (id) => [id],
  engine: oc.archiveEngine,
  running: async () => (await oc.listActiveSessionIds({ strict: true })).length > 0,
  freeDiskBytes: async () => 1e12,
  now: () => Date.now() + 15 * 24 * 3_600_000,
  sleep: async () => {},
  log: (l) => (moverLines.push(l), console.log(`     ${l}`)),
});
const inHistory = () => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT count(*) AS n FROM session_v2").get().n;
  } finally {
    db.close();
  }
};
// a pass ends at its delete budget or at a slow delete: run until nothing is left, as the poller would
for (let i = 0; i < 20 && inHistory() > 0; i++) await mover.runNow();
await sleep(1000);
check("the mover moved every conversation", inHistory() === 0, { left: inHistory(), lines: moverLines.slice(-10) });
check("the mover's deletes reach no observer", events.length === 0, events);
check("no tree was taken for changed by the mover's own deletes", !moverLines.some((l) => l.includes("changed while")), moverLines.filter((l) => l.includes("changed while")));
check("OpenCode no longer has them", (await direct("GET", `/api/session/${C.plain}`)).status === 404);

// ---- the same reads, from the archive ----
for (const [name, id] of Object.entries(C)) {
  const after = await reads(id);
  for (const key of Object.keys(after)) {
    // children carry OpenCode's own cursor text; the records are what a caller reads
    const [a, b] = key === "children" ? [after[key].body.data, before[name][key].body.data] : [after[key], before[name][key]];
    check(`${name}: ${key} as OpenCode answered`, isDeepStrictEqual(a, b), { archive: a, opencode: b });
  }
}
check("folder list of an all-archived folder: same records, same order", isDeepStrictEqual((await walk(manyDir)).flat(), manyBefore), { got: (await walk(manyDir)).flat().length, want: manyBefore.length });
check("a folder page holds as many as OpenCode's", (await seam("GET", manyDir)).body.data.length === manyDefault, manyDefault);
check("500-style bulk read brought none back", new DatabaseSync(dbPath, { readOnly: true }).prepare("SELECT count(*) AS n FROM session_v2").get().n === 0);

// ---- a change brings the tree back ----
events.length = 0;
// each is brought back by a change that adds no turn (its record is compared), then answers a message; one is brought back by the message itself
for (const [name, id] of Object.entries(C)) {
  const was = before[name].session.body.data;
  const prompt = () => oc.sendPrompt({ sessionId: id, text: "Continue please." });
  const answers = !["grandchild", "reverted", "long"].includes(name);
  const t = Date.now();
  try {
    if (name === "gone") await prompt();
    else await seam("PATCH", `/api/session/${id}`, { title: was.title });
  } catch (e) {
    check(`${name}: brought back`, false, String(e.message));
    continue;
  }
  console.log(`     ${name}: brought back in ${Date.now() - t} ms`);
  if (name !== "gone") {
    const is = (await must("GET", `/api/session/${id}`)).data;
    check(`${name}: stored agent, model and permissions kept`, isDeepStrictEqual(comparable(columns(id)), comparable(settings[name])), { is: columns(id), was: settings[name] });
    for (const field of ["id", "agent", "model", "permissions", "parentID", "title", "metadata", "location", "cost", "tokens", "projectID", "fork"]) check(`${name}: session ${field} kept`, isDeepStrictEqual(is[field], was[field]), { is: is[field], was: was[field] });
    if (answers) await prompt();
  }
  await quiet();
  const listed = (await walk(`/api/session/${id}/message?order=asc`, 200)).flat();
  const had = before[name].pagesAsc.flat();
  check(`${name}: earlier messages identical`, isDeepStrictEqual(listed.slice(0, had.length), had), { listed: listed.length, had: had.length });
  if (answers) {
    check(`${name}: answered the new message`, listed.slice(had.length).some((m) => m.type === "assistant"), listed.slice(had.length).map((m) => m.type));
    const ctx = await context(id);
    check(`${name}: the model sees the same earlier context`, isDeepStrictEqual(ctx.slice(0, contexts[name].length), contexts[name]));
  }
}
check("parent, child and grandchild came back together", (await direct("GET", `/api/session/${C.grandchild}`)).status === 200);
check("the returns announced nothing", !events.some((e) => e.startsWith("session.created") && Object.values(C).some((id) => e.endsWith(id))), events);

// ---- delete an archived conversation ----
announced.length = 0;
const doomed = many[0];
check("delete of an archived conversation answers 204", (await seam("DELETE", `/api/session/${doomed}`)).status === 204);
check("it is announced once", isDeepStrictEqual(announced, [doomed]), announced);
check("and is gone", (await seam("GET", `/api/session/${doomed}`)).status === 404);
const left = new DatabaseSync(archivePath(dbPath), { readOnly: true });
check("only the untouched ones are still archived", left.prepare("SELECT count(*) AS n FROM session_v2").get().n === many.length - 1);
left.close();

// ---- a message sent straight to OpenCode (not through Manta, so nothing holds it) while its tree is being moved ----
const late = { parent: await start("late parent") };
late.child = await start("late child", { parentID: late.parent });
let written = false;
const lateLines = [];
const lateMover = createHistoryMover({
  dbPath: () => dbPath,
  read: runDbTask,
  write: runArchiveWrite,
  archive: history,
  readProtected: async () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return new Set(db.prepare("SELECT id FROM session_v2").all().map((r) => r.id).filter((id) => !Object.values(late).includes(id)));
    } finally {
      db.close();
    }
  },
  chainOf: (id) => [id],
  engine: oc.archiveEngine,
  running: async () => false,
  freeDiskBytes: async () => 1e12,
  now: () => Date.now() + 15 * 24 * 3_600_000,
  // the pause after the subagent's delete
  sleep: async () => {
    if (written) return;
    written = true;
    await ask(late.parent, "Sent while moving.");
  },
  log: (l) => (lateLines.push(l), console.log(`     ${l}`)),
});
await lateMover.runNow();
check("sent during the move: the message was sent", written, lateLines);
check("sent during the move: the mover stopped before deleting that conversation", lateLines.some((l) => l.includes(`${late.parent} changed while`)), lateLines);
const kept = (await direct("GET", `/api/session/${late.parent}/message?type=user&order=asc`)).body?.data ?? [];
check("sent during the move: OpenCode still has the message", kept.some((m) => m.text === "Sent while moving."), kept);
check("sent during the move: the subagent is in the archive", (await direct("GET", `/api/session/${late.child}`)).status === 404 && (await seam("GET", `/api/session/${late.child}`)).status === 200);

stopEvents();
await _shutdownOffload();
await sb.stop().catch(() => {});
rmSync(state, { recursive: true, force: true });
console.log(failures.length ? `\n${failures.length} FAILED` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
