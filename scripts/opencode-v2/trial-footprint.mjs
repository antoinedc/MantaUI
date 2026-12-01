#!/usr/bin/env node
// What does one running Architect trial case cost the box? A measurement, not a pass/fail check.
//
//   node scripts/opencode-v2/trial-footprint.mjs --repo /path/to/a/project [--levels 1,2,4] [--steps 24] [--delay 1500] [--out DIR]
//
// For each level K (concurrent cases) the script makes K real private copies of the project with the SAME command the trials module uses
// (`git clone --local --no-hardlinks`, then drop the remote), starts K sessions on the REAL pinned OpenCode V2 binary (sandboxed: own
// HOME/XDG, own port; the live opencode and manta-server are never contacted) under the REAL `buildTrialRuleset`, and lets a scripted
// stand-in for the model run a tool-using case: `--steps` read / glob / grep calls over the copy (a first-byte delay of `--delay`
// ms per model turn stands in for model latency), then a final answer. It samples the opencode process tree every second and reports,
// per level: wall time, peak and idle RSS, CPU seconds, the disk each copy takes, and how much the sandbox's opencode data grew.
//
// What it does NOT measure: manta-server's side (a case's session state there is bounded: two transcripts of at most 200 000 characters
// until the trial settles) and a real model's token streaming. The numbers are per CASE (one run of one case): a trial of 3 cases runs 6.
//
// SAFETY: copies go under --out (default: the dev-cache volume), never /tmp on the small root disk, and are removed after each level.

import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { buildTrialRuleset, TRIAL_BLOCK_DESCRIPTION } from "../../src/server/agentTrials.mjs";
import { mintSessionId } from "../../src/server/delegate.mjs";
import { MODES } from "../../src/shared/autonomyShared.mjs";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const REPO = resolve(arg("repo", "."));
const LEVELS = String(arg("levels", "1,2")).split(",").map(Number).filter((n) => n > 0);
const STEPS = Number(arg("steps", 24));
const DELAY = Number(arg("delay", 1500));
const OUT = resolve(arg("out", "/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/trial-footprint"));
const MB = (kb) => Math.round(kb / 1024);

const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });
const duKb = (dir) => Number(sh("du", ["-sk", dir]).stdout.split("\t")[0]) || 0;
const memAvailKb = async () => Number(/MemAvailable:\s+(\d+)/.exec(await readFile("/proc/meminfo", "utf8"))?.[1] ?? 0);

/** pid + all its descendants, from /proc */
function tree(rootPid) {
  const kids = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = procStat(name);
      if (!stat) continue;
      (kids.get(stat.ppid) ?? kids.set(stat.ppid, []).get(stat.ppid)).push(Number(name));
    } catch {
      /* gone */
    }
  }
  const out = [rootPid];
  for (let i = 0; i < out.length; i++) out.push(...(kids.get(out[i]) ?? []));
  return out;
}
function procStat(pid) {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = s.slice(s.lastIndexOf(")") + 2).split(" ");
    return { ppid: Number(rest[1]), cpuTicks: Number(rest[11]) + Number(rest[12]) };
  } catch {
    return null;
  }
}
function rssKb(pid) {
  try {
    return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);
  } catch {
    return 0;
  }
}
const sample = (rootPid) => {
  const pids = tree(rootPid);
  return { rss: pids.reduce((n, p) => n + rssKb(p), 0), cpuTicks: pids.reduce((n, p) => n + (procStat(p)?.cpuTicks ?? 0), 0), procs: pids.length };
};

// the scripted case: a tool-using read-only investigation of the copy (the V2 binary has no `list` tool: read, glob, grep)
const PLAN = [
  { re: /^glob$/i, input: () => ({ pattern: "*" }) },
  { re: /^read$/i, input: (d) => ({ path: join(d, "package.json") }) },
  { re: /^glob$/i, input: () => ({ pattern: "src/server/*.mjs" }) },
  { re: /^grep$/i, input: () => ({ pattern: "createAgentTrials", include: "*.mjs" }) },
  { re: /^read$/i, input: (d) => ({ path: join(d, "src/server/agentTrials.mjs") }) },
  { re: /^grep$/i, input: () => ({ pattern: "MAX_RUNNING_CASES" }) },
];
let CWD_OF = new Map(); // session → copy folder, set per level (the model's tool inputs name the copy)
const decideFn = (body) => {
  let step = 0;
  for (const m of body.messages ?? []) if (Array.isArray(m.content)) step += m.content.filter((c) => c.type === "tool_result").length;
  if (step >= STEPS) return { kind: "text", text: "Investigation done: the copy was read, nothing changed." };
  const call = PLAN[step % PLAN.length];
  const name = (body.tools ?? []).map((t) => t.name).find((n) => call.re.test(n));
  const dir = [...CWD_OF.values()][step % Math.max(1, CWD_OF.size)];
  if (!name) console.log(`[footprint] no tool matching ${call.re}; offered: ${(body.tools ?? []).map((t) => t.name).join(", ")}`);
  return name ? { kind: "tool", name, input: call.input(dir) } : { kind: "text", text: `no tool ${call.re}` };
};

async function main() {
  if (!existsSync(join(REPO, ".git"))) throw new Error(`--repo ${REPO} is not a git checkout`);
  await mkdir(OUT, { recursive: true });
  const mock = await startMockAnthropic({ decideFn });
  mock.setDelay(DELAY);
  const sbConfig = { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, agent: { "agent-trial-tr_fp": { mode: "primary", description: TRIAL_BLOCK_DESCRIPTION, prompt: "You are a trial probe.", permission: { "*": "deny" } } } };
  const sb = await startSandbox({ binary: await ensureBinary({ log: () => {} }), config: sbConfig, env: { ANTHROPIC_API_KEY: "mock" } });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(sb.url);
  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const home = join(sb.root, "home");
  const rows = [];
  try {
    const idle = sample(sb.pid);
    console.log(`idle sandboxed opencode: ${MB(idle.rss)} MB RSS, ${idle.procs} process(es)`);
    for (const k of LEVELS) {
      const dirs = [];
      const t0 = Date.now();
      for (let i = 0; i < k; i++) {
        const dir = join(OUT, `case-${k}-${i}`);
        await rm(dir, { recursive: true, force: true });
        const r = sh("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "clone", "--local", "--no-hardlinks", "-q", REPO, dir]);
        if (r.status !== 0) throw new Error(`clone failed: ${r.stderr}`);
        sh("git", ["-C", dir, "remote", "remove", "origin"]);
        dirs.push(dir);
      }
      const cloneMs = Date.now() - t0;
      const copyKb = duKb(dirs[0]);
      CWD_OF = new Map(dirs.map((d, i) => [`s${i}`, d]));
      const dataBefore = duKb(join(sb.root, "xdg"));
      const before = sample(sb.pid);
      const availBefore = await memAvailKb();
      let peakRss = before.rss;
      let peakAvailDrop = 0;
      const start = Date.now();
      const timer = setInterval(async () => {
        peakRss = Math.max(peakRss, sample(sb.pid).rss);
        peakAvailDrop = Math.max(peakAvailDrop, availBefore - (await memAvailKb()));
      }, 1000);
      await Promise.all(
        dirs.map(async (dir) => {
          const id = mintSessionId();
          const rules = buildTrialRuleset({ isolation: "none", dir: join(home, "draft"), home, policy: { ...MODES.balanced }, sessionID: id });
          const sess = await oc.createSession({ id, directory: dir, agent: "agent-trial-tr_fp", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, permission: rules, title: "footprint" });
          await api("POST", `/api/session/${sess.id}/prompt`, { text: "Investigate the project and report.", agent: "agent-trial-tr_fp" });
          await api("POST", `/api/experimental/session/${sess.id}/wait`);
        }),
      );
      clearInterval(timer);
      const after = sample(sb.pid);
      const wallS = (Date.now() - start) / 1000;
      const row = {
        concurrent: k,
        cloneSecondsEach: +(cloneMs / 1000 / k).toFixed(1),
        copyMB: MB(copyKb),
        wallSeconds: +wallS.toFixed(1),
        opencodeRssIdleMB: MB(before.rss),
        opencodeRssPeakMB: MB(peakRss),
        opencodeRssAfterMB: MB(after.rss),
        peakRssGrowthPerCaseMB: MB((peakRss - before.rss) / k),
        cpuSecondsPerCase: +((after.cpuTicks - before.cpuTicks) / 100 / k).toFixed(1),
        opencodeDataGrowthPerCaseMB: MB((duKb(join(sb.root, "xdg")) - dataBefore) / k),
        systemMemAvailableDropPeakMB: MB(peakAvailDrop),
        modelTurns: mock.requests.length,
      };
      rows.push(row);
      console.log(JSON.stringify(row));
      for (const d of dirs) await rm(d, { recursive: true, force: true });
    }
  } finally {
    await sb.stop();
    await mock.close();
  }
  await writeFile(join(OUT, "footprint.json"), `${JSON.stringify({ repo: REPO, steps: STEPS, delayMs: DELAY, rows }, null, 2)}\n`);
  console.table(rows);
}
main().catch((e) => {
  console.error(e?.stack ?? e);
  process.exit(1);
});
