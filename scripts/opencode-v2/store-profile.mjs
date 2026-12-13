#!/usr/bin/env node
// Store-profile harness: how busy is manta-server's MAIN THREAD while a desktop is open on a box with big stores?
//
//   node scripts/opencode-v2/store-profile.mjs --stores <dir with delegate-jobs.json / routines.json> [--seconds 25] [--chats 2] [--poll-ms 2000] [--out <dir>]
//
// Same sandbox as session-churn.mjs (a real pinned OpenCode V2 binary with a scripted model, the REAL manta-server in throwaway state
// dirs, free ports — never the live box). The state dir is seeded with COPIES of the given stores, then:
//   • --chats K chat sessions run tool turns back to back (the part-update events a working box streams; 0 = none),
//   • a client polls the pages a desktop shows every --poll-ms (Needs you, Fleet, conversations, routines, jobs) and records each call's latency,
//   • for --seconds S the server's main thread is CPU-profiled in-process (the inspector, as attaching to a live server would) while its
//     CPU time and its reads of the store files are counted.
// Prints the main thread's busy share, request latencies, reads per minute (and who reads them) and writes <out>/main.cpuprofile; summarise
// it with cpuprofile-summary.mjs. Needs `npm ci` and network for the pinned binary: run it on a VM (fs-run.sh), not the dev box.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { freePort, startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { summarize } from "./cpuprofile-summary.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : dflt);
const SECONDS = Number(opt("seconds", 25));
const CHATS = Number(opt("chats", 2));
const POLL_MS = Number(opt("poll-ms", 2000));
const STORES = opt("stores", "");
const OUT = resolve(opt("out", "."));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT, { recursive: true });

const serverPort = await freePort();
const mock = await startMockAnthropic({});
const sb = await startSandbox({
  binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
  dirs: ["repo"],
  plugins: [],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock" },
});
const stateHome = join(sb.root, "state");
const home = join(sb.root, "home");
mkdirSync(join(stateHome, ".manta"), { recursive: true });
for (const f of ["delegate-jobs.json", "routines.json"]) {
  if (STORES && existsSync(join(STORES, f))) {
    copyFileSync(join(STORES, f), join(stateHome, ".manta", f));
    console.log(`[seed] ${f}: ${statSync(join(stateHome, ".manta", f)).size} bytes`);
  }
}
const probePort = await freePort();
const server = spawn(process.execPath, ["--expose-gc", "--import", join(HERE, "session-churn-preload.mjs"), join(ROOT, "src", "server", "index.mjs")], {
  cwd: ROOT,
  env: {
    PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home,
    XDG_CONFIG_HOME: join(sb.root, "xdg", "config"), XDG_DATA_HOME: join(sb.root, "xdg", "data"), XDG_CACHE_HOME: join(sb.root, "xdg", "cache"), XDG_STATE_HOME: join(sb.root, "xdg", "state"),
    MANTA_STATE_HOME: stateHome, MANTA_OPENCODE_PASSWORD: sb.password, MANTA_AUTH_DISABLED: "1", MANTA_MOBILE_HOST: "127.0.0.1", MANTA_MOBILE_PORT: String(serverPort),
    CHURN_TRACE_READS: "delegate-jobs.json,routines.json", CHURN_OC_URL: sb.url, CHURN_PROBE_PORT: String(probePort),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
const keep = (d) => { serverLog = (serverLog + d).slice(-30_000); };
server.stdout.on("data", keep);
server.stderr.on("data", keep);
const probe = async (p) => (await fetch(`http://127.0.0.1:${probePort}${p}`)).json();
let stopLoad = false;
const cleanup = async () => {
  stopLoad = true;
  if (server.exitCode === null) server.kill("SIGKILL");
  await sb.stop().catch(() => {});
  await mock.stop?.().catch?.(() => {});
};
process.on("SIGINT", () => cleanup().then(() => process.exit(130)));

let exitCode = 0;
try {
  for (let i = 0; ; i++) {
    if (server.exitCode !== null) throw new Error(`manta-server exited early\n${serverLog}`);
    try { await probe("/mem?nogc=1"); break; } catch { await sleep(500); }
    if (i > 120) throw new Error(`manta-server probe not up\n${serverLog}`);
  }
  await sleep(15_000); // boot work: reconciliation, the first pollers, the stores' compaction
  console.log(serverLog.split("\n").filter((l) => /compacted the (jobs|routines) store/.test(l)).join("\n") || "[boot] no store compaction line");
  process.env.MANTA_STATE_HOME = stateHome;
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(sb.url);

  // ---- the load ----
  const channels = [["agents:needs-you", []], ["agents:tasks", []], ["agents:conversations", [{ lines: true }]], ["agents:fleet", []], ["routines:summary", []], ["delegate:list", []]];
  const latencies = Object.fromEntries(channels.map(([c]) => [c, []]));
  const poller = (async () => {
    while (!stopLoad) {
      await Promise.all(channels.map(async ([channel, a]) => {
        const t = Date.now();
        try {
          await (await fetch(`http://127.0.0.1:${serverPort}/rpc/${encodeURIComponent(channel)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ args: a }) })).text();
          latencies[channel].push(Date.now() - t);
        } catch { latencies[channel].push(Infinity); }
      }));
      await sleep(POLL_MS);
    }
  })();
  const chat = async (n) => {
    const sid = (await oc.createSession({ directory: sb.dirs.repo, title: `load ${n}` })).id;
    for (let turn = 1; !stopLoad; turn++) {
      await oc.sendPrompt({ sessionId: sid, text: `Run exactly this shell command and nothing else: head -c 4000 /dev/zero | tr '\\0' 'o' ; echo turn-${turn}-${n}. Then reply with exactly: done ${turn}`, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" } });
      await sleep(300);
      for (let i = 0; i < 120 && !stopLoad; i++) {
        if (!(await oc.listActiveSessionIds()).includes(sid)) break;
        await sleep(250);
      }
    }
  };
  const chats = Array.from({ length: CHATS }, (_, i) => chat(i).catch((e) => console.log(`[chat ${i}] ${e?.message ?? e}`)));
  await sleep(5000);

  // ---- the window ----
  const hz = 100;
  const pid = server.pid;
  const mainCpu = () => {
    const f = readFileSync(`/proc/${pid}/task/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return (Number(f[11]) + Number(f[12])) / hz;
  };
  for (const c of Object.keys(latencies)) latencies[c].length = 0;
  const r0 = await probe("/reads");
  const w0 = await probe("/writes");
  const cpu0 = mainCpu();
  const t0 = Date.now();
  const file = join(OUT, "main.cpuprofile");
  await probe(`/profile?ms=${SECONDS * 1000}&file=${encodeURIComponent(file)}`);
  const secs = (Date.now() - t0) / 1000;
  const cpu = mainCpu() - cpu0;
  const r1 = await probe("/reads");
  const w1 = await probe("/writes");
  const sites = await probe("/readsites");
  stopLoad = true;
  const pct = (v, q) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null; };
  console.log(`MAIN-THREAD CPU ${(100 * cpu / secs).toFixed(1)}% over ${secs.toFixed(0)} s (/proc)`);
  const { totalMs, idleMs, self, inclusive } = summarize(JSON.parse(readFileSync(file, "utf8")));
  console.log(`MAIN-THREAD BUSY ${(100 * (totalMs - idleMs) / totalMs).toFixed(1)}% (profile)`);
  console.log(`[request latency ms p50/p90/max over ${Math.round(latencies["agents:needs-you"].length)} polls]\n  ${Object.entries(latencies).map(([c, v]) => `${c}: ${pct(v, 0.5)}/${pct(v, 0.9)}/${Math.max(...v.filter(Number.isFinite), 0)}`).join("\n  ")}`);
  const diff = (a, b) => Object.entries(b).map(([k, v]) => [k, v.n - (a[k]?.n ?? 0), v.bytes - (a[k]?.bytes ?? 0)]).filter(([, n]) => n > 0).sort((x, y) => y[2] - x[2]).slice(0, 8).map(([k, n, bytes]) => `${k}: ${(n * 60 / secs).toFixed(1)}/min, ${(bytes * 60 / secs / 1048576).toFixed(2)} MB/min`);
  console.log(`[reads per minute]\n  ${diff(r0, r1).join("\n  ")}\n[writes per minute]\n  ${diff(w0, w1).join("\n  ")}`);
  console.log(`[who reads the stores (whole run)]\n  ${Object.entries(sites).sort((a, b) => b[1].n - a[1].n).slice(0, 8).map(([k, v]) => `${v.n}  ${k}`).join("\n  ")}`);
  const top = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, ms]) => `  ${(100 * ms / totalMs).toFixed(1).padStart(5)}%  ${k}`).join("\n");
  console.log(`[self time]\n${top(self)}\n[inclusive, src/server]\n${top(inclusive)}`);
  await Promise.race([Promise.all([poller, ...chats]), sleep(5000)]);
} catch (e) {
  console.log(`ERROR ${e?.stack ?? e}`);
  console.log(`--- manta-server log (tail) ---\n${serverLog.split("\n").slice(-40).join("\n")}`);
  exitCode = 1;
} finally {
  await cleanup();
}
process.exit(exitCode);
