#!/usr/bin/env node
// A conversation that fills up is handed off BEFORE opencode compacts it
// (docs/superpowers/specs/2026-12-28-handoff-before-compaction.md): the REAL pinned OpenCode V2 binary with the box's `manta` and
// `manta-optimizer` plugins, the REAL manta-server, a scripted stand-in for the model that reports how full the context is.
//
//   node scripts/opencode-v2/handoff-before-compaction.e2e.mjs [--only a,b]
//
// MANTA_E2E_ROOT=<tree> runs the same scenarios against another checkout's server and plugins (to see them fail there).
//
// SAFETY: everything runs in one temp folder: opencode (sandbox.mjs), manta-server (own state home, own port) and tmux
// (own TMUX_TMPDIR). The live opencode (:4096), manta-server (:8787), tmux server and ~/.manta are never touched.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { freePort, startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const ROOT = resolve(process.env.MANTA_E2E_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const from = (rel) => import(pathToFileURL(join(ROOT, rel)).href);
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1].split(",") : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MODEL = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
const WINDOW = 200_000; // budget 120k; opencode compacts at about 170k
const SMALL = 30_000;
const OVER = 130_000;
const FIRM = "The working budget is used up";

// ---- the scripted model ---------------------------------------------------------------------------------------------
const { TEMPLATE_HEADINGS } = await from("src/server/handoff/text.mjs");
const HANDOFF_BODY = TEMPLATE_HEADINGS.map((h) => `## ${h}\nwork in progress`).join("\n\n");
/** Set by each scenario: how full every turn request says it is, given how many tool results the current turn holds. */
let script = { tokens: () => SMALL, tool: () => null };
/** What a NEW session does on the handoff text; null: a small, short turn. */
let openingScript = null;
const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => c.text ?? "").join("\n"));
/** The tool results since the last message a person (or Manta) wrote. */
function resultsSoFar(body) {
  let n = 0;
  for (const m of [...(body.messages ?? [])].reverse()) {
    const results = Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result").length : 0;
    if (results) n += results;
    else if (m.role === "user" && /^step /m.test(textOf(m))) break;
  }
  return n;
}
const decideFn = (body) => {
  const all = (body.messages ?? []).map(textOf).join("\n");
  if ((body.messages ?? []).slice(-1).some((m) => textOf(m).includes("manta-handoff-generate"))) return { kind: "text", text: HANDOFF_BODY };
  // opencode's compaction: the summary has to carry the headings its request names, or it counts as failed
  const asked = textOf(body.messages?.at(-1));
  if (/summarize the conversation|summary template/i.test(asked)) {
    const headings = (body.messages ?? []).map(textOf).findLast((t) => /summarize the conversation/i.test(t)).match(/^#{2,3} .+$/gm) ?? [];
    return { kind: "text", text: headings.map((h) => `${h}\n- (none)`).join("\n\n") };
  }
  if (!(body.tools ?? []).length) return { kind: "text", text: "Summary of the work so far." };
  // a new session's first turn (on the handoff text) is small and short, whatever the scenario does to the chat it came from,
  // unless the scenario scripts it
  const opening = (body.messages ?? []).map(textOf).findLast((t) => /^step \d+$/m.test(t.trim()) || t.includes("## Current state"));
  if (opening?.includes("## Current state")) return openingScript?.(body, all) ?? { kind: "text", text: "Carrying on.", inputTokens: SMALL };
  const n = resultsSoFar(body);
  const tool = script.tool(n, all, body);
  return { ...(tool ?? { kind: "text", text: `done ${n}` }), inputTokens: script.tokens(n, all) };
};
const shell = (body, command) => ({ kind: "tool", name: (body.tools ?? []).map((t) => t.name).find((x) => /^(bash|shell)$/i.test(x)), input: { command, description: "work" } });

// ---- the box --------------------------------------------------------------------------------------------------------
const mock = await startMockAnthropic({ decideFn });
const serverPort = await freePort();
const probePort = await freePort();
const TOKEN = "ab34".repeat(8);
const sharedState = join(process.env.TMPDIR ?? "/tmp", `handoff-e2e-${process.pid}`);
mkdirSync(join(sharedState, ".manta"), { recursive: true });
mkdirSync(join(sharedState, "tmux"), { recursive: true });
writeFileSync(join(sharedState, ".manta", "config.json"), // (the markers: without them the server's one-time config migrations reset the mode to "suggest")
JSON.stringify({ projects: [], handoffMode: "auto", handoffModeDefaultMigrated: true, cacheTtlChoiceMigrated: true }));
const sb = await startSandbox({
  binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
  dirs: ["repo"],
  plugins: ["manta", "manta-optimizer"].map((n) => join(ROOT, "docs", "opencode-plugins-v2", n)),
  config: {
    permission: { "*": "allow" },
    provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" }, models: { [MODEL.modelID]: { limit: { context: WINDOW, output: 8000 } } } } },
  },
  env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: `http://127.0.0.1:${serverPort}`, MANTA_BOX_TOKEN: TOKEN, MANTA_STATE_HOME: sharedState },
});
const repo = sb.dirs.repo;
process.env.TMUX_TMPDIR = join(sharedState, "tmux");
delete process.env.TMUX;
process.env.MANTA_STATE_HOME = sharedState;
process.env.MANTA_OPENCODE_PASSWORD = sb.password;
const oc = await from("src/server/opencode.mjs");
oc._setApiBase(sb.url);
const tmux = (...a) => execFileSync("tmux", a, { env: process.env, encoding: "utf8" });
tmux("new-session", "-d", "-s", "proj", "-c", repo);

let server = null;
let serverLog = "";
const api = async (method, path, body) => {
  const res = await fetch(`http://127.0.0.1:${serverPort}${path}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.error) throw new Error(`${method} ${path} → ${res.status} ${out.error ?? ""} ${out.message ?? ""}`);
  return out;
};
const rpc = async (channel, ...args) => (await api("POST", `/rpc/${encodeURIComponent(channel)}`, { args })).result;
async function startServer() {
  const x = join(sb.root, "xdg");
  server = spawn(process.execPath, ["--expose-gc", "--import", join(ROOT, "scripts/opencode-v2/session-churn-preload.mjs"), join(ROOT, "src/server/index.mjs")], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH, LANG: "C.UTF-8", HOME: join(sb.root, "home"), TMUX_TMPDIR: process.env.TMUX_TMPDIR,
      XDG_CONFIG_HOME: join(x, "config"), XDG_DATA_HOME: join(x, "data"), XDG_CACHE_HOME: join(x, "cache"), XDG_STATE_HOME: join(x, "state"),
      MANTA_STATE_HOME: sharedState, MANTA_OPENCODE_PASSWORD: sb.password, MANTA_AUTH_DISABLED: "1", MANTA_MOBILE_HOST: "127.0.0.1", MANTA_MOBILE_PORT: String(serverPort),
      CHURN_OC_URL: sb.url, CHURN_PROBE_PORT: String(probePort),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const keep = (d) => (serverLog += d);
  server.stdout.on("data", keep);
  server.stderr.on("data", keep);
  await until("manta-server answers", async () => (await fetch(`http://127.0.0.1:${serverPort}/api/handoff?sessionId=x`).catch(() => null))?.ok, 90_000);
  await sleep(3000); // its event stream
}
async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const gone = new Promise((r) => server.once("exit", r));
  server.kill("SIGKILL");
  await gone;
}

async function until(what, probe, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await probe();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting: ${what}`);
    await sleep(300);
  }
}

// ---- chats ------------------------------------------------------------------------------------------------------------
let steps = 0;
let windows = 0;
async function chat({ window = true, metadata } = {}) {
  const { id } = await oc.createSession({ directory: repo, title: `chat ${++windows}`, ...(metadata ? { metadata } : {}) });
  if (window) {
    tmux("new-window", "-d", "-t", "proj", "-n", `w${windows}`, "-c", repo, "sleep 100000");
    tmux("set-option", "-w", "-t", `proj:w${windows}`, "@manta-session-id", id);
    await sleep(1500); // made behind the server's back: outlast its 1 s window-list cache
  }
  return id;
}
const idle = async (sid) => !(await oc.listActiveSessionIds()).includes(sid);
async function send(sid) {
  const text = `step ${++steps}`;
  const before = mock.requests.length;
  await rpc("opencode:prompt", { sessionId: sid, text, model: MODEL });
  await until("the turn starts", () => mock.requests.length > before);
  return text;
}
async function turn(sid, tokens = SMALL) {
  script = { tokens: () => tokens, tool: () => null };
  await send(sid);
  await until("the turn ends", () => idle(sid), 90_000);
}
const state = (sid) => api("GET", `/api/handoff?sessionId=${sid}`);
const timeline = (sid) => oc.listRawTimeline(sid, { maxPages: 5 });
const compactions = async (sid) => (await timeline(sid)).filter((r) => r.type === "compaction").length;
const compacted = async (sid) => (await timeline(sid)).some((r) => r.type === "compaction" && r.status === "completed");
/** The committed handoff of `sid`, or null after `ms`. */
async function handedOff(sid, ms = 45_000) {
  try {
    return await until("a handoff", async () => (await state(sid)).records.find((r) => r.state === "committed" && r.fromSessionId === sid), ms);
  } catch {
    return null;
  }
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push(!!ok);
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${detail ? ` — ${ok ? detail.slice(0, 40) : detail}` : ""}`);
};
const describeState = async (sid) => `records: ${JSON.stringify((await state(sid)).records.map((r) => [r.trigger, r.state, r.reason]))}, compactions: ${await compactions(sid)}`;
async function expectHandoff(label, sid) {
  const rec = await handedOff(sid);
  check(`${label}: handed off`, rec, rec ? `by ${rec.trigger}` : await describeState(sid));
  if (!rec) return null;
  await until("the new session's turn ends", () => idle(rec.successorId));
  check(`${label}: no compaction in either session`, (await compactions(sid)) + (await compactions(rec.successorId)) === 0);
  return rec;
}

async function sideChatSession() {
  // the real ask store, as src/server/asks/work.mjs uses it: the ask, its working conversation, and that session's stamp
  const { createRequestStore } = await from("src/server/requests/store.mjs");
  const { createAskStore } = await from("src/server/asks/store.mjs");
  const store = createAskStore({ handle: createRequestStore({ path: join(sharedState, ".manta", "requests", "state.sqlite") }).trackerHandle() });
  const main = await chat();
  const ask = store.tx(() => store.create({ project: "proj", title: "a side topic", session: main }));
  const sid = await chat({ window: false, metadata: { mantaAsk: ask.id } });
  store.tx(() => store.mark(ask.id, { work_session: sid }));
  return sid;
}

const scenarios = {
  async a() {
    const sid = await chat();
    await turn(sid);
    await turn(sid, OVER);
    await expectHandoff("a. regular chat", sid);
  },
  async b() {
    const sid = await sideChatSession();
    await turn(sid);
    await turn(sid, OVER);
    const rec = await expectHandoff("b. side chat", sid);
    if (!rec) return;
    await turn(rec.successorId, OVER);
    await expectHandoff("b. its successor, filled up within 30 minutes", rec.successorId);
  },
  async c() {
    const sid = await chat();
    await turn(sid);
    script = { tokens: (n) => (n ? OVER : SMALL), tool: (n, _all, body) => (n ? null : shell(body, "sleep 20")) };
    await send(sid);
    await sleep(3000);
    await stopServer();
    await startServer();
    check("c. the turn was still running after the restart", !(await idle(sid)));
    await until("the turn ends", () => idle(sid), 90_000);
    await expectHandoff("c. a turn that ran across a restart", sid);
  },
  async d() {
    const sid = await chat();
    await turn(sid);
    const before = mock.requests.length;
    // one long turn, seconds long: past the budget (120k) and on towards the compaction point (about 170k)
    script = {
      tokens: (n) => [125_000, 145_000, 155_000, 160_000][Math.min(n, 3)],
      tool: (n, all, body) => {
        if (JSON.stringify(body.messages).includes("Handoff queued")) return null;
        const name = (body.tools ?? []).map((t) => t.name).find((x) => /^(manta_)?handoff$/.test(x));
        if (all.includes(FIRM)) return { kind: "tool", name, input: { action: "handoff", body: HANDOFF_BODY } };
        return n < 5 ? shell(body, "sleep 2") : null;
      },
    };
    await send(sid);
    await until("the turn ends", () => idle(sid), 180_000);
    check("d. the firm note was in a model request", mock.requests.slice(before).some((r) => JSON.stringify(r.body.messages).includes(FIRM)));
    check("d. the model called handoff", mock.requests.slice(before).some((r) => /^(manta_)?handoff$/.test(r.decision.name ?? "")));
    const answers = (await timeline(sid)).flatMap((r) => r.content ?? []).filter((c) => c.type === "tool" && /handoff/.test(c.name));
    check("d. the handoff call was accepted", answers.some((c) => JSON.stringify(c.state).includes("Handoff queued")), JSON.stringify(answers.map((c) => c.state)).slice(0, 700));
    const rec = await expectHandoff("d. one long turn", sid);
    if (rec) check("d. it was the agent's handoff", rec.trigger === "agent", rec.trigger);
  },
  async g() {
    const sid = await chat();
    await turn(sid);
    // every new session opens over budget and does whatever a note tells it to: it must not hand off again and again
    openingScript = (body, all) => {
      const sofar = JSON.stringify(body.messages);
      const name = (body.tools ?? []).map((t) => t.name).find((x) => /^(manta_)?handoff$/.test(x));
      const told = all.includes("call `handoff`") && !sofar.includes("Handoff queued") && name;
      const steps = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result").length;
      const tool = told ? { kind: "tool", name, input: { action: "handoff", body: HANDOFF_BODY } } : steps < 4 && body.tools?.length ? shell(body, "sleep 2") : { kind: "text", text: "Carrying on." };
      return { ...tool, inputTokens: OVER };
    };
    try {
      await turn(sid, OVER);
      const rec = await handedOff(sid);
      if (!rec) return check("g. handed off once", false, await describeState(sid));
      await sleep(5000);
      await until("the new session's turn ends", () => idle(rec.successorId), 90_000);
      const again = await handedOff(rec.successorId, 20_000);
      check("g. a new session that opens over budget and obeys every note is not handed off again", !again, again ? `by ${again.trigger}` : "");
    } finally {
      openingScript = null;
    }
  },
  async e() {
    const sid = await chat();
    await turn(sid);
    await turn(sid);
    await rpc("opencode:compact-session", sid);
    await until("a compaction", () => compacted(sid)).catch(() => {});
    check("e. /compact still compacts", await compacted(sid));
  },
  async f() {
    const sid = await chat();
    await turn(sid);
    await turn(sid);
    const said = (await timeline(sid)).filter((r) => r.type === "user").map((r) => r.id);
    // one step reports a nearly full window and goes on with a tool; everything after it is small again
    let asked = 0;
    script = {
      tokens: () => (asked === 1 ? 185_000 : 20_000),
      tool: (_n, _all, body) => (++asked === 1 ? shell(body, "true") : null),
    };
    await send(sid);
    await until("the turn ends", () => idle(sid), 90_000);
    const rows = await timeline(sid);
    check("f. a turn that ignores the note is compacted by opencode", await compacted(sid));
    const after = rows.slice(rows.findLastIndex((r) => r.type === "compaction") + 1);
    check("f. and goes on to its reply", after.some((r) => r.type === "assistant" && JSON.stringify(r.content).includes("done")), JSON.stringify(rows.slice(-6).map((r) => [r.type, r.outcome, JSON.stringify(r.content ?? r.text ?? r.summary ?? "").slice(0, 100)])));
    check("f. no message is lost", said.every((id) => rows.some((r) => r.id === id)) && rows.filter((r) => r.type === "user").length === said.length + 1);
  },
};

let failed = false;
try {
  await startServer();
  for (const [name, run] of Object.entries(scenarios)) {
    if (only && !only.includes(name)) continue;
    console.log(`--- ${name}`);
    try {
      await run();
    } catch (e) {
      check(`${name}: ran to completion`, false, e?.stack ?? String(e));
    }
  }
} catch (e) {
  failed = true;
  console.log(e?.stack ?? e);
} finally {
  if (failed || results.includes(false)) console.log(`--- manta-server log (handoff lines)\n${serverLog.split("\n").filter((l) => /handoff|Error/i.test(l)).slice(-30).join("\n")}`);
  await stopServer();
  try {
    tmux("kill-server");
  } catch {
    /* already gone */
  }
  await sb.stop().catch(() => {});
  await mock.close();
}
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(failed || results.includes(false) ? 1 : 0);
