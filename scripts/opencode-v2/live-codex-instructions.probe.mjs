#!/usr/bin/env node
// ONE-OFF LIVE PROBE for Brief R2: does the ChatGPT Codex endpoint accept a short top-level `instructions`
// next to the system prompt as a leading developer message? It decides the value of
// CODEX_INSTRUCTIONS_STUB and whether DEFAULT_SYSTEM_AS_DEVELOPER may be switched on
// (docs/opencode-plugins-v2/manta-claude-max/lib/codex.ts).
//
// RESULT, 2026-12-12 (box ChatGPT login, gpt-6.2-sol, Codex endpoint, run twice, one new session per run):
//   control  HTTP 200, input 2184, cached 0 (both runs; first request of each session, so 0 is expected: that `instructions` are uncached is OpenAI's guide, not shown here)
//   stub     HTTP 200, input 2193, cached 0 (first request of a session)
//   none     HTTP 200, input 2184, cached 1920 (sent right after `stub`: the developer-message prefix is cached)
// So Codex accepts CODEX_INSTRUCTIONS_STUB and the moved prompt caches: DEFAULT_SYSTEM_AS_DEVELOPER (the Codex path only) is now ["gpt-6.2"].
// The bodies had no tools / reasoning / prompt_cache_key. The OpenAI API-key path was NOT probed and stays off by default.
//
//   node scripts/opencode-v2/live-codex-instructions.probe.mjs --use-live-login [--model gpt-6.2-sol]
//
// Needs a person's go-ahead: it signs THREE tiny requests (≈ one short reply each, normal plan usage, no paid
// API) with THIS BOX's own ChatGPT login, read through the production reader (`readLiveCodexEntry`: it asks the
// box's OpenCode for the active credential). The token is used in-process for the Authorization header only:
// it is never printed, logged or written. Without --use-live-login the script refuses to start.
//
// The three bodies (all with the same user message; compressed with zstd like OpenCode's own):
//   control  today's shape: the system prompt in `instructions`
//   stub     `instructions` = the stub; the system prompt as the first developer message
//   none     no `instructions`; the system prompt as the first developer message
// Reported per body: HTTP status, the start of an error message, and (on 200) the usage the endpoint reports.
//
// Self-test without any login:  --endpoint http://127.0.0.1:<port>/responses --fake-login   (loopback only)

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const flag = (name) => process.argv.includes(`--${name}`);
const MODEL = arg("model", "gpt-6.2-sol");
const ENDPOINT = arg("endpoint", "https://chatgpt.com/backend-api/codex/responses");
const STUB = "Follow the developer message."; // keep equal to CODEX_INSTRUCTIONS_STUB

if (typeof zlib.zstdCompressSync !== "function") throw new Error("needs a Node with zlib zstd (22.15+ / 24)");
const fake = flag("fake-login");
if (!fake && !flag("use-live-login")) throw new Error("Refusing to start: pass --use-live-login (it signs 3 small requests with this box's ChatGPT login)");
if (fake && new URL(ENDPOINT).hostname !== "127.0.0.1") throw new Error("--fake-login only works against a loopback --endpoint");

let login;
if (fake) login = { access: "fake-token", accountId: "fake-account" };
else {
  const { readLiveCodexEntry } = await import("../../src/server/opencode.mjs");
  login = await readLiveCodexEntry();
  if (!login?.access) throw new Error("No active ChatGPT login found on this box's OpenCode");
}

// The system prompt: the one OpenCode 2.0.30 really sends (recorded by gpt62-body.e2e.mjs).
const recorded = JSON.parse(readFileSync(join(HERE, "fixtures", "gpt62-bodies.json"), "utf8")).codex[0].body;
const system = recorded.instructions;
const user = { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with the single word: ok" }] };
const developer = { type: "message", role: "developer", content: [{ type: "input_text", text: system }] };
const base = { model: MODEL, stream: true, store: false, include: ["reasoning.encrypted_content"], text: { verbosity: "low" } };
const variants = {
  control: { ...base, instructions: system, input: [user] },
  stub: { ...base, instructions: STUB, input: [developer, user] },
  none: { ...base, input: [developer, user] },
};

const session = randomUUID();
for (const [name, body] of Object.entries(variants)) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${login.access}`,
      ...(login.accountId ? { "chatgpt-account-id": login.accountId } : {}),
      originator: "opencode",
      "session-id": session,
      "content-type": "application/json",
      "content-encoding": "zstd",
    },
    body: zlib.zstdCompressSync(Buffer.from(JSON.stringify(body))),
  });
  const text = await res.text();
  if (!res.ok) {
    console.log(`${name.padEnd(8)} HTTP ${res.status}  ${text.replace(/\s+/g, " ").slice(0, 240)}`);
    continue;
  }
  const done = text.split("\n\n").map((b) => b.split("\n").find((l) => l.startsWith("data: "))?.slice(6)).filter(Boolean).map((j) => { try { return JSON.parse(j); } catch { return null; } }).find((e) => e?.type === "response.completed");
  const u = done?.response?.usage;
  console.log(`${name.padEnd(8)} HTTP ${res.status}  input_tokens=${u?.input_tokens ?? "?"} cached=${u?.input_tokens_details?.cached_tokens ?? "?"} output_tokens=${u?.output_tokens ?? "?"}`);
}
