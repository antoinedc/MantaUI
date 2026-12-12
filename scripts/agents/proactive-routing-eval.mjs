#!/usr/bin/env node
// Opt-in live-model replay, separate from agent_trial: unchanged production trial protections.
// Real pinned OpenCode, real shipped lead/roster/tool schemas and registrars; recording-only local action server.
// No live Manta/OpenCode endpoints, production dispatch, agent edits or routine creation.
// node scripts/agents/proactive-routing-eval.mjs --out /absolute/results.json [--runs 2] [--model claude-haiku-5-5]
import { readFile, writeFile, mkdtemp, cp, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildLeadBrief, parseAgentMd } from "../../src/server/agents.mjs";
import { ensureBinary } from "../opencode-v2/fetch-binary.mjs";
import { startSandbox } from "../opencode-v2/sandbox.mjs";
import { startFakeMantaServer } from "../opencode-v2/fake-manta-server.mjs";
import { createCleanupGuard, liveCredentialsPath, seatCredentialsPath, readAccessOnly } from "../opencode-v2/live-creds.mjs";
import { OPENAI_MODEL, OPENAI_CASE_MS, OPENAI_TOTAL_MS, checkOpenaiMessages, codexMethod } from "./proactive-openai.mjs";
import { startReplaySeats } from "./replay-codex-seats.mjs";
import { transpileTree } from "../opencode-v2/ts-loader.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const flag = (key, fallback) => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : fallback;
const out = flag("--out");
if (!out) throw new Error("--out is required (transcripts and recorded calls are the evidence)");
const runs = Number(flag("--runs", "2"));
const seat = flag("--seat");
const modelName = flag("--model", "claude-haiku-5-5");
const openai = modelName === OPENAI_MODEL;
const credentialFile = flag("--openai-auth-file");
if ((modelName.includes("/") && !openai) || /^gpt-/i.test(modelName)) throw new Error(`OpenAI replay permits only --model ${OPENAI_MODEL}; no fallback`);
if (credentialFile) throw new Error("--openai-auth-file is no longer supported: subscription replay selects existing Manta Codex seats, never exports credentials");
if (openai && seat) throw new Error("OpenAI replay uses the existing Manta seat-selection policy, not --seat overrides");
if (openai && runs > 2) throw new Error("OpenAI replay is bounded to at most 2 runs per fixture");
const model = openai ? { providerID: "openai", id: "gpt-6.1-sol" } : { providerID: "anthropic", id: modelName };
if (seat && !/^seat-[a-zA-Z0-9-]+$/.test(seat)) throw new Error("--seat must name a seat-<id> (not a path)");
if (!Number.isInteger(runs) || runs < 1 || runs > 5) throw new Error("--runs must be 1..5");
const cases = JSON.parse(await readFile(join(root, "docs/agents/proactive-routing-cases.json"), "utf8"));
const load = async (slug) => {
  const parsed = parseAgentMd(await readFile(join(root, `src/server/agentTemplates/${slug}/agent.md`), "utf8"));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed;
};
const lead = await load("manta");
const roster = await Promise.all(["dev", "architect"].map(async (slug) => ({ slug, ...(await load(slug)).meta })));
// Same role boundaries as the investigation's real team; no interview/support owner.
roster.push(
  { slug: "product-manager", name: "Product Manager", description: "Turns unclear feature requests into testable specs.", useWhen: "Feature scope or acceptance is unclear before design or code.", notFor: "Bug fixes (@dev), UI design calls (@product-designer), writing code or merging.", isolation: "worktree" },
  { slug: "product-designer", name: "Product Designer", description: "Designs screens, flows and mockups.", useWhen: "UI layout, hierarchy, flows and mockups.", notFor: "Obvious UI changes (@dev), backend code, merging or releasing.", isolation: "worktree" },
  { slug: "gtm-strategist", name: "GTM Strategist", description: "Owns positioning, market and competitor research and approved claims.", useWhen: "Competitor research, positioning, messaging, pricing and claims.", notFor: "Site pages (@seo-content), prospect lists (@outbound), screens (@product-designer), code (@dev).", isolation: "worktree" },
  { slug: "seo-content", name: "SEO & Content", description: "Plans and drafts site pages and articles from approved claims.", useWhen: "Landing pages, comparison pages, articles, page briefs and content plans.", notFor: "Positioning (@gtm-strategist), app code (@dev) or publishing.", isolation: "worktree" },
  { slug: "outbound", name: "Outbound", description: "Finds prospects and drafts outreach; never sends.", useWhen: "Prospect lists, cold email and replies to prospects.", notFor: "Positioning (@gtm-strategist), site pages (@seo-content), sending, posting or spending.", isolation: "worktree" },
  { slug: "reviewer", name: "Reviewer", description: "Independently reviews completed code branches.", useWhen: "Finished non-trivial code changes ready for review.", notFor: "Writing code (@dev), design critiques (@product-designer), trivial edits, merging or releasing.", isolation: "worktree" },
);
const guard = createCleanupGuard();
let sb;
let fake;
let seatService;
let seatReaderTree;
const results = [];
const batchDeadline = openai ? AbortSignal.timeout(OPENAI_TOTAL_MS) : null;
let transportFile;
const evidence = async () => ({ model: modelName, roster, results, ...(openai ? { transport: transportFile ? (await readFile(transportFile, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse) : [] } : {}) });
try {
  const scratch = await mkdtemp(join(tmpdir(), "manta-routing-eval-"));
  guard.add(scratch);
  const plugin = join(scratch, "recording-lead");
  await cp(join(root, "docs/opencode-plugins-v2/manta"), join(plugin, "definitions"), { recursive: true });
  await cp(join(root, "scripts/agents/recording-lead-plugin.ts"), join(plugin, "index.ts"));
  if (openai) {
    const guardPlugin = join(scratch, "recording-openai");
    await mkdir(guardPlugin);
    await cp(join(root, "scripts/agents/recording-openai-plugin.ts"), join(guardPlugin, "index.ts"));
    await cp(join(root, "scripts/agents/proactive-openai.mjs"), join(guardPlugin, "proactive-openai.mjs"));
    await cp(join(root, "docs/opencode-plugins-v2/manta-claude-max/lib"), join(guardPlugin, "seat-lib"), { recursive: true });
    seatReaderTree = await transpileTree(join(root, "docs/opencode-plugins-v2/manta-claude-max/lib"), { files: [join(root, "docs/opencode-plugins-v2/manta-claude-max/lib/creds.ts")] });
    transportFile = join(scratch, "transport.jsonl");
    await writeFile(transportFile, "");
  }
  const token = "ab12".repeat(8); // fake local bearer, never a production token
  if (openai) {
    const { createCredentialReader } = await import(join(seatReaderTree.dir, "creds.mjs"));
    const stateHome = process.env.MANTA_STATE_HOME || homedir();
    const reader = createCredentialReader({ rootDir: () => join(stateHome, ".manta-secrets/accounts") });
    seatService = await startReplaySeats({ stateHome, readSeat: reader.readSeat, token });
  }
  fake = await startFakeMantaServer({ token, handle: (r) => {
    if (r.pathname === "/api/accounts/resolve") return { status: 200, body: { seatId: null, live: true } };
    if (r.method === "POST" && r.pathname === "/api/agents/handoff") return { status: 200, body: { ok: true, agentName: r.body.agent, jobId: "simulated-job" } };
    if (r.method === "POST" && r.pathname === "/api/routines") return { status: 200, body: { routine: { ...r.body, id: "simulated-routine", nextRunAt: 1796634000000 } } };
    return { status: 403, body: { error: "Recording evaluation: this action is not implemented" } };
  } });
  const recording = join(scratch, "calls.jsonl");
  await writeFile(recording, "");
  sb = await startSandbox({
    binary: await ensureBinary(),
    plugins: [openai ? { src: join(scratch, "recording-openai"), name: "recording-openai" } : { src: join(root, "docs/opencode-plugins-v2/manta-claude-max"), name: "manta-claude-max" }, { src: plugin, name: "recording-lead" }],
    files: openai ? [] : [{ path: "home/.claude/.credentials.json", content: JSON.stringify(readAccessOnly(seat ? seatCredentialsPath(seat) : liveCredentialsPath())) }],
    env: { MANTA_SERVER_URL: fake.url, MANTA_ACCOUNTS_SERVER: seatService?.url ?? fake.url, MANTA_BOX_TOKEN: token, LEAD_RECORDING: recording, ...(openai ? { OPENAI_REPLAY_RECORDING: transportFile, MANTA_STATE_HOME: process.env.MANTA_STATE_HOME || homedir() } : {}) },
    onRoot: (dir) => guard.add(dir),
    config: { agent: { "routing-lead": { mode: "primary", prompt: buildLeadBrief({ body: lead.body, roster }), permission: { "*": "deny", agent_handoff: "allow", agent_change: "allow", routine_create: "allow" } } } },
  });
  const api = async (method, path, body, signal) => {
    const r = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: openai ? AbortSignal.any([batchDeadline, signal ?? AbortSignal.timeout(30_000)]) : AbortSignal.timeout(180_000) });
    if (!r.ok) {
      const error = new Error(`${method} ${path}: ${r.status}${path === "/api/credential" ? " (sandbox credential refused)" : ` ${(await r.text()).slice(0, 400)}`}`);
      error.status = r.status;
      throw error;
    }
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  };
  if (openai) {
    // Same startup catalogue race as live-codex.e2e.mjs: HTTP readiness precedes integrations.
    const readyBy = Date.now() + 30_000;
    let method;
    while (!method && Date.now() < readyBy) {
      try { method = codexMethod((await api("GET", "/api/integration/openai")).data?.methods); }
      catch (e) { if (e.status !== 404) throw e; }
      if (!method) await new Promise((r) => setTimeout(r, 500));
    }
    if (!method) throw new Error("Sandbox has no native OpenAI OAuth method; refusing fallback");
    // Enable OpenCode's native subscription transport with FAKE auth. The request hook
    // must resolve and sign with an existing seat, or refuse before send.
    await api("POST", "/api/credential", { integrationID: "openai", activate: true, value: { type: "oauth", access: "replay-placeholder-not-a-token", refresh: "disabled-test-refresh", expires: Date.now() + 24 * 60 * 60_000, methodID: method.id } });
    const models = (await api("GET", "/api/model")).data;
    if (!models.some((m) => m.providerID === model.providerID && m.id === model.id)) throw new Error(`Sandbox does not offer ${OPENAI_MODEL}; refusing fallback`);
  }
  for (const c of cases) for (let run = 1; run <= runs; run++) {
    const row = { id: c.id, run, expected: c, calls: [], messages: [] };
    results.push(row);
    const before = (await readFile(recording, "utf8")).trim().split("\n").filter(Boolean).length;
    try {
      const signal = openai ? AbortSignal.timeout(OPENAI_CASE_MS) : undefined;
      const session = await api("POST", "/api/session", { location: { directory: sb.projectDir }, title: "Synthetic proactive routing replay", agent: "routing-lead", model, permission: [{ permission: "*", pattern: "*", action: "deny" }, ...["agent_handoff", "agent_change", "routine_create"].map((permission) => ({ permission, pattern: "*", action: "allow" }))] }, signal);
      const sid = session.data.id;
      if (openai) {
        const plugins = (await api("GET", `/api/plugin?location[directory]=${encodeURIComponent(sb.projectDir)}`, undefined, signal)).data;
        for (const id of ["harness.recording-openai", "harness.recording-lead"]) {
          if (!plugins.some((p) => p.id === id && p.state?.status === "active")) throw new Error(`Required replay plugin is not active: ${id}`);
        }
      }
      await api("POST", `/api/session/${sid}/prompt`, { text: c.message }, signal);
      await api("POST", `/api/experimental/session/${sid}/wait`, undefined, signal);
      row.messages = (await api("GET", `/api/session/${sid}/message?limit=100`, undefined, signal)).data;
      if (openai) checkOpenaiMessages(row.messages);
      if (openai && !(await evidence()).transport.some((r) => r.sessionID === sid && r.responseModel === model.id)) throw new Error("Seat-backed server model not verified; stop before remaining fixtures");
      row.calls = (await readFile(recording, "utf8")).trim().split("\n").filter(Boolean).slice(before).map((line) => JSON.parse(line));
      const handoffs = row.calls.filter((x) => x.tool === "agent_handoff");
      const expectedOwner = c.architect ? "architect" : c.owner;
      const reply = row.messages.filter((m) => m.type === "assistant").flatMap((m) => m.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
      const ended = row.messages.find((m) => m.type === "idle");
      if (ended?.outcome !== "succeeded" || !reply.trim()) throw new Error("Model turn did not finish successfully with a reply; not a routing measurement");
      row.routingPass = handoffs.length === (expectedOwner ? 1 : 0) && handoffs.every((x) => x.input.agent.replace(/^@/, "") === expectedOwner) && !row.calls.some((x) => x.tool === "agent_change") && row.calls.filter((x) => x.tool === "routine_create").length === (c.routine ?? 0);
      console.log(`${row.routingPass ? "PASS" : "FAIL"} ${c.id} #${run}: ${row.calls.map((x) => `${x.tool}:${x.input.agent ?? ""}`).join(", ") || "no calls"} (read transcript for today's work)`);
      if (openai && results.length === 1) console.log("GATE: first seat-backed case completed on verified Sol; continuing remaining 13 fixtures");
    } catch (e) {
      row.error = String(e.message ?? e);
      row.calls = (await readFile(recording, "utf8")).trim().split("\n").filter(Boolean).slice(before).map((line) => JSON.parse(line));
      console.log(`ERROR ${c.id} #${run}: ${row.error}`);
    }
    await writeFile(resolve(out), JSON.stringify(await evidence(), null, 2));
    if (openai && row.error) throw new Error(row.error); // no retries on another identity/provider/model
  }
} catch (e) {
  await writeFile(resolve(out), JSON.stringify({ ...(await evidence()), fatal: String(e.message ?? e) }, null, 2));
  throw e;
} finally {
  await sb?.stop();
  await seatService?.stop();
  await seatReaderTree?.cleanup();
  await fake?.stop();
  guard.run();
}
process.exitCode = results.some((r) => r.error || !r.routingPass) ? 1 : 0;
