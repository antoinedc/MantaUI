#!/usr/bin/env node
// Model request retries (spec docs/superpowers/specs/2026-12-17-model-retry-backoff.md §6: AC1–AC8) on the REAL pinned OpenCode V2 binary (2.0.30)
// with a scripted provider that misbehaves (mock-anthropic.mjs `setFaults`). Nothing here retries: opencode does. This pins WHAT it does (so an upgrade
// that drops or changes the policy fails here), and that Manta's retry log (src/server/modelRetryLog.mjs) and chat supervisor see it right.
// No API spend; real time (AC2 waits ~85 s, AC8 a minute more).
//
//   node scripts/opencode-v2/model-retry.e2e.mjs [ac1 ac2 …]      (no argument: all)
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) and manta-server (:8787) are never contacted.

import { readFile, rm } from "node:fs/promises";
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
    await sleep(100);
  }
  check(`(timeout) ${label}`, false);
  return false;
}
const wanted = new Set(process.argv.slice(2));
const runs = (ac) => wanted.size === 0 || wanted.has(ac);

const errBody = (type, message) => ({ type: "error", error: { type, message } });
// What Anthropic answers for each status (opencode classifies by the body's error type as well as the status).
const BODY = {
  400: errBody("invalid_request_error", "messages: bad request"),
  401: errBody("authentication_error", "invalid x-api-key"),
  403: errBody("permission_error", "forbidden"),
  404: errBody("not_found_error", "model: not found"),
  422: errBody("invalid_request_error", "unprocessable"),
  500: errBody("api_error", "Internal server error"),
  503: errBody("api_error", "Service unavailable"),
  529: errBody("overloaded_error", "Overloaded"),
};
const fault = (status, headers) => ({ status, body: BODY[status], ...(headers ? { headers } : {}) });

const mock = await startMockAnthropic({});
let sb;
try {
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    dirs: ["repo"],
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", external_directory: "allow" }, agent: {} },
    env: {},
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(sb.url);
  const { createLifecycleAdapter } = await import("../../src/shared/opencodeV2.mjs");
  const { createStreamInterpreter } = await import("../../src/server/streamInterp.mjs");
  const { createModelRetryLog } = await import("../../src/server/modelRetryLog.mjs");
  const { createPromptDelivery } = await import("../../src/server/promptDelivery.mjs");
  const { createChatSupervisor } = await import("../../src/server/chatSupervisor.mjs");
  const { createPendingWork } = await import("../../src/server/chatSupervisorReaders.mjs");

  const GOOD = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
  const rec = []; // every raw event: { at, raw }
  const retryLines = []; // what manta-server would write to the journal
  const cardFrames = []; // what the chat's retry card is fed (the real stream interpreter)
  const retryLog = createModelRetryLog({
    log: (l) => retryLines.push(l),
    kindOf: async (sid) => ((await oc.readSession(sid)).session?.parentID ? "subagent" : "chat"),
  });
  const interp = createStreamInterpreter({ publish: (e) => cardFrames.push(e) });
  const adapter = createLifecycleAdapter();
  const jobs = []; // the box's job store, as the supervisor's readers see it
  const led = new Map(); // sessionID → { kind, project }: the chats Manta leads
  let sup = null;
  const delivery = createPromptDelivery({
    sendPrompt: (a) => oc.sendPrompt({ sessionId: a.sessionId, text: a.text, ...(a.model ? { model: a.model } : {}) }),
    getSessionStatus: (sid) => oc.getSessionStatus(sid),
  });
  const stopPump = oc.subscribeEvents((raw) => {
    rec.push({ at: Date.now(), raw });
    retryLog.observeRaw(raw);
    interp.interpret(raw);
    for (const evt of adapter.adapt(raw)) {
      delivery.observeEvent(evt);
      sup?.observeEvent(evt);
    }
  });
  await sleep(500);

  const evOf = (sid, type) => rec.filter((r) => r.raw.data?.sessionID === sid && (type instanceof RegExp ? type.test(r.raw.type) : r.raw.type === type));
  const endOf = (sid) => evOf(sid, /^session\.execution\.(succeeded|failed|interrupted)$/)[0];
  const linesOf = (sid) => retryLines.filter((l) => l.includes(`session=${sid}`));
  const mainRequests = (from) => mock.requests.slice(from).filter((r) => (r.body.tools ?? []).length > 0);
  const gapsOf = (reqs) => reqs.slice(1).map((r, i) => r.at - reqs[i].at);
  const between = (v, lo, hi) => v >= lo && v <= hi;

  /** One turn: a new session, the fault script, a prompt; resolves when the turn ended. */
  async function turn({ faults, repeatLast = false, text = "Reply with exactly: fine", maxMs = 60_000, lead = false }) {
    mock.setFaults(faults, { repeatLast });
    const sess = await oc.createSession({ directory: sb.dirs.repo, model: GOOD, agent: "build" });
    const sid = sess.id;
    if (lead) led.set(sid, { kind: "project", project: "envie" });
    const from = mock.requests.length;
    const cardFrom = cardFrames.length;
    const t0 = Date.now();
    await oc.sendPrompt({ sessionId: sid, text });
    const ended = await until(`the turn of ${sid} ended`, () => endOf(sid), maxMs);
    await sleep(700); // let the last events and the log lines land
    const end = endOf(sid)?.raw;
    return {
      sid, from, t0, ended, endType: end?.type.replace("session.execution.", ""), endError: end?.data?.error, tookMs: (endOf(sid)?.at ?? Date.now()) - t0,
      reqs: mainRequests(from), lines: linesOf(sid),
      replies: evOf(sid, "session.text.ended").map((r) => r.raw.data.text),
      card: cardFrames.slice(cardFrom).filter((e) => e.sub === "retry" && e.sessionId === sid),
    };
  }
  const retryLinesOf = (t) => t.lines.filter((l) => / attempt=/.test(l));
  const outcomeOf = (t, word) => t.lines.filter((l) => l.startsWith(`[model-retry] ${word} `));
  const waitOf = (line) => Number(line.match(/ wait=([\d.]+)s/)?.[1]);

  // ===== AC1. 500, 500, then OK =====
  if (runs("ac1")) {
    console.log("\n[AC1] the provider answers 500, 500, then a reply");
    const t = await turn({ faults: [fault(500), fault(500)] });
    check("AC1 the turn ends succeeded with the reply", t.endType === "succeeded" && t.replies.includes("fine"), j({ end: t.endType, replies: t.replies }));
    check("AC1 the provider saw 3 requests", t.reqs.length === 3, `${t.reqs.length}`);
    const gaps = gapsOf(t.reqs);
    check("AC1 about 2 s then 4 s apart (±20% jitter, plus a little latency)", gaps.length === 2 && between(gaps[0], 1500, 3000) && between(gaps[1], 3000, 5800), j(gaps));
    const rl = retryLinesOf(t);
    check("AC1 two [model-retry] lines, attempt=2 and attempt=3, status=500, with provider, model and kind", rl.length === 2 && / attempt=2 status=500 type=provider\.internal /.test(rl[0]) && / attempt=3 status=500 type=provider\.internal /.test(rl[1]) && rl.every((l) => l.includes("kind=chat provider=anthropic model=claude-haiku-4-5")), j(t.lines));
    check("AC1 the waits in the lines are about 2 s and 4 s", between(waitOf(rl[0]), 1.5, 2.5) && between(waitOf(rl[1]), 3, 5), j(rl));
    check("AC1 one 'recovered retries=2' line, last, and no other outcome", outcomeOf(t, "recovered").length === 1 && /^\[model-retry\] recovered session=\S+ retries=2 after=\d/.test(t.lines.at(-1)) && t.lines.length === 3, j(t.lines));
    const shown = t.card.filter((e) => e.payload);
    check("AC1 the retry card was shown during each wait (attempt 2, then 3) and cleared; no error", shown.length === 2 && shown[0].payload.attempt === 2 && shown[1].payload.attempt === 3 && t.card.at(-1).payload === null && evOf(t.sid, "session.execution.failed").length === 0, j(t.card));
  }

  // ===== AC2 + AC8. give-up after 11 requests; the chat supervisor does not double up =====
  if (runs("ac2") || runs("ac8")) {
    console.log("\n[AC2 + AC8] the provider answers 500 to every request, on a lead chat with a running task and the real chat supervisor");
    const supLines = [];
    const deliveries = [];
    const pendingWork = createPendingWork({ loadJobs: async () => jobs, listSchedules: async () => [], chainOf: (sid) => [sid], completionOwnerOf: () => "manta", titleOf: (job) => job.title, now: () => Date.now() });
    sup = createChatSupervisor({
      isSupervised: async (sid) => led.get(sid) ?? null,
      readLastEnd: (sid) => oc.readLastTurnEnd(sid),
      pendingWork,
      deliver: async (a) => {
        deliveries.push({ ...a, at: Date.now() });
        return delivery.deliver(a);
      },
      mantaConversation: async () => null,
      notify: () => {},
      abortSession: async () => {},
      isRunningNow: async (sid) => (await oc.getSessionStatus(sid)) !== "idle",
      candidates: async () => [...led.keys()],
      now: () => Date.now(),
      setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
      clearTimeoutFn: (t) => clearTimeout(t),
      log: (l) => {
        supLines.push(l);
        console.log(`  ${l}`);
      },
    });
    sup.start({ everyMs: 60_000 });
    mock.setFaults([fault(500)], { repeatLast: true });
    const sess = await oc.createSession({ directory: sb.dirs.repo, model: GOOD, agent: "build" });
    const sid = sess.id;
    led.set(sid, { kind: "project", project: "envie" });
    jobs.push({ id: "job_build", parentSessionID: sid, status: "running", title: "#182 build", completionOwner: "manta" });
    const from = mock.requests.length;
    const t0 = Date.now();
    await oc.sendPrompt({ sessionId: sid, text: "Reply with exactly: fine" });
    await sleep(30_000);
    const midStatus = await oc.getSessionStatus(sid);
    check("AC8 mid-retry (30 s in) opencode reports the chat as not idle, so the supervisor counts it as running", midStatus !== "idle", midStatus);
    check("AC8 and the supervisor has woken nothing so far", deliveries.length === 0 && !supLines.some((l) => l.startsWith("[supervise] wake")), j({ deliveries, supLines }));
    await until("the turn gave up", () => endOf(sid), 120_000);
    const endAt = endOf(sid)?.at ?? Date.now();
    mock.setFaults([]); // the provider is healthy again: the wake's own turn will succeed
    await sleep(700);
    const reqs = mainRequests(from);
    const gaps = gapsOf(reqs);
    const end = endOf(sid)?.raw;
    check("AC2 the provider saw exactly 11 requests", reqs.length === 11, `${reqs.length}`);
    check("AC2 the turn ended failed with provider.internal", end?.type === "session.execution.failed" && end.data.error?.type === "provider.internal" && end.data.error?.status === 500, j(end?.data));
    check("AC2 after about 85 s (60–110 s)", between(endAt - t0, 60_000, 110_000), `${endAt - t0} ms`);
    check("AC2 the waits follow 2, 4, 8, 10, 10 … s (each 1.5–12.5 s, none longer than the 10 s cap + jitter)", gaps.length === 10 && gaps.every((g) => between(g, 1500, 12_500)) && between(gaps[0], 1500, 3000) && between(gaps[1], 3000, 5800) && between(gaps[2], 6000, 10_000), j(gaps));
    const lines = linesOf(sid);
    const rl = lines.filter((l) => / attempt=/.test(l));
    check("AC2 ten [model-retry] lines, attempt=2 … attempt=11, status=500", rl.length === 10 && rl.every((l, i) => l.includes(` attempt=${i + 2} status=500 type=provider.internal `)), j(rl));
    const gave = lines.filter((l) => l.startsWith("[model-retry] gave-up "));
    check("AC2 one gave-up line: retries=10, the type and status of the error, and no other outcome", gave.length === 1 && gave[0] === `[model-retry] gave-up session=${sid} retries=10 type=provider.internal status=500` && lines.length === 11, j(lines.slice(-3)));
    // AC8: the incident has ended; the supervisor wakes the chat once, about a minute after it.
    await until("the supervisor woke the chat", () => deliveries.length >= 1, 100_000);
    const wokeAfter = (deliveries[0]?.at ?? 0) - endAt;
    check("AC8 after the give-up the supervisor wakes the chat once, about a minute later (55–80 s)", between(wokeAfter, 55_000, 80_000), `${wokeAfter} ms`);
    check("AC8 the wake is a Keep going for this chat", deliveries[0]?.sessionId === sid && /^Keep going\./.test(deliveries[0]?.text ?? ""), j(deliveries[0]));
    await until("the wake's turn ended", async () => (await oc.readLastTurnEnd(sid))?.outcome === "succeeded", 60_000);
    await sleep(20_000);
    check("AC8 one incident, one wake: no second delivery and a single [supervise] wake line", deliveries.length === 1 && supLines.filter((l) => l.startsWith("[supervise] wake ")).length === 1, j({ deliveries: deliveries.length, supLines }));
    sup.stop();
    sup = null;
    jobs.length = 0;
    led.clear();
  }

  // ===== AC3. Retry-After is honoured =====
  if (runs("ac3")) {
    console.log("\n[AC3] 503 with retry-after: 3, then a reply");
    const t = await turn({ faults: [fault(503, { "retry-after": "3" })] });
    const gaps = gapsOf(t.reqs);
    check("AC3 the turn succeeds on the second request", t.endType === "succeeded" && t.reqs.length === 2, j({ end: t.endType, reqs: t.reqs.length }));
    check("AC3 the second request comes at least 3 s after the first (a plain first retry waits ~2 s)", gaps.length === 1 && gaps[0] >= 3000 && gaps[0] <= 6000, j(gaps));
    check("AC3 the retry line says status=503 and a wait of at least 3 s", retryLinesOf(t).length === 1 && / status=503 /.test(t.lines[0]) && waitOf(t.lines[0]) >= 3, j(t.lines));
  }

  // ===== AC4. never retried =====
  if (runs("ac4")) {
    console.log("\n[AC4] errors that must never be retried");
    const cases = [
      ...[400, 401, 403, 404, 422].map((s) => ({ name: `HTTP ${s}`, faults: [fault(s)], type: { 400: "provider.invalid-request", 401: "provider.auth", 403: "provider.auth", 404: null, 422: "provider.invalid-request" }[s] })),
      { name: "429 whose body names a usage limit", faults: [{ status: 429, body: errBody("insufficient_quota", "You have reached your usage limit"), headers: {} }], type: "provider.quota" },
      { name: "500 with x-should-retry: false", faults: [fault(500, { "x-should-retry": "false" })], type: "provider.internal" },
    ];
    for (const c of cases) {
      const t = await turn({ faults: c.faults, maxMs: 30_000 });
      check(`AC4 ${c.name}: one request, the turn fails at once${c.type ? ` with ${c.type}` : ""}, and no [model-retry] line`, t.reqs.length === 1 && t.endType === "failed" && t.tookMs < 8000 && (!c.type || t.endError?.type === c.type) && t.lines.length === 0, j({ reqs: t.reqs.length, end: t.endType, took: t.tookMs, error: t.endError?.type, lines: t.lines }));
    }
  }

  // ===== AC5. overloaded =====
  if (runs("ac5")) {
    console.log("\n[AC5] 529 overloaded_error, then a reply");
    const t = await turn({ faults: [fault(529)] });
    check("AC5 two requests and the turn succeeds", t.reqs.length === 2 && t.endType === "succeeded" && t.replies.includes("fine"), j({ reqs: t.reqs.length, end: t.endType }));
    check("AC5 one retry line (status=529) and one recovered line", retryLinesOf(t).length === 1 && / status=529 /.test(t.lines[0]) && outcomeOf(t, "recovered").length === 1, j(t.lines));
  }

  // ===== AC6. a drop mid-reply =====
  if (runs("ac6")) {
    console.log("\n[AC6] the connection drops after part of a text reply");
    const t = await turn({ faults: [{ drop: "text", text: "partial reply" }], text: "Reply with exactly: fine" });
    check("AC6 the turn ends succeeded", t.endType === "succeeded", j({ end: t.endType, error: t.endError }));
    const second = t.reqs[1]?.body.messages ?? [];
    const textOf = (m) => (typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text)).join("");
    const lastUser = [...second].reverse().find((m) => m.role === "user");
    check("AC6 exactly two requests; the second carries the partial assistant text", t.reqs.length === 2 && second.some((m) => m.role === "assistant" && textOf(m).includes("partial reply")), j(second).slice(0, 600));
    check("AC6 and the synthetic 'continue' message, last", /^The previous response was interrupted\. Continue from where you left off without repeating completed content\.$/.test(lastUser ? textOf(lastUser) : ""), lastUser ? textOf(lastUser) : "no user message");
    check("AC6 one 'continued' line (retries=1), preceded by its retry line (provider.transport), and no recovered line", outcomeOf(t, "continued").length === 1 && t.lines.at(-1) === `[model-retry] continued session=${t.sid} retries=1` && retryLinesOf(t).length === 1 && / type=provider\.transport /.test(t.lines[0]) && outcomeOf(t, "recovered").length === 0, j(t.lines));
  }

  // ===== AC7. a drop after a tool call: the tool runs exactly once =====
  if (runs("ac7")) {
    console.log("\n[AC7] the connection drops after a complete bash tool call, before message_stop");
    const marker = join(sb.dirs.repo, "marker");
    await rm(marker, { force: true });
    const t = await turn({ faults: [{ drop: "tool" }], text: `Run exactly this shell command and nothing else: echo run >> ${marker} . Then reply with the single word done.` });
    const ran = (await readFile(marker, "utf8").catch(() => "")).split("\n").filter(Boolean);
    check("AC7 the command ran exactly once (the marker has one line)", ran.length === 1, j(ran));
    const first = t.reqs[0]?.decision;
    const second = t.reqs[1]?.body.messages ?? [];
    const toolId = second.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((c) => c.type === "tool_use")?.id;
    const hasResult = second.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result" && c.tool_use_id === toolId));
    check("AC7 the continuation request carries that tool's call and its result", first?.kind === "tool" && !!toolId && hasResult && t.reqs.length === 2, j({ toolId, hasResult, reqs: t.reqs.length }));
    check("AC7 the turn ends succeeded", t.endType === "succeeded" && t.replies.includes("done"), j({ end: t.endType, replies: t.replies }));
    check("AC7 one 'continued' line", outcomeOf(t, "continued").length === 1 && retryLinesOf(t).length === 1, j(t.lines));
  }
  stopPump();
} catch (e) {
  check("the e2e ran to completion", false, e?.stack ?? String(e));
} finally {
  await sb?.stop();
  await mock.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
