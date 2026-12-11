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

import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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
import { classifyBackgroundText, judgeReplay, pickCorpus } from "./replayCorpus.mjs";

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
const guard = createCleanupGuard();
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
        if (t) chat = { input: (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0), output: t.output ?? 0 };
      } catch {
        /* no estimate for this one */
      }
    }
    candidates.push({ id: row.id, sessionId: sid, at: row.time_created, text, payload: text, ...kind, chat });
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
    if (t) chat = { input: (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0), output: t.output ?? 0 };
  } catch {
    chat = null;
  }
  candidates.push({ id: `stored-${job.id}`, sessionId: job.sessionID, at: job.createdAt ?? 0, text: job.prompt, payload: job.prompt, origin: "schedule", sourceRef: job.id, chat, stored: true });
}
db.close();
const corpus = pickCorpus(candidates, { max: MAX, minScheduled: 10 });
say(`Triage replay — ${new Date().toISOString()} — read-only corpus: ${candidates.length} background messages found in ${sessions.size} chats, ${corpus.length} picked`);
const countBy = (k) => Object.entries(corpus.reduce((m, c) => ((m[c[k]] = (m[c[k]] ?? 0) + 1), m), {})).map(([a, b]) => `${a} ${b}`).join(", ");
say(`by source: ${countBy("origin")}; with a measurable real chat turn: ${corpus.filter((c) => c.chat).length}`);
if (DRY) {
  for (const c of corpus) say(`  ${c.origin.padEnd(8)} ${new Date(c.at).toISOString()} ${c.sourceRef ?? ""}${c.stored ? " (stored, not fired yet)" : ""} chat-turn ${c.chat ? c.chat.input : "?"}  "${clip(c.text, 90)}"`);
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
  files: [{ path: "home/.claude/.credentials.json", content: JSON.stringify(creds) }],
  env: { MANTA_SERVER_URL: stubUrl, MANTA_ACCOUNTS_SERVER: stubUrl, MANTA_BOX_TOKEN: "ab12".repeat(8), ANTHROPIC_CLI_VERSION: "2.1.293" },
});
process.env.MANTA_OPENCODE_PASSWORD = sb.password;
const oc = await import("../../src/server/opencode.mjs");
oc._setApiBase(sb.url);
let turns = 0;
const BG_ONLY = [{ action: "*", resource: "*", effect: "deny" }, ...["bg_quiet", "bg_card", "bg_tell", "bg_ask"].map((t) => ({ action: t, resource: "*", effect: "allow" }))];
const posted = [];
const fallbacks = [];
engine = createBackgroundEngine({
  store,
  oc,
  classifyTarget: async () => ({ routable: true, project: { slug: "replay", name: "Replay" }, directory: sb.projectDir, agent: null, model: { providerID: "anthropic", id: HAIKU }, permissions: BG_ONLY }),
  deliverFallback: async (a) => (fallbacks.push(a), { delivered: true }),
  postSynthetic: async (_sid, body) => void posted.push({ kind: body.metadata?.manta?.kind, text: body.text }),
  postAsk: async (a) => void posted.push({ kind: "ask", text: a.text }),
  messageAdmitted: async () => true,
  scheduleJob: async (id) => (scheduleJobs.find((j) => j.id === id) ? { cron: scheduleJobs.find((j) => j.id === id).cron ?? "*/30 * * * *", recurring: true } : null),
  readUsage: async (sid) => {
    const msgs = await oc.listMessages(sid);
    turns += msgs.filter((m) => m.info?.role === "assistant").length;
    const u = oc.sessionUsage(msgs);
    return u ? { input: u.input + u.cacheRead + u.cacheWrite, output: u.output } : null;
  },
  isSessionActive: async (sid) => (await oc.listActiveSessionIds()).includes(sid),
  publish: () => {},
});
void engine.start();

// the --turns limit stops the run early (about two model turns a message): cycle through the sources, the independent ones first, so each is represented
const order = (() => {
  const groups = ["webhook", "peer", "tracker", "schedule", "plugin"].map((o) => corpus.filter((c) => c.origin === o)).filter((g) => g.length);
  const out = [];
  while (groups.some((g) => g.length)) for (const g of groups) if (g.length) out.push(g.shift());
  return out;
})();
const rows = [];
let n = 0;
for (const c of order) {
  if (turns >= MAX_TURNS) {
    say(`(stopped at ${turns} model turns, the --turns limit; ${corpus.length - n} messages not run)`);
    break;
  }
  n++;
  const before = store.countItems();
  postedMark();
  await engine.route({ sessionId: "ses_replay", text: c.text, origin: c.origin, sourceRef: c.sourceRef ?? `ref${n}`, coalesceKey: `replay:${n}` });
  const deadline = Date.now() + 10 * 60_000;
  while (store.countItems() === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1000));
  await engine.idle();
  const item = store.readItemsForBox({ limit: 1 })[0];
  const card = posted.slice(postedAt).find((p) => p.kind === "live-card");
  const note = posted.slice(postedAt).find((p) => p.kind === "topic-note" || p.kind === "ask");
  const decided = store.countItems() - before;
  rows.push({
    id: `${c.origin}#${n}`,
    origin: c.origin,
    sourceRef: c.sourceRef,
    payload: c.payload,
    decisions: decided,
    action: item?.action ?? "none",
    news: undefined,
    text: note?.text ?? (card ? card.text : item?.summary ?? ""),
    triageTokens: Number.isFinite(item?.tokens_in) ? item.tokens_in + (item.tokens_out ?? 0) : NaN,
    chatTurnTokens: c.chat ? c.chat.input + c.chat.output : NaN,
    reason: item?.reason,
  });
  const r = rows.at(-1);
  say(`${String(n).padStart(2)}. ${c.origin.padEnd(8)} ${clip(c.text, 70).padEnd(72)} → ${r.action.padEnd(8)} ${clip(r.text, 150)}${r.reason ? ` [${r.reason}]` : ""}  tokens in/out ${item?.tokens_in ?? "?"}/${item?.tokens_out ?? "?"}${c.chat ? `  (its chat turn: ${c.chat.input} in / ${c.chat.output} out)` : ""}`);
}
function postedMark() {
  postedAt = posted.length;
}

say("");
say("Every tell and ask in full (what the founder would be shown):");
for (const r of rows.filter((x) => x.action === "tell" || x.action === "ask")) say(`  ${r.id} [${r.action}] ${r.text}`);
say("");
const verdict = judgeReplay(rows);
const sum = (k) => rows.filter((r) => Number.isFinite(r[k])).reduce((a, r) => a + r[k], 0);
const measured = rows.filter((r) => Number.isFinite(r.triageTokens) && Number.isFinite(r.chatTurnTokens));
say(`decisions: ${["quiet", "card", "tell", "ask", "fallback", "none"].map((a) => `${a} ${rows.filter((r) => r.action === a).length}`).join(", ")}; model turns used: ${turns}; fallbacks delivered: ${fallbacks.length}`);
say(`tokens: triage total ${sum("triageTokens")}; for the ${measured.length} messages with a measured chat turn: triage ${measured.reduce((a, r) => a + r.triageTokens, 0)} vs chat ${measured.reduce((a, r) => a + r.chatTurnTokens, 0)} (ratio ${measured.length ? (measured.reduce((a, r) => a + r.chatTurnTokens, 0) / Math.max(1, measured.reduce((a, r) => a + r.triageTokens, 0))).toFixed(1) : "n/a"}x)`);
const couldNot = rows.filter((r) => (r.action === "tell" || r.action === "ask") && /could(n't| not)|can't|cannot|no (shell|tool)/i.test(r.text)).length;
say(`${couldNot} of the ${rows.filter((r) => r.action === "tell" || r.action === "ask").length} tells / asks say a check or a log could not be read here: this replay's session has only the four bg_* tools (no shell, network or plugin tools, by design: it must not touch anything), a real triage run has the chat's own tools.`);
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
