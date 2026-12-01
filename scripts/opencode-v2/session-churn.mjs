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
// Exit code 1 when the heap after a forced GC grows by more than --max-kb-per-session (default 200) per session, or the
// PEAK during the run (queued work not yet written/handled) by more than --max-peak-kb-per-session (default 1000).
// `--seed-handoffs N` gives the server a realistic ~14 KB-per-record handoff store (the live box: 534 records, 13 MB); the
// 2026-11-30 leak was a queue of full-store snapshots (one per deleted session) that only shows against a big store.
// Measured 2026-11-30 on the pre-fix code, 240 sessions, 534 records: peak heap 1.5 GB (RSS 1.8 GB, never returned); fixed: 67 MB.
// Needs the repo's `npm ci` and network for the pinned opencode binary; run it on a VM, not the dev box.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
const MAX_PEAK_KB_PER_SESSION = Number(opt("max-peak-kb-per-session", 1000));
// --idle-seconds S: no sessions at all — watch what the server does BY ITSELF for S seconds (main-thread CPU, heap, and
// which stores it reads / writes per minute). --seed-jobs N: N finished background jobs of the live shape (~30 KB each).
const IDLE_SECONDS = Number(opt("idle-seconds", 0));
const SEED_JOBS = Number(opt("seed-jobs", 0));
// --chats K --turns T: K long-lived chat sessions (kept, never deleted — like the windows of a real box) each run T tool turns
// (a bash call with a ~2 KB command and ~8 KB of output, then a text reply). Reports the heap after a forced GC after each
// round, so growth per turn is visible; with --snapshots a heap snapshot is written after round 2 and at the end
// (compare with scripts/opencode-v2/heap-diff.mjs).
const CHATS = Number(opt("chats", 0));
const TURNS = Number(opt("turns", 0));
// --seed-db S,M: a synthetic opencode V2 history DB (S sessions, M assistant messages of ~3 KB spread over the last 30 days)
// that the server's history readers (model ledger, optimizer summary, search index, CTO) are pointed at via MANTA_OPENCODE_DB.
const SEED_DB = opt("seed-db", "");
const SNAP_DIR = opt("snapshots", "");
const MAX_KB_PER_SESSION = Number(opt("max-kb-per-session", 200));
// A box that has been used for months carries big stores (the live one: handoffs.json 13 MB, delegate-jobs.json 7 MB).
// Several observers touch them per event, so the leak only shows against realistic state: --seed-handoffs N writes N
// committed handoff records (~14 KB each, like the live ones) before the server starts.
const SEED_HANDOFFS = Number(opt("seed-handoffs", 0));
const MODEL = { providerID: "anthropic", id: "claude-haiku-4-5" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => (n / 1048576).toFixed(1);

// The server's port is needed up front: with --plugins the sandbox opencode loads the box's own `manta` and
// `manta-optimizer` plugins, whose hooks call back into manta-server for every session / request (as on a real box).
const serverPort = await freePort();
const WITH_PLUGINS = args.includes("--plugins");
const mock = await startMockAnthropic({});
const sb = await startSandbox({
  binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
  dirs: ["repo"],
  plugins: WITH_PLUGINS ? ["manta", "manta-optimizer"].map((n) => join(ROOT, "docs", "opencode-plugins-v2", n)) : [],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: `http://127.0.0.1:${serverPort}` },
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
  mkdirSync(join(stateHome, ".manta"), { recursive: true });
  writeFileSync(join(stateHome, ".manta", "handoffs.json"), JSON.stringify({ version: 1, records, links, continuations: {}, fences: {}, held: {}, dismissedSessions: {}, sessionModes: {}, repairs: {}, successors: {}, arrivals: {}, relays: {} }, null, 2));
  console.log(`[seed] handoffs.json with ${SEED_HANDOFFS} records`);
}
if (SEED_JOBS > 0) {
  const now = Date.now();
  const jobs = Array.from({ length: SEED_JOBS }, (_, i) => ({
    id: `job${String(i).padStart(5, "0")}`, name: `seed-${i}`, title: "t".repeat(58), titleSource: "given", prompt: "p".repeat(3200), model: "anthropic/claude-opus-5-5", requestedModel: "anthropic/claude-opus-5-5",
    parentSessionID: `ses_parentseed${String(i).padStart(20, "0")}`, parentDirectory: "/home/dev/projects/x", childSessionID: `ses_jobseed${String(i).padStart(24, "0")}`,
    tmuxSession: "seed", windowIndex: 6, worktree: "/home/dev/projects/x-wt", branch: "seed/branch", baseSha: "a".repeat(40), origin: "delegate", actor: "user",
    permission: Array.from({ length: 159 }, (_, k) => ({ permission: "bash", pattern: `/home/dev/${k}/` + "y".repeat(60), action: "deny" })),
    basePermission: Array.from({ length: 21 }, (_, k) => ({ permission: "bash", pattern: `p${k}`, action: "allow" })),
    projectPatterns: Array.from({ length: 132 }, (_, k) => `/home/dev/projects/${k}/` + "z".repeat(40)),
    specialist: true, autonomyKey: "k".repeat(141), agentDir: "/home/dev/.manta/agents/dev", rootJobId: `job${String(i).padStart(5, "0")}`, agentName: "dev",
    request: "r".repeat(58), isolation: "worktree", requestedBy: "agent", allowPr: false, status: "done", activity: "a".repeat(161),
    createdAt: now - i * 3_600_000, startedAt: now - i * 3_600_000 + 1000, finishedAt: now - i * 3_600_000 + 600_000, result: null, error: null, filesChanged: 34,
    engine: "v2", completionOwner: "manta", attempt: 1, launchState: "started", submittedAt: now - i * 3_600_000, completionMessageId: `msg_${i}`, completionDelivery: "delivered",
    agent: "build", executionDirectory: "/home/dev/projects/x-wt", launch: { text: "l".repeat(3644), messageId: `msg_${i}`, model: { providerID: "anthropic", modelID: "x" } },
    ceilingMs: 14_400_000, baseCeilingMs: 14_400_000, extensions: [], endedBlocked: false, lastProgressAt: now,
    jobProgress: { label: "", milestones: [], files: { a: 1, b: 2 }, usage: { a: 1, b: 2, c: 3 } }, endHead: "b".repeat(40), cleanedUp: true, ending: true, supersededBy: null,
  }));
  mkdirSync(join(stateHome, ".manta"), { recursive: true });
  writeFileSync(join(stateHome, ".manta", "delegate-jobs.json"), JSON.stringify({ jobs }, null, 2));
  console.log(`[seed] delegate-jobs.json with ${SEED_JOBS} jobs`);
}
let seedDbPath = "";
if (SEED_DB) {
  const [S, M] = SEED_DB.split(",").map(Number);
  const { DatabaseSync } = await import("node:sqlite");
  seedDbPath = join(sb.root, "seed-opencode.db");
  const db = new DatabaseSync(seedDbPath);
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL DEFAULT '/');
    CREATE TABLE project_directory (project_id TEXT NOT NULL, directory TEXT NOT NULL, PRIMARY KEY (project_id, directory));
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT 'global', workspace_id TEXT, parent_id TEXT, directory TEXT NOT NULL DEFAULT '/', title TEXT, agent TEXT, model TEXT, time_created INTEGER NOT NULL DEFAULT 0, time_updated INTEGER NOT NULL DEFAULT 0, time_archived INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
    CREATE INDEX session_message_session_type_seq_idx ON session_message (session_id, type, seq);
    CREATE INDEX session_message_session_time_created_id_idx ON session_message (session_id, time_created, id);`);
  const now = Date.now();
  const span = 30 * 86_400_000;
  const insS = db.prepare("INSERT INTO session_v2 (id, directory, title, agent, time_created, time_updated) VALUES (?,?,?,?,?,?)");
  const insM = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)");
  const perSession = Math.ceil(M / S);
  db.exec("BEGIN");
  let seq = 0;
  for (let i = 0; i < S; i++) {
    const sid = `ses_seed${String(i).padStart(28, "0")}`;
    const t0 = now - span + Math.floor((i / S) * span);
    insS.run(sid, `/home/dev/projects/p${i % 60}`, `seed session ${i}`, "build", t0, t0 + perSession * 20_000);
    for (let k = 0; k < perSession && seq < M; k++, seq++) {
      const t = t0 + k * 20_000;
      const data = { agent: "build", model: { providerID: "anthropic", id: "claude-opus-5-5" }, cost: 0.12, tokens: { input: 1200, output: 800, reasoning: 0, cache: { read: 90000, write: 2000 } }, time: { created: t, completed: t + 15_000 }, finish: "tool-calls",
        content: [{ type: "text", text: "t".repeat(600) }, { type: "tool", id: `toolu_${seq}`, name: "bash", state: { status: "completed", input: { command: "c".repeat(400) }, content: [{ type: "text", text: "o".repeat(1800) }] }, time: { created: t } }] };
      insM.run(`msg_seed${String(seq).padStart(24, "0")}`, sid, "assistant", k, t, t + 15_000, JSON.stringify(data));
    }
  }
  db.exec("COMMIT");
  db.close();
  console.log(`[seed] ${seedDbPath}: ${S} sessions, ${seq} assistant messages`);
}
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
  ...(seedDbPath ? { MANTA_OPENCODE_DB: seedDbPath } : {}),
  ...(process.env.CHURN_TRACE_READS ? { CHURN_TRACE_READS: process.env.CHURN_TRACE_READS } : {}),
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
  if (CHATS > 0 && TURNS > 0) {
    const repo = sb.dirs.repo;
    const sids = [];
    for (let i = 0; i < CHATS; i++) sids.push((await oc.createSession({ directory: repo, title: `chat ${i}` })).id);
    const pad = "x".repeat(2000);
    const snapAt = async (name) => {
      if (!SNAP_DIR) return;
      mkdirSync(SNAP_DIR, { recursive: true });
      const file = join(SNAP_DIR, `${name}.heapsnapshot`);
      await (await fetch(`http://127.0.0.1:${probePort}/snap?file=${encodeURIComponent(file)}`)).json();
      console.log(`[snapshot] ${file}`);
    };
    const series = [];
    const t00 = Date.now();
    for (let turn = 1; turn <= TURNS; turn++) {
      await Promise.all(sids.map(async (sid, c) => {
        const text = `Run exactly this shell command and nothing else: head -c 6000 /dev/zero | tr '\\0' 'o' ; echo turn-${turn}-${c} # ${pad} . Then reply with exactly: done ${turn}`;
        await oc.sendPrompt({ sessionId: sid, text, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" } });
        await sleep(300);
        for (let i = 0; i < 120; i++) {
          const active = await oc.listActiveSessionIds();
          if (!active.includes(sid)) break;
          await sleep(250);
        }
      }));
      if (turn === 2) await snapAt("round2");
      if (turn % Math.max(1, Math.floor(TURNS / 8)) === 0 || turn === TURNS) {
        await sleep(1500);
        const m = await probe();
        series.push({ turn, heap: m.heapUsed, rss: m.rss });
        console.log(`[turn ${String(turn).padStart(3)} x ${CHATS} chats, ${((Date.now() - t00) / 1000).toFixed(0)}s] heapUsed=${mb(m.heapUsed)} MB rss=${mb(m.rss)} MB`);
      }
    }
    await snapAt("end");
    const first = series.find((x) => x.turn >= 2) ?? series[0];
    const last = series[series.length - 1];
    const perTurnKb = ((last.heap - first.heap) / 1024) / Math.max(1, (last.turn - first.turn) * CHATS);
    console.log(`GROWTH ${perTurnKb.toFixed(1)} KB retained per chat-turn between turn ${first.turn} and ${last.turn}`);
    throw Object.assign(new Error("activity run done"), { idleDone: true });
  }
  if (IDLE_SECONDS > 0) {
    const serverPid = server.pid;
    const hz = 100;
    const cpu = () => {
      const f = readFileSync(`/proc/${serverPid}/stat`, "utf8").split(") ")[1].split(" ");
      return (Number(f[11]) + Number(f[12])) / hz; // utime + stime of the process (main thread + workers)
    };
    const mainCpu = () => {
      const f = readFileSync(`/proc/${serverPid}/task/${serverPid}/stat`, "utf8").split(") ")[1].split(" ");
      return (Number(f[11]) + Number(f[12])) / hz;
    };
    const r0 = await (await fetch(`http://127.0.0.1:${probePort}/reads`)).json();
    const w0 = await (await fetch(`http://127.0.0.1:${probePort}/writes`)).json();
    const c0 = cpu();
    const m0 = mainCpu();
    const t00 = Date.now();
    const samples = [];
    while (Date.now() - t00 < IDLE_SECONDS * 1000) {
      await sleep(5000);
      const m = await (await fetch(`http://127.0.0.1:${probePort}/mem?nogc=1`)).json();
      samples.push({ t: Math.round((Date.now() - t00) / 1000), heap: m.heapUsed, rss: m.rss, ext: m.external + m.arrayBuffers });
    }
    const secs = (Date.now() - t00) / 1000;
    const r1 = await (await fetch(`http://127.0.0.1:${probePort}/reads`)).json();
    const w1 = await (await fetch(`http://127.0.0.1:${probePort}/writes`)).json();
    const g = await probe();
    console.log(`[idle ${secs.toFixed(0)}s] process CPU ${(100 * (cpu() - c0) / secs).toFixed(1)}% , main thread ${(100 * (mainCpu() - m0) / secs).toFixed(1)}%`);
    console.log(`[idle samples t/heap/rss MB] ${samples.filter((_, i) => i % Math.max(1, Math.floor(samples.length / 8)) === 0).map((x) => `${x.t}s:${mb(x.heap)}/${mb(x.rss)}`).join("  ")}`);
    console.log(`[idle after forced GC] heapUsed=${mb(g.heapUsed)} MB rss=${mb(g.rss)} MB external=${mb(g.external)} arrayBuffers=${mb(g.arrayBuffers)}`);
    const table = (a, b) => Object.entries(b).map(([k, v]) => [k, v.n - (a[k]?.n ?? 0), v.bytes - (a[k]?.bytes ?? 0)]).filter(([, n]) => n > 0).sort((x, y) => y[2] - x[2]).slice(0, 14)
      .map(([k, n, bytes]) => `${k}: ${(n * 60 / secs).toFixed(1)}/min, ${(bytes * 60 / secs / 1048576).toFixed(2)} MB/min`);
    console.log(`[idle reads per minute]\n  ${table(r0, r1).join("\n  ")}`);
    const sites = await (await fetch(`http://127.0.0.1:${probePort}/readsites`)).json();
    if (Object.keys(sites).length) console.log(`[who reads the traced files, per minute]\n  ${Object.entries(sites).sort((a, b) => b[1].n - a[1].n).slice(0, 12).map(([k, v]) => `${(v.n * 60 / secs).toFixed(1)}/min  ${k}`).join("\n  ")}`);
    console.log(`[idle writes per minute]\n  ${table(w0, w1).join("\n  ")}`);
    throw Object.assign(new Error("idle run done"), { idleDone: true });
  }
  const points = [{ sessions: 0, heap: base.heapUsed, rss: base.rss }];
  const step = Math.max(1, Math.floor(SESSIONS / 6));
  // What manta-server republishes to its clients while the sessions churn (events per kind), as evidence the pump saw them.
  const seenKinds = {};
  const rawTypes = {};
  const sseAbort = new AbortController();
  void (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${serverPort}/events`, { signal: sseAbort.signal });
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = frame.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          try {
            const evt = JSON.parse(line.slice(6));
            seenKinds[evt.kind] = (seenKinds[evt.kind] ?? 0) + 1;
            if (evt.kind === "opencode") rawTypes[evt.payload?.type] = (rawTypes[evt.payload?.type] ?? 0) + 1;
          } catch { /* partial frame */ }
        }
      }
    } catch { /* aborted at the end */ }
  })();
  const writes0 = await (await fetch(`http://127.0.0.1:${probePort}/writes`)).json();
  const t0 = Date.now();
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
  // Peak heap DURING the run (no forced GC): a backlog of queued work shows here even when it drains afterwards.
  let peakHeap = base.heapUsed;
  let peakRss = base.rss;
  const sampler = setInterval(() => {
    fetch(`http://127.0.0.1:${probePort}/mem?nogc=1`).then((r) => r.json()).then((m) => {
      peakHeap = Math.max(peakHeap, m.heapUsed);
      peakRss = Math.max(peakRss, m.rss);
    }).catch(() => {});
  }, 500);
  // How often the server rewrites its big stores while sessions come and go (distinct mtimes seen).
  const rewrites = {};
  const watched = ["handoffs.json", "delegate-jobs.json", "routines.json"];
  const mtimes = {};
  const storeWatcher = setInterval(() => {
    for (const f of watched) {
      try {
        const m = statSync(join(stateHome, ".manta", f)).mtimeMs;
        if (mtimes[f] !== undefined && m !== mtimes[f]) rewrites[f] = (rewrites[f] ?? 0) + 1;
        mtimes[f] = m;
      } catch { /* not there */ }
    }
  }, 100);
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
  clearInterval(sampler);
  clearInterval(storeWatcher);
  {
    const w1 = await (await fetch(`http://127.0.0.1:${probePort}/writes`)).json();
    const diff = Object.entries(w1)
      .map(([k, v]) => [k, v.n - (writes0[k]?.n ?? 0), v.bytes - (writes0[k]?.bytes ?? 0)])
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[2] - a[2])
      .slice(0, 8);
    console.log(`[server file writes during run: file, count, bytes] ${JSON.stringify(diff)}`);
  }
  console.log(`[store rewrites during run] ${JSON.stringify(rewrites)}`);
  console.log(`[peak during run] heapUsed=${mb(peakHeap)} MB rss=${mb(peakRss)} MB`);
  await sleep(5000);
  const end = await probe();
  points.push({ sessions: done, heap: end.heapUsed, rss: end.rss });
  try {
    const st = statSync(join(stateHome, ".manta", "handoffs.json"));
    console.log(`[handoffs.json] ${st.size} bytes, rewritten ${((Date.now() - st.mtimeMs) / 1000).toFixed(1)}s ago`);
  } catch { /* no handoffs store */ }
  sseAbort.abort();
  console.log(`[bus kinds] ${JSON.stringify(seenKinds)}`);
  console.log(`[raw opencode event types] ${JSON.stringify(rawTypes)}`);
  console.log(`[run took ${((Date.now() - t0) / 1000).toFixed(1)}s]`);
  console.log(`[end ${done} sessions, ${failed} failed] heapUsed=${mb(end.heapUsed)} MB rss=${mb(end.rss)} MB`);
  if (SNAP_DIR) {
    mkdirSync(SNAP_DIR, { recursive: true });
    const file = join(SNAP_DIR, "after.heapsnapshot");
    await (await fetch(`http://127.0.0.1:${probePort}/snap?file=${encodeURIComponent(file)}`)).json();
    console.log(`[snapshot] ${file}`);
  }
  const perSessionKb = ((end.heapUsed - base.heapUsed) / 1024) / Math.max(1, done - failed);
  const peakKb = ((peakHeap - base.heapUsed) / 1024) / Math.max(1, done - failed);
  console.log(`RETAINED ${perSessionKb.toFixed(0)} KB per session after a forced GC (limit ${MAX_KB_PER_SESSION})`);
  console.log(`PEAK ${peakKb.toFixed(0)} KB per session during the run, before any GC (limit ${MAX_PEAK_KB_PER_SESSION}) — a backlog of queued work shows here`);
  if (failed > done / 2) { console.log("FAIL: too many one-shots failed to be a meaningful run"); exitCode = 1; }
  else if (perSessionKb > MAX_KB_PER_SESSION || peakKb > MAX_PEAK_KB_PER_SESSION) exitCode = 1;
} catch (e) {
  if (!e?.idleDone) {
    console.log(`ERROR ${e?.stack ?? e}`);
    exitCode = 1;
  }
} finally {
  if (exitCode || process.env.CHURN_VERBOSE) console.log(`--- manta-server log (tail) ---\n${serverLog.split("\n").slice(-40).join("\n")}`);
  await cleanup();
}
process.exit(exitCode);
