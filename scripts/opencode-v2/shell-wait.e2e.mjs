#!/usr/bin/env node
// A long foreground shell wait must not hold a turn of a chat the lead leads (lib/shellWait.ts), on the REAL pinned OpenCode V2 binary,
// no API spend. Takes about 6 minutes (one check waits out a limit just over 5 minutes):
//
//   node scripts/opencode-v2/shell-wait.e2e.mjs
//
// The sandbox loads the REAL plugin; a small stand-in for manta-server answers the tool-set question (which sessions are led) and a scripted
// stand-in for the model (mock-anthropic.mjs) calls the built-in `shell` tool once, then answers. What the "model" is sent, and when, is
// read from the mock: that the call returns at once, that a message queued behind it is taken next, that the command's result arrives
// afterwards, and that the requested limit still ends a command that was moved to the background.
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode and manta-server are never contacted.

import { createCheck, sandboxClient } from "./probe-kit.mjs";
import { sleep, startLedBox, startShellSandbox } from "./shell-kit.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const { results, check } = createCheck();

const { led, box } = await startLedBox();

let CALL = null; // the input of the one shell call of the session under test
let SEEN = []; // every model request: { at, text } of its whole message history
const mock = await startMockAnthropic({
  decideFn: (body) => {
    const tools = (body.tools ?? []).map((t) => t.name);
    if (!tools.includes("shell")) return { kind: "text", text: "no tools" };
    const text = JSON.stringify(body.messages ?? []);
    SEEN.push({ at: Date.now(), text });
    return text.includes('"tool_result"') ? { kind: "text", text: "done" } : { kind: "tool", name: "shell", input: CALL };
  },
});
const oc = await import("../../src/server/opencode.mjs");
const { sb, connect } = await startShellSandbox({ mock, box });
try {
  connect(oc);
  const { api } = sandboxClient(sb);
  const until = async (test, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
      const hit = SEEN.find(test);
      if (hit) return hit;
    }
    return null;
  };

  /** A session makes the call `input`; a second message is queued behind it as soon as the call has been asked for. */
  async function start(title, isLed, input) {
    CALL = input;
    SEEN = [];
    const sess = await oc.createSession({ directory: sb.projectDir, title, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, agent: "build" });
    if (isLed) led.add(sess.id);
    const started = Date.now();
    await api("POST", `/api/session/${sess.id}/prompt`, { text: "go" });
    await until(() => true, 30_000);
    await api("POST", `/api/session/${sess.id}/prompt`, { text: "QUEUED-MESSAGE", delivery: "queue" });
    return started;
  }
  const CMD = (s) => `sleep ${s}; echo CI-RESULT-$((40+2))`;

  // ---- led: the call returns at once, the queued message is next, the result comes afterwards ----
  let started = await start("led", true, { command: CMD(20), timeout: 600_000 });
  const returned = await until((r) => r.text.includes('"tool_result"'), 15_000);
  check("led: the call returns at once (the model is asked again long before the 20 s command ends)", returned && returned.at - started < 15_000, `${returned?.at - started} ms`);
  check("led: what it returned says the command is in the background", returned?.text.includes("moved to the background"), returned?.text.slice(-600));
  const queued = await until((r) => r.text.includes("QUEUED-MESSAGE"), 15_000);
  check("led: the queued message is taken next, before the command has finished", queued && !queued.text.includes("CI-RESULT-42"), queued?.text.slice(-600) ?? "never taken");
  const result = await until((r) => r.text.includes("CI-RESULT-42"), 60_000);
  check("led: the command's result arrives afterwards, by itself", result && queued && result.at > queued.at, result?.text.slice(-600) ?? "never arrived");

  // ---- not led: untouched ----
  started = await start("task", false, { command: CMD(15), timeout: 600_000 });
  const after = await until((r) => r.text.includes('"tool_result"'), 60_000);
  check("not led: the call stays in the turn and returns the command's own output", after && after.at - started >= 15_000 && after.text.includes("CI-RESULT-42") && !after.text.includes("moved to the background"), `${after?.at - started} ms ${after?.text.slice(-400)}`);
  await until((r) => r.text.includes("QUEUED-MESSAGE"), 30_000);

  // ---- the limit still applies to a command moved to the background ----
  console.log("  … waiting out a 301 s limit");
  started = await start("limit", true, { command: "sleep 900; echo NEVER-$((1+1))", timeout: 301_000 });
  const killed = await until((r) => r.text.includes("Command exceeded timeout of 301000 ms"), 360_000);
  check("led: a command moved to the background is still ended by the limit it asked for", killed && killed.at - started >= 300_000 && !killed.text.includes("NEVER-2"), killed ? `${killed.at - started} ms` : "still running after 360 s");
} finally {
  await sb.stop().catch(() => {});
  await mock.close().catch(() => {});
  box.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
