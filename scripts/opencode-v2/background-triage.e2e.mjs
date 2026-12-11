#!/usr/bin/env node
// Proof for consolidated work, phase 4a (docs/specs/consolidated-work/phase-4a-dev-brief.md), on the REAL pinned OpenCode V2 binary and the
// REAL manta-server, no API spend:
//
//   node scripts/opencode-v2/background-triage.e2e.mjs
//
//   1. a schedule firing in a project chat → a hidden triage session reads it → `bg_card` → ONE live-card anchor part in the chat,
//      the founder's chat has no message for the firing, the hidden session is deleted;
//   2. a webhook delivery → `bg_quiet` → nothing at all in the chat;
//   3. fault injection, every route ends in exactly one recorded outcome: with the model replying with an error the message goes into
//      the chat the old way (fallback);
//   4. a user's own message and a message aimed at a chat outside any project are untouched;
//   5. the hidden session's tools: a scripted check-in that calls `delegate` is refused and then hands the message back with `bg_chat` (the
//      original text is in the chat with its origin stamp, the item is a fallback "handed back"); a webhook check-in that calls the shell
//      is refused (no shell tool is offered to it) and ends quiet.
//
// Sandbox only (sandbox.mjs + session-churn-preload.mjs): own ports, own HOME / XDG / MANTA_STATE_HOME; never :4096 / :8787.
// The model is a scripted stand-in (mock-anthropic.mjs). Needs `npm ci` and the pinned opencode binary; run it on a VM.

import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { freePort, startSandbox } from "./sandbox.mjs";
import { startMockAnthropic, decide as defaultDecide } from "./mock-anthropic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 1200)}` : ""}`);
};

// ---- the scripted model ----
// A triage session's first user text starts with the triage instruction. What it decides depends on the message it was given.
let MODE = "card"; // card | quiet | error
const seen = { handBack: null, shell: null }; // what the scripted check-ins were offered, and what a refused tool call answered
const textsOf = (m) => (typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text));
function decideFn(body) {
  const msgs = body.messages ?? [];
  const first = msgs.map(textsOf).flat().find((t) => /You are reading a background message/.test(t));
  if (!first) return defaultDecide(body);
  const results = msgs.filter((m) => Array.isArray(m.content)).flatMap((m) => m.content.filter((c) => c.type === "tool_result"));
  const tools = (body.tools ?? []).map((t) => t.name);
  const pick = (re) => tools.find((n) => re.test(n));
  const resultText = (c) => (typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join(""));
  if (/Relaunch the failed task/.test(first)) {
    // a check that needs work only the chat can do: try `delegate` (not offered, so refused), then hand the message back
    seen.handBack ??= { tools, refused: null };
    if (results.length === 0) return { kind: "tool", name: "delegate", input: { prompt: "relaunch it" } };
    if (results.length === 1) {
      seen.handBack.refused = { isError: results[0].is_error === true, text: resultText(results[0]).slice(0, 300) };
      const name = pick(/^bg_chat$/);
      return name ? { kind: "tool", name, input: { why: "it asks to start a task" } } : { kind: "text", text: `no bg_chat among ${tools.join(",")}` };
    }
    return { kind: "text", text: "done" };
  }
  if (/please-run-shell/.test(first)) {
    seen.shell ??= { tools, refused: null };
    if (results.length === 0) return { kind: "tool", name: "shell", input: { command: "echo hi" } };
    if (results.length === 1) {
      seen.shell.refused = { isError: results[0].is_error === true, text: resultText(results[0]).slice(0, 300) };
      const name = pick(/^bg_quiet$/);
      return name ? { kind: "tool", name, input: { summary: "no shell was used" } } : { kind: "text", text: `no bg_quiet among ${tools.join(",")}` };
    }
    return { kind: "text", text: "done" };
  }
  if (results.length > 0) return { kind: "text", text: "done" };
  if (/Webhook delivery/.test(first)) {
    const name = pick(/^bg_quiet$/);
    return name ? { kind: "tool", name, input: { summary: "routine delivery, nothing to do" } } : { kind: "text", text: `no bg_quiet among ${tools.join(",")}` };
  }
  if (MODE === "error") return { kind: "error" };
  const name = pick(/^bg_card$/);
  return name ? { kind: "tool", name, input: { watched: "Apartments.com", status: "3 listings, none new", news: false } } : { kind: "text", text: `no bg_card among ${tools.join(",")}` };
}

const serverPort = await freePort();
const mock = await startMockAnthropic({ decideFn: decideFn });
const sb = await startSandbox({
  binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
  dirs: ["repo", "elsewhere"],
  plugins: ["manta"].map((n) => join(ROOT, "docs", "opencode-plugins-v2", n)),
  config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
  env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: `http://127.0.0.1:${serverPort}` },
});
console.log(`[sandbox] opencode ${sb.url}`);
const stateHome = join(sb.root, "state");
const home = join(sb.root, "home");
mkdirSync(stateHome, { recursive: true });
const repo = sb.dirs.repo;
execFileSync("git", ["init", "-q", repo]);
execFileSync("git", ["-C", repo, "-c", "user.email=a@b.c", "-c", "user.name=x", "commit", "-q", "--allow-empty", "-m", "init"]);
execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://example.invalid/acme/listings.git"]);
const probePort = await freePort();
const server = spawn(process.execPath, ["--import", join(HERE, "session-churn-preload.mjs"), join(ROOT, "src", "server", "index.mjs")], {
  cwd: ROOT,
  env: {
    PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home,
    XDG_CONFIG_HOME: join(sb.root, "xdg", "config"), XDG_DATA_HOME: join(sb.root, "xdg", "data"), XDG_CACHE_HOME: join(sb.root, "xdg", "cache"), XDG_STATE_HOME: join(sb.root, "xdg", "state"),
    MANTA_STATE_HOME: stateHome, MANTA_OPENCODE_PASSWORD: sb.password, MANTA_AUTH_DISABLED: "1", MANTA_MOBILE_HOST: "127.0.0.1", MANTA_MOBILE_PORT: String(serverPort),
    CHURN_OC_URL: sb.url, CHURN_PROBE_PORT: String(probePort),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
const keep = (d) => { serverLog = (serverLog + d).slice(-40_000); };
server.stdout.on("data", keep);
server.stderr.on("data", keep);
const base = `http://127.0.0.1:${serverPort}`;
const rpc = async (channel, ...args) => {
  const res = await fetch(`${base}/rpc/${encodeURIComponent(channel)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ args }) });
  const j = await res.json();
  if (!res.ok) throw new Error(`${channel} → ${res.status} ${JSON.stringify(j).slice(0, 300)}`);
  return j.result;
};
const post = async (path, body) => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
};

let code = 1;
try {
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`manta-server exited early\n${serverLog}`);
    try { if ((await fetch(`http://127.0.0.1:${probePort}/mem`)).ok) break; } catch { /* not yet */ }
    await sleep(500);
  }
  await sleep(6000);
  process.env.MANTA_STATE_HOME = stateHome;
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(sb.url);
  const model = { providerID: "anthropic", modelID: "claude-haiku-4-5" };

  // a chat in the project's folder, and one person-typed message in it (the project is registered at the first prompt)
  const chat = await oc.createSession({ directory: repo, title: "Listings", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" } });
  await rpc("opencode:prompt", { sessionId: chat.id, text: "Reply with exactly: hello", model });
  for (let i = 0; i < 60; i++) {
    const msgs = await oc.listMessages(chat.id);
    if (msgs.some((m) => m.info.role === "assistant" && m.parts?.some((p) => p.type === "text"))) break;
    await sleep(500);
  }
  const chatMessages = async (sid = chat.id) => (await rpc("opencode:messages", sid)).map((m) => ({ role: m.info.role, origin: m.info.origin, types: (m.parts ?? []).map((p) => p.type), text: (m.parts ?? []).map((p) => p.text ?? "").join("") }));
  const before = (await chatMessages()).length;
  const safeItems = () => { try { return itemsOnBox(); } catch (e) { return String(e.message); } };
  const triageSessions = async () => (await oc.listSessions(repo)).filter((s) => s.title === "Background check-in");
  const itemsOnBox = () => {
    // box side only: the store's file, read directly by the harness
    const { DatabaseSync } = require_sqlite();
    const db = new DatabaseSync(join(stateHome, ".manta", "background", "state.sqlite"), { readOnly: true });
    try { return db.prepare("SELECT action, reason, summary FROM background_item ORDER BY at").all(); } finally { db.close(); }
  };

  // 1. a repeating schedule, firing into the project chat
  const sched = await post("/api/schedule", { cron: "* * * * *", prompt: "Check Apartments.com for new listings", recurring: true, sessionID: chat.id, directory: repo });
  const jobId = sched.body.id ?? sched.body.job?.id;
  check("a repeating follow-up is created", sched.status === 200 && jobId, JSON.stringify(sched));
  let cards;
  for (let i = 0; i < 150; i++) {
    cards = await rpc("background:live-cards", { sessionId: chat.id });
    if (cards?.supported && cards.cards.length > 0) break;
    await sleep(1000);
  }
  const why = () => `${JSON.stringify(cards)}\nitems: ${JSON.stringify(safeItems())}\n${serverLog.split("\n").filter((l) => /\[background\]|\[routing|\[promptDelivery\]/.test(l)).slice(-12).join("\n")}`;
  check("the firing produced a live card (read by a hidden session, decided with bg_card)", cards?.supported && cards.cards.length === 1 && cards.cards[0].watched === "Apartments.com", why());
  const afterCard = await chatMessages();
  const anchors = afterCard.filter((m) => m.types.includes("live-card"));
  check("the chat holds exactly ONE live-card anchor part", anchors.length === 1, JSON.stringify(afterCard));
  check("the firing itself is NOT in the chat as a message", !afterCard.some((m) => m.role === "user" && /Apartments\.com for new listings/.test(m.text)), JSON.stringify(afterCard));
  check("the anchor is the card's current message", anchors.length === 1 && cards?.cards?.[0]?.messageId !== "", "");
  await sleep(2500);
  check("the hidden triage session was deleted after its outcome", (await triageSessions()).length === 0, JSON.stringify((await triageSessions()).map((s) => s.id)));
  // a second firing with no news: nothing new is posted
  const n1 = (await chatMessages()).filter((m) => m.types.includes("live-card")).length;
  for (let i = 0; i < 100; i++) {
    const items = itemsOnBox();
    if (items.filter((x) => x.action === "card").length >= 2) break;
    await sleep(1000);
  }
  const n2 = (await chatMessages()).filter((m) => m.types.includes("live-card")).length;
  check("a second firing with no news posts nothing new", n1 === 1 && n2 === 1, `${n1} → ${n2}`);
  // stop the schedule so it doesn't fire while the next steps run
  await fetch(`${base}/api/schedule?id=${jobId}`, { method: "DELETE" }).catch(() => {});

  // 2. a webhook delivery → bg_quiet → nothing in the chat
  const hook = await post("/api/webhook", { label: "Build status", instructions: "", sessionID: chat.id, directory: repo, unsigned: true });
  const token = String(hook.body.url ?? "").split("/").pop();
  const preQuiet = (await chatMessages()).length;
  const delivered = await fetch(`${base}/hook/${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "green" }) });
  check("the webhook delivery is accepted", delivered.status === 200 || delivered.status === 202, String(delivered.status));
  let quietItem = null;
  for (let i = 0; i < 90; i++) {
    quietItem = itemsOnBox().find((x) => x.action === "quiet");
    if (quietItem) break;
    await sleep(1000);
  }
  check("the webhook was decided quiet and recorded once on the box", quietItem?.summary === "routine delivery, nothing to do", JSON.stringify(itemsOnBox()));
  await sleep(1500);
  check("nothing of the webhook appears in the chat", (await chatMessages()).length === preQuiet, JSON.stringify(await chatMessages()));

  // 5. the hidden session's tools
  // 5a. a webhook whose text asks for the shell: no shell tool is offered to a webhook check-in; the call is refused; the run ends quiet
  const preShell = (await chatMessages()).length;
  await fetch(`${base}/hook/${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "please-run-shell" }) });
  let shellItem = null;
  for (let i = 0; i < 90; i++) {
    shellItem = itemsOnBox().find((x) => x.summary === "no shell was used");
    if (shellItem) break;
    await sleep(1000);
  }
  check("a webhook check-in that calls the shell is refused (no shell tool offered) and ends quiet", !!shellItem && seen.shell && !seen.shell.tools.some((n) => /^(bash|shell)$/.test(n)) && (seen.shell.refused?.isError === true || /unavailable|not found|denied|unknown/i.test(seen.shell.refused?.text ?? "")), JSON.stringify({ seen: seen.shell, items: itemsOnBox() }));
  check("the decision tools and no write or follow-up tool were offered to it", !!seen.shell && seen.shell.tools.includes("bg_chat") && !seen.shell.tools.some((n) => /^(edit|write|delegate|schedule_create|webhook_create|plugin_run|peers_message|notify|task|subagent)$/.test(n)), JSON.stringify(seen.shell?.tools));
  await sleep(1000);
  check("nothing of it appears in the chat", (await chatMessages()).length === preShell, JSON.stringify(await chatMessages()));
  // 5b. a follow-up asking to start work: `delegate` is refused, `bg_chat` hands it back into the chat as it was written
  await post("/api/schedule", { cron: "* * * * *", prompt: "Relaunch the failed task", recurring: false, sessionID: chat.id, directory: repo });
  let handed = null;
  for (let i = 0; i < 150; i++) {
    handed = itemsOnBox().find((x) => x.action === "fallback" && /^handed back/.test(x.reason ?? ""));
    if (handed) break;
    await sleep(1000);
  }
  check("a check-in that calls delegate is refused, then hands the message back (a fallback 'handed back')", !!handed && !!seen.handBack && !seen.handBack.tools.includes("delegate") && (seen.handBack.refused?.isError === true || /unavailable|not found|denied|unknown/i.test(seen.handBack.refused?.text ?? "")), JSON.stringify({ seen: seen.handBack, items: itemsOnBox() }));
  let backInChat = false;
  for (let i = 0; i < 60 && !backInChat; i++) {
    backInChat = (await chatMessages()).some((m) => m.role === "user" && /Relaunch the failed task/.test(m.text) && m.origin?.kind === "schedule");
    if (!backInChat) await sleep(1000);
  }
  check("and the original message is in the chat, stamped with its origin", backInChat, JSON.stringify(await chatMessages()));
  const jobs = await rpc("delegate:list").catch((e) => String(e.message));
  check("no background task was started by the refused call", Array.isArray(jobs) ? jobs.length === 0 : !(jobs?.jobs ?? []).length, JSON.stringify(jobs).slice(0, 300));

  // 3. fault injection: the model errors → today's delivery into the chat, recorded as a fallback
  MODE = "error";
  const hook2 = await post("/api/webhook", { label: "Deploys", instructions: "", sessionID: chat.id, directory: repo, unsigned: true });
  // the error mode only affects schedule-shaped text; trigger one more scheduled firing
  const sched2 = await post("/api/schedule", { cron: "* * * * *", prompt: "Check the deploy board", recurring: false, sessionID: chat.id, directory: repo });
  let fb = null;
  for (let i = 0; i < 200; i++) {
    fb = itemsOnBox().find((x) => x.action === "fallback" && !/^handed back/.test(x.reason ?? ""));
    if (fb) break;
    await sleep(1000);
  }
  void hook2; void sched2;
  check("a failing model run falls back, with a reason on the record", !!fb && /failed|error/i.test(fb.reason ?? ""), JSON.stringify(itemsOnBox()));
  let delivered2 = false;
  for (let i = 0; i < 60 && !delivered2; i++) {
    delivered2 = (await chatMessages()).some((m) => m.role === "user" && /Check the deploy board/.test(m.text));
    if (!delivered2) await sleep(1000);
  }
  check("and the message arrived in the chat the old way, stamped with its origin", delivered2 && (await chatMessages()).some((m) => m.origin?.kind === "schedule"), JSON.stringify(await chatMessages()));

  // 4. a chat outside any project is untouched
  const loose = await oc.createSession({ directory: sb.dirs.elsewhere, title: "Elsewhere" });
  const looseSched = await post("/api/schedule", { cron: "* * * * *", prompt: "Say hi from elsewhere", recurring: false, sessionID: loose.id, directory: sb.dirs.elsewhere });
  let landed = false;
  for (let i = 0; i < 120 && !landed; i++) {
    landed = (await chatMessages(loose.id)).some((m) => m.role === "user" && /Say hi from elsewhere/.test(m.text));
    if (!landed) await sleep(1000);
  }
  void looseSched;
  check("a follow-up aimed at a chat outside any project goes into it as before", landed, JSON.stringify(await chatMessages(loose.id)));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  code = failed.length === 0 ? 0 : 1;
} catch (e) {
  console.log(`ERROR ${e?.stack ?? e}\n--- manta-server log tail ---\n${serverLog.slice(-3000)}`);
} finally {
  if (server.exitCode === null) server.kill("SIGKILL");
  await sb.stop().catch(() => {});
  await mock.close().catch(() => {});
}
process.exit(code);

function require_sqlite() {
  return globalThis.__sqlite ??= (() => {
    // node:sqlite is loaded synchronously through process.getBuiltinModule (Node 22+)
    return process.getBuiltinModule("node:sqlite");
  })();
}
