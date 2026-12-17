#!/usr/bin/env node
// LIVE "tool reach" evaluation (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, AC5.2 and the offline half of the A/B check).
// Opt-in, spends subscription quota (a few cents of list price per run set): NOT part of `npm test`.
//
//   node scripts/opencode-v2/codemode-reach.eval.mjs [--model claude-haiku-5-5] [--repeats 3] [--only <prompt id,…>] [--out <file.json>]
//
// The same prompts, the same model, two arms, on the REAL pinned OpenCode with the real `manta` plugin and `manta-claude-max` (the model sees the
// tool names exactly as the box sends them: PascalCase, `mcp_`-prefixed):
//   direct    MANTA_CODEMODE_TRIAL=0: every Manta tool listed directly (today)
//   codemode  the trial on, sessions whose id gives the Code Mode arm: the rare tools behind `execute` (tools.manta.<name>)
// Each prompt needs one Manta tool (11 need a moved one, 5 need one that stays direct). Pass = the right tool ran with arguments that satisfy its schema
// and the prompt, reached the way its arm reaches it (codemodeReachCore.mjs). Also measured per arm: model calls per run, prompt tokens per call, first call.
//
// SAFETY (the user's real Claude login must never break; same rules as claude-max.e2e.mjs): the sandbox gets an ACCESS-TOKEN-ONLY copy of the login with the
// most quota left (never a refresh token), mode 0600, deleted on every exit path; manta-server is a fake that refuses every refresh; the live opencode (:4096)
// and manta-server (:8787) are never contacted; token values are never printed. The built-in shell / file / web tools are denied in the sessions (the model
// has no reason to use them, and the sandbox holds a credential), the same in both arms.

import { mkdtempSync, writeFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startFakeMantaServer } from "./fake-manta-server.mjs";
import { createCleanupGuard, liveCredentialsPath, readAccessOnly, seatCredentialsPath } from "./live-creds.mjs";
import { sandboxApi } from "./sandbox-turn.mjs";
import { transpileTree } from "./ts-loader.mjs";
import { PROMPTS, SUFFIX, scoreRun, tokensOf, summarize } from "./codemodeReachCore.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const MANTA = join(ROOT, "docs", "opencode-plugins-v2", "manta");
const CLAUDE_MAX = join(ROOT, "docs", "opencode-plugins-v2", "manta-claude-max");
const TOKEN = "ab12".repeat(8);
const CLI_VERSION = "2.1.293";
const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const MODEL = opt("--model", "claude-haiku-5-5");
const REPEATS = Number(opt("--repeats", 3));
const ONLY = opt("--only", "") ? new Set(opt("--only", "").split(",")) : null;
const CONCURRENCY = 4;
const SPEND_CAP_USD = Number(opt("--cap", 6));
const BUSY_UTILIZATION = 90;

const guard = createCleanupGuard();
const scratch = mkdtempSync(join(tmpdir(), "manta-codemode-reach-"));
guard.add(scratch);
const stub = (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`);

async function utilization(accessToken) {
  try {
    const r = await fetch("https://api.anthropic.com/api/oauth/usage", { headers: { authorization: `Bearer ${accessToken}`, "anthropic-beta": "oauth-2025-04-20", "user-agent": `claude-cli/${CLI_VERSION} (external, sdk-cli)` }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    const u = Math.max(...[j?.five_hour?.utilization, j?.seven_day?.utilization].filter((x) => typeof x === "number"));
    return Number.isFinite(u) ? u : null; // the busier of the 5 h and the 7 day window: a seat with its week used up answers 429
  } catch {
    return null;
  }
}
async function pickLogin() {
  const out = [];
  const add = async (label, path) => {
    try {
      const creds = readAccessOnly(path); // throws when < 20 min of token life are left
      out.push({ label, creds, util: await utilization(creds.claudeAiOauth.accessToken) });
    } catch {
      /* unusable */
    }
  };
  await add("live login", liveCredentialsPath());
  let seats = [];
  try {
    seats = readdirSync(join(homedir(), ".manta-secrets", "accounts", "claude")).filter((s) => s.startsWith("seat-"));
  } catch {
    /* no seats */
  }
  for (const s of seats) await add(s, seatCredentialsPath(s));
  const usable = out.filter((c) => c.util !== null && c.util < BUSY_UTILIZATION).sort((a, b) => (a.util ?? 0) - (b.util ?? 0));
  if (!usable[0]) throw new Error("no Claude credential with quota left and >= 20 min of token life: refusing to run");
  return usable[0];
}

const tree = await transpileTree(MANTA, { rewrite: stub });
guard.add(tree.dir);
const imp = (rel) => import(pathToFileURL(join(tree.dir, rel)).href);
const { armOf } = await imp("lib/codemode.mjs");
const { allTools } = await imp("tools/index.mjs");
const schemas = new Map(allTools.map((t) => [t.name, t.input]));
const mantaNames = new Set(allTools.map((t) => t.name));
const prompts = PROMPTS.filter((p) => !ONLY || ONLY.has(p.id));

const login = await pickLogin();
console.log(`[creds] ${login.label}, busiest window ${login.util ?? "?"}% (access token only; no value printed)`);
const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
const DENY = ["shell", "read", "edit", "glob", "grep", "webfetch", "websearch", "patch"].map((action) => ({ action, resource: "*", effect: "deny" }));

async function runArm(arm) {
  const fake = await startFakeMantaServer({
    token: TOKEN,
    handle: ({ method, pathname }) => {
      if (method === "GET" && pathname === "/api/agents/tool-set") return { status: 200, body: { keep: ["lead"] } };
      if (pathname === "/api/accounts/resolve") return { status: 200, body: { seatId: null, live: true } };
      if (pathname === "/api/accounts/refresh") return { status: 500, body: { error: "refresh disabled in this sandbox" } };
      if (pathname === "/api/optimizer/policy") return { status: 200, body: { enabled: false } };
      return undefined;
    },
  });
  const sb = await startSandbox({
    binary,
    plugins: [{ src: CLAUDE_MAX, name: "manta-claude-max" }, MANTA],
    files: [{ path: "home/.claude/.credentials.json", content: JSON.stringify(login.creds) }],
    env: { MANTA_SERVER_URL: fake.url, MANTA_ACCOUNTS_SERVER: fake.url, MANTA_BOX_TOKEN: TOKEN, ANTHROPIC_CLI_VERSION: CLI_VERSION, MANTA_STATE_HOME: join(scratch, `state-${arm}`), ...(arm === "direct" ? { MANTA_CODEMODE_TRIAL: "0" } : {}) },
    onRoot: (r) => guard.add(r),
  });
  const api = sandboxApi(sb);
  const runs = [];
  let spent = 0;
  const queue = [];
  for (const p of prompts) for (let rep = 0; rep < REPEATS; rep++) queue.push({ p, rep });

  async function one({ p, rep }) {
    if (spent > SPEND_CAP_USD) throw new Error(`spend cap $${SPEND_CAP_USD} reached`);
    let sid = null;
    for (let i = 0; i < 40 && !sid; i++) {
      const id = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: MODEL }, permissions: DENY })).data.id;
      if (arm === "codemode" && armOf(id) !== "codemode") await api("DELETE", `/api/session/${id}`).catch(() => {});
      else sid = id;
    }
    if (!sid) throw new Error("no session of the Code Mode arm in 40 tries");
    await api("POST", `/api/session/${sid}/prompt`, { text: p.prompt + SUFFIX });
    await Promise.race([api("POST", `/api/experimental/session/${sid}/wait`), new Promise((_, rej) => setTimeout(() => rej(new Error("turn timed out after 150s")), 150_000))]);
    const messages = (await api("GET", `/api/session/${sid}/message?limit=80`)).data.slice().reverse(); // oldest first
    const score = scoreRun({ prompt: p, arm, messages, schemaOf: (t) => schemas.get(t), isManta: (n) => mantaNames.has(n) });
    const tokens = tokensOf(messages);
    const idle = messages.find((m) => m.type === "idle");
    if (idle?.outcome !== "succeeded") score.why = `the turn ${idle?.outcome ?? "did not finish"}: ${JSON.stringify(messages.filter((m) => m.type !== "user").map((m) => m.error ?? m.outcome ?? null).filter(Boolean)).slice(0, 300)}; ${score.why}`;
    spent += tokens.cost;
    runs.push({ arm, id: p.id, rep, moved: p.moved, tool: p.tool, ...score, tokens });
    console.log(`  ${arm.padEnd(8)} ${p.id.padEnd(16)} #${rep + 1} ${score.pass ? "pass" : "FAIL"} ${score.pass ? "" : score.why} [${score.calls.join(", ")}] ${tokens.calls} calls, ${tokens.prompt} prompt tokens`);
  }
  try {
    const workers = Array.from({ length: CONCURRENCY }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) await one(t);
    });
    await Promise.all(workers);
  } finally {
    await sb.stop();
    await fake.stop();
  }
  return runs;
}

let all = [];
try {
  for (const arm of ["direct", "codemode"]) {
    console.log(`\n[arm ${arm}] ${prompts.length} prompts x ${REPEATS} on ${MODEL}`);
    all = all.concat(await runArm(arm));
  }
} finally {
  guard.run?.();
}
const summary = summarize(all);
console.log("\nsummary:", JSON.stringify(summary, null, 1));
const failures = all.filter((r) => !r.pass);
console.log(`\n${failures.length} failing runs:`);
for (const f of failures) console.log(`  ${f.arm} ${f.id} #${f.rep + 1}: ${f.why} [${f.calls.join(", ")}]`);
if (opt("--out", "")) writeFileSync(opt("--out", ""), JSON.stringify({ model: MODEL, repeats: REPEATS, summary, runs: all }, null, 1));
