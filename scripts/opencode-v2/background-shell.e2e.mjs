#!/usr/bin/env node
// Live probe: a background job whose agent puts a shell command in the background (`background: true`) and ends its turn
// is NOT finished while that command runs — against the REAL pinned OpenCode V2 binary, a scripted stand-in for the model
// and the production client + completion rule (src/server/opencode.mjs, delegate.mjs `settleV2Job`).
//
//   node scripts/opencode-v2/background-shell.e2e.mjs [path-to-opencode-2.0.30]   (default: the cached pinned binary)
//
// It pins the facts the rule rests on (tracker #9): the shape of the backgrounded tool block, `GET /api/shell`, the result
// `synthetic` opencode posts into the same session when the command ends, and that it wakes the session for a turn that
// reads it. Only a sandbox is used (own port / password / HOME): the live opencode (:4096) is never contacted.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const SLEEP_SECONDS = 8;
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The scripted model: first it starts the long command in the background; after the tool result it says it is waiting;
// once the shell's result message is in the conversation it reports from it.
const decideFn = (body) => {
  const text = JSON.stringify(body.messages ?? []);
  const toolNames = (body.tools ?? []).map((t) => t.name);
  const bash = toolNames.find((n) => /^(bash|shell)$/i.test(n));
  if (text.includes("<shell ")) return { kind: "text", text: "REPORT: the suite passed (read from the command's result)" };
  if (text.includes("tool_result") || text.includes('"type":"tool_result"')) return { kind: "text", text: "running on the VM, I'll report" };
  return { kind: "tool", name: bash, input: { command: `sleep ${SLEEP_SECONDS}; echo suite-passed`, description: "the suite", background: true } };
};

const mock = await startMockAnthropic({ decideFn });
const binary = process.argv[2] ?? (await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }));
const sb = await startSandbox({
  binary,
  dirs: ["repo"],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock" },
});
process.env.MANTA_OPENCODE_PASSWORD = sb.password;
const oc = await import("../../src/server/opencode.mjs");
const delegate = await import("../../src/server/delegate.mjs");
oc._setApiBase(sb.url);

try {
  const repo = sb.dirs.repo;
  const session = await oc.createSession({ directory: repo, permission: [{ permission: "*", pattern: "**", action: "allow" }] });
  const submittedAt = Date.now();
  await oc.sendPrompt({ sessionId: session.id, text: "Run the suite", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, messageID: "msg_open_probe" });

  // a hand-made record of the job over that session, in a throwaway store
  const jobs = [
    {
      id: "probe0001",
      name: "probe",
      prompt: "Run the suite",
      parentSessionID: null,
      parentDirectory: repo,
      executionDirectory: repo,
      childSessionID: session.id,
      origin: "delegate",
      status: "running",
      engine: "v2",
      completionOwner: "manta",
      attempt: 1,
      launchState: "running",
      startedAt: submittedAt,
      submittedAt,
      completionMessageId: null,
      completionDelivery: null,
      launch: { text: "Run the suite", model: null, messageId: "msg_open_probe" },
    },
  ];
  const deps = {
    load: async () => jobs.map((j) => structuredClone(j)),
    save: async (next) => jobs.splice(0, jobs.length, ...next.map((j) => structuredClone(j))),
    publish: () => {},
    readSession: (sid) => oc.readSession(sid),
    listActiveIds: () => oc.listActiveSessionIds(),
    listChildSessions: (sid) => oc.listChildSessions(sid),
    listRawTimeline: (sid, o) => oc.listRawTimeline(sid, o),
    listInbox: (sid) => oc.listInbox(sid),
    listShells: (a) => oc.listShells(a),
    removeShell: (a) => oc.removeShell(a),
    listMessages: (sid) => oc.listMessages(sid),
    listPermissions: (sid) => oc.listPermissions(sid),
    listQuestions: (sid) => oc.listQuestions(sid),
    postSynthetic: async () => {},
    deliver: async () => ({ delivered: true }),
    isCtoConversationSession: async () => false,
    clearProgress: async () => {},
    openCommandWindows: () => [],
    listProjects: async () => [],
    killWindow: async () => {},
    replacementChain: (sid) => [sid],
    sessionExists: (sid) => oc.sessionExists(sid),
    oc: {},
  };

  // 1. the turn that starts the command ends quickly (the command keeps running for SLEEP_SECONDS)
  let startedAt = 0;
  let listed = [];
  let reasons = [];
  const t0 = Date.now();
  let final = null;
  while (Date.now() - t0 < 90_000) {
    const r = await delegate.settleV2Job(jobs[0], deps);
    const tag = r.settled ? "settled" : r.reason;
    if (reasons.at(-1) !== tag) {
      reasons.push(tag);
      console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] settle → ${JSON.stringify(r)}`);
    }
    if (!startedAt && r.reason === "background-shell") {
      startedAt = Date.now();
      listed = await oc.listShells({ directory: repo });
    }
    if (r.settled) {
      final = r;
      break;
    }
    await sleep(500);
  }

  check("while the command runs the job is held open (reason background-shell), not finished by the turn's end", reasons.includes("background-shell"), JSON.stringify(reasons));
  check("the job is held for about the command's own length, not released at the turn's end", startedAt > 0 && Date.now() - startedAt > (SLEEP_SECONDS - 3) * 1000, `held ${startedAt ? ((Date.now() - startedAt) / 1000).toFixed(1) : "never"}s`);
  check("then the job finishes `done`", final?.settled === true && jobs[0].status === "done", JSON.stringify({ final, status: jobs[0].status }));
  check("its result is the WOKEN turn's report, read from the command's result — not 'running on the VM, I'll report'", /REPORT: the suite passed/.test(jobs[0].result ?? ""), JSON.stringify(jobs[0].result));

  check("GET /api/shell lists the running command with the session that started it (what Stop uses to find a job's own)", listed.length === 1 && listed[0].status === "running" && listed[0].sessionID === session.id, JSON.stringify(listed));

  // 2. the facts the rule reads, from the real timeline
  const assistants = await oc.listRawTimeline(session.id, { type: "assistant" });
  const blocks = assistants.flatMap((a) => (a.content ?? []).filter((b) => b.type === "tool" && b.state?.metadata?.shellID));
  const bg = blocks[0];
  check("the backgrounded tool block carries metadata.shellID and a `completed` state with metadata.status 'running'", bg && bg.state.status === "completed" && bg.state.metadata.status === "running", JSON.stringify(bg?.state ?? null).slice(0, 400));
  check("…and input.background === true", bg?.state?.input?.background === true, JSON.stringify(bg?.state?.input ?? null));
  const synth = (await oc.listRawTimeline(session.id, { type: "synthetic" })).filter((r) => r.metadata?.shellID === bg?.state?.metadata?.shellID);
  check("opencode posted ONE result synthetic into the same session, keyed by metadata.shellID, state 'completed'", synth.length === 1 && synth[0].metadata.state === "completed", JSON.stringify(synth.map((s) => s.metadata)));
  const woken = mock.requests.filter((r) => JSON.stringify(r.body.messages).includes("<shell "));
  check("the result woke the session for a model turn that saw it", woken.length >= 1);
  // 3. Stop: a second job's command is terminated through the production client (what stopJob / a time-limit end do)
  const second = await oc.createSession({ directory: repo, permission: [{ permission: "*", pattern: "**", action: "allow" }] });
  await oc.sendPrompt({ sessionId: second.id, text: "Run the suite again", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, messageID: "msg_open_probe2" });
  let live = [];
  for (let i = 0; i < 40 && live.length === 0; i++) {
    await sleep(250);
    live = (await oc.listShells({ directory: repo })).filter((x) => x.sessionID === second.id && x.status === "running");
  }
  check("a second session's command shows up as running", live.length === 1, JSON.stringify(live));
  await oc.removeShell({ shellID: live[0].id, directory: repo });
  const after = (await oc.listShells({ directory: repo })).filter((x) => x.id === live[0].id && x.status === "running");
  check("removeShell terminates it (no longer running)", after.length === 0, JSON.stringify(after));
  await oc.removeShell({ shellID: live[0].id, directory: repo }).then(
    () => check("removing a shell that is already gone is not an error", true),
    (e) => check("removing a shell that is already gone is not an error", false, String(e?.message ?? e)),
  );
  console.log(`  [info] model requests: ${mock.requests.length}; shell metadata: ${JSON.stringify(synth[0]?.metadata ?? null)}`);
} finally {
  await sb.stop();
  await mock.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(failed === 0 ? `\nall ${results.length} checks passed` : `\n${failed} of ${results.length} checks FAILED`);
process.exit(failed === 0 ? 0 : 1);
