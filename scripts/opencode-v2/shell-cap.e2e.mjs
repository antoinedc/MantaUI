#!/usr/bin/env node
// Proof for token savings 6 (docs/superpowers/specs/2026-12-16-token-savings-wave1.md AC6.1–AC6.3), on the REAL pinned OpenCode V2
// binary, no API spend:
//
//   node scripts/opencode-v2/shell-cap.e2e.mjs
//
// Question: does the `manta` plugin's `execute.after` hook really change what the model is sent for a long shell result, once, for a
// session stamped `manta.shellCap: "on"`, and nothing for the others?
//
// How: the sandbox loads the REAL plugin (docs/opencode-plugins-v2/manta). A scripted stand-in for the model (mock-anthropic.mjs) calls
// the built-in `shell` tool with a command that prints ~60,000 characters with one failing test line in the middle, then answers. What
// the "model" is SENT (the tool_result in its next request) is read from the mock, what OpenCode STORED from the session's messages, and the
// full output from the path the note names. Sessions: stamped "on", stamped "off", and one with no stamp.
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode and manta-server are never contacted.

import { mkdir, readFile } from "node:fs/promises";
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

const FAIL_LINE = "FAIL src/parser.test.mjs > parses a nested list: expected 3, got 2";
// ~60,500 characters: 1,100 lines, the failing test on line 500 (about 27,000 characters in)
const BIG = `awk 'BEGIN{for(i=1;i<=1100;i++){ if(i==500) print "${FAIL_LINE}"; else printf "ok line %05d the quick brown fox jumps over the lazy dog ......\\n", i }}'`;
const SMALL = `awk 'BEGIN{for(i=1;i<=300;i++) printf "ok line %05d the quick brown fox jumps over the lazy dog ......\\n", i }'`; // ~17,000 characters

let SCRIPT = [];
const stepOf = (body) => {
  let n = 0;
  for (const m of body.messages ?? []) if (Array.isArray(m.content)) n += m.content.filter((c) => c.type === "tool_result").length;
  return n;
};
const decideFn = (body) => {
  const call = SCRIPT[stepOf(body)];
  if (!call) return { kind: "text", text: "done" };
  const name = (body.tools ?? []).map((t) => t.name).find((n) => /^shell$/.test(n));
  if (!name) return { kind: "text", text: "no shell tool" };
  return { kind: "tool", name, input: { command: call } };
};

const mock = await startMockAnthropic({ decideFn });
const oc = await import("../../src/server/opencode.mjs");
const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
const sb = await startSandbox({
  binary,
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", external_directory: "allow" }, agent: {} },
  plugins: [{ src: PLUGIN_DIR, name: "manta" }],
  env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: "http://127.0.0.1:9", MANTA_BOX_TOKEN: "ef12".repeat(8) },
});
try {
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  oc._setApiBase(sb.url);
  const cwd = sb.projectDir;
  await mkdir(join(cwd, "x"), { recursive: true });
  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };

  /** One session with the given stamp runs `commands` one after the other; what the model was sent for each, and what OpenCode stored. */
  async function run(arm, commands) {
    SCRIPT = commands;
    const before = mock.requests.length;
    const metadata = arm ? { manta: { shellCap: arm } } : undefined;
    const sess = await oc.createSession({ directory: cwd, title: `probe-${arm}`, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, agent: "build", ...(metadata ? { metadata } : {}) });
    await api("POST", `/api/session/${sess.id}/prompt`, { text: "go" });
    await Promise.race([api("POST", `/api/experimental/session/${sess.id}/wait`), new Promise((_, rej) => setTimeout(() => rej(new Error("turn timed out")), 90_000))]);
    const sent = [];
    for (const r of mock.requests.slice(before)) {
      const results = (r.body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : []));
      sent.push(results.map((c) => (typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join("\n"))));
    }
    const msgs = await oc.listMessages(sess.id, { limit: 200 });
    const parts = msgs.flatMap((m) => m.parts ?? []).filter((p) => p.type === "tool");
    return { sent, parts, lastRequest: sent.at(-1) ?? [] };
  }
  const textOf = (part) => (Array.isArray(part?.state?.content) ? part.state.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") : String(part?.state?.output ?? ""));

  // ---- "on": capped once, with the failure and the path; the full output is behind the path ----
  const on = await run("on", [BIG, SMALL]);
  const [first, second] = [on.lastRequest[0] ?? "", on.lastRequest[1] ?? ""];
  check("on: the model's next request carries the long result capped to <= 20,000 characters", first.length > 0 && first.length <= 20_000, `${first.length} characters`);
  check("on: the failing test's line is in what the model was sent", first.includes(FAIL_LINE), first.slice(0, 300));
  check("on: the start and the end of the output are kept", first.startsWith("ok line 00001") && /ok line 01100 /.test(first.slice(-200)), `${first.slice(0, 40)} … ${first.slice(-120)}`);
  const path = /Full output: (\S+) /.exec(first)?.[1];
  check("on: the note names a path", !!path, first.slice(3_900, 4_700));
  let full = "";
  try {
    full = path ? await readFile(path, "utf8") : "";
  } catch (e) {
    check("on: the named path can be read", false, String(e));
  }
  check("on: reading that path returns the whole output (every line, the failing test in the middle)", full.includes(FAIL_LINE) && full.includes("ok line 00001 ") && full.includes("ok line 01100 ") && full.length > 50_000, `${full.length} characters`);
  check("on: a 17,000-character result of the same session is passed unchanged", second.length >= 16_000 && !second.includes("Cut:") && second.includes("ok line 00300 "), `${second.length} characters`);
  const storedBig = textOf(on.parts[0]);
  check("on: what OpenCode STORED for the call is what the model was sent", storedBig === first || storedBig.startsWith(first), `${storedBig.length} vs ${first.length}: ${JSON.stringify(on.parts[0]?.state).slice(0, 300)}`);
  // AC6.3: the second request (the one after the second call) still carries the first result byte-for-byte
  const afterFirst = on.sent.find((s) => s.length === 1)?.[0];
  check("on: the first result in the second request is byte-identical to the one sent before (the cache prefix does not move)", afterFirst === first, `${afterFirst?.length} vs ${first.length}`);

  // ---- "off" and unstamped: untouched ----
  for (const arm of ["off", null]) {
    const r = await run(arm, [BIG]);
    const got = r.lastRequest[0] ?? "";
    // OpenCode 2.6.7 keeps the two ends of an over-long result (shell.ts, tool-output.ts) and says where the whole of it is
    check(`${arm ?? "no stamp"}: the long result goes through as OpenCode built it (not cut by this plugin)`, got.includes("; full output saved to ") && !got.includes("Cut:") && got.length > 20_000, `${got.length} characters`);
  }
} finally {
  await sb.stop().catch(() => {});
  await mock.close().catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
