#!/usr/bin/env node
// The night of 16→17 Dec, replayed for the CHAT SUPERVISOR (unattended-work spec step 5, §4.C and §6.1; AC-C1, AC-C2, AC-C3, AC-C6, AC-X1) on the REAL pinned
// OpenCode V2 binary (2.0.30) with the real prompt-delivery engine, the real supervisor and the real readers. Only the model (a scripted Anthropic stand-in)
// and the box's job store (an array) are faked. No API spend.
//
//   node scripts/opencode-v2/chat-supervisor.e2e.mjs
//
// [A] a lead chat with a running task; its turn fails with `provider.no-route` (the model's provider is not set up, as when a foreign process re-ran it with no
//     config); the task finishes and its result is posted to the chat; the route comes back (config edit + live reload). The supervisor wakes the chat about a
//     minute after the failure, in REAL time, with a "Keep going" that lists the pending result, and the wake's turn processes it. The end is read from the
//     real store (`readLastTurnEnd`) after a reconnect, too.
// [B] a chat whose model never routes: wakes at +1, +5 and +30 minutes (the clock is scaled ×60 so the 36 minutes take 36 seconds), then exactly ONE report to
//     the user's Manta conversation (a real session), then nothing.
// [C] a USER Stop on a turn with a running task is never woken (40 minutes pass); the control, the same interrupt WITHOUT the Stop record, is woken once.
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) and manta-server (:8787) are never contacted.

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 1500)}` : ""}`);
};
const j = (v) => JSON.stringify(v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, pred, ms = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await pred()) return true;
    await sleep(150);
  }
  check(`(timeout) ${label}`, false);
  return false;
}

// ---- the scripted "model" ----
const allText = (body) => JSON.stringify(body.messages ?? []);
const toolResults = (body) => (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : []));
const decideFn = (body) => {
  const all = allText(body);
  const shell = (body.tools ?? []).map((t) => t.name).find((n) => /^(shell|bash)$/i.test(n));
  if (/SCENARIO-SLOW/.test(all) && !/Keep going/.test(all) && toolResults(body).length === 0 && shell) return { kind: "tool", name: shell, input: { command: "sleep 600" } };
  return { kind: "text", text: /Keep going/.test(all) ? "Picked up the pending result." : "ok" };
};

/** A clock that runs `k` times faster than real time (timers too), so minutes of waiting take seconds. */
function scaledClock(k) {
  const t0 = Date.now();
  return { now: () => t0 + (Date.now() - t0) * k, setTimeoutFn: (fn, ms) => setTimeout(fn, ms / k), clearTimeoutFn: (t) => clearTimeout(t), k };
}

const mock = await startMockAnthropic({ decideFn });
let sb;
try {
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    dirs: ["repo"],
    // the provider `voskaai` is NOT in the config: a turn on it has no route, as the night's lead had none when a process without the box's config re-ran it
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", external_directory: "allow" }, agent: {} },
    env: {},
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(sb.url);
  const { reloadOpencodeConfig } = await import("../../src/server/opencodeAdmin.mjs");
  const { createPromptDelivery } = await import("../../src/server/promptDelivery.mjs");
  const { createLifecycleAdapter } = await import("../../src/shared/opencodeV2.mjs");
  const { createChatSupervisor } = await import("../../src/server/chatSupervisor.mjs");
  const { createPendingWork } = await import("../../src/server/chatSupervisorReaders.mjs");

  const GOOD = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const BROKEN = { providerID: "voskaai", modelID: "default" }; // a provider the config doesn't name: no route (the night's lead)
  // the same provider once its config is there (an Anthropic-protocol provider under another id, served by the mock)
  const WITH_ROUTE = { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } }, voskaai: { npm: "@ai-sdk/anthropic", name: "voskaai", options: { baseURL: `${mock.url}/v1`, apiKey: "mock" }, models: { default: { id: "claude-haiku-4-5", name: "default" } } } }, permission: { shell: "allow", external_directory: "allow" }, agent: {} };
  const jobs = []; // the box's job store, as the supervisor's readers see it
  const led = new Map(); // sessionID → { kind, project } : the chats Manta leads
  let sup = null; // the supervisor of the scenario that runs now
  let deliveries = []; // everything the supervisor sent: { sessionId, text, at }
  const endsSeen = [];

  // the production pump, in miniature: raw events → lifecycle adapter → the delivery engine and the supervisor
  const delivery = createPromptDelivery({
    sendPrompt: (a) => oc.sendPrompt({ sessionId: a.sessionId, text: a.text, ...(a.model ? { model: a.model } : {}) }),
    getSessionStatus: (sid) => oc.getSessionStatus(sid),
  });
  const adapter = createLifecycleAdapter();
  const stopPump = oc.subscribeEvents((raw) => {
    for (const evt of adapter.adapt(raw)) {
      if (evt.type === "session.idle") endsSeen.push({ sid: evt.properties.sessionID, at: Date.now() });
      delivery.observeEvent(evt);
      sup?.observeEvent(evt);
    }
  });
  await sleep(500);

  const buildSupervisor = ({ k, mantaId = null }) => {
    const clock = scaledClock(k);
    const lines = [];
    const notified = [];
    const aborted = [];
    const pendingWork = createPendingWork({
      loadJobs: async () => jobs,
      listSchedules: async () => [],
      chainOf: (sid) => [sid],
      completionOwnerOf: () => "manta",
      titleOf: (job) => job.title,
      now: clock.now,
    });
    const s = createChatSupervisor({
      isSupervised: async (sid) => led.get(sid) ?? null,
      readLastEnd: (sid) => oc.readLastTurnEnd(sid),
      pendingWork,
      deliver: async (a) => {
        deliveries.push({ ...a, at: Date.now() });
        return delivery.deliver(a);
      },
      mantaConversation: async () => mantaId,
      notify: (n) => notified.push(n),
      abortSession: async (sid) => void aborted.push(sid),
      boxAbortedAt: (sid) => oc.boxAbortedAt(sid),
      isRunningNow: async (sid) => (await oc.listActiveSessionIds()).includes(sid),
      isDelivering: (sid) => delivery.isBusy(sid) || delivery.queuedSessions().includes(sid),
      candidates: async () => [...led.keys()],
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      log: (l) => {
        lines.push(l);
        console.log(`  ${l}`);
      },
    });
    s.start({ everyMs: 60_000 / k });
    return { s, lines, notified, aborted, clock };
  };
  const newChat = async (model, project = "envie") => {
    const sess = await oc.createSession({ directory: sb.dirs.repo, model, agent: "build" });
    led.set(sess.id, { kind: "project", project });
    return sess.id;
  };
  const resetScenario = () => {
    jobs.length = 0;
    led.clear();
  };
  const toLead = (sid) => deliveries.filter((d) => d.sessionId === sid);
  const lastEndOf = async (sid) => (await oc.readLastTurnEnd(sid)) ?? {};
  const errorTypeOf = (end) => end.error?.data?.type ?? end.error?.type;

  // ===== [A] no-route with a running task; the route comes back; woken about a minute later with the result =====
  console.log("\n[A] a lead chat with a running task fails with no-route; the result arrives; the route returns — it is woken after about a minute, in real time");
  {
    const lead = await newChat(BROKEN);
    jobs.push({ id: "job_review", parentSessionID: lead, status: "running", title: "owner review", completionOwner: "manta" });
    const ctx = buildSupervisor({ k: 1 });
    sup = ctx.s;
    deliveries = [];
    await oc.sendPrompt({ sessionId: lead, text: "SCENARIO-A please go on" });
    check("the turn failed, so the chat has an idle record that says so", await until("the turn ended", async () => (await lastEndOf(lead)).outcome === "failed", 60_000));
    const failedAt = Date.now();
    const end = await lastEndOf(lead);
    check("it failed with provider.no-route, the night's error", errorTypeOf(end) === "provider.no-route", j(end));
    // the task finishes and its result is posted into the chat (as the delegate engine does: a synthetic)
    Object.assign(jobs[0], { status: "done", finishedAt: Date.now(), completionDelivery: "delivered" });
    await oc.postSynthetic(lead, { id: `msg_result_${Date.now()}`, text: "Result of the task 'owner review': signed off." });
    await sleep(500);
    // the route comes back: the config gets the key and opencode re-reads it live
    await writeFile(join(sb.root, "xdg", "config", "opencode", "opencode.jsonc"), JSON.stringify(WITH_ROUTE));
    const reloaded = await reloadOpencodeConfig();
    check("the config reload went through", reloaded.ok === true && reloaded.reloaded === true, j(reloaded));
    await sleep(2_000);
    check("no wake before the minute is up", toLead(lead).length === 0, j(deliveries));
    await until("the wake was sent", async () => toLead(lead).length >= 1, 90_000);
    const wokeAfter = (toLead(lead)[0]?.at ?? 0) - failedAt;
    check("the wake came about a minute after the failure (55–80 s)", wokeAfter >= 55_000 && wokeAfter <= 80_000, `${wokeAfter} ms`);
    const w = toLead(lead)[0];
    check("the wake is a Keep going that lists the pending result and carries no model", /^Keep going\. The last turn stopped \(the model was unreachable/.test(w?.text ?? "") && /1 result \(owner review\)/.test(w.text) && !("model" in w), w?.text);
    check("the wake's turn ran on the chat's own model and processed the result (the model saw the wake and the result)", await until("the wake's turn reached the model", async () => mock.requests.some((r) => /Keep going/.test(allText(r.body)) && /signed off/.test(allText(r.body))), 60_000));
    await until("the wake's turn ended normally", async () => (await lastEndOf(lead)).outcome === "succeeded", 60_000);
    check("an end that succeeded closes the incident: no second wake afterwards", await sleep(20_000).then(() => toLead(lead).length === 1));
    check("one wake, one [supervise] line, and no report", ctx.lines.filter((l) => l.startsWith("[supervise] wake ")).length === 1 && ctx.lines.length === 1 && ctx.notified.length === 0, j(ctx.lines));
    ctx.s.stop();
    sup = null;
    resetScenario();
  }

  // ===== [B] a chat whose model never routes: +1, +5, +30 minutes, then ONE report to the user's Manta conversation =====
  console.log("\n[B] a chat that never routes: wakes at +1, +5 and +30 minutes (clock ×60), then exactly one report to the Manta conversation");
  {
    const manta = (await oc.createSession({ directory: sb.dirs.repo, model: GOOD, agent: "build" })).id;
    const lead = await newChat({ providerID: "nowhere", modelID: "default" }, "envie"); // a provider that never gets a config
    jobs.push({ id: "job_build", parentSessionID: lead, status: "running", title: "#182 build", completionOwner: "manta" });
    const ctx = buildSupervisor({ k: 60, mantaId: manta });
    sup = ctx.s;
    deliveries = [];
    const t0 = Date.now();
    await oc.sendPrompt({ sessionId: lead, text: "SCENARIO-B go" });
    await until("three wakes and one report were sent", async () => toLead(lead).length >= 3 && deliveries.some((d) => d.sessionId === manta), 120_000);
    const wakes = toLead(lead);
    const gaps = wakes.map((w, i) => Math.round(((w.at - (i === 0 ? t0 : wakes[i - 1].at)) * 60) / 60_000));
    console.log(`  wakes at virtual minutes since the previous failure/wake: ${j(gaps)}`);
    check("three wakes, each after its delay from the failed end (about 1, 5 and 30 virtual minutes)", wakes.length === 3 && gaps[0] >= 1 && gaps[0] <= 2 && gaps[1] >= 5 && gaps[1] <= 7 && gaps[2] >= 30 && gaps[2] <= 33, j(gaps));
    check("every wake failed the same way (no-route) and was counted", errorTypeOf(await lastEndOf(lead)) === "provider.no-route");
    const reports = deliveries.filter((d) => d.sessionId === manta);
    check("exactly one report, to the Manta conversation, naming the chat", reports.length === 1 && reports[0].text.includes(lead), j(reports));
    check("the Manta conversation's own turn ran on it", await until("the report reached the model", async () => mock.requests.some((r) => allText(r.body).includes(lead) && /couldn't bring it back/.test(allText(r.body))), 60_000));
    await sleep(10_000); // 10 s real = 10 virtual minutes
    check("then nothing more for that incident", toLead(lead).length === 3 && deliveries.filter((d) => d.sessionId === manta).length === 1);
    check("one [supervise] line per action: 3 wakes and 1 escalation", ctx.lines.filter((l) => /^\[supervise\] wake /.test(l)).length === 3 && ctx.lines.filter((l) => /^\[supervise\] escalate session=.* to=ses_/.test(l)).length === 1 && ctx.lines.length === 4, j(ctx.lines));
    ctx.s.stop();
    sup = null;
    resetScenario();
  }

  // ===== [C] a user Stop is never woken; the same interrupt without a Stop record is =====
  console.log("\n[C] a user's Stop on a turn with a running task is never woken (40 virtual minutes); the control, the same interrupt with no Stop record, is woken once");
  {
    const stopped = await newChat(GOOD, "envie");
    const control = await newChat(GOOD, "envie");
    for (const sid of [stopped, control]) jobs.push({ id: `job_${sid}`, parentSessionID: sid, status: "running", title: "long build", completionOwner: "manta" });
    const ctx = buildSupervisor({ k: 60 });
    sup = ctx.s;
    deliveries = [];
    for (const sid of [stopped, control]) await oc.sendPrompt({ sessionId: sid, text: "SCENARIO-SLOW go" });
    const busy = await until("both turns are running a long command", async () => {
      const a = await oc.listActiveSessionIds();
      return a.includes(stopped) && a.includes(control);
    }, 60_000);
    check("both chats have a turn in flight", busy);
    await sleep(2_000);
    // the user's Stop, exactly as the rpc channel does it: recorded, THEN relayed (resume = the user's own Stop)
    ctx.s.noteUserStop(stopped);
    await oc.interruptSession(stopped, { resume: true });
    await oc.abortSession(control); // an interrupt nobody recorded (a crash, an eviction, a Stop from a client the box doesn't see)
    await until("the control was woken", async () => toLead(control).length >= 1, 30_000);
    await sleep(40_000); // 40 virtual minutes
    check("the control got exactly one wake (an interrupt with no known cause is woken once), listing the running task and saying it was interrupted", toLead(control).length === 1 && /interrupted/.test(toLead(control)[0].text) && /1 task still running \(long build\)/.test(toLead(control)[0].text), j(toLead(control)));
    check("the user's Stop was never woken and never reported", toLead(stopped).length === 0 && ctx.notified.length === 0 && !deliveries.some((d) => d.text.includes(stopped)), j({ notified: ctx.notified, lines: ctx.lines, deliveries }));
    check("AC-X1: the only [supervise] line about the stopped chat is the Stop itself", ctx.lines.every((l) => l.includes(control) || l.includes(`stop session=${stopped}`)), j(ctx.lines));
    ctx.s.stop();
    sup = null;
    for (const sid of [stopped, control]) await oc.abortSession(sid).catch(() => {});
  }
  stopPump();
} catch (e) {
  check("probe ran to completion", false, e?.stack ?? String(e));
} finally {
  await sb?.stop();
  await mock.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
