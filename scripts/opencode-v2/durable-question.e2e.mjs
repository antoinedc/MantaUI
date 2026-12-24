#!/usr/bin/env node
// Probe for DURABLE chat questions (docs/superpowers/specs/2026-12-17-unattended-work-reliability.md §4.D, AC-D1..D3), on the REAL pinned OpenCode V2
// binary (2.0.30) with the REAL question store, chat capture, aborted-question keeper and missed-question sweep. No API spend.
//
//   node scripts/opencode-v2/durable-question.e2e.mjs
//
// A scripted stand-in for the model calls OpenCode's `question` tool in a plain chat session (the shape of a lead chat). The production pump rules
// (index.mjs: a question form goes to the chat capture; one the box can't capture is remembered; every event reaches the aborted-question keeper) are
// replayed here. Asserts, on the real binary:
//   [1] the night of 17 Dec: the placeholder reply FAILS once ("socket hang up"), then succeeds. The question is stored `open` at once, the reply is retried
//       (one `question-reply-retry` line), the turn goes on and ends normally, and it is never left blocked on the form;
//   [2] the turn DIES while the reply keeps failing (the form is cancelled with it): the question is still `open` in Needs you, and answering it delivers the
//       answer to the chat as a message that the model's next turn sees;
//   [3] a question the box cannot capture (a 4th open one) stays a pending form; when its turn dies the question is stored from the form: still in Needs you;
//   [4] a form whose `form.created` event was dropped is captured by the sweep, and the turn goes on.
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) and manta-server (:8787) are never contacted.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 900)}` : ""}`);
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

// ---- the scripted "model" ----
const textOfMessages = (body) => JSON.stringify(body.messages ?? []);
const decideFn = (body) => {
  const names = (body.tools ?? []).map((t) => t.name);
  const all = textOfMessages(body);
  const q = names.find((n) => /^question$/i.test(n));
  const results = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : []));
  if (/Answer from the user to your question/.test(all)) return { kind: "text", text: "Applied the answer." };
  const ask = (n) => ({ kind: "tool", name: q, input: { questions: [{ question: `Question number ${n}: which database should we use?`, header: "DB", options: [{ label: "Postgres", description: "p" }, { label: "SQLite", description: "s" }] }] } });
  if (/SCENARIO-ASK4/.test(all)) return results.length < 4 ? ask(results.length + 1) : { kind: "text", text: "done" };
  if (/SCENARIO-/.test(all)) return results.length === 0 ? ask(1) : { kind: "text", text: "continued after the question" };
  return { kind: "text", text: "done" };
};

const MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
const mock = await startMockAnthropic({ decideFn });
let sb;
try {
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    plugins: [PLUGIN_DIR],
    dirs: ["repo"],
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
    env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: "http://127.0.0.1:9", MANTA_BOX_TOKEN: "ab12".repeat(8) },
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(sb.url);
  const { isQuestionForm } = await import("../../src/shared/opencodeV2.mjs");
  const { createTaskQuestions, QUESTIONS_OPEN_MAX } = await import("../../src/server/taskQuestions.mjs");
  const { createChatQuestionCapture } = await import("../../src/server/chatQuestionCapture.mjs");
  const { createAbortedQuestionKeeper, createMissedQuestionSweep } = await import("../../src/server/chatQuestionRescue.mjs");
  const { placeholderAnswer } = await import("../../src/server/taskDecision.mjs");

  // opencode's reply is made to fail the way the live one did on 17 Dec: per session, a number of calls that die with "socket hang up"
  const hangups = new Map(); // sessionID → calls still to fail (Infinity: all)
  const replyCalls = [];
  const flakyOc = {
    ...oc,
    replyQuestion: async (a) => {
      replyCalls.push(a.sessionId);
      const left = hangups.get(a.sessionId) ?? 0;
      if (left > 0) {
        hangups.set(a.sessionId, left - 1);
        throw new Error("socket hang up");
      }
      return oc.replyQuestion(a);
    },
  };
  const sent = [];
  const logs = [];
  const tq = createTaskQuestions({
    root: mkdtempSync(join(tmpdir(), "durable-question-")),
    publish: () => {},
    delegate: { rootJobOf: (job) => job.id, loadRecords: async () => [], loadRecordsStrict: async () => [] },
    oc: flakyOc,
    sessions: {
      isBusy: async (sid) => (await oc.listActiveSessionIds()).includes(sid),
      send: async (a) => {
        sent.push(a);
        await oc.sendPrompt({ sessionId: a.sessionId, text: a.text, messageID: a.messageID, ...(a.delivery ? { delivery: a.delivery } : {}) });
      },
      exists: (sid) => oc.sessionExists(sid),
    },
    log: { info: (l) => logs.push(l), warn: (l) => console.log(`  [tq warn] ${l}`) },
  });
  const captureChatQuestion = createChatQuestionCapture({
    questions: { captureSession: (form, ctx) => tq.captureSession(form, ctx), keepAborted: (form, ctx) => tq.keepAborted(form, ctx) },
    readSession: (id) => oc.readSession(id),
    homeOwnerOf: async () => null,
    projectOf: async () => null,
  });
  const aborted = createAbortedQuestionKeeper({ keep: (form) => captureChatQuestion.keepAborted(form), log: { warn: (l) => console.log(`  [keeper warn] ${l}`) } });
  const missed = createMissedQuestionSweep({
    listSessionIds: () => oc.listActiveSessionIds(),
    listForms: (sid) => oc.listQuestionForms(sid, { strict: true }),
    isOwned: () => false,
    isCaptured: (id) => tq.hasForm(id),
    capture: async (form) => {
      const ok = await captureChatQuestion(form);
      if (!ok) aborted.noteUncaptured(form);
      return ok;
    },
    graceMs: 1_500,
    log: { info: (l) => logs.push(l), warn: (l) => console.log(`  [sweep warn] ${l}`) },
  });

  // the production pump rules this change touches (index.mjs)
  const dropFormEvents = new Set(); // sessions whose form.created the box "never received"
  const formAt = new Map(); // sessionID → when its first form.created arrived
  const events = [];
  const stop = oc.subscribeEvents((raw) => {
    aborted.observe(raw);
    if (/^session\.(execution|tool)\./.test(raw?.type ?? "") || /^form\./.test(raw?.type ?? "")) events.push({ at: Date.now(), type: raw.type, sid: raw.data?.sessionID ?? raw.data?.form?.sessionID, data: raw.data });
    if (raw?.type === "form.created" && isQuestionForm(raw.data?.form)) {
      const form = raw.data.form;
      if (!formAt.has(form.sessionID)) formAt.set(form.sessionID, Date.now());
      if (dropFormEvents.has(form.sessionID)) return;
      void captureChatQuestion(form)
        .catch(() => false)
        .then((captured) => {
          if (!captured) aborted.noteUncaptured(form);
        });
    }
  });
  await sleep(500);

  const newChat = async (marker) => {
    const s = await oc.createSession({ directory: sb.dirs.repo, model: MODEL });
    return s.id;
  };
  const ask = (sid, marker) => oc.sendPrompt({ sessionId: sid, text: `${marker} please decide` });
  const evs = (sid, type) => events.filter((e) => e.sid === sid && e.type === type);
  const active = async (sid) => (await oc.listActiveSessionIds()).includes(sid);
  const toolParts = async (sid) => (await oc.listMessages(sid, { limit: 100 })).flatMap((m) => m.parts ?? []).filter((p) => p.type === "tool");

  // ===== [1] the reply fails once, then succeeds =====
  console.log("\n[1] the placeholder reply fails once ('socket hang up'), then succeeds — the turn is never blocked");
  const s1 = await newChat();
  hangups.set(s1, 1);
  await ask(s1, "SCENARIO-RETRY");
  await until("the question was stored", async () => (await tq.listOpen({ sessionID: s1 })).length === 1, 20_000);
  const [q1] = await tq.listOpen({ sessionID: s1 });
  check("the question is stored `open` although its first reply failed", q1?.state === "open" && q1.questions?.[0]?.question.startsWith("Question number 1"), j(q1));
  check("the first reply attempt failed and nothing fell back: the form is still pending, held for the retry", replyCalls.filter((s) => s === s1).length >= 1);
  await until("the turn went on and ended", async () => formAt.has(s1) && !(await active(s1)) && evs(s1, "session.execution.succeeded").length + evs(s1, "session.execution.interrupted").length > 0, 30_000);
  const took = Date.now() - formAt.get(s1);
  check("the turn was not blocked: it ended within 30 s of the form being raised", took < 30_000, `${took} ms`);
  check("it ended normally (succeeded), not interrupted", evs(s1, "session.execution.succeeded").length === 1 && evs(s1, "session.execution.interrupted").length === 0, j(events.filter((e) => e.sid === s1).map((e) => e.type)));
  check("exactly one reply went through after the one that failed", replyCalls.filter((s) => s === s1).length === 2, String(replyCalls.filter((s) => s === s1).length));
  check("nothing is left pending in opencode", (await oc.listQuestions(s1)).length === 0);
  const part = (await toolParts(s1)).find((p) => /^question$/i.test(p.tool));
  check("the question tool call RETURNED the placeholder", part?.state?.status === "completed" && JSON.stringify(part.state).includes(placeholderAnswer({ id: "" }).slice(0, 40)), j(part?.state));
  check("one `question-reply-retry` line was written", logs.filter((l) => l.includes("question-reply-retry")).length === 1, j(logs));
  check("the question is still `open` in Needs you, no longer owed a reply", (await tq.listOpen({ sessionID: s1 })).length === 1 && (await tq.pendingReplyFormIds()).length === 0);

  // ===== [2] the turn dies while the reply keeps failing =====
  console.log("\n[2] the turn dies before the reply goes through — the question is still the user's, and its answer reaches the chat");
  const s2 = await newChat();
  hangups.set(s2, Infinity);
  await ask(s2, "SCENARIO-DEATH");
  await until("the question was stored", async () => (await tq.listOpen({ sessionID: s2 })).length === 1, 20_000);
  check("the turn is held on the form (nothing replied yet)", (await active(s2)) && (await oc.listQuestions(s2)).length === 1);
  await oc.abortSession(s2); // the turn dies: opencode cancels the form and fails the tool call as aborted
  await until("the form is gone with the turn", async () => (await oc.listQuestions(s2)).length === 0, 20_000);
  await until("the retry noticed the form is settled", async () => (await tq.pendingReplyFormIds()).length === 0, 30_000);
  const [q2] = await tq.listOpen({ sessionID: s2 });
  check("the question is STILL `open` in Needs you after its turn died", q2?.state === "open", j(q2));
  const first = await tq.answer(q2.id, [["Postgres"]]); // replies `sending`; the delivery's outcome is its `done`
  const answered = first.done ? await first.done : first;
  check("answering it succeeded", first.sending === true && answered.ok === true && answered.question?.state === "answered", j({ first, answered }));
  check("the answer went into the chat as a message (the chat was idle: an ordinary send that starts a turn)", sent.some((m) => m.sessionId === s2 && /Postgres/.test(m.text)) && answered.question?.delivery === "send", j(answered.question));
  await until("the answer's turn ran", async () => mock.requests.some((r) => /SCENARIO-DEATH/.test(JSON.stringify(r.body.messages)) && /Answer from the user to your question/.test(JSON.stringify(r.body.messages)) && /Postgres/.test(JSON.stringify(r.body.messages))), 30_000);
  check("the model's next turn carried the answer", mock.requests.some((r) => /SCENARIO-DEATH/.test(JSON.stringify(r.body.messages)) && /Answer from the user to your question/.test(JSON.stringify(r.body.messages))));

  // ===== [3] a question the box cannot capture, whose turn then dies =====
  console.log(`\n[3] a question the box could not capture (the ${QUESTIONS_OPEN_MAX + 1}th open one) is kept when its turn dies`);
  const s3 = await newChat();
  await ask(s3, "SCENARIO-ASK4");
  await until("three questions were captured and the 4th form is held pending", async () => (await tq.listOpen({ sessionID: s3 })).length === QUESTIONS_OPEN_MAX && (await oc.listQuestions(s3)).length === 1 && (await active(s3)), 30_000);
  check("the 4th form was NOT captured: it is pending and holds the turn", (await oc.listQuestions(s3)).length === 1 && (await active(s3)));
  await oc.abortSession(s3);
  await until("the 4th question was kept from its form", async () => (await tq.listOpen({ sessionID: s3 })).length === QUESTIONS_OPEN_MAX + 1, 20_000);
  const open3 = await tq.listOpen({ sessionID: s3 });
  check("all four questions are `open` in Needs you; the 4th reads as it was asked", open3.length === 4 && open3.every((q) => q.state === "open") && open3.some((q) => q.questions[0].question.startsWith("Question number 4")), j(open3.map((q) => q.questions[0].question)));
  check("no form is left pending", (await oc.listQuestions(s3)).length === 0);

  // ===== [4] the form.created event was dropped =====
  console.log("\n[4] the box never received form.created — the sweep captures the form and the turn goes on");
  const s4 = await newChat();
  dropFormEvents.add(s4);
  await ask(s4, "SCENARIO-SWEEP");
  await until("the form is pending and nothing captured it", async () => (await oc.listQuestions(s4)).length === 1, 20_000);
  await sleep(500);
  check("nothing was stored: the event was dropped", (await tq.listOpen({ sessionID: s4 })).length === 0 && (await active(s4)));
  await missed.run(); // first sight
  await sleep(1_700);
  await missed.run(); // pending for more than its grace
  await until("the turn went on after the sweep's reply", async () => !(await active(s4)) && evs(s4, "session.execution.succeeded").length === 1, 30_000);
  check("the sweep captured it: stored `open`, one `capture-sweep` line", (await tq.listOpen({ sessionID: s4 })).length === 1 && logs.some((l) => l.includes("capture-sweep")), j(logs));
  check("nothing is left pending", (await oc.listQuestions(s4)).length === 0);
  stop();
} catch (e) {
  check("probe ran to completion", false, e?.stack ?? String(e));
} finally {
  await sb?.stop();
  await mock.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
