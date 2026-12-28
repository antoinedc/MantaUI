#!/usr/bin/env node
// A background shell command's result and a handed-off chat (src/server/handoff/engine.mjs), on the REAL pinned OpenCode V2 binary, no API
// spend:
//
//   node scripts/opencode-v2/shell-relay.e2e.mjs
//
// The sandbox runs the REAL plugin (so a long wait in a led chat is moved to the background), the REAL production handoff engine with the
// REAL OpenCode client, and the REAL event stream; manta-server's tool-set answer, tmux and the model are stand-ins. A command finishes
// before, during, after one and after two handoffs, while the box isn't listening, and while the stream drops during a handoff (which then
// commits, or rolls back): what each chat's history and each model request then
// holds is read back. The retired chat must never ask the model about a result: the plugin refuses that request (lib/retiredGuard.ts).
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG, own MANTA_STATE_HOME). The live opencode, tmux and
// manta-server are never contacted.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheck, sandboxClient } from "./probe-kit.mjs";
import { sleep, startLedBox, startShellSandbox } from "./shell-kit.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const stateHome = mkdtempSync(join(tmpdir(), "shell-relay-state-"));
process.env.MANTA_STATE_HOME = stateHome;

const { results, check } = createCheck();

let engine = null;
const { led, box } = await startLedBox({
  "/api/handoff/result-wake": async (q) => ({ verdict: await engine.resultWake({ sessionId: q.get("sessionID"), messageId: q.get("messageID") }) }),
});

// The "model": a prompt that is exactly `START <tag> <seconds>` gets one shell call; everything else a closing line. The command's OUTPUT is
// `OUT-42-<tag>` while its text is `OUT-$((40+2))-<tag>`, so a request holding the former has been shown the result. The result's own
// header quotes the command, so the chat that RAN it is told apart by the tool call in its history.
const SEEN = []; // every model request: { ran: the commands this history's chat called itself, text }
const textsOf = (m) => (typeof m?.content === "string" ? [m.content] : (m?.content ?? []).filter((c) => c.type === "text").map((c) => c.text));
// a real model takes seconds to answer: a turn started on the retired chat is still in flight when the relay gets to it
const mock = await startMockAnthropic({
  delayMs: 3000,
  decideFn: (body) => {
    if (!(body.tools ?? []).some((t) => t.name === "shell")) return { kind: "text", text: "no tools" };
    const calls = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_use");
    SEEN.push({ ran: calls.map((c) => c.input?.command ?? "").join("\n"), text: JSON.stringify(body.messages ?? []) });
    const last = body.messages?.at(-1);
    const start = last?.role === "user" && textsOf(last).map((t) => /^START (\w+) (\d+)$/.exec(t.trim())).find(Boolean);
    if (start) return { kind: "tool", name: "shell", input: { command: `sleep ${start[2]}; echo OUT-$((40+2))-${start[1]}`, timeout: 600_000 } };
    return { kind: "text", text: "done" };
  },
});
/** The handoff writer's own request (it reads the whole history to write the text): not a turn of the chat. */
const writesHandoff = (s) => s.text.includes("## Dead ends tried");
const ranIt = (s, tag) => s.ran.includes(`OUT-$((40+2))-${tag}`);
/** Model requests of the chat that RAN the command that were shown its result. */
const askedInLauncher = (tag) => SEEN.filter((s) => ranIt(s, tag) && s.text.includes(`OUT-42-${tag}`) && !writesHandoff(s)).length;
const givenElsewhere = (tag) => SEEN.some((s) => !ranIt(s, tag) && s.text.includes(`OUT-42-${tag}`));

const oc = await import("../../src/server/opencode.mjs");
const { createProductionHandoff } = await import("../../src/server/handoff/wiring.mjs");
const { TEMPLATE_HEADINGS } = await import("../../src/server/handoff/text.mjs");
const { sb, connect } = await startShellSandbox({ mock, box });

let stopEvents = () => {};
try {
  connect(oc);
  const { api } = sandboxClient(sb);
  const until = async (test, ms = 60_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await test()) return true;
    return false;
  };

  // tmux stand-in: one window per chat; `hold` parks a commit inside its fence (the successor exists, the link is not written yet)
  const windows = [];
  let hold = null;
  let holdCreate = null; // …and this one parks it earlier, before the successor exists
  let holdWrite = null; // …and this one while the handoff text is being written
  let writes = 0;
  let disk = null;
  engine = createProductionHandoff({
    oc: {
      ...oc,
      createSession: async (input) => (await holdCreate?.(), oc.createSession(input)),
      generateInSession: async (...a) => (writes++, await holdWrite?.(), oc.generateInSession(...a)),
    },
    tmux: {
      findWindowBySessionId: async (sid) => windows.find((w) => w.sid === sid) ?? null,
      findWindowByName: async (name) => windows.find((w) => w.name === name) ?? null,
      restampSessionId: async (sessionName, windowIndex, sid) => {
        await hold?.();
        windows.find((w) => w.windowIndex === windowIndex).sid = sid;
      },
      createStampedChatWindow: async () => 99,
      renameWindow: async () => {},
      run: async () => ({ stdout: "" }),
    },
    configGet: async () => ({ handoffMode: "off" }),
    publish: () => {},
    delegate: () => ({ runningJobOwner: () => null, jobStatusOf: async () => null, isRunningJobSession: () => false, loadRecords: async () => [], repointSessions: async () => {} }),
    contextLimitFor: () => 200_000,
    constraints: { snapshot: async () => ({ sessions: {} }) },
    extractConstraints: async () => {},
    loadState: () => (disk ? JSON.parse(disk) : null),
    saveState: async (s) => {
      disk = JSON.stringify(s);
    },
  });
  let connected = false;
  stopEvents = oc.subscribeEvents((raw) => engine.observeRaw(raw), { onConnect: () => (connected = true) });
  await until(() => connected, 10_000);

  const idle = async (sid) => until(async () => !(await oc.listActiveSessionIds()).includes(sid), 30_000);
  const results_ = async (sid) => (await oc.listRawTimeline(sid, { type: "synthetic" })).filter((r) => r.metadata?.source === "shell");

  /** A led chat whose turn has started `sleep <seconds>` in the background and ended. */
  async function launch(tag, seconds) {
    const sess = await oc.createSession({ directory: sb.projectDir, title: tag, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, agent: "build" });
    led.add(sess.id);
    windows.push({ sessionName: "proj", windowIndex: windows.length + 1, name: tag, cwd: sb.projectDir, sid: sess.id });
    await api("POST", `/api/session/${sess.id}/prompt`, { text: `START ${tag} ${seconds}` });
    await until(() => SEEN.some((s) => ranIt(s, tag) && s.text.includes('"tool_result"')), 30_000);
    await idle(sess.id);
    return sess.id;
  }
  async function handoff(sessionId) {
    const r = await engine.create({ sessionId, trigger: "agent", action: "suggest", body: TEMPLATE_HEADINGS.map((h) => `## ${h}\nnothing`).join("\n\n") });
    const out = await engine.start(r.id, { how: "clear", disposition: "send" });
    if (out.state !== "committed") throw new Error(`handoff ${out.state}: ${out.reason}`);
    led.add(out.successorId);
    await idle(out.successorId);
    return out.successorId;
  }
  /** The result reached `latest` once, a model there was shown it, and `launcher` kept no turn of its own going on it. */
  async function expectDelivered(label, tag, launcher, latest) {
    const arrived = await until(async () => (await results_(latest)).some((r) => r.text.includes(`OUT-42-${tag}`)));
    await until(() => givenElsewhere(tag), 30_000);
    await sleep(3000); // room for a second copy, or a turn on the retired chat, to show up
    const got = (await results_(latest)).filter((r) => r.text.includes(`OUT-42-${tag}`));
    check(`${label}: the result reaches the latest chat exactly once`, arrived && got.length === 1 && got[0].metadata.relayedFrom === launcher, JSON.stringify(got.map((r) => r.metadata)));
    check(`${label}: a turn there is given it`, givenElsewhere(tag));
    // The result wakes the retired chat inside OpenCode: the plugin refuses the turn's model request (or the relay cancelled the result first).
    const timeline = await oc.listRawTimeline(launcher);
    const after = timeline.slice(timeline.findIndex((r) => r.metadata?.source === "shell" && r.text.includes(`OUT-42-${tag}`)) + 1);
    const said = after.filter((r) => r.type === "assistant").flatMap((r) => r.content ?? []);
    check(`${label}: the retired chat says and does nothing about it`, said.length === 0, JSON.stringify(after));
    check(`${label}: the retired chat never asks the model about it`, askedInLauncher(tag) === 0, `${askedInLauncher(tag)} request(s)`);
    check(`${label}: the retired chat is not left running`, !(await oc.listActiveSessionIds()).includes(launcher));
    console.log(`        retired chat: ${askedInLauncher(tag)} model request(s) started on the result; ${after.map((r) => `${r.type}${r.outcome ? `:${r.outcome}` : ""}`).join(", ")}`);
  }

  // ---- before the handoff commits: the launcher takes its own result, the successor does not get it again ----
  const a = await launch("before", 2);
  await until(() => askedInLauncher("before") > 0);
  await idle(a);
  const a2 = await handoff(a);
  await sleep(3000);
  check("before: the result is not repeated in the successor", (await results_(a2)).length === 0, JSON.stringify(await results_(a2)));
  check("before: the record is a `shell` result with a jobID", (await results_(a)).some((r) => typeof r.metadata.jobID === "string"), JSON.stringify((await results_(a)).map((r) => r.metadata)));

  // ---- during ----
  const b = await launch("during", 8);
  let release;
  let held = false;
  hold = () => new Promise((r) => ((held = true), (release = r)));
  const started = handoff(b);
  await until(() => held, 30_000);
  hold = null;
  const landed = await until(async () => (await results_(b)).length > 0, 30_000);
  check("during: the command finished while the handoff was still committing", landed);
  await sleep(2000);
  release();
  await expectDelivered("during", "during", b, await started);

  // ---- after ----
  const c = await launch("after", 10);
  const c2 = await handoff(c);
  check("after: the command was still running when the handoff committed", (await results_(c)).length === 0);
  await expectDelivered("after", "after", c, c2);

  // ---- after two handoffs in a row ----
  const d = await launch("twice", 20);
  const d3 = await handoff(await handoff(d));
  check("twice: the command was still running after the second handoff", (await results_(d)).length === 0);
  await expectDelivered("twice", "twice", d, d3);

  // ---- the stream drops while the successor is being created, and is back before the handoff commits or rolls back ----
  const listen = () => new Promise((resolve) => (stopEvents = oc.subscribeEvents((raw) => engine.observeRaw(raw), { onConnect: () => resolve(engine.relayMissedShellResults()) })));
  /** `sid`'s handoff parked before the successor exists; its command ends unheard; the stream is back. `settle(error?)` lets it go on. */
  async function cutDuringCreation(tag, sid, start) {
    let settle;
    holdCreate = () => new Promise((resolve, reject) => (settle = (error) => (error ? reject(error) : resolve())));
    const started = start(sid);
    await until(() => settle, 30_000);
    holdCreate = null;
    stopEvents();
    check(`${tag}: the command was still running when the stream dropped`, (await results_(sid)).length === 0);
    check(`${tag}: it finished while the successor was being created`, await until(async () => (await results_(sid)).length > 0, 30_000));
    await sleep(2000);
    await listen();
    return { settle, started };
  }

  const f = await launch("cut", 8);
  const cut = await cutDuringCreation("cut", f, handoff);
  cut.settle();
  await expectDelivered("cut", "cut", f, await cut.started);

  const g = await launch("rolled", 8);
  const rolled = await cutDuringCreation("rolled", g, async (sessionId) => {
    const r = await engine.create({ sessionId, trigger: "agent", action: "suggest", body: TEMPLATE_HEADINGS.map((h) => `## ${h}\nnothing`).join("\n\n") });
    return engine.start(r.id, { how: "clear", disposition: "send" });
  });
  check("rolled: the old chat is held while the handoff is starting", askedInLauncher("rolled") === 0, `${askedInLauncher("rolled")} request(s)`);
  rolled.settle(Object.assign(new Error("refused"), { status: 400 }));
  check("rolled: the handoff rolled back", (await rolled.started).state === "failed");
  await until(() => askedInLauncher("rolled") > 0, 30_000);
  await idle(g);
  await sleep(3000);
  check("rolled: the old chat runs on the result exactly once", askedInLauncher("rolled") === 1, `${askedInLauncher("rolled")} request(s)`);
  check("rolled: no other chat is given it", !givenElsewhere("rolled"));

  // ---- the command ends while the box isn't listening (a restart): only the reconnect's scan can find it ----
  const e = await launch("unheard", 8);
  const e2 = await handoff(e);
  stopEvents();
  await until(async () => (await results_(e)).length > 0, 30_000);
  await idle(e);
  check("unheard: nothing relayed it while nobody listened", (await results_(e2)).length === 0);
  await engine.relayMissedShellResults();
  await expectDelivered("unheard", "unheard", e, e2);

  // ---- one press: the box waits for a quiet chat, writes and switches; nothing sent meanwhile is held back ----
  const press = (sessionId) => engine.create({ sessionId, trigger: "button", action: "suggest", start: true });
  const textsIn = async (sid, needle) => (await oc.listRawTimeline(sid)).filter((r) => r.type !== "assistant" && JSON.stringify(r).includes(needle)).length;
  /** A press on `sid` parked in its first writing; `write()` lets it go on, `write(error)` fails it. */
  async function pressAndHold(sid) {
    let write;
    let asked = false;
    const written = new Promise((resolve, reject) => (write = (error) => (error ? reject(error) : resolve())));
    written.catch(() => {});
    writes = 0;
    holdWrite = () => ((asked = true), written);
    const rec = await press(sid);
    await until(() => asked, 30_000);
    return { rec, write: (error) => ((holdWrite = error ? holdWrite : null), write(error)) };
  }
  async function switched(rec, sid) {
    await until(() => engine.successorOf(sid), 60_000);
    const out = engine.get(rec.id);
    check(`press ${sid.slice(-6)}: the handoff switched`, out.state === "committed", `${out.state} ${out.reason ?? ""}`);
    led.add(out.successorId);
    await idle(out.successorId);
    return out;
  }

  const p1 = await launch("clean", 1);
  await until(() => askedInLauncher("clean") > 0);
  await idle(p1);
  writes = 0;
  const clean = await switched(await press(p1), p1);
  check("clean: written once (writing adds nothing to the chat's history)", writes === 1, `${writes}`);
  check("clean: the new chat opens with the handoff message, once", (await oc.listRawTimeline(clean.successorId, { type: "user" })).filter((r) => r.id === clean.messageId).length === 1);

  const p2 = await launch("wshell", 8);
  const h2 = await pressAndHold(p2);
  check("wshell: the command finished while the handoff was being written", await until(async () => (await results_(p2)).length > 0, 30_000));
  await until(() => askedInLauncher("wshell") > 0, 30_000);
  await idle(p2);
  h2.write();
  const o2 = await switched(h2.rec, p2);
  check("wshell: the old chat ran on the result exactly once", askedInLauncher("wshell") === 1, `${askedInLauncher("wshell")}`);
  check("wshell: the stale text was written again", writes === 2, `${writes}`);
  check("wshell: the result is not repeated in the new chat", (await results_(o2.successorId)).length === 0);

  const p3 = await launch("wsend", 1);
  await until(() => askedInLauncher("wsend") > 0);
  await idle(p3);
  const h3 = await pressAndHold(p3);
  const sent = await engine.admitPrompt({ sessionId: p3, text: "SENT-DURING-WRITING", messageID: "msg_sentwhilewriting000001", delivery: "queue" });
  check("wsend: a message goes to the old chat at once", sent.deliveredTo === p3 && !sent.held, JSON.stringify(sent));
  await until(async () => (await textsIn(p3, "SENT-DURING-WRITING")) > 0, 30_000);
  await idle(p3);
  h3.write();
  const o3 = await switched(h3.rec, p3);
  check("wsend: the message is in the old chat once and not in the new one", (await textsIn(p3, "SENT-DURING-WRITING")) === 1 && (await oc.listRawTimeline(o3.successorId, { type: "user" })).every((r) => r.id !== "msg_sentwhilewriting000001"));
  check("wsend: written again", writes === 2, `${writes}`);

  const report = (id) => ({ id, text: `REPORT-${id}`, description: "Task", metadata: { source: "delegate" }, delivery: "queue", resume: true });
  const p4 = await launch("wreport", 1);
  await until(() => askedInLauncher("wreport") > 0);
  await idle(p4);
  const h4 = await pressAndHold(p4);
  await engine.admitSynthetic(p4, report("msg_reportheld0000000000001"));
  check("wreport: a box result is not posted during the writing", (await textsIn(p4, "REPORT-msg_reportheld0000000000001")) === 0);
  h4.write();
  const o4 = await switched(h4.rec, p4);
  const landedNew = await until(async () => (await textsIn(o4.successorId, '"REPORT-msg_reportheld0000000000001"')) === 1, 30_000);
  check("wreport: at the switch it is delivered to the new chat once, never to the old", landedNew && (await textsIn(p4, "REPORT-msg_reportheld0000000000001")) === 0);

  const p5 = await launch("wfail", 1);
  await until(() => askedInLauncher("wfail") > 0);
  await idle(p5);
  const h5 = await pressAndHold(p5);
  await engine.admitSynthetic(p5, report("msg_reportrolled00000000001"));
  h5.write(new Error("the model is down"));
  const back = await until(async () => (await textsIn(p5, '"REPORT-msg_reportrolled00000000001"')) === 1, 60_000);
  holdWrite = null;
  check("wfail: a writing that fails gives the box result back to the old chat", back && engine.get(h5.rec.id).state === "failed", engine.get(h5.rec.id).state);
} finally {
  stopEvents();
  await sb.stop().catch(() => {});
  await mock.close().catch(() => {});
  box.close();
  rmSync(stateHome, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
