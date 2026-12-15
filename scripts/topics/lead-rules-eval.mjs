#!/usr/bin/env node
// The lead-rules eval for Manta's topic rules (consolidated work, phase 3c). Opt-in, costs a few model turns; not part of `npm test`.
//
//   node scripts/topics/lead-rules-eval.mjs --out docs/specs/consolidated-work/phase-3c-eval.txt [--sets envie|independent|both]
//        [--model claude-sonnet-5-5] [--seat seat-3] [--max-turns 40] [--only-case <setId>:<index>] [--print-prompt <setId>[:<index>]]
//
// Real pinned OpenCode in a throwaway sandbox (never the live box: own port, own HOME/XDG, a local stand-in box instead of manta-server) with the
// REAL `manta` plugin: its lead hook fetches the lead brief (the real brief, topic rules included, plus a project briefing) and the topic line
// (the real route, listing the founder's earlier plain-chat messages) at the first request of each reply, and its real topic tools post to the
// stand-in box (scripts/topics/lead-harness.mjs), which records them. Every case is a fresh chat; a multi-message case sends its messages one after
// the other in that chat, Manta answering each for real.
//
// Judged per scripts/topics/lead-rules-cases.mjs: a set passes when every work row is a topic (by topic_start or, the box guaranteeing it, by the
// handoff floor) and at least 4 of its 5 judgement rows match. A miss is reported with Manta's reply; the fix is the brief's wording.
//
// Credentials: the sandbox gets an ACCESS-TOKEN-ONLY copy of a Claude login (live-creds.mjs: no refresh token, removed on every exit).

import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TOPIC_RULES } from "../../src/server/agents.mjs";
import { ensureBinary } from "../opencode-v2/fetch-binary.mjs";
import { startSandbox } from "../opencode-v2/sandbox.mjs";
import { createCleanupGuard, liveCredentialsPath, seatCredentialsPath, readAccessOnly } from "../opencode-v2/live-creds.mjs";
import { createLeadHarness } from "./lead-harness.mjs";
import { SETS, classifyReply, judgeCase, judgeSet } from "./lead-rules-cases.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const flag = (key, fallback) => (process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : fallback);
const modelName = flag("--model", "claude-sonnet-5-5");
const wanted = flag("--sets", "both");
const maxTurns = Number(flag("--max-turns", "40"));
const out = flag("--out");
const seat = flag("--seat"); // a Claude seat (seat-<id>) whose access token the sandbox may use; default: the box's own login file
if (seat && !/^seat-[a-zA-Z0-9-]+$/.test(seat)) throw new Error("--seat must name a seat-<id> (not a path)");
const onlyCase = flag("--only-case"); // "<setId>:<index>" (0-based): run one case, for looking into a miss

const sets = SETS.filter((s) => wanted === "both" || s.id === wanted);
if (sets.length === 0) throw new Error(`--sets is envie, independent or both (got ${wanted})`);
const selected = (set, i) => !onlyCase || onlyCase === `${set.id}:${i}`;
const turns = sets.reduce((n, s) => n + s.cases.reduce((m, c, i) => m + (selected(s, i) ? c.messages.length : 0), 0), 0);
if (turns > maxTurns) throw new Error(`this run sends ${turns} prompts; --max-turns is ${maxTurns}`);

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

const TOOLS = ["agent_handoff", "topic_start", "topic_suggest", "topic_done", "topic_title"];
const rules = [{ permission: "*", pattern: "*", action: "deny" }, ...TOOLS.map((permission) => ({ permission, pattern: "*", action: "allow" }))];

if (!out && !process.argv.includes("--print-prompt")) throw new Error("--out is required (the output is the evidence)");

const oc = await import("../../src/server/opencode.mjs");
const token = "cd56".repeat(8); // a fake local bearer, never a production token
const harness = await createLeadHarness({ oc, token });
const guard = createCleanupGuard();
let sb;
const lines = [];
const say = (s = "") => {
  console.log(s);
  lines.push(s);
};
try {
  sb = await startSandbox({
    binary: await ensureBinary(),
    plugins: [{ src: join(root, "docs/opencode-plugins-v2/manta-claude-max"), name: "manta-claude-max" }, join(root, "docs/opencode-plugins-v2/manta")],
    files: [{ path: "home/.claude/.credentials.json", content: JSON.stringify(readAccessOnly(seat ? seatCredentialsPath(seat) : liveCredentialsPath())) }],
    env: { MANTA_SERVER_URL: harness.url, MANTA_ACCOUNTS_SERVER: harness.url, MANTA_BOX_TOKEN: token },
    onRoot: (dir) => guard.add(dir),
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  oc._setApiBase(sb.url);
  const api = async (method, path, body) => {
    const r = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${(await r.text()).slice(0, 400)}`);
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  };

  if (process.argv.includes("--print-prompt")) {
    // the system text Manta reads for the first message of a case: the brief + project briefing, then the topic line
    const [setId, index = "0"] = String(flag("--print-prompt")).split(":");
    const set = SETS.find((s) => s.id === setId);
    if (!set) throw new Error("--print-prompt takes envie or independent, optionally :<case index>");
    const sid = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: modelName } })).data.id;
    harness.world.projectChats.add(sid);
    harness.world.active.set(sid, activeFor(set, set.cases[Number(index)]));
    harness.world.briefExtra.set(sid, PROJECT[set.id]);
    const get = async (path) => (await fetch(`${harness.url}${path}?sessionID=${sid}`, { headers: { authorization: `Bearer ${token}` } })).json();
    console.log(`${(await get("/api/agents/lead-brief")).text}\n${(await get("/api/topics/lead/turn-context")).text}`);
    process.exit(0);
  }

  const sha = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"]).toString().trim();
  const dirty = execFileSync("git", ["-C", root, "status", "--porcelain", "--", "src", "docs/opencode-plugins-v2", "scripts/topics"]).toString().trim() !== "";
  say(`Lead-rules eval — topic rules of the lead brief (${TOPIC_RULES.length} characters)`);
  say(`model ${modelName} · code ${sha}${dirty ? "+uncommitted changes" : ""} · ${new Date().toISOString().slice(0, 10)} · ${turns} prompts (limit ${maxTurns}) · sandboxed opencode with the real manta plugin, stand-in box`);

  let prompts = 0;
  let allPass = true;
  for (const set of sets) {
    say("");
    say(`## ${set.name}`);
    const rows = [];
    for (const [index, c] of set.cases.entries()) {
      if (!selected(set, index)) continue;
      const sid = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, title: "Synthetic topic-rules replay", model: { providerID: "anthropic", id: modelName }, permission: rules })).data.id;
      harness.world.projectChats.add(sid);
      harness.world.active.set(sid, activeFor(set, c));
      harness.world.briefExtra.set(sid, PROJECT[set.id]);
      const replies = [];
      const texts = [];
      let error = null;
      try {
        for (const message of c.messages) {
          const before = harness.requests.length;
          await api("POST", `/api/session/${sid}/prompt`, { text: message });
          prompts++;
          await api("POST", `/api/experimental/session/${sid}/wait`);
          // the API lists newest first: put them in the order they happened
          const messages = [...(await api("GET", `/api/session/${sid}/message?limit=200`)).data].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
          const ended = [...messages].reverse().find((m) => m.type === "idle");
          if (ended?.outcome !== "succeeded") throw new Error("the model turn did not finish successfully; not a measurement");
          harness.noteMessages(await oc.listMessages(sid, { limit: 200 }));
          replies.push(classifyReply(harness.requests.slice(before).filter((r) => r.sessionID === sid)));
          texts.push([...messages].reverse().find((m) => m.type === "assistant")?.content?.filter((p) => p.type === "text").map((p) => p.text).join("\n") ?? "");
        }
      } catch (e) {
        error = String(e?.message ?? e);
      }
      const verdict = error ? { ok: false, why: `ERROR ${error}` } : judgeCase(c, replies);
      rows.push({ kind: c.kind, ok: verdict.ok, via: verdict.via });
      say(`${verdict.ok ? "  ok  " : " MISS "} ${c.kind === "work" ? "work     " : "judgement"} ${c.messages.map((m) => `"${m}"`).join(" → ")}`);
      say(`          ${verdict.why}${verdict.via ? ` [via ${verdict.via}]` : ""}`);
      if (!verdict.ok) for (const [i, t] of texts.entries()) say(`          Manta's reply ${texts.length > 1 ? `to message ${i + 1} ` : ""}(tools: ${replies[i]?.calls.join(", ") || "none"}): ${String(t).replace(/\s+/g, " ").slice(0, 400)}`);
    }
    const verdict = judgeSet(rows);
    allPass = allPass && verdict.pass;
    const work = rows.filter((r) => r.kind === "work");
    say(`${set.id}: ${verdict.pass ? "PASS" : "FAIL"} — work rows ${work.filter((r) => r.ok).length}/${verdict.work} (${work.filter((r) => r.via === "tool").length} by topic_start, ${work.filter((r) => r.via === "floor").length} by the handoff floor), judgement rows ${verdict.matched}/${verdict.judgement}`);
  }
  say("");
  say(`prompts sent: ${prompts} (limit ${maxTurns}) · overall: ${allPass ? "both sets pass" : "a set failed"}`);
  if (!onlyCase) {
    await mkdir(resolve(out, ".."), { recursive: true });
    await writeFile(resolve(out), `${lines.join("\n")}\n`);
  }
  process.exitCode = allPass ? 0 : 1;
} finally {
  await sb?.stop();
  await harness.close();
  guard.run();
}
