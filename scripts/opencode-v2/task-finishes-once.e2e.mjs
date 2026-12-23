#!/usr/bin/env node
// A task is finished when its work is (#323): its chat gets ONE result, the final one, also when a command reaches its time limit (OpenCode
// 2.6.7 moves it to the background where 2.0.30 stopped it), when it starts a command in the background, and when a subagent of it has a
// command of its own running. And a task still can't start subagents of its own unless the user's config says so (2.6.7 raised the default).
// The REAL pinned OpenCode binary, delegate engine and job store, with the config a box gets; a scripted model, no API spend.
//
//   node scripts/opencode-v2/task-finishes-once.e2e.mjs
//
// Takes about three minutes. SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG).

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { createCheck } from "./e2e-check.mjs";
import { sleep } from "./shell-kit.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { ocReadDeps } from "./oc-read-deps.mjs";
import { MODES } from "../../src/server/autonomy.mjs";
import { mergeV2Config } from "../../src/server/upgradeV2Prepare.mjs";

const { results, check } = createCheck({ max: 1500 });
const MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
const SECONDS = 25; // how long each command runs

/** What the model was told by its tools, newest request. */
const toolResults = (body) => body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result");
const text = (t) => ({ kind: "text", text: t });
const tool = (name, input) => ({ kind: "tool", name, input });

const decideFn = (body) => {
  if (!(body.tools ?? []).length) return text("title");
  const all = JSON.stringify(body.messages);
  const first = JSON.stringify(body.messages[0]);
  const calls = toolResults(body).length;
  if (first.includes("HELPERWORK")) {
    if (calls === 0) return tool("shell", { command: `sleep ${SECONDS}; echo HW-PASS$((1+1))`, background: true });
    return text(all.includes("HW-PASS2") ? "HELPER-ANSWER" : "the helper's command is still running");
  }
  const scenario = /SCN-(\w+)/.exec(first)?.[1];
  if (scenario === "REFUSED") {
    if (calls === 0) return tool("subagent", { agent: "general", description: "helper", prompt: "HELPERWORK" });
    // at the depth limit 2.6.7 doesn't offer the task the tool at all
    const refused = /No tool named \\*"subagent|depth limit/.test(JSON.stringify(toolResults(body)));
    return text(refused ? "FINAL helper refused" : "FINAL helper started");
  }
  if (scenario === "HELPER") {
    if (calls === 0) return tool("subagent", { agent: "general", description: "helper", prompt: "HELPERWORK" });
    return text(all.includes("HELPER-ANSWER") ? "FINAL used HELPER-ANSWER" : "INTERIM waiting for the helper");
  }
  if (scenario === "TIMEOUT" || scenario === "BACKGROUND") {
    const how = scenario === "TIMEOUT" ? { timeout: 5000 } : { background: true };
    if (calls === 0) return tool("shell", { command: `sleep ${SECONDS}; echo TESTS-PASS$((1+1))`, ...how });
    return text(all.includes("TESTS-PASS2") ? "FINAL tests passed" : "INTERIM tests are still running");
  }
  return text("ok"); // the chat that gets the result
};

const mock = await startMockAnthropic({ decideFn });
const oc = await import("../../src/server/opencode.mjs");
const delegate = await import("../../src/server/delegate.mjs");
const { createJobLiveness } = await import("../../src/server/jobLiveness.mjs");

/** A box's merged config, with the model at the mock and every tool allowed; `experimental`: what the user set on top. */
const boxConfig = (experimental = {}) => {
  const config = JSON.parse(mergeV2Config(JSON.stringify({ experimental })).text);
  delete config.instructions;
  return { ...config, provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { "*": "allow" } };
};

/** Run `scenarios` as tasks on an OpenCode with this config. */
async function onBox(config, scenarios) {
  const sb = await startSandbox({ binary: await ensureBinary(), config, env: { ANTHROPIC_API_KEY: "mock" } });
  try {
    process.env.MANTA_OPENCODE_PASSWORD = sb.password;
    oc._setApiBase(sb.url);
    const repo = sb.projectDir;
    const jobsFile = join(mkdtempSync(join(tmpdir(), "finishes-once-jobs-")), "jobs.json");
    const windows = [];
    const posted = [];
    const engine = delegate.createDelegateEngine({
      redactText: async (t) => t,
      load: () => delegate.loadJobs(jobsFile),
      save: (jobs) => delegate.saveJobs(jobs, jobsFile),
      publish: () => {},
      liveness: createJobLiveness(),
      autonomyPolicy: async () => ({ ...MODES.balanced }),
      home: join(sb.root, "home"),
      listProjects: async () => [{ tmuxSession: "probe", defaultCwd: repo, windows: windows.map((w) => ({ ...w, paneCurrentPath: repo })) }],
      newWindow: async ({ existingSessionId }) => {
        const index = 10 + windows.length;
        windows.push({ index, opencodeSessionId: existingSessionId });
        return { sessionId: existingSessionId, windowIndex: index };
      },
      killWindow: async () => {},
      stampOwner: async () => {},
      getWindowOption: async () => "job",
      clearProgress: async () => {},
      readProgress: async () => null,
      listMessages: (sid) => oc.listMessages(sid),
      abortSession: (sid) => oc.abortSession(sid),
      rejectQuestion: (a) => oc.rejectQuestion(a),
      listQuestions: (sid) => oc.listQuestions(sid),
      listPermissions: (sid) => oc.listPermissions(sid),
      ...ocReadDeps(oc),
      listRunningShells: (directory) => oc.listRunningShells({ directory }),
      removeShell: (shell) => oc.removeShell(shell),
      cancelInboxItem: (sid, id) => oc.cancelInboxItem(sid, id),
      createChildSession: (i) => oc.createSession(i),
      moveSession: (sid, dir) => oc.moveSession(sid, dir),
      sendChildPrompt: (i) => oc.sendPrompt(i),
      sessionExists: (sid) => oc.sessionExists(sid),
      deliver: async () => undefined,
      postSynthetic: async (sid, body) => (posted.push({ sid, body }), oc.postSynthetic(sid, body)),
      openCommandWindows: () => [],
      oc,
    });
    for (const [scenario, final] of scenarios) {
      const chat = await oc.createSession({ directory: repo, model: MODEL });
      windows.push({ index: 100 + windows.length, opencodeSessionId: chat.id });
      const started = await engine.startJob({ prompt: `SCN-${scenario} go`, name: scenario.toLowerCase(), parentSessionID: chat.id, parentDirectory: repo, model: MODEL, permission: [{ permission: "*", pattern: "**", action: "allow" }] });
      if (!started.ok) throw new Error(`${scenario}: ${started.error}`);
      const results_ = () => posted.filter((p) => p.sid === chat.id);
      // wait past the command's end, so a second or a late result would show
      const until = Date.now() + (SECONDS + 20) * 1000;
      while (Date.now() < until) {
        await engine.reconcileV2();
        await sleep(1000);
      }
      const job = (await delegate.loadJobs(jobsFile)).find((j) => j.id === started.job.id);
      const got = results_().map((p) => JSON.stringify(p.body));
      check(`${scenario}: the task is done and its chat got one result, the final one`, job?.status === "done" && got.length === 1 && got[0].includes(final), JSON.stringify([job?.status, job?.error, got]));
      const own = (await oc.listRawTimeline(chat.id, { type: "synthetic" })).filter((r) => r.metadata?.source === "subagent" && !r.metadata?.manta); // (the box's own result carries `manta`)
      check(`${scenario}: nothing reached the chat from OpenCode itself`, own.length === 0, JSON.stringify(own));
    }
  } finally {
    await sb.stop().catch(() => {});
  }
}

try {
  await onBox(boxConfig(), [["REFUSED", "FINAL helper refused"], ["TIMEOUT", "FINAL tests passed"], ["BACKGROUND", "FINAL tests passed"]]);
  // a task only has a subagent where the user's own config allows that depth
  await onBox(boxConfig({ subagent_depth: 2 }), [["HELPER", "FINAL used HELPER-ANSWER"]]);
} catch (e) {
  check("ran to completion", false, e?.stack ?? e);
} finally {
  await mock.close();
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
