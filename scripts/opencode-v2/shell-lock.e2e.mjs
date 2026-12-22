#!/usr/bin/env node
// Proof of the write lock (fix design 2026-12-22 brief 4) on the REAL pinned OpenCode V2 binary with the real `manta` plugin and the real
// launcher, no API spend. Needs a kernel with Landlock (not Freestyle's):
//
//   node scripts/opencode-v2/shell-lock.e2e.mjs
//
// A scripted stand-in for the model calls the built-in `shell` and `write` tools; a stand-in manta-server writes the policy the way the box
// does. SAFETY: sandbox only (sandbox.mjs: own port, password, HOME and state folder). The real opencode and manta-server are not contacted.

import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { installShellLock } from "../../src/server/shellLockInstall.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const results = [];
const check = (name, ok, detail = "") => {
  results.push(!!ok);
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 2000)}` : ""}`);
};

// outside the temp dir, which a policy never protects
const base = await mkdtemp(join(process.env.E2E_BASE || tmpdir(), "shell-lock-e2e-"));
const stateDir = join(base, "state");
const lockDir = join(stateDir, ".manta", "shell-lock");
const other = join(base, "other");
await mkdir(other, { recursive: true });
await mkdir(lockDir, { recursive: true });
const installed = await installShellLock({ mantaHome: ROOT, dir: join(lockDir, "bin") });
console.log(`[launcher] ${installed.message}`);

const REFUSAL = "This chat works on own only, so nothing was written in other.";
const full = new Set(); // sessions that are Manta's own conversation
const asked = [];
const box = createServer(async (req, res) => {
  const url = new URL(req.url, "http://box");
  let raw = "";
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {};
  let out = url.pathname === "/api/agents/tool-set" ? { keep: [] } : { text: "", ok: true };
  if (url.pathname === "/api/agent/shell-lock") {
    asked.push(body.sessionID);
    if (full.has(body.sessionID)) out = { locked: false };
    else {
      await writeFile(join(lockDir, body.sessionID), `protect ${other}\n`);
      out = { locked: true, protect: [other], beside: [base] };
    }
  }
  if (url.pathname === "/api/agent/write-check") out = { refuse: !full.has(body.sessionID) && body.paths.some((p) => p.startsWith(other)) ? REFUSAL : null };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(out));
});
await new Promise((r) => box.listen(0, "127.0.0.1", r));

let SCRIPTS = {};
const tagOf = (body) => /TAG=([a-z0-9-]+)/.exec(JSON.stringify(body.messages ?? []))?.[1];
const toolResults = (body) =>
  (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : [])).map((c) => (typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join("\n")));
const mock = await startMockAnthropic({
  decideFn: (body) => {
    const tag = tagOf(body);
    const step = toolResults(body).length;
    const next = SCRIPTS[tag]?.[step];
    return next ? { kind: "tool", name: next[0], input: next[1] } : { kind: "text", text: `done-${tag}` };
  },
});

const oc = await import("../../src/server/opencode.mjs");
const sb = await startSandbox({
  binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", edit: "allow", external_directory: "allow" }, agent: {} },
  plugins: [{ src: join(ROOT, "docs", "opencode-plugins-v2", "manta"), name: "manta" }],
  env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: `http://127.0.0.1:${box.address().port}`, MANTA_BOX_TOKEN: "ab34".repeat(8), MANTA_STATE_HOME: stateDir },
});
try {
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  oc._setApiBase(sb.url);
  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const run = async (tag, script, before) => {
    SCRIPTS[tag] = script;
    const sess = await oc.createSession({ directory: sb.projectDir, title: tag, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, agent: "build" });
    before?.(sess.id);
    await api("POST", `/api/session/${sess.id}/prompt`, { text: `TAG=${tag} go` });
    await api("POST", `/api/experimental/session/${sess.id}/wait`);
    return { id: sess.id, out: toolResults(mock.requests.map((r) => r.body).filter((b) => tagOf(b) === tag).at(-1) ?? {}) };
  };
  const shell = (command) => ["shell", { command }];

  const chat = await run("project", [
    shell(`echo mine > own.txt && cat own.txt; echo "sid=$OPENCODE_SESSION_ID lock=[$MANTA_LOCK_DIR$MANTA_LOCK_SHELL] shell=$0"`),
    shell(`echo x > ${other}/shell.txt`),
    ["write", { path: join(other, "tool.txt"), content: "x" }],
    ["write", { path: "tool-own.txt", content: "x" }],
  ]);
  check("a project chat's command runs, writes in its own folder, and sees its session id and none of the lock's variables", /mine/.test(chat.out[0]) && chat.out[0].includes(`sid=${chat.id} lock=[]`), chat.out[0]);
  check("the box was asked for that session before the shell started", asked.includes(chat.id));
  check("its command can't write in the other project", /Permission denied/.test(chat.out[1]) && !existsSync(join(other, "shell.txt")), chat.out[1]);
  check("and the result says why in one line", chat.out[1].includes(`manta: ${REFUSAL}`), chat.out[1]);
  check("its write tool is refused there, in the box's words", chat.out[2].includes(REFUSAL) && !existsSync(join(other, "tool.txt")), chat.out[2]);
  check("its write tool still writes in its own folder", existsSync(join(sb.projectDir, "tool-own.txt")), chat.out[3]);

  const own = await run("manta", [shell(`echo x > ${other}/full.txt && echo wrote`)], (id) => full.add(id));
  check("Manta's own conversation writes there", /wrote/.test(own.out[0]) && existsSync(join(other, "full.txt")), own.out[0]);
} finally {
  await sb.stop().catch(() => {});
  await mock.close().catch(() => {});
  box.close();
  await rm(base, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
