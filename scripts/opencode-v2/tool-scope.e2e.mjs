#!/usr/bin/env node
// End-to-end proof of per-session tool scoping on the REAL pinned OpenCode V2 binary (docs/specs/token-optimisation.md, step 2).
//
//   node scripts/opencode-v2/tool-scope.e2e.mjs        (no paid call: the model is scripts/opencode-v2/mock-anthropic.mjs)
//
// Installs the real `manta` plugin in a throwaway sandbox, points it at a fake manta-server that answers GET /api/agents/tool-set per
// session, runs one turn in four sessions (one per kind of conversation) plus one on a box that answers 503, and reads the tool list of the
// REAL outgoing provider request the mock server captured, after every plugin hook ran. Asserts that each kind carries exactly its tools,
// that OpenCode's own tools and every unscoped Manta tool are still there, and that a failed answer leaves the full list.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { startFakeMantaServer } from "./fake-manta-server.mjs";
import { createChecker } from "./smoke-check.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const MODEL = "claude-haiku-4-5";
const TOKEN = "cd34".repeat(8);
const SCOPES = {
  architect: ["agent_propose", "agent_trial", "agent_trial_wait", "agent_trial_read", "agent_read", "skills_installed"],
  lead: ["agent_handoff", "agent_change"],
  ownChat: ["agent_start_task"],
};
const ALL_SCOPED = Object.values(SCOPES).flat();

const { results, check } = createChecker();
const scratch = mkdtempSync(join(tmpdir(), "manta-tool-scope-e2e-"));
const keepBySession = new Map(); // sessionID → the answer the fake box gives ("fail" → 503)
const asked = [];
let sb, mock, fake;
try {
  mock = await startMockAnthropic();
  fake = await startFakeMantaServer({
    token: TOKEN,
    handle: ({ method, pathname, query }) => {
      if (method !== "GET" || pathname !== "/api/agents/tool-set") return undefined;
      const sid = query.get("sessionID");
      asked.push(sid);
      const answer = keepBySession.get(sid);
      if (answer === "fail" || answer === undefined) return { status: 503, body: { error: "couldn't work out this session's tools right now" } };
      return { status: 200, body: answer };
    },
  });
  sb = await startSandbox({
    binary: await ensureBinary({ log: console.log }),
    plugins: [PLUGIN_DIR],
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
    env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: fake.url, MANTA_BOX_TOKEN: TOKEN },
  });
  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  };
  /** One turn in a fresh session; returns the tool names of the main request (the one that carries tools) it sent. */
  async function toolsOf(answer) {
    const sid = (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: MODEL } })).data.id;
    keepBySession.set(sid, answer);
    const from = mock.requests.length;
    await api("POST", `/api/session/${sid}/prompt`, { text: "Reply with exactly these words: one" });
    await api("POST", `/api/experimental/session/${sid}/wait`);
    await new Promise((r) => setTimeout(r, 500));
    const main = mock.requests.slice(from).find((r) => (r.body.tools ?? []).length > 0);
    return { sid, names: main ? main.body.tools.map((t) => t.name) : null };
  }

  const baseline = await toolsOf("fail"); // a box that can't answer: everything stays, which is also the "before" picture
  check("with a box that can't answer, the request carries every scoped tool (fail open)", baseline.names && ALL_SCOPED.every((n) => baseline.names.includes(n)), JSON.stringify(baseline.names));
  const full = baseline.names ?? [];
  const opencodeOwn = ["read", "edit", "shell", "grep", "glob"].filter((n) => full.includes(n));
  check("the request carries OpenCode's own tools", opencodeOwn.length === 5, JSON.stringify(full));

  const kinds = [
    ["a chat the lead leads", { keep: ["lead"] }, "lead"],
    ["an Architect round", { keep: ["architect"] }, "architect"],
    ["an agent's own conversation", { keep: ["ownChat"] }, "ownChat"],
    ["a Dev task / any other session", { keep: [] }, null],
  ];
  const sizes = { "box can't answer": full.length };
  for (const [kind, answer, group] of kinds) {
    const { names } = await toolsOf(answer);
    const want = full.filter((n) => !ALL_SCOPED.includes(n) || (group && SCOPES[group].includes(n)));
    check(`${kind}: exactly its tools`, names && JSON.stringify([...names].sort()) === JSON.stringify([...want].sort()), JSON.stringify({ got: names, want }));
    sizes[kind] = names?.length ?? null;
  }
  check("the fake box was asked once per session", new Set(asked).size === asked.length && asked.length === kinds.length + 1, JSON.stringify(asked));
  console.log("tools in the request, per kind:", JSON.stringify(sizes));
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await sb?.stop();
  await mock?.close();
  await fake?.stop();
  rmSync(scratch, { recursive: true, force: true });
  if (failed.length) process.exitCode = 1;
}
