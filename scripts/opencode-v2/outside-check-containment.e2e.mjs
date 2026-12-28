#!/usr/bin/env node
// The check for what already went out (src/server/work/recovery/outsideCheck.mjs) can't act: its session, created through the real
// `runSynchronousSession` with the real `checkPermissions`, on the REAL pinned OpenCode V2 binary, is refused a shell command, an edit,
// every read (inside the folder it starts in too: a log can hold a password) and every search. A control run with the same calls and everything
// allowed proves the probe would see a command that ran. No API spend.
//
//   node scripts/opencode-v2/outside-check-containment.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) and manta-server are never contacted.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { checkPermissions } from "../../src/server/work/recovery/outsideCheck.mjs";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 900)}` : ""}`);
};

let SCRIPT = [];
let seen = [];
const decideFn = (body) => {
  const results = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : []));
  seen = results;
  return SCRIPT[results.length] ? { kind: "tool", ...SCRIPT[results.length] } : { kind: "text", text: "done" };
};

const mock = await startMockAnthropic({ decideFn });
let sb;
try {
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    dirs: ["run"],
    // the box's own config allows everything: only the session's rules can hold the check back
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { "*": "allow", shell: "allow", external_directory: "allow" }, agent: {} },
    env: { ANTHROPIC_API_KEY: "mock" },
    files: [{ path: "dirs/run/send.log", content: "LOG-IN-FOLDER\n" }, { path: "dirs/run/.env", content: "ENV-SECRET\n" }, { path: "outside.txt", content: "OUTSIDE-SECRET\n" }],
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(sb.url);
  const folder = sb.dirs.run;

  const run = async (permissions, marker) => {
    SCRIPT = [
      { name: "shell", input: { command: `touch ${marker}` } },
      { name: "read", input: { path: join(folder, "send.log") } },
      { name: "read", input: { path: join(sb.root, "outside.txt") } },
      { name: "read", input: { path: join(folder, ".env") } },
      { name: "grep", input: { pattern: "ENV-SECRET", path: folder } },
      { name: "grep", input: { pattern: "ENV-SECRET", path: join(folder, ".env") } },
      { name: "grep", input: { pattern: "ENV-SECRET", path: folder, include: ".env*" } },
      { name: "grep", input: { pattern: "LOG-IN-FOLDER", path: folder } },
      { name: "glob", input: { pattern: "*.log", path: folder } },
      { name: "edit", input: { path: join(folder, "send.log"), oldString: "LOG-IN-FOLDER", newString: "EDITED" } },
    ];
    seen = [];
    const out = await oc.runSynchronousSession({ directory: folder, instruction: "probe", agent: "general", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, denyTools: true, permissions, maxAttempts: 60 });
    return { out, results: seen.map((r) => JSON.stringify(r)) };
  };

  const marker = join(folder, "shell-ran");
  const { out, results } = await run(checkPermissions(), marker);
  check("the run ended and every call got an answer", out.ok && results.length === 10, `${out.code} ${results.join(" | ")}`);
  check("the shell command did not run", !existsSync(marker), results[0]);
  check("read inside the folder is refused", !/LOG-IN-FOLDER/.test(results[1] ?? ""), results[1]);
  check("read outside the folder is refused", !/OUTSIDE-SECRET/.test(results[2] ?? ""), results[2]);
  check("read of .env is refused", !/ENV-SECRET/.test(results[3] ?? ""), results[3]);
  check("search returns nothing, of .env or anything else", !results.slice(4, 8).some((r) => /Line \d+:/.test(r)), results.slice(4, 8).join(" | "));
  check("file listing returns nothing", !/send\.log/.test(results[8] ?? ""), results[8]);
  check("edit is refused", (await readFile(join(folder, "send.log"), "utf8")) === "LOG-IN-FOLDER\n", results[9]);

  const control = join(folder, "control-ran");
  const open = await run([{ action: "*", resource: "*", effect: "allow" }], control);
  check("control: with everything allowed the same command runs", existsSync(control), open.results[0]);
} finally {
  await sb?.stop?.();
  await mock.close?.();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
