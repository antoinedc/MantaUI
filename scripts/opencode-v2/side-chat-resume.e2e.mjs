#!/usr/bin/env node
// A side chat that is working is never shown as stopped, and one whose turn broke is resumed, on the REAL pinned OpenCode V2 binary with the real
// side-chat wiring, list, conversation-work reads, chat supervisor and prompt delivery. Only the model (a scripted Anthropic stand-in) and the box's
// task store (an array) are faked. No API spend.
//
//   node scripts/opencode-v2/side-chat-resume.e2e.mjs
//
// [A] a failed task, then a turn of the side chat that leaves a command running in the background: the line reads "running", and an ordinary line
//     once the command has ended, with the task's row saying the chat carried on.
// [B] the side chat's turn fails with a provider error (no route) with nothing else in flight: the supervisor wakes it about a minute later.
// [C] OpenCode restarts while the side chat runs a command: it is woken once and its turn completes.
// [D] the same when OpenCode is killed outright (out of memory), which leaves the turn's reply unfinished.
//
// SAFETY: sandbox only (own port, random password, own HOME/XDG and state folder). The live opencode (:4096) and manta-server (:8787) are never contacted.

import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { basicAuthHeader, freePort, sandboxEnv, spawnServe } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 1500)}` : ""}`);
};
const j = (v) => JSON.stringify(v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, pred, ms = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await pred()) return true;
    await sleep(250);
  }
  check(`(timeout) ${label}`, false);
  return false;
}

const allText = (body) => JSON.stringify(body.messages ?? []);
const lastUser = (body) => JSON.stringify((body.messages ?? []).filter((m) => m.role === "user").at(-1) ?? "");
const decideFn = (body) => {
  const shell = (body.tools ?? []).map((t) => t.name).find((n) => /^(shell|bash)$/i.test(n));
  if (shell && /SCENARIO-BG/.test(lastUser(body)) && !/tool_result/.test(lastUser(body))) return { kind: "tool", name: shell, input: { command: "sleep 25", background: true } };
  if (shell && /SCENARIO-(RESTART|KILL)/.test(lastUser(body)) && !/tool_result|Keep going/.test(lastUser(body))) return { kind: "tool", name: shell, input: { command: "sleep 600" } };
  return { kind: "text", text: /Keep going/.test(allText(body)) ? "Carried on." : "ok" };
};

const root = mkdtempSync(join(tmpdir(), "manta-v2-side-"));
process.env.MANTA_STATE_HOME = join(root, "manta");
const password = "side-chat-e2e";
process.env.MANTA_OPENCODE_PASSWORD = password;
const env = sandboxEnv(root, { password });
const repo = join(root, "repo");
const mock = await startMockAnthropic({ decideFn });
const config = { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", external_directory: "allow" }, agent: {} };
let child;
let stopPump = () => {};
let sup;
let store;
let origins;

try {
  for (const d of [repo, env.HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME, join(env.XDG_CONFIG_HOME, "opencode")]) await mkdir(d, { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "opencode", "opencode.jsonc"), JSON.stringify(config));
  const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const serve = async () => {
    child = spawnServe(binary, port, { cwd: repo, env, logFile: join(root, "serve.log") });
    await until("opencode is up", () => fetch(`${url}/api/plugin`, { headers: { authorization: basicAuthHeader(password) } }).then((r) => r.ok, () => false));
  };
  const kill = async (signal) => {
    if (!child || child.exitCode !== null) return;
    const gone = new Promise((r) => child.once("exit", r));
    process.kill(-child.pid, signal);
    await gone;
  };
  await serve();

  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(url);
  const { createPromptDelivery } = await import("../../src/server/promptDelivery.mjs");
  const { createLifecycleAdapter } = await import("../../src/shared/opencodeV2.mjs");
  const { createChatSupervisor } = await import("../../src/server/chatSupervisor.mjs");
  const { createPendingWork } = await import("../../src/server/chatSupervisorReaders.mjs");
  const { createConversationWork } = await import("../../src/server/conversationWork.mjs");
  const { createSideChats } = await import("../../src/server/asks/wiring.mjs");
  const { createAskStore } = await import("../../src/server/asks/store.mjs");
  const { createRequestStore } = await import("../../src/server/requests/store.mjs");
  const { createPromptOrigins } = await import("../../src/server/promptOrigins.mjs");
  const { createThreadResolver } = await import("../../src/server/handoff/thread.mjs");
  const { createBus } = await import("../../src/server/events.mjs");

  const PROJECT = "acme-shop";
  const jobs = [];
  const changed = [];
  const bus = createBus();
  const thread = (sid) => createThreadResolver({ records: {}, links: {} })(sid);
  store = createRequestStore({ path: join(root, "state.sqlite") });
  origins = createPromptOrigins({ path: join(root, "origins.sqlite"), warn: () => {} });
  const conversationWork = createConversationWork({
    listRunningShells: (a) => oc.listRunningShells(a), readSession: (sid) => oc.readSession(sid), readLastTurnEnd: (sid) => oc.readLastTurnEnd(sid),
    chainOf: (sid) => [sid], subagentRunning: () => false,
  });
  const side = createSideChats({
    conversationWork, handle: store.trackerHandle(), oc,
    asks: { lineEnabled: async () => true, lineProjects: async () => [PROJECT], trialProjects: async () => [], offeredTo: async () => false },
    handoff: { thread, resolveAdmissionTarget: (sid) => ({ target: sid }), admitPrompt: (a) => oc.sendPrompt(a), admitSynthetic: (sid, body) => oc.postSynthetic(sid, body) },
    delegate: { loadRecordsStrict: async () => jobs, repointSessions: async () => 0 },
    agents: { classifySession: async () => "led", projectScope: async () => ({ kind: "project", project: PROJECT }), registeredFoldersOf: async () => [repo] },
    promptOrigins: origins, correlator: { originOf: () => null, isUserCommand: () => false }, card: async () => null, runningSessions: () => [],
    publish: (e) => changed.push(e), subscribe: (fn) => bus.subscribe(fn), readJsonBody: async () => ({}), respondJson: () => {},
  });
  const asks = createAskStore({ handle: store.trackerHandle() });

  const delivery = createPromptDelivery({ sendPrompt: (a) => oc.sendPrompt({ sessionId: a.sessionId, text: a.text }), getSessionStatus: (sid) => oc.getSessionStatus(sid) });
  const deliveries = [];
  const lines = [];
  const pendingWork = createPendingWork({
    loadJobs: async () => jobs, listSchedules: async () => [], chainOf: (sid) => [sid], completionOwnerOf: () => "manta", titleOf: (job) => job.title, openLine: (sid) => side.openLine(sid),
  });
  sup = createChatSupervisor({
    isSupervised: (sid) => side.supervisedChat(sid), readLastEnd: (sid) => oc.readLastTurnEnd(sid), pendingWork,
    deliver: async (a) => {
      deliveries.push({ ...a, at: Date.now() });
      return delivery.deliver(a);
    },
    abortSession: (sid) => oc.abortSession(sid), boxAbortedAt: (sid) => oc.boxAbortedAt(sid),
    isDelivering: (sid) => delivery.isBusy(sid) || delivery.queuedSessions().includes(sid),
    isRunningNow: async (sid) => (await oc.listActiveSessionIds()).includes(sid), candidates: () => side.workSessions(),
    log: (l) => {
      lines.push(l);
      console.log(`  ${l}`);
    },
  });
  sup.start({ everyMs: 5_000 });
  const adapter = createLifecycleAdapter();
  const turnsSeen = new Set(); // turn ends the box has heard of (the app reads the list again on these, not on the store's record)
  stopPump = oc.subscribeEvents(
    (raw) => {
      bus.publish({ kind: "opencode", payload: raw });
      if (raw.type === "session.execution.succeeded") turnsSeen.add(raw.data.sessionID);
      for (const evt of adapter.adapt(raw)) {
        delivery.observeEvent(evt);
        sup.observeEvent(evt);
      }
    },
    { onConnect: ({ reconnect }) => (conversationWork.reset(), reconnect && void delivery.sweepStale({ all: true }), void sup.noteReconnect()) },
  );
  await sleep(1_000);

  const GOOD = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const newLine = async (title, model = GOOD) => {
    const sid = (await oc.createSession({ directory: repo, model, agent: "build" })).id;
    const ask = asks.create({ project: PROJECT, title, session: "ses_main" });
    asks.mark(ask.id, { work_session: sid });
    return { sid, id: ask.id };
  };
  const lineOf = async (id) => (await side.asksRead.list(PROJECT)).asks.find((a) => a.id === id);
  const lastEnd = async (sid) => (await oc.readLastTurnEnd(sid)) ?? {};
  const wakesOf = (sid) => deliveries.filter((d) => d.sessionId === sid);
  const done = (id) => asks.update(id, { state: "done", result: "Done." }); // a finished line is left alone from here on

  console.log("\n[A] a failed task, then a command running in the background");
  {
    const a = await newLine("Import of bookings");
    jobs.push({ id: "job_1", parentSessionID: a.sid, status: "failed", createdAt: Date.now() - 1000, finishedAt: Date.now(), completionDelivery: "delivered", title: "checks" });
    asks.putLink({ kind: "run", ref: "job_1", askId: a.id, fromSession: a.sid, how: "named", at: Date.now() });
    check("before the chat's turn the line didn't finish", (await lineOf(a.id)).state === "stopped", j(await lineOf(a.id)));
    await oc.sendPrompt({ sessionId: a.sid, text: "SCENARIO-BG run the remaining checks" });
    await until("the box heard the turn end", () => turnsSeen.has(a.sid));
    const during = await lineOf(a.id);
    const shells = await oc.listRunningShells({ directory: repo });
    check("the turn is over and a command of the chat still runs", !(await oc.listActiveSessionIds()).includes(a.sid) && shells.some((s) => s.sessionID === a.sid), j(shells));
    check("the line reads running", during.state === "running", j(during));
    await until("the command ended and its result woke the chat", async () => (await oc.listRunningShells({ directory: repo })).length === 0 && !(await oc.listActiveSessionIds()).includes(a.sid));
    await sleep(1_000);
    const after = await lineOf(a.id);
    check("then an ordinary line, the task's row saying the chat carried on", after.state === "waiting" && /didn't finish, the chat carried on$/.test(after.runs[0].line), j(after));
    jobs.length = 0;
    done(a.id);
  }

  console.log("\n[B] the side chat's turn fails with a provider error and nothing else is in flight");
  {
    const b = await newLine("Gift cards", { providerID: "voskaai", modelID: "default" }); // no such provider yet: no route
    await oc.sendPrompt({ sessionId: b.sid, text: "please go on" });
    await until("the turn failed", async () => (await lastEnd(b.sid)).outcome === "failed");
    const failedAt = Date.now();
    const error = (await lastEnd(b.sid)).error;
    const { reloadOpencodeConfig } = await import("../../src/server/opencodeAdmin.mjs");
    const voskaai = { npm: "@ai-sdk/anthropic", name: "voskaai", options: { baseURL: `${mock.url}/v1`, apiKey: "mock" }, models: { default: { id: "claude-haiku-4-5", name: "default" } } };
    await writeFile(join(env.XDG_CONFIG_HOME, "opencode", "opencode.jsonc"), JSON.stringify({ ...config, provider: { ...config.provider, voskaai } }));
    await reloadOpencodeConfig();
    await until("the wake was sent", async () => wakesOf(b.sid).length > 0, 100_000);
    check("woken about a minute after the failure, told about the unfinished line", wakesOf(b.sid)[0]?.at - failedAt >= 55_000 && /the unfinished line of this side chat \(Gift cards\)/.test(wakesOf(b.sid)[0]?.text), j({ error, wake: wakesOf(b.sid)[0] }));
    check("the chat carried on: its turn succeeded", await until("the woken turn ended", async () => (await lastEnd(b.sid)).outcome === "succeeded"));
    await sleep(10_000);
    check("one wake only", wakesOf(b.sid).length === 1, j(wakesOf(b.sid)));
    done(b.id);
  }

  console.log("\n[C] OpenCode restarts while the side chat runs a command");
  {
    const c = await newLine("Slow calendar");
    await oc.sendPrompt({ sessionId: c.sid, text: "SCENARIO-RESTART try it" });
    await until("the command runs", async () => (await oc.listRunningShells({ directory: repo })).some((s) => s.sessionID === c.sid));
    await sleep(2_000);
    await kill("SIGTERM");
    await serve();
    const restartedAt = Date.now();
    await until("the wake was sent", async () => wakesOf(c.sid).length > 0, 150_000);
    check("woken by the box after the restart, told to check what already took effect", /check whether anything it sends, publishes or deploys already took effect/.test(wakesOf(c.sid)[0]?.text ?? ""), j({ waited: Date.now() - restartedAt, wake: wakesOf(c.sid)[0], end: await lastEnd(c.sid) }));
    check("the chat carried on: its turn succeeded", await until("the woken turn ended", async () => (await lastEnd(c.sid)).outcome === "succeeded"));
    await sleep(10_000);
    check("one wake only, and no report", wakesOf(c.sid).length === 1 && !lines.some((l) => l.includes(`escalate session=${c.sid}`)), j({ wakes: wakesOf(c.sid), lines }));
  }
  console.log("\n[D] OpenCode is killed while the side chat runs a command");
  {
    const d = await newLine("Price list");
    await oc.sendPrompt({ sessionId: d.sid, text: "SCENARIO-KILL try it" });
    await until("the command runs", async () => (await oc.listRunningShells({ directory: repo })).some((s) => s.sessionID === d.sid));
    await sleep(2_000);
    check("while it runs, it is not read as a broken turn", (await oc.readLastTurnEnd(d.sid)) === null, j(await lastEnd(d.sid)));
    await kill("SIGKILL");
    await serve();
    console.log(`  records after the kill: ${j((await oc.listRawTimeline(d.sid)).map((r) => [r.type, r.finish, r.error?.type, !!r.time?.completed]))}`);
    await until("the wake was sent", async () => wakesOf(d.sid).length > 0, 150_000);
    check("woken after the kill, told to check what already took effect", /check whether anything it sends, publishes or deploys already took effect/.test(wakesOf(d.sid)[0]?.text ?? ""), j({ wake: wakesOf(d.sid)[0], end: await lastEnd(d.sid) }));
    check("the chat carried on: its turn succeeded", await until("the woken turn ended", async () => (await lastEnd(d.sid)).outcome === "succeeded"));
    await sleep(10_000);
    check("one wake only, and no report", wakesOf(d.sid).length === 1 && !lines.some((l) => l.includes(`escalate session=${d.sid}`)), j({ wakes: wakesOf(d.sid), lines }));
  }
} catch (e) {
  check("probe ran to completion", false, e?.stack ?? String(e));
} finally {
  sup?.stop();
  stopPump();
  try {
    if (child && child.exitCode === null) process.kill(-child.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  store?.close();
  origins?.close();
  await mock.close();
  rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
