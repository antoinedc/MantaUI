#!/usr/bin/env node
// Unloading idle folders (docs/reviews/2026-12-22-tech-review-opencode-performance.md §5) on the REAL pinned OpenCode V2 binary (2.0.30): the
// real unloader (src/server/locationUnload.mjs) over the real client calls of opencode.mjs, fed by the real event stream and request
// observer, with the real pending-asks index beside it. Only the model (a scripted Anthropic stand-in) is faked, and the clock: a pass is run
// with the clock moved 10 minutes on. No API spend.
//
//   node scripts/opencode-v2/location-unload.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) and manta-server (:8787) are never
// contacted; an unload is only ever sent to the sandbox.

import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${detail ? `  [${String(detail).slice(0, 600)}]` : ""}`);
};
const j = (v) => JSON.stringify(v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, pred, ms = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await pred()) return true;
    await sleep(200);
  }
  check(`(timeout) ${label}`, false);
  return false;
}

// ---- the scripted "model": the prompt says which tool to call ----
const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n"));
const resultsIn = (m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result").length : 0);
const decideFn = (body) => {
  const tools = body.tools ?? [];
  const msgs = body.messages ?? [];
  const name = (re) => tools.find((x) => re.test(x.name))?.name;
  const shell = (command, more = {}) => ({ kind: "tool", name: name(/^(shell|bash)$/), input: { command, description: "e2e", ...more } });
  const last = msgs.at(-1) ?? { content: "" };
  const asked = [...msgs].reverse().find((m) => m.role === "user" && resultsIn(m) === 0);
  const t = textOf(asked ?? { content: "" });
  if (!tools.length) return { kind: "text", text: "ok" };
  let m;
  // two commands in a row, so that a move of the session takes effect between them
  if (msgs.some((x) => x.role === "user" && /TWOSTEP/.test(textOf(x)))) {
    const ran = msgs.reduce((n, x) => n + resultsIn(x), 0);
    if (ran < 2) return shell(ran === 0 ? "sleep 8" : "sleep 40; echo CHILD-RESULT");
    return { kind: "text", text: "child done" };
  }
  if (resultsIn(last)) return { kind: "text", text: "done" };
  if ((m = t.match(/BGCMD<([\s\S]*?)>/))) return shell(m[1], { background: true });
  if ((m = t.match(/FGCMD<([\s\S]*?)>/))) return shell(m[1]);
  if (/ASKME/.test(t)) return { kind: "tool", name: name(/^question$/), input: { questions: [{ question: "Fruit?", header: "Fruit", options: [{ label: "Apple", description: "a" }, { label: "Pear", description: "p" }] }] } };
  if (/SPAWN/.test(t)) return { kind: "tool", name: name(/^subagent$/), input: { agent: "general", description: "child", prompt: "TWOSTEP", background: true } };
  return { kind: "text", text: `ok ${t.slice(0, 40)}` };
};

const mock = await startMockAnthropic({ decideFn });
let sb;
let proxy;
let stopPump = () => {};
try {
  const names = ["done", "bg", "question", "permission", "turn", "pty", "queued", "wake", "parent", "child", "agenthome", "opened", "gone", "churn", "repo", "raceBg", "raceAsk"];
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    dirs: names,
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { "*": "allow" } },
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  // opencode behind a proxy that can hold a request, as a busy main pool does on the live box (`/hold` answers after 6 s)
  const up = new URL(sb.url);
  proxy = http.createServer((q, s) => {
    if (q.url.startsWith("/hold")) return void setTimeout(() => s.end("{}"), 6000);
    const r = http.request({ host: up.hostname, port: up.port, path: q.url, method: q.method, headers: q.headers }, (a) => {
      s.writeHead(a.statusCode, a.headers);
      a.pipe(s);
    });
    r.on("error", () => s.destroy());
    q.pipe(r);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${proxy.address().port}`;
  oc._setApiBase(base);
  const { runInteractive } = await import("../../src/server/ocLane.mjs");
  /** Runs a function as called from here: not under the unloader's own source and lane. */
  const outside = AsyncLocalStorage.snapshot();
  let beforeUnload = null; // { directory, run }: what Manta does while the unload of that folder is on its way
  const { createLocationUnloader, IDLE_MS, UNLOAD_SOURCE } = await import("../../src/server/locationUnload.mjs");
  const { createPendingAsks } = await import("../../src/server/pendingAsks.mjs");
  const { runAsOcSource, currentOcSourceLabel } = await import("../../src/server/ocSource.mjs");
  const { createLatencyRecorder } = await import("../../src/server/latencyStats.mjs");

  const D = sb.dirs;
  const counts = createLatencyRecorder();
  const logs = [];
  const unloads = [];
  let ahead = 0;
  const now = () => Date.now() + ahead;
  // the same wiring as manta-server (index.mjs)
  const unloader = createLocationUnloader({
    listLocations: () => oc.listLoadedLocations(),
    unload: async (ref) => {
      unloads.push(ref.directory);
      if (ref.directory === beforeUnload?.directory) beforeUnload.run();
      await oc.unloadLocation(ref);
    },
    defaultDirectory: () => oc.defaultLocationDirectory(),
    listActiveSessionIds: () => oc.listActiveSessionIds({ strict: true }),
    sessionFolder: async (sid) => {
      const read = await oc.readSession(sid);
      if (read.state === "unknown") throw new Error(`couldn't read session ${sid}`);
      return read.state === "found" ? read.session.directory : null;
    },
    hasRunning: (ref) => oc.hasRunningProcess(ref),
    hasPendingAsk: (ref) => oc.hasPendingAsk(ref),
    sessionDirectory: (sid) => oc.cachedSessionDirectory(sid),
    counts,
    now,
    log: (l) => {
      logs.push(l);
      console.log(`       ${l}`);
    },
  });
  oc.setOcFolderUseObserver((r) => {
    if (currentOcSourceLabel() !== UNLOAD_SOURCE) return unloader.noteRequest(r);
  });
  const events = [];
  stopPump = oc.subscribeEvents((raw) => {
    events.push(raw);
    unloader.noteEvent(raw);
  });
  await sleep(500);
  const pass = () => runAsOcSource(UNLOAD_SOURCE, () => unloader.pass(), { cap: 4 });
  /** One pass as it is after 10 more quiet minutes. */
  const passLater = async () => {
    await sleep(3000);
    await pass();
    ahead += IDLE_MS;
    await pass();
  };

  const loaded = async () => (await oc.listLoadedLocations()).map((l) => l.directory);
  const isLoaded = async (dir) => (await loaded()).includes(dir);
  const model = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const session = async (directory, more = {}) => (await oc.createSession({ directory, model, ...more })).id;
  const api = async (method, path, body) => {
    const r = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body && j(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
  // the test's own prompts go round the observer: the scenarios below decide what counts as use
  const prompt = (sid, text, more = {}) => api("POST", `/api/session/${sid}/prompt`, { text, ...more });
  const wait = (sid) => api("POST", `/api/experimental/session/${sid}/wait`);
  const active = () => oc.listActiveSessionIds();
  const timeline = async (sid) => j((await api("GET", `/api/session/${sid}/message?limit=20`)).data);
  const commandRuns = (pattern) => {
    try {
      return execFileSync("pgrep", ["-f", pattern]).toString().trim() !== "";
    } catch {
      return false;
    }
  };

  // ---- set the box up: one folder per case ----
  const done = await session(D.done);
  await prompt(done, "hello");
  await wait(done);

  const bg = await session(D.bg);
  await prompt(bg, `BGCMD<sleep 45; echo BG-RESULT | tee ${D.bg}/marker>`);
  await wait(bg);

  const question = await session(D.question);
  await prompt(question, "ASKME");
  const permission = await session(D.permission, { permissions: [{ action: "shell", resource: "*", effect: "ask" }] });
  await prompt(permission, "FGCMD<echo PERMITTED>");
  const turn = await session(D.turn);
  await prompt(turn, "FGCMD<sleep 45; echo TURN-RESULT>");

  const ptySession = await session(D.pty);
  await prompt(ptySession, "hello");
  await wait(ptySession);
  await api("POST", `/api/pty?location%5Bdirectory%5D=${encodeURIComponent(D.pty)}`, { command: "sleep", args: ["777"] });

  const queued = await session(D.queued);
  await prompt(queued, "first");
  await wait(queued);
  await prompt(queued, "QUEUED-ONE", { resume: false, delivery: "queue" });

  const wake = await session(D.wake);
  await prompt(wake, "first");
  await wait(wake);

  const parent = await session(D.parent);
  await prompt(parent, "SPAWN");
  await wait(parent);
  await until("the background subagent runs", async () => (await active()).some((s) => s !== question && s !== permission && s !== turn));
  const child = (await active()).find((s) => s !== question && s !== permission && s !== turn);
  await api("POST", `/api/session/${child}/move`, { directory: D.child });
  await until("the child runs in its new folder", async () => (await oc.readSession(child)).session?.directory === D.child, 30_000);
  check("set-up: the subagent works in another folder than its parent, and is still running", (await active()).includes(child));

  // an agent home folder: nothing but a read ever touched it
  await api("GET", `/api/form?location%5Bdirectory%5D=${encodeURIComponent(D.agenthome)}`);
  await until("question pending", async () => (await oc.listQuestions(question)).length > 0);
  await until("permission pending", async () => (await oc.listPermissions(permission)).length > 0);

  // ---- the pass ----
  await sleep(3000); // a folder's start-up events arrive a moment after the request that loaded it
  await passLater();
  const after = await loaded();
  console.log(`       unloaded: ${j(unloads.map((d) => d.split("/").pop()))}`);
  console.log(`       still loaded: ${j(after.map((d) => d.split("/").pop()))}`);
  console.log(`       events of the agent home folder: ${j(events.filter((e) => e.location?.directory === D.agenthome).map((e) => e.type))}`);
  check("set-up: the subagent was still running at the pass", (await active()).includes(child));

  check("a finished session's folder is unloaded", !after.includes(D.done));
  check("an agent home folder loaded only by a read is unloaded", !after.includes(D.agenthome));
  check("the server's default folder is kept", after.includes(sb.projectDir));
  check("an idle session with a background command: folder kept", after.includes(D.bg) && !(await active()).includes(bg));
  check("an idle session with a background command: the command still runs", commandRuns("sleep 45; echo BG-RESULT"));
  check("a pending question: folder kept, question still there", after.includes(D.question) && (await oc.listQuestions(question)).length === 1);
  check("a pending approval: folder kept, request still there", after.includes(D.permission) && (await oc.listPermissions(permission)).length === 1);
  check("a turn in flight: folder kept", after.includes(D.turn));
  check("a running terminal: folder kept, process alive", after.includes(D.pty) && commandRuns("sleep 777"));
  check("a queued message in an idle session: folder unloaded", !after.includes(D.queued));
  check("a queued message in an idle session: still in the inbox", (await oc.listInbox(queued)).length === 1, j(await oc.listInbox(queued)));
  check("an idle subagent parent: folder unloaded while the child runs elsewhere", !after.includes(D.parent) && after.includes(D.child));

  // ---- what happens afterwards ----
  const q = (await oc.listQuestions(question))[0];
  await oc.replyQuestion({ requestId: q.id, answers: [["Apple"]], sessionId: question });
  const p = (await oc.listPermissions(permission))[0];
  await oc.replyPermission({ requestId: p.id, reply: "once", sessionId: permission });
  await wait(question);
  await wait(permission);
  check("the kept question is answered and its turn ends normally", /Apple/.test(await timeline(question)) && !/location shut down/.test(await timeline(question)));
  check("the kept approval is given and the command runs", /PERMITTED\\n/.test(await timeline(permission)), await timeline(permission));
  await until("the background command ends", async () => existsSync(`${D.bg}/marker`) && /state=\\"completed\\"[^}]*BG-RESULT/.test(await timeline(bg)), 90_000);
  check("the background command survived and its result reached the session", readFileSync(`${D.bg}/marker`, "utf8").trim() === "BG-RESULT" && /state=\\"completed\\"[^}]*BG-RESULT/.test(await timeline(bg)));
  await wait(turn);
  check("the turn in flight finished", /TURN-RESULT\\n/.test(await timeline(turn)));
  await until("the subagent's result reaches its parent", async () => /kind=\\?"subagent\\?" sessionID=[^}]*completed/.test(await timeline(parent)), 90_000);
  check("the subagent's result reached its parent, whose folder was unloaded", /kind=\\?"subagent\\?" sessionID=[^}]*completed/.test(await timeline(parent)));

  // a queued message and a scheduled wake-up (Manta's schedule is a prompt sent later) both run in the unloaded folder
  await prompt(queued, "go on");
  await wait(queued);
  check("the queued message was delivered after the unload", /ok QUEUED-ONE/.test(await timeline(queued)), await timeline(queued));
  check("the wake-up session's folder was unloaded", !(await isLoaded(D.wake)) || unloads.includes(D.wake));
  const n = events.length;
  await oc.sendPrompt({ sessionId: wake, text: "scheduled wake-up" });
  await until("the woken turn ends", async () => events.slice(n).some((e) => e.type === "session.execution.succeeded" && e.data?.sessionID === wake));
  check("a scheduled wake-up of an unloaded session runs, and its events arrive", /ok scheduled wake-up/.test(await timeline(wake)) && events.slice(n).some((e) => e.type === "session.text.delta" && e.location?.directory === D.wake));

  // ---- a session opened in the app: its reads count as use ----
  const opened = await session(D.opened);
  await prompt(opened, "hello");
  await wait(opened);
  await sleep(500);
  await pass();
  ahead += IDLE_MS - 60_000;
  oc.rememberSessionDirectory(opened, D.opened);
  await oc.listMessages(opened, { limit: 5 });
  await oc.listQuestions(opened); // what the app reads when a chat is opened
  ahead += 60_000;
  await pass();
  check("a session opened in the app keeps its folder", await isLoaded(D.opened));
  ahead += IDLE_MS;
  await pass();
  check("...until it has been quiet for 10 minutes again", !(await isLoaded(D.opened)));

  // ---- the pending-asks index (every minute, in manta-server) must not load idle sessions' folders again ----
  const asks = createPendingAsks({ listQuestions: (sid, o) => oc.listQuestions(sid, o), listPermissions: (sid, o) => oc.listPermissions(sid, o), sessionIds: () => oc.listActiveSessionIds() });
  const before = await loaded();
  asks.connected();
  await asks.reconcile();
  check("the pending-asks reconcile loads no unloaded folder", (await loaded()).every((d) => before.includes(d)), j(await loaded()));

  // ---- reloaded soon after: left to opencode's own timer ----
  await api("GET", `/api/form?location%5Bdirectory%5D=${encodeURIComponent(D.churn)}`);
  await passLater();
  check("churn: unloaded once", !(await isLoaded(D.churn)));
  await api("GET", `/api/form?location%5Bdirectory%5D=${encodeURIComponent(D.churn)}`);
  ahead += 2 * 60_000;
  await pass();
  ahead += IDLE_MS;
  await pass();
  check("churn: loaded again within 10 minutes, then left alone and logged", (await isLoaded(D.churn)) && logs.some((l) => l.includes(D.churn)));

  // ---- a loaded folder that was deleted from the disk must not stop every later pass ----
  await api("GET", `/api/form?location%5Bdirectory%5D=${encodeURIComponent(D.gone)}`);
  await api("GET", `/api/form?location%5Bdirectory%5D=${encodeURIComponent(D.repo)}`);
  await rm(D.gone, { recursive: true, force: true });
  const logged = logs.length;
  await passLater();
  check("a deleted folder is unloaded and doesn't block the others", !(await isLoaded(D.gone)) && !(await isLoaded(D.repo)), logs.slice(logged).join(" | "));

  // ---- a prompt of Manta's own at the very moment of an unload, with the main queue blocked: it must not overtake the unload ----
  async function promptAtUnload(directory, text) {
    const sid = await session(directory);
    await prompt(sid, "hello");
    await wait(sid);
    await sleep(3000);
    await pass();
    ahead += IDLE_MS;
    let sent;
    beforeUnload = {
      directory,
      run: () => {
        outside(() => {
          for (let i = 0; i < 16; i++) void fetchHeld();
        });
        sent = outside(() => new Promise((r) => setTimeout(r, 0)).then(() => runInteractive(() => oc.sendPrompt({ sessionId: sid, text }))));
      },
    };
    await pass();
    beforeUnload = null;
    check(`set-up: ${directory.split("/").pop()} was unloaded with a prompt on its way`, sent !== undefined && unloads.includes(directory));
    await sent;
    return sid;
  }
  const fetchHeld = () => oc._pooledOcRequest(`${base}/hold`).then((r) => r.text());

  const raceBg = await promptAtUnload(D.raceBg, `BGCMD<sleep 12; echo LATE-RESULT | tee ${D.raceBg}/marker>`);
  await sleep(20_000);
  check("a prompt at the moment of an unload: its background command finishes", existsSync(`${D.raceBg}/marker`));
  check("a prompt at the moment of an unload: the command's result reaches the session", /state=\\"completed\\"[^}]*LATE-RESULT/.test(await timeline(raceBg)), await timeline(raceBg));

  const raceAsk = await promptAtUnload(D.raceAsk, "ASKME");
  await sleep(8000);
  check("a prompt at the moment of an unload: its question is still open", (await oc.listQuestions(raceAsk)).length === 1 && !/location shut down/.test(await timeline(raceAsk)), await timeline(raceAsk));

  const line = [];
  counts.flush((l) => line.push(l));
  console.log(`       ${line.join(" ")}`);
  check("the gauge line carries loaded, unloaded and reloaded", /loaded=\d+ reloaded=\d+ unloaded=\d+/.test(line.join(" ")));
} finally {
  stopPump();
  proxy?.close();
  proxy?.closeAllConnections();
  await sb?.stop();
  await mock.close();
  // the sandbox's own terminal, if the server left it
  try {
    execFileSync("pkill", ["-f", "^sleep 777$"]);
  } catch {
    /* none */
  }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
