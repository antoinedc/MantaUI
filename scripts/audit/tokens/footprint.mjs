#!/usr/bin/env node
// Read-only footprint report (docs/specs/token-optimisation.md, step 1): what the FIRST request of each kind of conversation carries,
// by surface (system prompt, tools, AGENTS.md, guidance), and what the live ledger says real first requests weigh. It changes no behaviour
// and writes nothing outside the temp sandbox it creates and deletes.
//
//   node scripts/audit/tokens/footprint.mjs --capture            # surfaces of one real request per kind, before / after tool scoping
//   node scripts/audit/tokens/footprint.mjs --ledger [--days 5]  # the provider's own prompt tokens of real first requests (read-only)
//   add --json for machine-readable output, --repo-re '<regex>' to say which folders are "this repository" (default better-ui|MantaUI)
//
// --capture runs the REAL pinned OpenCode binary (scripts/opencode-v2/fetch-binary.mjs) in a throwaway sandbox with the real `manta`
// plugin and a scripted stand-in for the model (mock-anthropic.mjs): no paid call. A fake manta-server answers the plugin's questions
// (the lead brief text for the lead chat; the tool set per kind, or a failure for the "before" picture). The request each run sends is read
// from the mock server, after every plugin hook ran. What it cannot see is whatever the user's OWN global OpenCode config adds (their own
// AGENTS.md sections, skills, MCP servers): the report prints that as the unattributed rest next to the ledger totals.
//
// --ledger reads opencode's SQLite store through a read-only handle (the path resolves like every other reader: src/server/opencodeDb.mjs),
// one indexed lookup per recent session, so it is cheap; it is a script you run, never something the server runs.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { summarizeFirstRequests, surfacesOf, renderCaptureTable, renderLedgerTable } from "./footprintCore.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const json = flag("--json");
const repoRe = new RegExp(opt("--repo-re", "better-ui|MantaUI"));

// ------------------------------------------------------------------------------------------------------------------ the ledger
async function ledger(days) {
  const { resolveDbPath } = await import("../../../src/server/opencodeDb.mjs");
  const { DatabaseSync } = await import("node:sqlite");
  const path = resolveDbPath();
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA query_only = 1");
  const since = Date.now() - days * 86_400_000;
  // sessions CREATED in the window, so the first assistant row really is the first request; the time index makes this cheap
  const sessions = db.prepare("SELECT id, parent_id AS parentId, directory FROM session_v2 WHERE time_created > ?").all(since);
  const first = db.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq LIMIT 1");
  const rows = [];
  for (const s of sessions) {
    const r = first.get(s.id);
    if (!r) continue;
    let d;
    try {
      d = JSON.parse(r.data);
    } catch {
      continue;
    }
    const t = d.tokens ?? {};
    rows.push({ agent: d.agent, child: !!s.parentId, dir: s.directory, input: t.input ?? 0, cacheRead: t.cache?.read ?? 0, cacheWrite: t.cache?.write ?? 0 });
  }
  db.close();
  return { path, days, sessions: sessions.length, summary: summarizeFirstRequests(rows, { repoRe }) };
}

// ------------------------------------------------------------------------------------------------------------------ the capture
async function capture() {
  const { transpileTree } = await import("../../opencode-v2/ts-loader.mjs");
  const { ensureBinary } = await import("../../opencode-v2/fetch-binary.mjs");
  const { startSandbox } = await import("../../opencode-v2/sandbox.mjs");
  const { startMockAnthropic } = await import("../../opencode-v2/mock-anthropic.mjs");
  const { startFakeMantaServer } = await import("../../opencode-v2/fake-manta-server.mjs");
  const { leadBrief, guidance, devInstructions } = await import("../unhobbling/variants.mjs");
  const { parseAgentMd } = await import("../../../src/server/agents.mjs");
  const { buildWorktreeAgentRuleset, buildArchitectRuleset, buildReadOnlyAgentRuleset } = await import("../../../src/server/delegate.mjs");
  const { permissionKeyToV2 } = await import("../../../src/shared/opencodeV2.mjs");
  const { MODES } = await import("../../../src/shared/autonomyShared.mjs");

  const pluginDir = join(ROOT, "docs", "opencode-plugins-v2", "manta");
  const stub = (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(ROOT, "scripts", "opencode-v2", "v2-plugin-stub.mjs")).href}"`);
  const tree = await transpileTree(pluginDir, { rewrite: stub });
  const names = await (async () => {
    const mod = (rel) => import(pathToFileURL(join(tree.dir, rel)).href);
    const { allTools } = await mod("tools/index.mjs");
    const { TOOL_SCOPES } = await mod("tools/scopes.mjs");
    const manta = new Map(allTools.map((t) => [t.name, "other"]));
    for (const [group, list] of Object.entries(TOOL_SCOPES)) for (const n of list) manta.set(n, group);
    return manta;
  })();
  await tree.cleanup();

  const read = (p) => readFileSync(p, "utf-8");
  const GUIDANCE = guidance("baseline");
  const REPO_AGENTS = read(join(ROOT, "AGENTS.md"));
  const LEAD_BRIEF = leadBrief("baseline", ["dev", "architect"]);
  const DEV = devInstructions().trim();
  const ARCHITECT = parseAgentMd(read(join(ROOT, "src", "server", "agentTemplates", "architect", "agent.md"))).body.trim();

  const TOKEN = "ef56".repeat(8);
  const answers = new Map(); // sessionID → { keep } | "fail"
  const briefOf = new Map(); // sessionID → text
  const fake = await startFakeMantaServer({
    token: TOKEN,
    handle: ({ method, pathname, query }) => {
      if (method !== "GET") return undefined;
      const sid = query.get("sessionID");
      if (pathname === "/api/agents/tool-set") {
        const a = answers.get(sid);
        return !a || a === "fail" ? { status: 503, body: { error: "unknown" } } : { status: 200, body: a };
      }
      if (pathname === "/api/agents/lead-brief") return { status: 200, body: { text: briefOf.get(sid) ?? "" } };
      if (pathname === "/api/agents/running-work" || pathname === "/api/tracker/notes") return { status: 200, body: { text: "" } };
      return undefined;
    },
  });
  const mock = await startMockAnthropic();
  const MODEL = "claude-sonnet-5-5";
  // A task is created with a deny-by-default permission ruleset, and OpenCode leaves a denied tool out of the request (probed on 2.0.30:
  // deny-all + allow two tools sent exactly those two). So the "before" of a task is NOT "every tool": it is what its ruleset allows. These are
  // the delegate's own base rulesets, spelled for V2 the way src/server/opencode.mjs createSession spells them. (The per-job path rules the
  // delegate adds on top deny patterns, which doesn't change which tools are listed.) A lead chat and any plain chat have no ruleset.
  const v2 = (rules) => rules.map((r) => ({ action: permissionKeyToV2(String(r.permission)), resource: r.pattern === "**" ? "*" : String(r.pattern), effect: r.action }));
  const kinds = [
    { kind: "lead chat", agent: undefined, keep: ["lead"], agentPrompt: "", brief: LEAD_BRIEF },
    { kind: "@dev task", agent: "agent-dev", keep: [], agentPrompt: DEV, permissions: v2(buildWorktreeAgentRuleset()) },
    { kind: "@architect task", agent: "agent-architect", keep: ["architect"], agentPrompt: ARCHITECT, permissions: v2(buildArchitectRuleset({ policy: MODES.balanced })) },
    // its prompt is the user's own: not measured here; a reviewer-style agent that works in the chat's folder gets the read-only ruleset
    { kind: "other agent task", agent: "agent-other", keep: [], agentPrompt: "", permissions: v2(buildReadOnlyAgentRuleset({})) },
  ];
  const results = [];
  const run = async (scenario, files) => {
    const sb = await startSandbox({
      binary: await ensureBinary({ log() {} }),
      plugins: [pluginDir],
      config: {
        provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } },
        agent: Object.fromEntries(kinds.filter((k) => k.agent).map((k) => [k.agent, { description: k.kind, mode: "all", ...(k.agentPrompt ? { prompt: k.agentPrompt } : {}) }])),
      },
      env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: fake.url, MANTA_BOX_TOKEN: TOKEN },
      files,
    });
    const api = async (method, path, body) => {
      const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : undefined;
    };
    try {
      for (const k of kinds) {
        const one = async (keepAnswer) => {
          const sid = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: MODEL }, ...(k.agent ? { agent: k.agent } : {}), ...(k.permissions ? { permissions: k.permissions } : {}) })).data.id;
          answers.set(sid, keepAnswer);
          if (k.brief) briefOf.set(sid, k.brief);
          const from = mock.requests.length;
          await api("POST", `/api/session/${sid}/prompt`, { text: "Reply with exactly these words: one" });
          await api("POST", `/api/experimental/session/${sid}/wait`);
          await new Promise((r) => setTimeout(r, 400));
          const main = mock.requests.slice(from).find((r) => (r.body.tools ?? []).length > 0);
          if (!main) throw new Error(`no request carrying tools for ${k.kind}`);
          return surfacesOf(main.body, { known: { guidance: GUIDANCE.trim(), projectAgents: scenario === "this repo" ? REPO_AGENTS.trim() : "", leadBrief: k.brief ?? "", agentPrompt: k.agentPrompt }, manta: names });
        };
        const before = await one("fail"); // the box can't answer: every tool, as before this change
        const after = await one({ keep: k.keep });
        results.push({ kind: k.kind, scenario, before, after });
      }
    } finally {
      await sb.stop();
    }
  };
  try {
    await run("elsewhere", [{ path: "xdg/config/opencode/AGENTS.md", content: `${GUIDANCE}\n` }]);
    await run("this repo", [
      { path: "xdg/config/opencode/AGENTS.md", content: `${GUIDANCE}\n` },
      { path: "project/AGENTS.md", content: REPO_AGENTS },
    ]);
  } finally {
    await mock.close();
    await fake.stop();
  }
  return results;
}

// ------------------------------------------------------------------------------------------------------------------ output
const out = {};
if (flag("--capture")) out.capture = await capture();
if (flag("--ledger")) out.ledger = await ledger(Number(opt("--days", "5")));
if (!flag("--capture") && !flag("--ledger")) {
  console.error("usage: footprint.mjs [--capture] [--ledger [--days N]] [--json] [--repo-re REGEX]");
  process.exit(2);
}
if (json) {
  console.log(JSON.stringify(out, null, 2));
} else {
  if (out.capture) {
    for (const scenario of ["elsewhere", "this repo"]) {
      console.log(`\n### One real first request per kind, a session in ${scenario === "this repo" ? "this repository (root AGENTS.md loads)" : "a folder with no AGENTS.md"} — tokens = bytes / 4\n`);
      console.log(renderCaptureTable(out.capture, scenario));
    }
  }
  if (out.ledger) {
    console.log(`\n### Real first requests, last ${out.ledger.days} days (${out.ledger.sessions} sessions created) — the provider's own prompt tokens\n`);
    console.log(renderLedgerTable(out.ledger.summary));
  }
}
