#!/usr/bin/env node
// Proof for the unattended-work spec, step 1 (docs/superpowers/specs/2026-12-17-unattended-work-reliability.md, 4.E, AC-E1), on the
// REAL pinned OpenCode V2 binary, no API spend:
//
//   node scripts/opencode-v2/shell-env.e2e.mjs
//
// Question: with the `manta` plugin loaded, does a shell an agent or a lead chat runs (a) see neither OPENCODE_DB nor OPENCODE_PASSWORD,
// and (b) fail to hijack the serve's live sessions when it starts a throwaway `opencode run` with a temp HOME / XDG (the 2026-12-17 03:24
// incident)? And is the probe able to see a hijack at all (positive control: the same child WITH the live OPENCODE_DB)?
//
// How: the sandbox serve is started with OPENCODE_DB at a "live" store and the plugin loaded. A scripted stand-in for the model calls the
// built-in `shell` tool. A "lead" session runs a long shell command (so its turn is in flight, claimed by the serve). From a second session
// (another location), a shell starts `opencode run` with a temp HOME and XDG, as the incident did. opencode resumes every session it finds
// mid-turn when it starts: a child that opens the live store posts a "restart" notice (`session.synthetic`, metadata.notice "restart") into
// the lead. The lead must get none, and finish its turn untouched.
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG, and the "live" store is a throwaway file). The real box's
// opencode and manta-server are never contacted; the child's HOME and XDG are temp folders.

import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { freePort, startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 2500)}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const COUNT = `echo "count=$(env | grep -c '^OPENCODE_\\(DB\\|PASSWORD\\)=')" "pwlen=\${#OPENCODE_PASSWORD}" "dbset=\${OPENCODE_DB:+yes}"`;
const LEAD_SLEEP = 50;
const CHILD_TIMEOUT = 35;

const binary = await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) });
const liveDir = await mkdtemp(join(tmpdir(), "manta-live-db-"));
const LIVE_DB = join(liveDir, "opencode-v2.db");

/** What the scripted model does, by the tag its session's first prompt carries: [commands…], then a final text. */
let SCRIPTS = {};
const tagOf = (body) => {
  for (const m of body.messages ?? []) {
    if (m.role !== "user") continue;
    const texts = typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text);
    for (const t of texts) {
      const hit = /TAG=([a-z0-9-]+)/.exec(t);
      if (hit) return hit[1];
    }
  }
  return null;
};
const toolResultTexts = (body) =>
  (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : [])).map((c) => (typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join("\n")));
const decideFn = (body) => {
  const tag = tagOf(body);
  const script = tag ? SCRIPTS[tag] : undefined;
  const step = toolResultTexts(body).length;
  if (!script || step >= script.length) return { kind: "text", text: `done-${tag}` };
  const name = (body.tools ?? []).map((t) => t.name).find((n) => /^shell$/.test(n));
  return name ? { kind: "tool", name, input: { command: script[step] } } : { kind: "text", text: "no shell tool" };
};

const mock = await startMockAnthropic({ decideFn });
const oc = await import("../../src/server/opencode.mjs");
const { createForeignResumeWatch, readServeUptimeMs } = await import("../../src/server/foreignResume.mjs");
const sb = await startSandbox({
  binary,
  dirs: ["other"],
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", external_directory: "allow" }, agent: {} },
  plugins: [{ src: PLUGIN_DIR, name: "manta" }],
  // the serve's environment carries the live store and the password, as opencode-serve's does on a box
  env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: "http://127.0.0.1:9", MANTA_BOX_TOKEN: "ef12".repeat(8), OPENCODE_DB: LIVE_DB },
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
  const wait = (id, ms = 120_000) => Promise.race([api("POST", `/api/experimental/session/${id}/wait`), sleep(ms).then(() => Promise.reject(new Error(`session ${id} did not finish in ${ms} ms`)))]);
  const start = async (directory, tag, script) => {
    SCRIPTS[tag] = script;
    const sess = await oc.createSession({ directory, title: tag, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, agent: "build" });
    await api("POST", `/api/session/${sess.id}/prompt`, { text: `TAG=${tag} go` });
    return sess.id;
  };
  const resultsOf = (tag) => {
    const bodies = mock.requests.map((r) => r.body).filter((b) => tagOf(b) === tag);
    return toolResultTexts(bodies.at(-1) ?? {});
  };
  const waitActive = async (id) => {
    for (let i = 0; i < 120; i++) {
      if ((await oc.listActiveSessionIds()).includes(id)) return true;
      await sleep(250);
    }
    return false;
  };
  const restartNotices = async (id) => (await oc.listRawTimeline(id, { type: "synthetic" })).filter((r) => r?.metadata?.notice === "restart");

  check("sandbox: the serve really runs on the 'live' store named by OPENCODE_DB", await stat(LIVE_DB).then(() => true, () => false), LIVE_DB);

  // The box's own takeover watch, wired as src/server/index.mjs wires it (real reads of the sandbox serve, its real pid); the start-up grace
  // is short here because the sandbox serve has only been up for a minute or so.
  const lines = [];
  const watch = createForeignResumeWatch({
    serveUptimeMs: () => readServeUptimeMs({ readPid: async () => sb.pid }),
    listRunning: () => oc.listActiveSessionIds(),
    readSynthetics: (sid) => oc.listRawTimeline(sid, { type: "synthetic", maxPages: 1, limit: 20 }),
    log: (l) => lines.push(l),
    graceMs: 5_000,
  });

  // One round: a lead's turn is in flight, a shell of another session (another location) starts `opencode run` with a temp HOME and XDG.
  // `childEnv` is what the probe adds in front of the child (nothing, or — for the positive control — the live store).
  async function round(label, childEnv) {
    const lead = await start(sb.projectDir, `lead-${label}`, [COUNT, `sleep ${LEAD_SLEEP}; echo lead-finished`]);
    check(`${label}: the lead's turn is in flight`, await waitActive(lead));
    await sleep(1500); // its first shell (the env count) has finished and the long one is running
    await watch.sweep(); // the box sees the lead running (the sweep before a takeover); nothing to log yet
    // `opencode run` talks to a managed background service on a fixed default port, which it starts itself and which keeps the child's
    // environment (and so the store it opens). Each round gets its own port and stops its service, or the next round's child could not start.
    const port = await freePort();
    const childEnv_ = `${childEnv} HOME=$T/home XDG_CONFIG_HOME=$T/c XDG_DATA_HOME=$T/d XDG_CACHE_HOME=$T/ca XDG_STATE_HOME=$T/s OPENCODE_DISABLE_AUTOUPDATE=1`;
    const T = join(sb.root, `child-${label}`); // chosen here, so the child's service can be stopped from here once the notices were looked for
    const childScript = [
      `T=${T} && mkdir -p $T/home $T/c $T/d $T/ca $T/s && cd $T`,
      `env ${childEnv_} ${binary} service set port ${port} >$T/set.txt 2>&1`,
      // OpenCode 2.6.7's `run` uses a private server when no service is running (commands/handlers/run.ts, `autostart: false`), and only
      // the service resumes a store's sessions (2.0.30's `run` started one): the takeover now takes a child that starts it.
      `env ${childEnv_} timeout ${CHILD_TIMEOUT} ${binary} service start >$T/start.txt 2>&1`,
      `env ${childEnv_} timeout ${CHILD_TIMEOUT} ${binary} run "ping" >$T/out.txt 2>&1`,
      `echo "child-exit=$? own-store=$(ls $T/d/opencode 2>/dev/null | tr '\\n' ' ')"; head -c 1200 $T/out.txt; head -c 300 $T/set.txt`,
    ].join("; ");
    const probe = await start(sb.dirs.other, `probe-${label}`, [COUNT, childScript]);
    await wait(probe);
    // A hijack posts its notices seconds after the child's service starts (2.6.7 takes longer than 2.0.30 did, and a service stopped
    // right after `run` exits can be gone before it has): the service is left up while they are looked for, then stopped.
    for (let i = 0; i < 20 && (await restartNotices(lead)).length === 0; i++) await sleep(500);
    execFileSync("bash", ["-c", `T=${T}; env ${childEnv_} timeout 20 ${binary} service stop >/dev/null 2>&1 || true`]);
    // The foreign process fails its victim seconds after its notice (2026-12-17: 1.4 s) and by the next look the victim is off the serve's
    // running list. Here the serve's own long shell may still hold the lead, so for the hijack round the lead is aborted (the serve letting
    // go of it) and the check waits until it is off the list, the state the box finds it in. `victimStillRunning` says whether that held.
    const stillRunning = async () => (await oc.listActiveSessionIds()).includes(lead);
    let victimStillRunning = false;
    if (label === "hijack") {
      await oc.abortSession(lead).catch(() => {});
      for (let i = 0; i < 40 && (victimStillRunning = await stillRunning()); i++) await sleep(500);
    }
    lines.length = 0;
    await watch.sweep();
    return { lead, probe, notices: await restartNotices(lead), lines: [...lines], victimStillRunning };
  }

  // ---- the fix: the child gets nothing of the live store ----
  const fixed = await round("stripped", "");
  const leadCount = resultsOf("lead-stripped")[0] ?? "";
  const probeOut = resultsOf("probe-stripped");
  check("AC-E1: a lead's shell sees neither OPENCODE_DB nor OPENCODE_PASSWORD", /count=0\b/.test(leadCount) && /pwlen=0\b/.test(leadCount) && !/dbset=yes/.test(leadCount), leadCount);
  check("AC-E1: another location's shell (an agent's) sees neither", /count=0\b/.test(probeOut[0] ?? "") && /pwlen=0\b/.test(probeOut[0] ?? "") && !/dbset=yes/.test(probeOut[0] ?? ""), probeOut[0]);
  check("AC-E1: the throwaway `opencode run` ran and opened a store of its own (the temp XDG data dir)", /child-exit=\d+ own-store=.*opencode\.db/.test(probeOut[1] ?? ""), probeOut[1]);
  check("AC-E2: the watch logs nothing for the stripped round", fixed.lines.length === 0, JSON.stringify(fixed.lines));
  check("AC-E1: the throwaway child posted NO 'server restarted' notice into the lead (the live store was never opened)", fixed.notices.length === 0, JSON.stringify(fixed.notices).slice(0, 400));
  await wait(fixed.lead, (LEAD_SLEEP + 30) * 1000);
  const failedTurns = (await oc.listRawTimeline(fixed.lead, { type: "assistant" })).filter((m) => m.error);
  check("AC-E1: the lead's turn finished untouched: its long shell result arrived and no assistant turn failed", resultsOf("lead-stripped").some((t) => /lead-finished/.test(t)) && failedTurns.length === 0, JSON.stringify(failedTurns).slice(0, 400));

  // ---- positive control: the same child with the live store (what an unstripped env gave it) DOES hijack the lead ----
  const control = await round("hijack", `OPENCODE_DB=${LIVE_DB}`);
  check("control: a child handed the live store posts a 'server restarted' notice into the lead (the probe can see a hijack)", control.notices.length > 0, `${control.notices.length} notices; ${resultsOf("probe-hijack")[1] ?? ""}`);
  check("AC-E2: the hijack's victim has already failed and left the serve's running list (the incident's shape)", control.victimStillRunning === false, "the lead was still on the running list 20 s after the abort");
  check("AC-E2: the box's own watch (foreignResume.mjs, real reads, the serve's real process) logs ONE foreign-resume line naming the already-failed lead", control.lines.length === 1 && control.lines[0].includes(`session=${control.lead}`) && /pid-unchanged/.test(control.lines[0]), JSON.stringify(control.lines));
} finally {
  await sb.stop().catch(() => {});
  await mock.close().catch(() => {});
  await rm(liveDir, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
