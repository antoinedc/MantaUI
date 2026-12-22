#!/usr/bin/env node
// A background shell command's result and a handed-off chat (src/server/handoff/engine.mjs), on the REAL pinned OpenCode V2 binary, no API
// spend:
//
//   node scripts/opencode-v2/shell-relay.e2e.mjs
//
// The sandbox runs the REAL plugin (so a long wait in a led chat is moved to the background), the REAL production handoff engine with the
// REAL OpenCode client, and the REAL event stream; manta-server's tool-set answer, tmux and the model are stand-ins. A command finishes
// before, during, after one and after two handoffs: what each chat's history and each model request then holds is read back.
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG, own MANTA_STATE_HOME). The live opencode, tmux and
// manta-server are never contacted.

import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const stateHome = mkdtempSync(join(tmpdir(), "shell-relay-state-"));
process.env.MANTA_STATE_HOME = stateHome;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 900)}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const led = new Set();
const box = createServer((req, res) => {
  const url = new URL(req.url, "http://box");
  const body = url.pathname === "/api/agents/tool-set" ? { keep: led.has(url.searchParams.get("sessionID")) ? ["lead"] : [] } : { text: "", ok: true };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
});
await new Promise((r) => box.listen(0, "127.0.0.1", r));

// The "model": a prompt that is exactly `START <tag> <seconds>` gets one shell call; everything else a closing line. The command's OUTPUT is
// `OUT-42-<tag>` while its text is `OUT-$((40+2))-<tag>`, so a request holding the former has been shown the result. The result's own
// header quotes the command, so the chat that RAN it is told apart by the tool call in its history.
const SEEN = []; // every model request: { ran: the commands this history's chat called itself, text }
const textsOf = (m) => (typeof m?.content === "string" ? [m.content] : (m?.content ?? []).filter((c) => c.type === "text").map((c) => c.text));
// a real model takes seconds to answer: a turn started on the retired chat is still in flight when the relay gets to it
const mock = await startMockAnthropic({
  delayMs: 3000,
  decideFn: (body) => {
    if (!(body.tools ?? []).some((t) => t.name === "shell")) return { kind: "text", text: "no tools" };
    const calls = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_use");
    SEEN.push({ ran: calls.map((c) => c.input?.command ?? "").join("\n"), text: JSON.stringify(body.messages ?? []) });
    const last = body.messages?.at(-1);
    const start = last?.role === "user" && textsOf(last).map((t) => /^START (\w+) (\d+)$/.exec(t.trim())).find(Boolean);
    if (start) return { kind: "tool", name: "shell", input: { command: `sleep ${start[2]}; echo OUT-$((40+2))-${start[1]}`, timeout: 600_000 } };
    return { kind: "text", text: "done" };
  },
});
const ranIt = (s, tag) => s.ran.includes(`OUT-$((40+2))-${tag}`);
/** Model requests of the chat that RAN the command that were shown its result. */
const askedInLauncher = (tag) => SEEN.filter((s) => ranIt(s, tag) && s.text.includes(`OUT-42-${tag}`)).length;
const givenElsewhere = (tag) => SEEN.some((s) => !ranIt(s, tag) && s.text.includes(`OUT-42-${tag}`));

const oc = await import("../../src/server/opencode.mjs");
const { createProductionHandoff } = await import("../../src/server/handoff/wiring.mjs");
const { TEMPLATE_HEADINGS } = await import("../../src/server/handoff/text.mjs");
const sb = await startSandbox({
  binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", external_directory: "allow" }, agent: {} },
  plugins: [{ src: PLUGIN_DIR, name: "manta" }],
  env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: `http://127.0.0.1:${box.address().port}`, MANTA_BOX_TOKEN: "ab34".repeat(8) },
});

let stopEvents = () => {};
try {
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  oc._setApiBase(sb.url);
  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const until = async (test, ms = 60_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await test()) return true;
    return false;
  };

  // tmux stand-in: one window per chat; `hold` parks a commit inside its fence (the successor exists, the link is not written yet)
  const windows = [];
  let hold = null;
  let disk = null;
  const engine = createProductionHandoff({
    oc,
    tmux: {
      findWindowBySessionId: async (sid) => windows.find((w) => w.sid === sid) ?? null,
      findWindowByName: async (name) => windows.find((w) => w.name === name) ?? null,
      restampSessionId: async (sessionName, windowIndex, sid) => {
        await hold?.();
        windows.find((w) => w.windowIndex === windowIndex).sid = sid;
      },
      createStampedChatWindow: async () => 99,
      renameWindow: async () => {},
      run: async () => ({ stdout: "" }),
    },
    configGet: async () => ({ handoffMode: "off" }),
    publish: () => {},
    delegate: () => ({ runningJobOwner: () => null, jobStatusOf: async () => null, isRunningJobSession: () => false, loadRecords: async () => [], repointSessions: async () => {} }),
    contextLimitFor: () => 200_000,
    constraints: { snapshot: async () => ({ sessions: {} }) },
    extractConstraints: async () => {},
    loadState: () => (disk ? JSON.parse(disk) : null),
    saveState: async (s) => {
      disk = JSON.stringify(s);
    },
  });
  let connected = false;
  stopEvents = oc.subscribeEvents((raw) => engine.observeRaw(raw), { onConnect: () => (connected = true) });
  await until(() => connected, 10_000);

  const idle = async (sid) => until(async () => !(await oc.listActiveSessionIds()).includes(sid), 30_000);
  const results_ = async (sid) => (await oc.listRawTimeline(sid, { type: "synthetic" })).filter((r) => r.metadata?.source === "shell");

  /** A led chat whose turn has started `sleep <seconds>` in the background and ended. */
  async function launch(tag, seconds) {
    const sess = await oc.createSession({ directory: sb.projectDir, title: tag, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, agent: "build" });
    led.add(sess.id);
    windows.push({ sessionName: "proj", windowIndex: windows.length + 1, name: tag, cwd: sb.projectDir, sid: sess.id });
    await api("POST", `/api/session/${sess.id}/prompt`, { text: `START ${tag} ${seconds}` });
    await until(() => SEEN.some((s) => ranIt(s, tag) && s.text.includes('"tool_result"')), 30_000);
    await idle(sess.id);
    return sess.id;
  }
  async function handoff(sessionId) {
    const r = await engine.create({ sessionId, trigger: "agent", action: "suggest", body: TEMPLATE_HEADINGS.map((h) => `## ${h}\nnothing`).join("\n\n") });
    const out = await engine.start(r.id, { how: "clear", disposition: "send" });
    if (out.state !== "committed") throw new Error(`handoff ${out.state}: ${out.reason}`);
    led.add(out.successorId);
    await idle(out.successorId);
    return out.successorId;
  }
  /** The result reached `latest` once, a model there was shown it, and `launcher` kept no turn of its own going on it. */
  async function expectDelivered(label, tag, launcher, latest) {
    const arrived = await until(async () => (await results_(latest)).some((r) => r.text.includes(`OUT-42-${tag}`)));
    await until(() => givenElsewhere(tag), 30_000);
    await sleep(3000); // room for a second copy, or a turn on the retired chat, to show up
    const got = (await results_(latest)).filter((r) => r.text.includes(`OUT-42-${tag}`));
    check(`${label}: the result reaches the latest chat exactly once`, arrived && got.length === 1 && got[0].metadata.relayedFrom === launcher, JSON.stringify(got.map((r) => r.metadata)));
    check(`${label}: a turn there is given it`, givenElsewhere(tag));
    // The result wakes the retired chat inside OpenCode, before anything outside can stop it: the relay interrupts that turn.
    const timeline = await oc.listRawTimeline(launcher);
    const after = timeline.slice(timeline.findIndex((r) => r.metadata?.source === "shell" && r.text.includes(`OUT-42-${tag}`)) + 1);
    const said = after.filter((r) => r.type === "assistant").flatMap((r) => r.content ?? []);
    check(`${label}: the retired chat says and does nothing about it`, said.length === 0, JSON.stringify(after));
    check(`${label}: the retired chat is not left running`, !(await oc.listActiveSessionIds()).includes(launcher));
    console.log(`        retired chat: ${askedInLauncher(tag)} model request(s) started on the result; ${after.map((r) => `${r.type}${r.outcome ? `:${r.outcome}` : ""}`).join(", ")}`);
  }

  // ---- before the handoff commits: the launcher takes its own result, the successor does not get it again ----
  const a = await launch("before", 2);
  await until(() => askedInLauncher("before") > 0);
  await idle(a);
  const a2 = await handoff(a);
  await sleep(3000);
  check("before: the result is not repeated in the successor", (await results_(a2)).length === 0, JSON.stringify(await results_(a2)));
  check("before: the record is a `shell` result with a jobID", (await results_(a)).some((r) => typeof r.metadata.jobID === "string"), JSON.stringify((await results_(a)).map((r) => r.metadata)));

  // ---- during ----
  const b = await launch("during", 8);
  let release;
  let held = false;
  hold = () => new Promise((r) => ((held = true), (release = r)));
  const started = handoff(b);
  await until(() => held, 30_000);
  hold = null;
  const landed = await until(async () => (await results_(b)).length > 0, 30_000);
  check("during: the command finished while the handoff was still committing", landed);
  await sleep(2000);
  release();
  await expectDelivered("during", "during", b, await started);

  // ---- after ----
  const c = await launch("after", 10);
  const c2 = await handoff(c);
  check("after: the command was still running when the handoff committed", (await results_(c)).length === 0);
  await expectDelivered("after", "after", c, c2);

  // ---- after two handoffs in a row ----
  const d = await launch("twice", 20);
  const d3 = await handoff(await handoff(d));
  check("twice: the command was still running after the second handoff", (await results_(d)).length === 0);
  await expectDelivered("twice", "twice", d, d3);
} finally {
  stopEvents();
  await sb.stop().catch(() => {});
  await mock.close().catch(() => {});
  box.close();
  rmSync(stateHome, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
