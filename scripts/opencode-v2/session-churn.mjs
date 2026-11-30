#!/usr/bin/env node
// Session-churn memory harness: does manta-server release what it allocates for a short-lived hidden session?
//
//   node scripts/opencode-v2/session-churn.mjs [--sessions 300] [--concurrency 3] [--snapshots <dir>]
//
// Production shape being reproduced: a one-shot write through `generateTextStrict` on an Anthropic/OpenAI model
// creates a hidden internal opencode session, generates, and deletes it (src/server/opencode.mjs). A driver process
// (this one — like the evaluation script) makes those calls; manta-server only OBSERVES them through opencode's event
// stream. This starts, all inside throwaway sandboxes:
//   • a REAL pinned OpenCode V2 binary (sandbox.mjs) whose Anthropic provider is the scripted mock,
//   • the REAL manta-server (`src/server/index.mjs`) pointed at it (session-churn-preload.mjs), with its state
//     directories and HOME inside the sandbox, auth gate off, free ports (never 4096 / 8787),
// then runs N one-shots and prints the server's heap AFTER a forced GC every `--sessions/6` sessions. A server that
// releases per-session state shows a flat line; the 2026-11-30 leak showed ~10-15 MB retained per session.
// Exit code 1 when the retained heap grows by more than --max-kb-per-session (default 200) per session.

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { freePort, startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const SESSIONS = Number(opt("sessions", 300));
const CONCURRENCY = Number(opt("concurrency", 3));
const SNAP_DIR = opt("snapshots", "");
const MAX_KB_PER_SESSION = Number(opt("max-kb-per-session", 200));
// A box that has been used for months carries big stores (the live one: handoffs.json 13 MB, delegate-jobs.json 7 MB).
// Several observers touch them per event, so the leak only shows against realistic state: --seed-handoffs N writes N
// committed handoff records (~14 KB each, like the live ones) before the server starts.
const SEED_HANDOFFS = Number(opt("seed-handoffs", 0));
const MODEL = { providerID: "anthropic", id: "claude-haiku-4-5" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => (n / 1048576).toFixed(1);

const mock = await startMockAnthropic({});
const sb = await startSandbox({
  binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
  dirs: ["repo"],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock" },
});
console.log(`[sandbox] opencode ${sb.url}`);

const stateHome = join(sb.root, "state");
const home = join(sb.root, "home");
mkdirSync(stateHome, { recursive: true });
if (SEED_HANDOFFS > 0) {
  const text = "x".repeat(8800);
  const body = "y".repeat(4400);
  const now = Date.now();
  const records = {};
  const links = {};
  for (let i = 0; i < SEED_HANDOFFS; i++) {
    const id = `ho_seed${String(i).padStart(6, "0")}`;
    const from = `ses_seed${String(i).padStart(30, "0")}`;
    records[id] = {
      id, fromSessionId: from, kind: "auto", trigger: "turn", state: "committed", text, contextTokens: 1000, createdAt: now - i * 1000, updatedAt: now - i * 1000,
      internal: { plan: { how: "clear", disposition: "send" }, body, goal: "g", baselineRevision: 1, textReady: true, commit: {}, created: true, settings: { directory: "/x", permissions: [] }, successorCreatedAt: now },
      writer: { path: "seed" }, how: "clear", disposition: "send", successorId: `ses_succ${i}`, messageId: `msg_${i}`,
    };
    links[from] = { replacedBy: `ses_succ${i}` };
  }
  writeFileSync(join(stateHome, "handoffs.json"), JSON.stringify({ version: 1, records, links, continuations: {}, fences: {}, held: {}, dismissedSessions: {}, sessionModes: {}, repairs: {}, successors: {}, arrivals: {}, relays: {} }, null, 2));
  console.log(`[seed] handoffs.json with ${SEED_HANDOFFS} records`);
}
const serverPort = await freePort();
const probePort = await freePort();
const serverEnv = {
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  HOME: home,
  XDG_CONFIG_HOME: join(sb.root, "xdg", "config"),
  XDG_DATA_HOME: join(sb.root, "xdg", "data"),
  XDG_CACHE_HOME: join(sb.root, "xdg", "cache"),
  XDG_STATE_HOME: join(sb.root, "xdg", "state"),
  MANTA_STATE_HOME: stateHome,
  MANTA_OPENCODE_PASSWORD: sb.password,
  MANTA_AUTH_DISABLED: "1",
  MANTA_MOBILE_HOST: "127.0.0.1",
  MANTA_MOBILE_PORT: String(serverPort),
  CHURN_OC_URL: sb.url,
  CHURN_PROBE_PORT: String(probePort),
};
const server = spawn(process.execPath, ["--expose-gc", "--import", join(HERE, "session-churn-preload.mjs"), join(ROOT, "src", "server", "index.mjs")], {
  cwd: ROOT,
  env: serverEnv,
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
const keep = (d) => { serverLog = (serverLog + d).slice(-20_000); };
server.stdout.on("data", keep);
server.stderr.on("data", keep);
const cleanup = async () => {
  if (server.exitCode === null) server.kill("SIGKILL");
  await sb.stop().catch(() => {});
  await mock.stop?.().catch?.(() => {});
};
process.on("SIGINT", () => cleanup().then(() => process.exit(130)));

async function probe() {
  const res = await fetch(`http://127.0.0.1:${probePort}/mem`);
  return res.json();
}
async function waitServer() {
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`manta-server exited early (${server.exitCode})\n${serverLog}`);
    try { return await probe(); } catch { await sleep(500); }
  }
  throw new Error(`manta-server probe not up\n${serverLog}`);
}

let exitCode = 0;
try {
  await waitServer();
  // Let startup settle (boot reconciles, first pollers), then take the baseline.
  await sleep(8000);
  // The driver is its own process, like the evaluation script: same state home, same sandbox opencode.
  process.env.MANTA_STATE_HOME = stateHome;
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(sb.url);

  const base = await probe();
  console.log(`[baseline] heapUsed=${mb(base.heapUsed)} MB rss=${mb(base.rss)} MB`);
  const points = [{ sessions: 0, heap: base.heapUsed, rss: base.rss }];
  const step = Math.max(1, Math.floor(SESSIONS / 6));
  let started = 0;
  let done = 0;
  let failed = 0;
  let lastReport = 0;
  const worker = async () => {
    while (started < SESSIONS) {
      started++;
      try {
        const text = await oc.generateTextStrict({ instruction: "Reply with exactly: ok", model: MODEL });
        if (!text) failed++;
      } catch (e) {
        failed++;
        if (failed <= 3) console.log(`[one-shot failed] ${e?.message ?? e}`);
      }
      done++;
    }
  };
  const workers = Array.from({ length: CONCURRENCY }, worker);
  const reporter = (async () => {
    while (done < SESSIONS) {
      await sleep(500);
      if (done - lastReport >= step) {
        lastReport = done;
        await sleep(1500); // let in-flight events drain
        const m = await probe();
        points.push({ sessions: done, heap: m.heapUsed, rss: m.rss });
        console.log(`[${String(done).padStart(4)} sessions] heapUsed=${mb(m.heapUsed)} MB rss=${mb(m.rss)} MB`);
      }
    }
  })();
  await Promise.all([...workers, reporter]);
  await sleep(5000);
  const end = await probe();
  points.push({ sessions: done, heap: end.heapUsed, rss: end.rss });
  console.log(`[end ${done} sessions, ${failed} failed] heapUsed=${mb(end.heapUsed)} MB rss=${mb(end.rss)} MB`);
  if (SNAP_DIR) {
    mkdirSync(SNAP_DIR, { recursive: true });
    const file = join(SNAP_DIR, "after.heapsnapshot");
    await (await fetch(`http://127.0.0.1:${probePort}/snap?file=${encodeURIComponent(file)}`)).json();
    console.log(`[snapshot] ${file}`);
  }
  const perSessionKb = ((end.heapUsed - base.heapUsed) / 1024) / Math.max(1, done - failed);
  console.log(`RETAINED ${perSessionKb.toFixed(0)} KB per session (limit ${MAX_KB_PER_SESSION})`);
  if (failed > done / 2) { console.log("FAIL: too many one-shots failed to be a meaningful run"); exitCode = 1; }
  else if (perSessionKb > MAX_KB_PER_SESSION) exitCode = 1;
} catch (e) {
  console.log(`ERROR ${e?.stack ?? e}`);
  exitCode = 1;
} finally {
  if (exitCode) console.log(`--- manta-server log (tail) ---\n${serverLog.split("\n").slice(-40).join("\n")}`);
  await cleanup();
}
process.exit(exitCode);
