#!/usr/bin/env node
// receipt-e2e.mjs — the background receipt engine against a REAL pinned OpenCode V2 binary in a throwaway sandbox, with the
// model scripted (mock-anthropic: no API key, no cost). The REAL parts: the opencode HTTP client (src/server/opencode.mjs:
// sendPrompt with delivery "queue" and a pre-minted message id, postSynthetic, readMessageFact), V2's inbox and message
// store, and the background engine over a real SQLite file. The ONLY fakes are the model and the lead classification.
//
//   node scripts/background/receipt-e2e.mjs
//
// SAFETY: only the sandbox (own port, random password, own HOME/XDG) is used; the live opencode (:4096) and manta-server
// (:8787) are never contacted (the client is pointed at the sandbox with _setApiBase).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "../opencode-v2/fetch-binary.mjs";
import { startSandbox } from "../opencode-v2/sandbox.mjs";
import { startMockAnthropic } from "../opencode-v2/mock-anthropic.mjs";
import { createChecker } from "../opencode-v2/smoke-check.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
const { results, check } = createChecker();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = (v) => JSON.stringify(v, (k, x) => (k === "envelope" || k === "payload_hash" || k === "content_hash" ? undefined : x))?.slice(0, 1200);

const mock = await startMockAnthropic({});
const sb = await startSandbox({
  binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
  dirs: ["repo"],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock" },
});
console.log(`[sandbox] ${sb.url}`);
process.env.MANTA_OPENCODE_PASSWORD = sb.password;
const oc = await import(join(ROOT, "src/server/opencode.mjs"));
oc._setApiBase(sb.url);
const { createBackgroundStore } = await import(join(ROOT, "src/server/background/store.mjs"));
const { createBackgroundEngine } = await import(join(ROOT, "src/server/background/engine.mjs"));

const tmp = mkdtempSync(join(tmpdir(), "background-e2e-"));
const dbPath = join(tmp, "background", "state.sqlite");
const busy = new Set();
const engines = [];
// Stands in for the server's lifecycle tap: the real manta-server feeds opencode's idle events to `engine.observeEvent`
// (index.mjs), and the 30 s sweep is the backstop. The harness has no event stream, so a busy→idle transition seen by the
// poll is delivered the same way.
const poll = setInterval(async () => {
  try {
    const active = new Set(await oc.listActiveSessionIds());
    const wasBusy = [...busy];
    busy.clear();
    for (const s of active) busy.add(s);
    for (const sid of wasBusy) {
      if (active.has(sid)) continue;
      for (const e of engines) e.observeEvent({ type: "session.idle", properties: { sessionID: sid } });
    }
  } catch {
    /* the next tick asks again */
  }
}, 150);

const sessions = [];
const newSession = async () => {
  const s = await oc.createSession({ directory: sb.dirs.repo });
  sessions.push(s.id);
  return s.id;
};
const until = async (label, pred, ms = 60_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await pred()) return true;
    await sleep(150);
  }
  check(`(timeout) ${label}`, false);
  return false;
};
const idle = (sid) => async () => (await oc.getSessionStatus(sid)) === "idle";
const userTexts = async (sid) => (await oc.listMessages(sid)).filter((m) => m.info.role === "user").map((m) => ({ id: m.info.id, text: m.parts.map((p) => p.text ?? "").join("") }));

function makeEngine(over = {}) {
  const store = over.store ?? createBackgroundStore({ path: dbPath, warn: () => {} });
  const sent = [];
  const engine = createBackgroundEngine({
    store,
    warn: (...a) => process.env.E2E_VERBOSE && console.log("[engine]", ...a),
    classify: async () => "led",
    resolveTarget: (s) => ({ target: s, fenced: false }),
    isBusy: (s) => busy.has(s),
    noteSent: (s) => busy.add(s),
    send: async (args) => {
      sent.push(args.messageID);
      const r = await (over.send ?? oc.sendPrompt)({ ...args, model: MODEL });
      return r;
    },
    sendSynthetic: (s, body) => oc.postSynthetic(s, body),
    readMessage: (s, id) => oc.readMessageFact(s, id),
    publish: () => {},
    ...over.deps,
  });
  engines.push(engine);
  return { engine, store, sent };
}

try {
  // ---------------------------------------------------------------- 1. delivery and strict confirmation
  console.log("\n[1] accept → drain → queued prompt under a pre-minted id → confirmed by a strict read");
  const s1 = await newSession();
  const a = makeEngine();
  const r1 = await a.engine.accept({ sessionId: s1, origin: "webhook", sourceRef: "hook1", eventKey: "post-1", text: "Reply with exactly these words: bg ok one" });
  check("accept returns ok and an id only after commit", r1.ok === true && typeof r1.id === "string", j(r1));
  await a.engine.drainChain(a.store.get(r1.id).chain_root);
  const row1 = a.store.get(r1.id);
  check("the receipt is posted with the minted message id", row1.state === "posted" && /^msg_/.test(row1.message_id), j(row1));
  await until("turn 1 complete", idle(s1));
  const t1 = await userTexts(s1);
  check("the message is in the transcript exactly once under that id", t1.filter((m) => m.id === row1.message_id).length === 1 && t1.find((m) => m.id === row1.message_id)?.text.includes("bg ok one"), j(t1));
  const fact1 = await oc.readMessageFact(s1, row1.message_id);
  check("readMessageFact: found with kind user and the same text", fact1.state === "found" && fact1.kind === "user" && fact1.text?.includes("bg ok one"), j(fact1));
  const absent = await oc.readMessageFact(s1, "msg_does-not-exist-0000");
  check("readMessageFact: an id that was never sent is definitively missing", absent.state === "missing", j(absent));

  // ---------------------------------------------------------------- 2. lost response, same id
  console.log("\n[2] a response lost after the box accepted: reconciled by id, never sent twice");
  const s2 = await newSession();
  let calls = 0;
  const b = makeEngine({
    send: async (args) => {
      calls++;
      await oc.sendPrompt(args);
      if (calls === 1) throw new Error("response lost (injected)");
    },
  });
  const r2 = await b.engine.accept({ sessionId: s2, origin: "peer", sourceRef: "p", eventKey: "p-1", text: "Reply with exactly these words: bg ok two" });
  await b.engine.drainChain(b.store.get(r2.id).chain_root);
  let row2 = b.store.get(r2.id);
  check("after the lost answer the receipt is sending/unconfirmed, not posted and not failed", row2.state === "sending" && row2.reason === "unconfirmed", j(row2));
  b.store.defer({ id: r2.id, reason: "unconfirmed", dueAt: 0, state: "sending" });
  await b.engine.drainChain(row2.chain_root);
  row2 = b.store.get(r2.id);
  check("the next pass found it by id: posted, one send only", row2.state === "posted" && calls === 1, `${j(row2)} calls=${calls}`);
  await until("turn 2 complete", idle(s2));
  check("exactly one user message with that id in the session", (await userTexts(s2)).filter((m) => m.id === row2.message_id).length === 1);

  // ---------------------------------------------------------------- 3. a running turn: the idle gate and the inbox
  console.log("\n[3] a running turn: nothing is sent into it; a queued message is the box's inbox, not proof");
  mock.setDelay(4000);
  const s3 = await newSession();
  await oc.sendPrompt({ sessionId: s3, text: "Reply with exactly these words: bg first turn", model: MODEL });
  await until("the first turn is running", () => busy.has(s3));
  const c = makeEngine();
  const r3 = await c.engine.accept({ sessionId: s3, origin: "plugin", sourceRef: "cap1", eventKey: "cap1", text: "Reply with exactly these words: bg ok three" });
  await c.engine.drainChain(c.store.get(r3.id).chain_root);
  check("while the chat runs nothing is sent and the receipt says busy", c.sent.length === 0 && c.store.get(r3.id).reason === "busy", j(c.store.get(r3.id)));
  // what does V2 say about a message queued behind a running turn? (the answer decides how "posted" is read)
  const probeId = "msg_e2e-inbox-probe";
  await oc.sendPrompt({ sessionId: s3, text: "Reply with exactly these words: bg probe", model: MODEL, messageID: probeId, delivery: "queue" });
  const probe = await oc.readMessageFact(s3, probeId);
  console.log(`  observed: a queued message read straight after the post is ${j(probe)}`);
  check("a queued message is found or in the inbox, never missing or unknown", probe.state === "found" || probe.state === "inbox", j(probe));
  mock.setDelay(0);
  await until("turn 3 complete", idle(s3), 90_000);
  // the idle event (fed by the poll above, as the server's lifecycle tap feeds the real engine) wakes the waiting chain
  await until("the idle event delivered the waiting receipt", () => c.store.get(r3.id).state === "posted", 30_000);
  check("after the turn the waiting receipt is delivered and posted", c.store.get(r3.id).state === "posted", j(c.store.get(r3.id)));
  await until("turn 3b complete", idle(s3), 90_000);
  const t3 = await userTexts(s3);
  const iFirst = t3.findIndex((m) => m.text.includes("bg first turn"));
  const iBg = t3.findIndex((m) => m.id === c.store.get(r3.id).message_id);
  check("order: the running turn's own prompt precedes the background message", iFirst >= 0 && iBg > iFirst, j(t3.map((m) => m.text)));

  // ---------------------------------------------------------------- 4. a task result as a synthetic
  console.log("\n[4] a task result: a synthetic under the delegate's own id");
  const s4 = await newSession();
  const d = makeEngine();
  const synthetic = { id: "msg_e2e-job-result-1", text: "Reply with exactly these words: bg job result", description: "A task", metadata: { source: "subagent", manta: { jobId: "job-e2e" } }, delivery: "queue", resume: true };
  const sendIt = () => oc.postSynthetic(s4, synthetic);
  const res4 = await d.engine.postJobResult(s4, synthetic, sendIt);
  const row4 = d.store.byUkey("job|msg_e2e-job-result-1");
  check("the mirrored receipt is posted under the job's completion id", row4?.state === "posted" && row4.message_id === synthetic.id, j({ res4, row4 }));
  const fact4 = await oc.readMessageFact(s4, synthetic.id);
  console.log(`  observed: the synthetic reads as ${j(fact4)}`);
  check("readMessageFact finds the synthetic", fact4.state === "found" && fact4.kind === "synthetic", j(fact4));
  const again = await d.engine.postJobResult(s4, synthetic, sendIt);
  check("the owner's retry is a duplicate: not posted twice", again.duplicate === true);
  await until("turn 4 complete", idle(s4));

  // ---------------------------------------------------------------- 5. a cancelled schedule never reaches the chat
  console.log("\n[5] a cancelled schedule: its waiting firings never reach the conversation");
  mock.setDelay(3000);
  const s5 = await newSession();
  await oc.sendPrompt({ sessionId: s5, text: "Reply with exactly these words: bg running", model: MODEL });
  await until("the turn is running", () => busy.has(s5));
  const e = makeEngine();
  const sched = (minute) => ({ sessionId: s5, origin: "schedule", sourceRef: "jobS", eventKey: `jobS:1:${minute}`, text: "Reply with exactly these words: bg scheduled check", schedule: { id: "jobS", createdAt: 1, minute, recurring: true } });
  const q1 = await e.engine.accept(sched("m1"));
  const q2 = await e.engine.accept(sched("m2"));
  check("the second identical waiting firing folded into the first", e.store.get(q2.id).leader_id === q1.id, j(e.store.get(q2.id)));
  e.engine.cancelSchedule({ jobId: "jobS", createdAt: 1 });
  mock.setDelay(0);
  await until("turn 5 complete", idle(s5), 90_000);
  await e.engine.drainChain(e.store.get(q1.id).chain_root);
  await sleep(500);
  check("both receipts are cancelled and nothing was sent", e.store.get(q1.id).state === "cancelled" && e.store.get(q2.id).state === "cancelled" && e.sent.length === 0);
  check("the transcript holds only the running turn's prompt", (await userTexts(s5)).every((m) => !m.text.includes("scheduled check")));
  const late = await e.engine.accept(sched("m3"));
  check("a stale arrival after the cancellation settles cancelled too", e.store.get(late.id).state === "cancelled");

  // ---------------------------------------------------------------- 6. a dead destination
  console.log("\n[6] a deleted conversation: the input fails visibly as an orphan, it is not lost or redirected");
  const s6 = await newSession();
  const f = makeEngine();
  await oc.deleteSessionRaw(s6);
  const r6 = await f.engine.accept({ sessionId: s6, origin: "plugin", sourceRef: "cap6", eventKey: "cap6", text: "Reply with exactly these words: bg orphan" });
  await f.engine.drainChain(f.store.get(r6.id).chain_root);
  const row6 = f.store.get(r6.id);
  console.log(`  observed: ${j({ state: row6.state, reason: row6.reason, orphan: row6.orphan })}`);
  check("failed / target-gone / orphan", row6.state === "failed" && row6.reason === "target-gone" && row6.orphan === 1, j(row6));

  // ---------------------------------------------------------------- 7. restart
  console.log("\n[7] a restart: an owed receipt survives and is delivered by the next process");
  mock.setDelay(3000);
  const s7 = await newSession();
  await oc.sendPrompt({ sessionId: s7, text: "Reply with exactly these words: bg running again", model: MODEL });
  await until("the turn is running", () => busy.has(s7));
  const g1 = makeEngine();
  const r7 = await g1.engine.accept({ sessionId: s7, origin: "webhook", sourceRef: "h7", eventKey: "post-7", text: "Reply with exactly these words: bg ok seven" });
  g1.engine.stop();
  g1.store.close(); // the process "dies" with the receipt waiting
  mock.setDelay(0);
  await until("turn 7 complete", idle(s7), 90_000);
  const g2 = makeEngine();
  await g2.engine.start();
  await until("the new process delivered it", () => g2.store.get(r7.id)?.state === "posted", 30_000);
  check("posted by the second process, sent once", g2.store.get(r7.id).state === "posted" && g2.sent.length === 1, j(g2.store.get(r7.id)));
  await until("turn 7b complete", idle(s7), 90_000);
  check("one message with that id in the transcript", (await userTexts(s7)).filter((m) => m.id === g2.store.get(r7.id).message_id).length === 1);
} catch (e) {
  check("e2e ran to completion", false, e?.stack ?? String(e));
} finally {
  clearInterval(poll);
  await sb.stop();
  await mock.close();
  rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
