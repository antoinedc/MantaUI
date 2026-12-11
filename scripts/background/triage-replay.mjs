#!/usr/bin/env node
// Triage replay (consolidated work, phase 4a corpus gate; docs/specs/consolidated-work/phase-4a-dev-brief.md "Triage replay").
//
//   node scripts/background/triage-replay.mjs [--max 30] [--turns 40] [--dry] [--out <file>]
//
// READ-ONLY on this box's data: it copies the stored follow-ups / webhooks into memory and opens the OpenCode history read-only, picks up to
// --max recent background messages (at least 10 scheduled; every webhook / peer / plugin one it finds), and runs each through the REAL triage
// code (src/server/background/*) against a SANDBOXED opencode (sandbox.mjs: own HOME / XDG / port, never :4096 / :8787) with the REAL model:
// an access-token-only copy of this box's Claude login (live-creds.mjs: refresh tokens never copied, copy removed on every exit path). The
// sandbox chat has no files and no shell: the triage session may only call the four bg_* tools. At most --turns model turns in all.
//
// Prints, per message: source, the decision, the note / card text, tokens in / out; and for the messages whose real chat turn is in the
// history, the tokens that turn cost (the next assistant message of the same chat: its input + cache read + cache write). Then the gate:
//   - exactly one decision per message; no tell / ask repeats a raw payload; identical check-ins don't all reach the founder;
//   - triage tokens at most 1/5 of the chat turn's (spec §9).
// `--dry` stops after printing the corpus (no model call).

import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { statePath } from "../../src/shared/paths.mjs";
import { resolveDbPath } from "../../src/server/opencodeDb.mjs";
import { ensureBinary } from "../opencode-v2/fetch-binary.mjs";
import { startSandbox } from "../opencode-v2/sandbox.mjs";
import { createCleanupGuard, liveCredentialsPath, readAccessOnly, seatCredentialsPath } from "../opencode-v2/live-creds.mjs";
import { createBackgroundStore } from "../../src/server/background/store.mjs";
import { createBackgroundEngine } from "../../src/server/background/engine.mjs";
import { createBackgroundRoute } from "../../src/server/background/route.mjs";
import { buildTriageRuleset } from "../../src/server/background/triageRules.mjs";
import { classifyBackgroundText, judgeReplay, orderForReplay, pickCorpus, priceOf, tokensOfMessage } from "./replayCorpus.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const MAX = Number(opt("max", 30));
const MAX_TURNS = Number(opt("turns", 40));
const DRY = args.includes("--dry");
const OUT = opt("out", "");
const HAIKU = "claude-haiku-5-5";
const isMantaUiDir = (d) => typeof d === "string" && /\/(better-ui|MantaUI)(\b|[-/]|$)/i.test(d);
const guard = createCleanupGuard();
let globalAgentsBytes = 0;
let postedAt = 0;
const lines = [];
const say = (s = "") => {
  lines.push(s);
  console.log(s);
};
const clip = (s, n = 160) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

// ---- 1. the corpus, read-only ----
const readJson = (p, d) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return d;
  }
};
const schedule = readJson(statePath("schedule.json"), []);
const scheduleJobs = (Array.isArray(schedule) ? schedule : (schedule.jobs ?? [])).filter((j) => j && typeof j.prompt === "string");
const hooks = readJson(statePath("webhooks.json"), []);
const hookList = Array.isArray(hooks) ? hooks : (hooks.hooks ?? []);
const { DatabaseSync } = await import("node:sqlite");
const dbPath = resolveDbPath();
const db = new DatabaseSync(dbPath, { readOnly: true });
const sessions = new Set([...scheduleJobs.map((j) => j.sessionID), ...hookList.map((h) => h.sessionID)].filter(Boolean));
for (const r of db.prepare("SELECT id FROM session_v2 WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 120").all()) sessions.add(r.id);
const qUser = db.prepare("SELECT id, seq, time_created, data FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq DESC LIMIT 400");
const qSession = db.prepare("SELECT directory, agent, permission FROM session_v2 WHERE id = ?");
const sessionFacts = new Map();
const factsOf = (sid) => {
  if (!sessionFacts.has(sid)) {
    let row = null;
    try {
      row = qSession.get(sid);
    } catch {
      row = null; // an older layout: the project / rules of the chat are then unknown
    }
    let rules = [];
    try {
      const parsed = typeof row?.permission === "string" ? JSON.parse(row.permission) : row?.permission;
      rules = Array.isArray(parsed) ? parsed : [];
    } catch {
      rules = [];
    }
    sessionFacts.set(sid, { dir: row?.directory ?? null, agent: row?.agent ?? null, rules });
  }
  return sessionFacts.get(sid);
};
const qNext = db.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? ORDER BY seq LIMIT 1");
const candidates = [];
for (const sid of sessions) {
  for (const row of qUser.all(sid)) {
    let data;
    try {
      data = JSON.parse(row.data);
    } catch {
      continue;
    }
    const text = typeof data?.text === "string" ? data.text : "";
    const kind = classifyBackgroundText(text, scheduleJobs, sid);
    if (!kind) continue;
    let chat = null;
    const next = qNext.get(sid, row.seq);
    if (next) {
      try {
        const a = JSON.parse(next.data);
        const t = a?.tokens;
        if (t) chat = tokensOfMessage(t);
      } catch {
        /* no estimate for this one */
      }
    }
    candidates.push({ id: row.id, sessionId: sid, at: row.time_created, text, payload: text, ...kind, chat, ...factsOf(sid) });
  }
}
// A follow-up that is stored but has no firing in the history yet (a one-time check not due, or one whose chat was cleaned away) is replayed
// as the firing it will be: its own prompt, with the last real turn of its chat as the cost to compare with.
const qLast = db.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 1");
const haveJob = new Set(candidates.filter((c) => c.origin === "schedule").map((c) => c.sourceRef));
for (const job of scheduleJobs) {
  if (haveJob.has(job.id) || job.kind === "notify") continue;
  let chat = null;
  try {
    const t = JSON.parse(qLast.get(job.sessionID)?.data ?? "null")?.tokens;
    if (t) chat = tokensOfMessage(t);
  } catch {
    chat = null;
  }
  candidates.push({ id: `stored-${job.id}`, sessionId: job.sessionID, at: job.createdAt ?? 0, text: job.prompt, payload: job.prompt, origin: "schedule", sourceRef: job.id, chat, stored: true, ...factsOf(job.sessionID) });
}
db.close();
const corpus = pickCorpus(candidates, { max: MAX, minScheduled: 10 });
say(`Triage replay — ${new Date().toISOString()} — read-only corpus: ${candidates.length} background messages found in ${sessions.size} chats, ${corpus.length} picked`);
const countBy = (k) => Object.entries(corpus.reduce((m, c) => ((m[c[k]] = (m[c[k]] ?? 0) + 1), m), {})).map(([a, b]) => `${a} ${b}`).join(", ");
say(`by source: ${countBy("origin")}; with a measurable real chat turn: ${corpus.filter((c) => c.chat).length}`);
if (DRY) {
  for (const c of corpus) say(`  ${c.origin.padEnd(8)} ${new Date(c.at).toISOString()} ${c.sourceRef ?? ""}${c.stored ? " (stored, not fired yet)" : ""} chat-turn ${c.chat ? c.chat.input + c.chat.cacheRead + c.chat.cacheWrite : "?"} ${isMantaUiDir(c.dir) ? "[MantaUI project]" : ""}  "${clip(c.text, 90)}"`);
  finish(0);
}

// ---- 2. credentials (access token only, removed on exit) ----
const scratch = mkdtempSync(join(tmpdir(), "manta-triage-replay-"));
guard.add(scratch);
let creds = null;
for (const path of [liveCredentialsPath(), ...seatDirs().map(seatCredentialsPath)]) {
  try {
    creds = readAccessOnly(path);
    break;
  } catch {
    /* the next one */
  }
}
if (!creds) {
  say("No Claude credential with 20 minutes of token life on this box: the model run cannot start.");
  finish(2);
}
// a read-only COPY of this box's global instruction file, so the prefix of a check-in is measured with it (nothing is written to the original)
function globalInstructions() {
  try {
    const content = readFileSync(join(homedir(), ".config", "opencode", "AGENTS.md"), "utf8");
    globalAgentsBytes = Buffer.byteLength(content);
    return [{ path: "xdg/config/opencode/AGENTS.md", content, mode: 0o400 }];
  } catch {
    globalAgentsBytes = 0;
    return [];
  }
}
function seatDirs() {
  try {
    return readdirSync(join(homedir(), ".manta-secrets", "accounts", "claude")).filter((s) => s.startsWith("seat-"));
  } catch {
    return [];
  }
}

// ---- 3. the real triage code against a sandboxed opencode ----
const store = createBackgroundStore({ path: join(scratch, "background", "state.sqlite") });
let engine;
const stub = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") : {};
  const url = new URL(req.url, "http://x");
  req.body = body;
  const respondJson = (r, status, b) => {
    r.writeHead(status, { "content-type": "application/json" });
    r.end(JSON.stringify(b));
  };
  if (url.pathname === "/api/accounts/resolve") return respondJson(res, 200, { seatId: null, live: true });
  const handled = await createBackgroundRoute({ engine, readJsonBody: async (r) => r.body, respondJson })(req, res, url);
  if (!handled) respondJson(res, 404, {});
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const stubUrl = `http://127.0.0.1:${stub.address().port}`;
const binary = await ensureBinary({ log: (m) => say(`[binary] ${m}`) });
const sb = await startSandbox({
  binary,
  plugins: [
    { src: join(ROOT, "docs", "opencode-plugins-v2", "manta-claude-max"), name: "manta-claude-max" },
    { src: join(ROOT, "docs", "opencode-plugins-v2", "manta"), name: "manta" },
  ],
  files: [{ path: "home/.claude/.credentials.json", content: JSON.stringify(creds) }, ...globalInstructions()],
  env: { MANTA_SERVER_URL: stubUrl, MANTA_ACCOUNTS_SERVER: stubUrl, MANTA_BOX_TOKEN: "ab12".repeat(8), ANTHROPIC_CLI_VERSION: "2.1.293" },
});
process.env.MANTA_OPENCODE_PASSWORD = sb.password;
const oc = await import("../../src/server/opencode.mjs");
oc._setApiBase(sb.url);
let turns = 0;
const posted = [];
const fallbacks = [];
const usageBySession = new Map(); // triage session id → { total, first } token splits (box-side bookkeeping of the replay)
let current = null; // the corpus message being routed: its chat's own agent and recorded rules, as production's classifyTarget reads them
engine = createBackgroundEngine({
  store,
  oc,
  runDir: join(scratch, "run"),
  classifyTarget: async () => ({
    routable: true,
    project: { slug: "replay", name: "Replay" },
    directory: sb.projectDir,
    agent: current?.agent && !/^plan$/.test(current.agent) ? current.agent : null,
    model: { providerID: "anthropic", id: HAIKU },
    permissions: current?.rules ?? [],
  }),
  deliverFallback: async (a) => (fallbacks.push(a), { delivered: true }),
  postSynthetic: async (_sid, body) => void posted.push({ kind: body.metadata?.manta?.kind, text: body.text }),
  postAsk: async (a) => void posted.push({ kind: "ask", text: a.text }),
  messageAdmitted: async () => true,
  scheduleJob: async (id) => (scheduleJobs.find((j) => j.id === id) ? { cron: scheduleJobs.find((j) => j.id === id).cron ?? "*/30 * * * *", recurring: true } : null),
  readUsage: async (sid) => {
    const msgs = await oc.listMessages(sid);
    turns += msgs.filter((m) => m.info?.role === "assistant").length;
    const u = oc.sessionUsage(msgs);
    const first = oc.sessionUsage(msgs.filter((m) => m.info?.role === "assistant").slice(0, 1));
    if (u) usageBySession.set(sid, { total: u, first });
    return u ? { input: u.input + u.cacheRead + u.cacheWrite, output: u.output } : null;
  },
  isSessionActive: async (sid) => (await oc.listActiveSessionIds()).includes(sid),
  publish: () => {},
});
void engine.start();

// the --turns limit stops the run early (about two model turns a message). The same first N messages as the earlier runs (the independent sources first),
// each source in TIME order so the earlier outcomes of a source exist when its next message is read.
const order = orderForReplay(corpus, { count: Number(opt("count", 20)) });
// the messages whose price is gated: the MantaUI-project one(s) first, then one per source, up to 5 (every other row's ratio is printed too)
const gateKeys = new Set();
const window = Math.ceil(MAX_TURNS / 2); // about two model turns a message: only the first `window` will be run
{
  // a short run still includes one message of a MantaUI-project chat (the brief's price gate needs one): bring the first such one into the window
  const at = order.findIndex((x) => x.chat && isMantaUiDir(x.dir));
  if (at >= window) order.splice(window - 1, 0, ...order.splice(at, 1));
}
const reachable = order.slice(0, window);
for (const c of reachable.filter((x) => x.chat && isMantaUiDir(x.dir)).slice(0, 1)) gateKeys.add(c);
for (const o of ["webhook", "schedule", "plugin", "peer", "tracker"]) {
  const pick = reachable.find((x) => x.origin === o && x.chat && !gateKeys.has(x));
  if (pick && gateKeys.size < 5) gateKeys.add(pick);
}
for (const x of reachable) if (x.chat && gateKeys.size < 5) gateKeys.add(x);
const rows = [];
let n = 0;
for (const c of order) {
  if (turns >= MAX_TURNS) {
    say(`(stopped at ${turns} model turns, the --turns limit; ${order.length - n} messages not run)`);
    break;
  }
  n++;
  const before = store.countItems();
  postedMark();
  current = c;
  await engine.route({ sessionId: `ses_replay_${c.sessionId}`, text: c.text, origin: c.origin, sourceRef: replaySourceRef(c) ?? undefined, coalesceKey: `replay:${n}` });
  const deadline = Date.now() + 10 * 60_000;
  while (store.countItems() === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1000));
  await engine.idle();
  const item = store.readItemsForBox({ limit: 1 })[0];
  const card = posted.slice(postedAt).find((p) => p.kind === "live-card");
  const note = posted.slice(postedAt).find((p) => p.kind === "topic-note" || p.kind === "ask");
  const decided = store.countItems() - before;
  const u = usageBySession.get(item?.triage_session_id);
  rows.push({
    id: `${c.origin}#${n}`,
    origin: c.origin,
    sourceRef: c.sourceRef,
    sourceKey: replaySourceKey(c),
    payload: c.payload,
    decisions: decided,
    action: item?.action ?? "none",
    news: undefined,
    text: note?.text ?? (card ? card.text : item?.summary ?? ""),
    triageTokens: Number.isFinite(item?.tokens_in) ? item.tokens_in + (item.tokens_out ?? 0) : NaN,
    chatTurnTokens: c.chat ? c.chat.input + c.chat.cacheRead + c.chat.cacheWrite + c.chat.output : NaN,
    triagePrice: u ? priceOf({ input: u.total.input, cacheRead: u.total.cacheRead, cacheWrite: u.total.cacheWrite, output: u.total.output }) : NaN,
    chatPrice: c.chat ? priceOf(c.chat) : NaN,
    prefix: u?.first ? u.first.input + u.first.cacheRead + u.first.cacheWrite : NaN,
    gated: gateKeys.has(c),
    mantaUi: isMantaUiDir(c.dir),
    reason: item?.reason,
  });
  const r = rows.at(-1);
  say(`${String(n).padStart(2)}. ${c.origin.padEnd(8)} ${clip(c.text, 70).padEnd(72)} → ${r.action.padEnd(8)} ${clip(r.text, 150)}${r.reason ? ` [${r.reason}]` : ""}  tokens in/out ${item?.tokens_in ?? "?"}/${item?.tokens_out ?? "?"}${c.chat ? `  (its chat turn: ${c.chat.input + c.chat.cacheRead + c.chat.cacheWrite} in / ${c.chat.output} out)` : ""}${r.gated ? " [price-gated]" : ""}${r.mantaUi ? " [MantaUI project]" : ""}`);
}
function postedMark() {
  postedAt = posted.length;
}
/** A stable reference for the source, as production's senders give one (a webhook's id, a peer session): taken from the message's own label. */
function replaySourceRef(c) {
  if (c.origin === "schedule") return c.sourceRef;
  if (c.origin === "plugin") return null; // a job id: never the same twice, the store then matches on the chat
  return replaySourceKey(c);
}
function replaySourceKey(c) {
  const m = c.origin === "webhook" ? /^\[Inbound webhook "([^"]+)"/.exec(c.text) : c.origin === "peer" ? /^\[Message from peer agent session "([^"]+)"/.exec(c.text) : null;
  return m ? m[1] : (c.sourceRef ?? c.origin);
}

say("");
say("Every tell and ask in full (what the founder would be shown):");
for (const r of rows.filter((x) => x.action === "tell" || x.action === "ask")) say(`  ${r.id} [${r.action}] ${r.text}`);
say("");
const verdict = judgeReplay(rows);
const sum = (k) => rows.filter((r) => Number.isFinite(r[k])).reduce((a, r) => a + r[k], 0);
say(`decisions: ${["quiet", "card", "tell", "ask", "fallback", "none"].map((a) => `${a} ${rows.filter((r) => r.action === a).length}`).join(", ")}; model turns used: ${turns}; messages run: ${rows.length}; fallbacks delivered: ${fallbacks.length}`);
say(`fallbacks (handed back or failed), with their reasons: ${rows.filter((r) => r.action === "fallback").map((r) => `${r.id} [${r.reason}]`).join("; ") || "none"}`);
const withChat = rows.filter((r) => Number.isFinite(r.chatPrice) && Number.isFinite(r.triagePrice));
say(`tokens: triage total ${sum("triageTokens")}; for the ${withChat.length} messages with a measured chat turn: triage ${withChat.reduce((a, r) => a + r.triageTokens, 0)} vs chat ${withChat.reduce((a, r) => a + r.chatTurnTokens, 0)} (token ratio ${(withChat.reduce((a, r) => a + r.chatTurnTokens, 0) / Math.max(1, withChat.reduce((a, r) => a + r.triageTokens, 0))).toFixed(1)}x)`);
say("price-weighted (input 1, cache write 1.25, cache read 0.1, output 5; the model's own price is not applied — a check-in runs on the chat's model in production):");
for (const r of withChat) say(`  ${r.id.padEnd(11)} triage ${Math.round(r.triagePrice)} vs chat turn ${Math.round(r.chatPrice)} → ${(r.chatPrice / Math.max(1, r.triagePrice)).toFixed(1)}x cheaper${r.gated ? "  [gate: needs >= 5x]" : ""}${r.mantaUi ? " [MantaUI project]" : ""}`);
const prefixes = rows.filter((r) => Number.isFinite(r.prefix)).map((r) => r.prefix).sort((a, b) => a - b);
say(`measured prefix of a check-in (first model step: system prompt + global instructions + tool definitions + the message): median ${prefixes[Math.floor(prefixes.length / 2)] ?? "n/a"} tokens, min ${prefixes[0] ?? "n/a"}, max ${prefixes.at(-1) ?? "n/a"}; the global AGENTS.md copied into the sandbox is ${globalAgentsBytes} bytes (~${Math.round(globalAgentsBytes / 4)} tokens)`);
say(`GATE: ${verdict.ok ? "PASS" : "FAIL"}${verdict.problems.map((p) => `\n  - ${p}`).join("")}`);
say("The owner reads every tell and ask above.");
await sb.stop().catch(() => {});
await new Promise((r) => stub.close(r));
store.close();
finish(verdict.ok ? 0 : 1);

function finish(code) {
  if (OUT) writeFileSync(OUT, `${lines.join("\n")}\n`);
  guard.run?.();
  process.exit(code);
}
