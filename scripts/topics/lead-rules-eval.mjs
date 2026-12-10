#!/usr/bin/env node
// The lead-rules eval for Manta's topic rules (consolidated work, phase 3c). Opt-in, costs a few model turns; not part of `npm test`.
//
//   node scripts/topics/lead-rules-eval.mjs --out docs/specs/consolidated-work/phase-3c-eval.txt [--sets envie|independent|both]
//        [--model claude-haiku-5-5] [--seat seat-3] [--max-turns 40] [--print-prompt <setId>]
//
// Real pinned OpenCode in a throwaway sandbox (never the live box: own port, own HOME/XDG, a recording-only local fake instead of
// manta-server). The agent's system prompt is the REAL lead brief (`buildLeadBrief` with the topic rules) followed by the topic note the
// plugin would add at the first request of the reply (`renderTurnContext`: "This message has no topic yet." and the project's active topics).
// Every case is a fresh chat; a multi-message case sends its messages one after the other in that chat, Manta answering each for real.
// The real tool schemas and registrars run against the fake, which records which tools Manta called (scripts/topics/recording-topics-plugin.ts).
//
// Judged per scripts/topics/lead-rules-cases.mjs: a set passes when every work row is a topic (by topic_start or, the box guaranteeing it,
// by the handoff floor) and at least 4 of its 5 judgement rows match. A miss is reported with Manta's reply; the fix is the brief's wording.
//
// Credentials: the sandbox gets an ACCESS-TOKEN-ONLY copy of the Claude login (live-creds.mjs: no refresh token, removed on every exit).

import { cp, mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildLeadBrief, parseAgentMd, TOPIC_RULES } from "../../src/server/agents.mjs";
import { renderTurnContext } from "../../src/server/topics/leadRoutes.mjs";
import { ensureBinary } from "../opencode-v2/fetch-binary.mjs";
import { startSandbox } from "../opencode-v2/sandbox.mjs";
import { startFakeMantaServer } from "../opencode-v2/fake-manta-server.mjs";
import { createCleanupGuard, liveCredentialsPath, seatCredentialsPath, readAccessOnly } from "../opencode-v2/live-creds.mjs";
import { SETS, TURNS_PER_RUN, classifyReply, judgeCase, judgeSet } from "./lead-rules-cases.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const flag = (key, fallback) => (process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : fallback);
const modelName = flag("--model", "claude-haiku-5-5");
const wanted = flag("--sets", "both");
const maxTurns = Number(flag("--max-turns", "40"));
const out = flag("--out");
const seat = flag("--seat"); // a Claude seat (seat-<id>) whose access token the sandbox may use; default: the box's own login file
if (seat && !/^seat-[a-zA-Z0-9-]+$/.test(seat)) throw new Error("--seat must name a seat-<id> (not a path)");

const onlyCase = flag("--only-case"); // "<setId>:<index>" (0-based): run one case, for looking into a miss
const sets = SETS.filter((s) => wanted === "both" || s.id === wanted);
if (sets.length === 0) throw new Error(`--sets is envie, independent or both (got ${wanted})`);
const turns = sets.reduce((n, s) => n + s.cases.reduce((m, c, i) => m + (!process.argv.includes("--only-case") || flag("--only-case") === `${s.id}:${i}` ? c.messages.length : 0), 0), 0);
if (turns > maxTurns) throw new Error(`this run sends ${turns} prompts; --max-turns is ${maxTurns}`);

const load = async (slug) => {
  const parsed = parseAgentMd(await readFile(join(root, `src/server/agentTemplates/${slug}/agent.md`), "utf8"));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed;
};
const lead = await load("manta");
const roster = await Promise.all(["dev", "architect"].map(async (slug) => ({ slug, ...(await load(slug)).meta })));

/**
 * The project's other active topics, as the box would list them: unrelated to every case. A case that points at an existing topic adds that one
 * (its `existingTopic`) to its own chat; no other case sees it, so a fresh report is never mistaken for work already under way.
 */
const DECOYS = {
  envie: [{ id: "t_privacy", title: "Update the privacy policy", status: "open" }],
  independent: [{ id: "t_stripe", title: "Fix the Stripe webhook", status: "open" }],
};
const activeFor = (set, c) => [...(c.existingTopic ? [c.existingTopic] : []), ...DECOYS[set.id]];

// What a real project chat also carries: the project briefing (the knowledge layer adds it). Plain facts about the product, nothing about topics.
const PROJECT = {
  envie: "Project briefing (from the project's notes): Envie is a restaurant-discovery product with an iOS app and a web app; its screens include quotes (a restaurant's price quote card, which shows the restaurant's name and address) and a menu reader. Facts from the notes: the iOS app uses Apple's MapKit for maps; the web app uses Leaflet with OpenStreetMap tiles. The founder runs it and talks to you in this chat; the code lives in this project's folder and Dev works on it.",
  independent: "Project briefing (from the project's notes): this is a rental-leads product: it collects leads from listing sites and sends follow-up emails to them. Facts from the notes: last week 41 leads came in from Zillow and 23 from Apartments.com; the Pro plan is not priced yet. The founder runs it and talks to you in this chat; the code lives in this project's folder and Dev works on it.",
};
const promptFor = (set, c) => `${buildLeadBrief({ body: lead.body, roster, topicRules: TOPIC_RULES }).trim()}\n\n${PROJECT[set.id]}\n\n${renderTurnContext({ ok: true, current: null, active: activeFor(set, c) })}\n`;

if (process.argv.includes("--print-prompt")) {
  const [setId, index = "0"] = String(flag("--print-prompt")).split(":");
  const set = SETS.find((s) => s.id === setId);
  if (!set) throw new Error("--print-prompt takes envie or independent, optionally :<case index>");
  console.log(promptFor(set, set.cases[Number(index)]));
  process.exit(0);
}
if (!out) throw new Error("--out is required (the output is the evidence)");

const TOOLS = ["agent_handoff", "topic_start", "topic_suggest", "topic_done", "topic_title"];
const permission = { "*": "deny", ...Object.fromEntries(TOOLS.map((t) => [t, "allow"])) };
const rules = Object.entries(permission).map(([p, action]) => ({ permission: p, pattern: "*", action }));

const guard = createCleanupGuard();
let sb;
let fake;
const lines = [];
const say = (s = "") => {
  console.log(s);
  lines.push(s);
};
try {
  const scratch = await mkdtemp(join(tmpdir(), "manta-topic-rules-eval-"));
  guard.add(scratch);
  const plugin = join(scratch, "recording-topics");
  await cp(join(root, "docs/opencode-plugins-v2/manta"), join(plugin, "definitions"), { recursive: true });
  await cp(join(root, "scripts/topics/recording-topics-plugin.ts"), join(plugin, "index.ts"));
  const token = "cd56".repeat(8); // a fake local bearer, never a production token
  fake = await startFakeMantaServer({
    token,
    handle: (r) => {
      if (r.pathname === "/api/accounts/resolve") return { status: 200, body: { seatId: null, live: true } };
      if (r.method === "POST" && r.pathname === "/api/agents/handoff") return { status: 200, body: { ok: true, agentName: "Dev", jobId: "simulated-job" } };
      if (r.method === "POST" && r.pathname === "/api/topics/lead/start") {
        const n = r.body?.earlierMessages;
        return { status: 200, body: { ok: true, topicId: "t_new", moved: n ?? 0, promotion: n ? ` ${n} earlier messages moved into it.` : "" } };
      }
      if (r.method === "POST" && /^\/api\/topics\/lead\/(suggest|done|title)$/.test(r.pathname)) return { status: 200, body: { ok: true } };
      return { status: 403, body: { error: "Recording evaluation: this action is not implemented" } };
    },
  });
  const recording = join(scratch, "calls.jsonl");
  await writeFile(recording, "");
  const agentBlocks = {};
  for (const set of sets) for (const [i, c] of set.cases.entries()) agentBlocks[`lead-${set.id}-${i}`] = { mode: "primary", prompt: promptFor(set, c), permission };
  sb = await startSandbox({
    binary: await ensureBinary(),
    plugins: [{ src: join(root, "docs/opencode-plugins-v2/manta-claude-max"), name: "manta-claude-max" }, { src: plugin, name: "recording-topics" }],
    files: [{ path: "home/.claude/.credentials.json", content: JSON.stringify(readAccessOnly(seat ? seatCredentialsPath(seat) : liveCredentialsPath())) }],
    env: { MANTA_SERVER_URL: fake.url, MANTA_ACCOUNTS_SERVER: fake.url, MANTA_BOX_TOKEN: token, TOPICS_RECORDING: recording },
    onRoot: (dir) => guard.add(dir),
    config: { agent: agentBlocks },
  });
  const api = async (method, path, body) => {
    const r = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${(await r.text()).slice(0, 400)}`);
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  };
  const recorded = async () => (await readFile(recording, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

  const dirty = execFileSync("git", ["-C", root, "status", "--porcelain", "--", "src", "docs/opencode-plugins-v2", "scripts/topics"]).toString().trim() !== "";
  const sha = `${execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"]).toString().trim()}${dirty ? "+uncommitted changes" : ""}`;
  say(`Lead-rules eval — topic rules of the lead brief (${TOPIC_RULES.length} characters)`);
  say(`model ${modelName} · code ${sha} · ${new Date().toISOString().slice(0, 10)} · ${turns} prompts (limit ${maxTurns}) · sandboxed opencode, recording-only fake box`);

  let prompts = 0;
  let allPass = true;
  for (const set of sets) {
    say("");
    say(`## ${set.name}`);
    const rows = [];
    for (const [index, c] of set.cases.entries()) {
      if (onlyCase && onlyCase !== `${set.id}:${index}`) continue;
      const session = await api("POST", "/api/session", { location: { directory: sb.projectDir }, title: "Synthetic topic-rules replay", agent: `lead-${set.id}-${index}`, model: { providerID: "anthropic", id: modelName }, permission: rules });
      const sid = session.data.id;
      const replies = [];
      const texts = [];
      let error = null;
      try {
        for (const message of c.messages) {
          const before = (await recorded()).length;
          await api("POST", `/api/session/${sid}/prompt`, { text: message });
          prompts++;
          await api("POST", `/api/experimental/session/${sid}/wait`);
          // the API lists newest first: put them in the order they happened
          const messages = [...(await api("GET", `/api/session/${sid}/message?limit=200`)).data].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
          if (process.env.EVAL_DUMP) await writeFile(process.env.EVAL_DUMP, JSON.stringify(messages, null, 1));
          const ended = [...messages].reverse().find((m) => m.type === "idle");
          if (ended?.outcome !== "succeeded") throw new Error("the model turn did not finish successfully; not a measurement");
          replies.push(classifyReply((await recorded()).slice(before)));
          texts.push([...messages].reverse().find((m) => m.type === "assistant")?.content?.filter((p) => p.type === "text").map((p) => p.text).join("\n") ?? "");
        }
      } catch (e) {
        error = String(e?.message ?? e);
      }
      const verdict = error ? { ok: false, why: `ERROR ${error}` } : judgeCase(c, replies);
      rows.push({ kind: c.kind, ok: verdict.ok, c, replies, texts, why: verdict.why, via: verdict.via });
      say(`${verdict.ok ? "  ok  " : " MISS "} ${c.kind === "work" ? "work     " : "judgement"} ${c.messages.map((m) => `"${m}"`).join(" → ")}`);
      say(`          ${verdict.why}${verdict.via ? ` [via ${verdict.via}]` : ""}`);
      if (!verdict.ok) for (const [i, t] of texts.entries()) say(`          Manta's reply ${texts.length > 1 ? `to message ${i + 1} ` : ""}(tools: ${replies[i]?.calls.join(", ") || "none"}): ${String(t).replace(/\s+/g, " ").slice(0, 400)}`);
    }
    const verdict = judgeSet(rows);
    allPass = allPass && verdict.pass;
    const tool = rows.filter((r) => r.kind === "work" && r.via === "tool").length;
    say(`${set.id}: ${verdict.pass ? "PASS" : "FAIL"} — work rows ${verdict.work - rows.filter((r) => r.kind === "work" && !r.ok).length}/${verdict.work} (${tool} by topic_start, ${rows.filter((r) => r.kind === "work" && r.via === "floor").length} by the handoff floor), judgement rows ${verdict.matched}/${verdict.judgement}`);
  }
  say("");
  say(`prompts sent: ${prompts} (limit ${maxTurns}) · overall: ${allPass ? "both sets pass" : "a set failed"}`);
  await mkdir(resolve(out, ".."), { recursive: true });
  await writeFile(resolve(out), `${lines.join("\n")}\n`);
  process.exitCode = allPass ? 0 : 1;
} finally {
  await sb?.stop();
  await fake?.stop();
  guard.run();
}
