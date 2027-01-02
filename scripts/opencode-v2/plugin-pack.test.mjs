// Parity tests for the `manta` V2 plugin (docs/opencode-plugins-v2/manta) against
// the V1 tools it replaces (docs/opencode-tools/*.ts). Pure — no network, no
// opencode binary. The V1 tool files are imported for real (stubbed
// `@opencode-ai/plugin`, real zod), so:
//   - the V2 name set is compared with the set parsed from the V1 sources;
//   - every V2 input schema is diffed against the V1 zod schema converted to
//     JSON Schema (field names, types, enums, optionality, descriptions);
//   - every tool is RUN through both implementations against the same fake
//     manta-server and must send identical requests and return (or throw) the
//     identical string.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { installV2Plugins } from "../../src/server/upgradeV2Prepare.mjs";
import { createBoxRead } from "../../src/server/boxRead.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { transpileTree } from "./ts-loader.mjs";
import { loadV1Tools, parseV1Inventory, v1ToolName } from "./v1-tools.mjs";
import { cannedResponse } from "./fake-manta-server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_SRC = join(HERE, "..", "..", "docs", "opencode-plugins-v2");
const TOKEN = "ab12".repeat(8); // 32 hex chars, built so no key-shaped literal sits in the source
const CTX = { sessionID: "ses_test123", messageID: "msg_test456", directory: "/work/proj" };

// V1 reads MANTA_SERVER_URL at import time; set before loadV1Tools().
process.env.MANTA_SERVER_URL = "http://manta.test";
process.env.MANTA_BOX_TOKEN = TOKEN;
process.env.MANTA_RESOURCE_SNAPSHOT_TIMEOUT_MS = "2000";

const realFetch = globalThis.fetch;
function installFakeFetch(handler = cannedResponse) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method ?? "GET", url: String(url), headers: { ...init.headers }, body });
    const out = handler({
      method: init.method ?? "GET",
      pathname: u.pathname,
      query: u.searchParams,
      body,
    });
    return new Response(JSON.stringify(out.body), { status: out.status });
  };
  return calls;
}

const v1 = await loadV1Tools();
const v2Config = await mkdtemp(join(tmpdir(), "manta-v2-install-"));
const { installed } = await installV2Plugins({ srcDir: PLUGIN_SRC, configDir: v2Config });
assert.ok(installed.includes("manta"));
const v2Tree = await transpileTree(join(v2Config, "plugins", "manta"), {
  rewrite: (code) =>
    code.replace(
      /from\s+"@opencode\/plugin"/g,
      `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`,
    ),
});
const toolsMod = await import(pathToFileURL(join(v2Tree.dir, "tools", "index.mjs")).href);
const v2 = { allTools: toolsMod.allTools, indexUrl: pathToFileURL(join(v2Tree.dir, "index.mjs")).href };

after(async () => {
  globalThis.fetch = realFetch;
  await v1.cleanup();
  await v2Tree.cleanup();
  await rm(v2Config, { recursive: true, force: true });
});

// Tools that never had a V1 file: V2 introduced them (routines: spec 2026-10-30; knowledge: spec 2026-11-16; agent_handoff: agents phase 2; agent_change: agents phase 4; agent_propose and research_*: agents phase 5A; agent_trial*: Architect v2; research_library_*: the research library).
const V2_ONLY = ["agent_change", "agent_handoff", "agent_projects", "agent_propose", "agent_read", "agent_start_task", "agent_trial", "agent_trial_read", "agent_trial_wait", "ask", "ask_line", "deliver", "git_fetch", "git_merge", "git_publish", "handoff", "knowledge_note", "knowledge_read", "knowledge_search", "project_remove", "question_withdraw", "request_context", "request_report", "research_fetch", "research_library_find", "research_library_save", "research_read", "research_search", "research_source", "routine_create", "routine_delete", "routine_list", "routine_mark_read", "routine_report", "routine_run", "routine_update", "secret_share", "session_link", "session_unlink", "skills_installed", "todo_write", "topic_done", "topic_start", "topic_suggest", "topic_title", "tracker_comment", "tracker_duty", "tracker_file", "tracker_label", "tracker_read", "tracker_set", "tracker_suggest"];

describe("tool inventory", () => {
  test("V1 inventory is the 44 tools the spec names", async () => {
    const inv = await parseV1Inventory();
    assert.equal(inv.length, 44);
    assert.equal(new Set(inv.map((i) => i.name)).size, 44, "V1 names are unique");
  });

  test("V1 name derivation: <file>_<export> unless the export is already the full name", () => {
    assert.equal(v1ToolName("schedule", "create"), "schedule_create");
    assert.equal(v1ToolName("peers", "list"), "peers_list");
    assert.equal(v1ToolName("secrets", "provide"), "secrets_provide");
    assert.equal(v1ToolName("webhook", "remove"), "webhook_remove");
    assert.equal(v1ToolName("notify", "notify"), "notify");
    assert.equal(v1ToolName("box-read", "box_read"), "box_read");
    assert.equal(v1ToolName("media", "media_show"), "media_show");
    assert.equal(v1ToolName("manta-app", "manta_compact_session"), "manta_compact_session");
    assert.equal(v1ToolName("delegate", "delegate_list"), "delegate_list");
  });

  test("V2 tool-name set equals the V1 tool-name set (plus the V2-only tools)", async () => {
    const inv = await parseV1Inventory();
    const v1Names = new Set(inv.map((i) => i.name));
    const v2Names = new Set(v2.allTools.map((t) => t.name));
    assert.deepEqual([...v1Names].filter((n) => !v2Names.has(n)).sort(), [], "V1 tools missing in V2");
    assert.deepEqual(
      [...v2Names].filter((n) => !v1Names.has(n)).sort(),
      V2_ONLY,
      "V2 adds exactly todo_write, handoff and the routines tools",
    );
    assert.equal(v2.allTools.length, 44 + V2_ONLY.length);
    assert.ok(!v2Names.has("todowrite"), "todowrite is reserved by V2");
  });

  test("every V1 export has a V2 twin loaded from the real V1 module", () => {
    for (const t of v2.allTools) {
      if (V2_ONLY.includes(t.name)) continue;
      assert.ok(v1.tools[t.name], `V1 module for ${t.name}`);
    }
  });
});

// ---------------------------------------------------------------------------
// The CTO tools are gone; box_read replaces the old `cto` read tool
// ---------------------------------------------------------------------------

const RETIRED_TOOL_NAMES = ["cto", "cto_fact", "cto_verdict", "send_to_cto"];

describe("retired CTO tools / box_read", () => {
  test("neither the V1 inventory nor the V2 pack offers a CTO tool", async () => {
    const names = [...(await parseV1Inventory()).map((i) => i.name), ...v2.allTools.map((t) => t.name)];
    for (const retired of RETIRED_TOOL_NAMES) assert.ok(!names.includes(retired), `${retired} is retired`);
    assert.ok(names.filter((n) => n === "box_read").length === 2, "box_read is in both V1 and V2");
  });

  test("no tool source file under docs/ keeps a CTO tool", async () => {
    for (const dir of [join(PLUGIN_SRC, "manta", "tools"), join(HERE, "..", "..", "docs", "opencode-tools")]) {
      const files = await readdir(dir);
      for (const f of ["cto.ts", "cto-fact.ts", "cto-verdict.ts", "send-to-cto.ts"]) assert.ok(!files.includes(f), `${dir}/${f}`);
      assert.ok(files.includes("box-read.ts"), `${dir}/box-read.ts`);
    }
  });

  test("box_read's description names no CTO and its verbs are exactly the server's kept read verbs", () => {
    const tool = v2.allTools.find((t) => t.name === "box_read");
    assert.doesNotMatch(tool.description, /\bcto\b/i);
    assert.doesNotMatch(tool.input.properties.tool.description, /\bcto\b/i);
    const listed = tool.input.properties.tool.description.replace(/^.*One of: /, "").replace(/\.$/, "").split(", ").sort();
    const served = createBoxRead({}).tools.map((t) => t.name).sort();
    assert.deepEqual(listed, served);
    assert.equal(served.length, 23);
    assert.equal(tool.input.properties.approve, undefined, "reads need no confirmation argument");
  });

  test("an unknown verb answers the plain unknown-verb error, not an exception", async () => {
    const tool = v2.allTools.find((t) => t.name === "box_read");
    const calls = installFakeFetch();
    const out = JSON.parse(await tool.execute({ tool: "read_inbox", args: {} }, CTX));
    assert.equal(calls[0].url, "http://manta.test/api/box-read");
    assert.equal(out.ok, false);
    assert.match(out.error, /^unknown box_read tool: read_inbox/);
    assert.doesNotMatch(out.error, /knowledge_note|notify/);
  });

  test("the installer removes the retired tool files from an installed copy of the plugin", async () => {
    const config = await mkdtemp(join(tmpdir(), "manta-stale-install-"));
    try {
      const tools = join(config, "plugins", "manta", "tools");
      await mkdir(tools, { recursive: true });
      for (const f of ["cto.ts", "cto-fact.ts", "cto-verdict.ts", "send-to-cto.ts"]) await writeFile(join(tools, f), "// stale copy\n");
      const out = await installV2Plugins({ srcDir: PLUGIN_SRC, configDir: config });
      assert.equal(out.changed, true);
      const left = await readdir(tools);
      for (const f of ["cto.ts", "cto-fact.ts", "cto-verdict.ts", "send-to-cto.ts"]) assert.ok(!left.includes(f), `${f} removed`);
      await access(join(tools, "box-read.ts"));
      assert.match(await readFile(join(tools, "index.ts"), "utf8"), /box-read\.ts/);
    } finally {
      await rm(config, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Schema parity
// ---------------------------------------------------------------------------

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** Reduce a JSON Schema to the facts we compare (see header comment of the file). */
function normalize(s) {
  if (Array.isArray(s)) return s.map(normalize);
  if (!s || typeof s !== "object") return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === "$schema" || k === "propertyNames") continue;
    if ((k === "maximum" && v === MAX_SAFE) || (k === "minimum" && v === -MAX_SAFE)) continue;
    if (k === "additionalProperties") {
      // strict (false / unset) is not a V1 fact; "open" (true / {}) is.
      if (v === false || v === undefined) continue;
      out[k] = true;
      continue;
    }
    if (k === "required") {
      out[k] = [...v].sort();
      continue;
    }
    if (k === "properties") {
      out[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, normalize(pv)]));
      continue;
    }
    out[k] = normalize(v);
  }
  return out;
}

describe("input schema parity (V2 JSON Schema vs the V1 zod args)", () => {
  test("every V2 tool input is a strict top-level object", () => {
    for (const t of v2.allTools) {
      assert.equal(t.input.type, "object", t.name);
      assert.equal(t.input.additionalProperties, false, `${t.name} additionalProperties:false`);
    }
  });

  for (const name of Object.keys(v1.tools)) {
    test(`${name}: schema + description match V1`, () => {
      const twin = v2.allTools.find((t) => t.name === name);
      assert.ok(twin, `${name} registered in V2`);
      const old = v1.tools[name];
      assert.equal(twin.description, old.description, "description is verbatim");
      const want = normalize(z.toJSONSchema(z.object(old.args), { io: "input" }));
      const got = normalize(twin.input);
      assert.deepEqual(got, want);
    });
  }

  test("required / optional fields are exactly V1's for the awkward shapes", () => {
    const by = (n) => v2.allTools.find((t) => t.name === n).input;
    assert.deepEqual([...by("schedule_create").required].sort(), ["cron", "prompt", "recurring"]);
    assert.deepEqual([...by("delegate").required].sort(), ["model", "prompt"]);
    assert.deepEqual([...by("box_read").required].sort(), ["args", "tool"]);
    assert.equal(by("media_begin").properties.kind.enum.join(), "image,video");
    assert.equal(by("schedule_list").required, undefined);
  });
});

describe("asks", () => {
  const tool = (name) => v2.allTools.find((t) => t.name === name);

  test("`ask` sends the operations exactly as written, bound to the calling step", async () => {
    const calls = installFakeFetch(() => ({ status: 200, body: { v: 1, ok: true, results: [{ op: "none" }] } }));
    const ops = [{ op: "none", messages: ["msg_1"] }];
    assert.equal(await tool("ask").execute({ ops }, { ...CTX, callID: "call_1" }), '{"v":1,"ok":true,"results":[{"op":"none"}]}');
    assert.deepEqual(calls.map((c) => [c.method, c.url, c.body]), [["POST", "http://manta.test/api/asks", { sessionID: CTX.sessionID, messageID: CTX.messageID, callID: "call_1", ops }]]);
    assert.deepEqual(tool("ask").input.properties.ops.items.required, ["op"]);
    assert.equal(Object.keys(tool("ask").input.properties.ops.items.properties)[0], "op", "op comes first: a strict provider drops an optional key written before it");
  });

  test("the launch tools and tracker_file send `ask` and `now` only when given", async () => {
    for (const [name, args, fields] of [
      ["agent_handoff", { agent: "dev", title: "t", brief: "b" }, { ask: "ask_1", now: "Starting." }],
      ["agent_start_task", { project: "p", title: "t", brief: "b" }, { ask: "ask_1", now: "Starting." }],
      ["delegate", { prompt: "x" }, { ask: "ask_1", now: "Starting." }],
      ["delegate_send", { id: "j1", prompt: "x" }, { ask: "ask_1", now: "Starting." }],
      ["tracker_file", { title: "t", why: "w" }, { ask: "ask_1" }],
    ]) {
      const calls = installFakeFetch(() => ({ status: 200, body: { ok: true } }));
      await tool(name).execute({ ...args }, CTX);
      await tool(name).execute({ ...args, ...fields }, CTX);
      assert.ok(!("ask" in calls[0].body) && !("now" in calls[0].body), name);
      for (const [k, v] of Object.entries(fields)) assert.equal(calls[1].body[k], v, `${name} ${k}`);
      for (const k of Object.keys(fields)) assert.ok(!(tool(name).input.required ?? []).includes(k), `${name} ${k} is optional`);
    }
  });

  test("a launch's reply carries the box's note about the ask", async () => {
    const NOTE = "This launch is not tied to an ask.";
    for (const [name, args, answer] of [
      ["agent_handoff", { agent: "dev", title: "t", brief: "b" }, { ok: true, agentName: "Dev", jobId: "j1" }],
      ["agent_handoff", { agent: "dev", title: "t", brief: "b" }, { ok: true, queued: true, jobId: "j1" }],
      ["agent_start_task", { project: "p", title: "t", brief: "b" }, { ok: true, jobId: "j1", project: { name: "P" } }],
      ["agent_start_task", { project: "p", title: "t", brief: "b" }, { ok: true, queued: true, jobId: "j1" }],
      ["delegate", { prompt: "x" }, { job: { id: "j1", name: "n" } }],
      ["delegate", { prompt: "x" }, { queued: true, job: { id: "j1" } }],
      ["delegate_send", { id: "j1", prompt: "x" }, { job: { id: "j1" } }],
      ["delegate_send", { id: "j1", prompt: "x" }, { steered: true }],
    ]) {
      installFakeFetch(() => ({ status: 200, body: answer }));
      const without = await tool(name).execute({ ...args }, CTX);
      installFakeFetch(() => ({ status: 200, body: { ...answer, askNote: NOTE } }));
      assert.equal(await tool(name).execute({ ...args }, CTX), `${without} ${NOTE}`, `${name} ${JSON.stringify(answer)}`);
    }
  });
});

describe("todo_write", () => {
  test("input is identical to V1 TodoWrite and the result is `Todos updated`", async () => {
    const t = v2.allTools.find((x) => x.name === "todo_write");
    const item = t.input.properties.todos.items;
    assert.deepEqual(t.input.required, ["todos"]);
    assert.deepEqual([...item.required].sort(), ["content", "priority", "status"]);
    assert.deepEqual(item.properties.status.enum, ["pending", "in_progress", "completed", "cancelled"]);
    assert.deepEqual(item.properties.priority.enum, ["high", "medium", "low"]);
    assert.equal(item.properties.content.type, "string");
    const calls = installFakeFetch();
    assert.equal(await t.execute({ todos: [] }, CTX), "Todos updated");
    assert.equal(calls.length, 0, "todo_write makes no manta-server call");
  });
});

// ---------------------------------------------------------------------------
// Behavioural parity: same fake server, same inputs → same requests, same text.
// ---------------------------------------------------------------------------

const err = (status, error) => () => ({ status, body: { error } });
const only = (route, out) => (req) =>
  `${req.method} ${req.pathname}` === route ? out : cannedResponse(req);

/** [toolName, args, optional fake-server handler override]. */
const SCENARIOS = [
  ["schedule_create", { cron: "*/5 * * * *", prompt: "check", recurring: true, label: "deploy" }],
  ["schedule_create", { cron: "30 14 15 3 *", prompt: "once", recurring: false }],
  ["schedule_create", { cron: "* * * * *", prompt: "x", recurring: true }, err(400, "bad cron")],
  ["schedule_list", {}],
  ["schedule_list", {}, only("GET /api/schedule", { status: 200, body: { jobs: [] } })],
  ["schedule_cancel", { id: "job12345" }],
  ["schedule_cancel", { id: "nope0000" }],
  ["notify", { message: "hello" }],
  ["notify", { message: "now!", title: "T", urgent: true }],
  ["secrets_list", {}],
  ["secrets_list", {}, only("GET /api/secrets", { status: 200, body: { secrets: [] } })],
  ["secrets_provide", { key: "github_pat" }],
  ["secrets_provide", { key: "x" }, err(404, "no such secret")],
  ["webhook_create", { label: "ci" }],
  ["webhook_create", { label: "ci", instructions: "do it", unsigned: true }],
  ["webhook_list", {}],
  ["webhook_list", {}, only("GET /api/webhook", { status: 200, body: {} })],
  ["webhook_remove", { id: "hook1234" }],
  ["webhook_remove", { id: "nope0000" }],
  ["delegate", { prompt: "do the thing", model: "openai/gpt-6-sol", subagent_type: "general", tools: [{ permission: "bash", pattern: "**" }] }],
  ["delegate", { prompt: "decline-me" }],
  ["delegate_list", {}],
  ["delegate_list", {}, only("GET /api/delegate", { status: 200, body: { jobs: [] } })],
  ["delegate_send", { id: "abc12345", prompt: "fix the review findings" }],
  ["delegate_send", { id: "busy0000", prompt: "again" }],
  ["delegate", { prompt: "for an ask", ask: "ask_1", now: "Starting on the calendar." }],
  ["delegate_send", { id: "abc12345", prompt: "go on", ask: "Faster calendar", now: "Checking it." }],
  ["delegate", { prompt: "long job", maxDurationMinutes: 60 }],
  ["delegate", { prompt: "stacked job", base: "job-earlier" }],
  ["delegate_list", {}, only("GET /api/delegate", { status: 200, body: { jobs: [
    { id: "abc12345", name: "bg-job", status: "running", branch: "delegate/x", worktree: "/w", view: {
      state: "working", headline: "running the tests", steps: { done: 3, total: 7 }, startedAt: 1_000_000, endedAt: null,
      asOf: 1_000_000 + 12 * 60_000, lastProgressAt: 1_000_000 + 5 * 60_000, ceilingAt: 1_000_000 + 4 * 3_600_000,
      milestones: [{ at: 1, text: "parser fixed" }, { at: 2, text: "tests green" }],
    } },
    { id: "def67890", name: "quiet-job", status: "done", view: { state: "done", headline: "", steps: null, startedAt: 10, endedAt: 70_000, asOf: 99, lastProgressAt: null, ceilingAt: null, milestones: [] } },
  ] } })],
  ["delegate_extend", { id: "abc12345", minutes: 60, reason: "almost done" }],
  ["delegate_extend", { id: "nope0000", minutes: 60, reason: "almost done" }],
  ["delegate_stop", { id: "abc12345" }],
  ["delegate_stop", { id: "boom0000" }],
  ["peers_list", {}],
  ["peers_list", {}, only("GET /api/peers", { status: 200, body: { workspace: "ws", peers: [] } })],
  ["peers_inspect", { target: "peer-a" }],
  ["peers_message", { target: "peer-a", message: "rebase please" }],
  ["media_save", { sourcePath: "/home/u/x.png" }],
  ["media_begin", { kind: "image", width: 640, height: 480 }],
  ["media_show", { path: "/home/u/x.png", handle: "mh_1", title: "t" }],
  ["plan_render", { file: "plan.html" }],
  ["progress_report", { label: "step 1 of 3", step: 1, total: 3, state: "working" }],
  ["progress_report", { label: "step 2 of 3", milestone: "parser fixed" }],
  ["progress_report", {}, only("POST /api/progress", { status: 200, body: { ok: false } })],
  ["send_file", { path: "/tmp/export.csv", notify: true, ttlHours: 2 }],
  ["send_file", { path: "/tmp/export.csv" }, only("POST /api/outbox/push", { status: 200, body: { row: {} } })],
  ["serve_page", { subdomain: "preview", filePath: "/tmp/p/index.html" }],
  ["serve_page", { subdomain: "preview", filePath: "/tmp/p/index.html", ttlHours: 0 }],
  ["serve_page", { subdomain: "preview", filePath: "/tmp/p/index.html", ttlHours: 6 }],
  ["stop_page", { subdomain: "preview" }],
  ["stop_page", { subdomain: "nope" }],
  ["list_pages", {}],
  ["list_pages", {}, only("GET /api/serve-page", { status: 200, body: { pages: [] } })],
  ["widget_show", { html: "<html></html>", width: 400, height: 300, title: "w" }],
  ["plugin_list", {}],
  ["plugin_list", {}, only("GET /api/plugins/registry", { status: 200, body: { rows: [] } })],
  ["plugin_get", { name: "ios-app" }],
  ["plugin_get", { name: "broken" }],
  ["plugin_get", { name: "zzz" }],
  ["plugin_save", { name: "ios-app", yaml: "name: ios-app\n" }],
  ["plugin_save", { name: "x", yaml: "y" }, (req) =>
    req.pathname === "/api/cap/job1" ? { status: 200, body: { status: "failed", error: "bad manifest" } } : cannedResponse(req)],
  ["plugin_save", { name: "x", yaml: "y" }, only("POST /api/cap", { status: 200, body: {} })],
  ["plugin_run", { name: "ios-app", inputs: { scheme: "App" } }],
  ["plugin_run", { name: "ios-app" }],
  ["plugin_run", { name: "broken" }],
  ["plugin_run", { name: "nope" }],
  ["plugin_status", { id: "job1" }],
  ["plugin_status", { id: "job1" }, (req) =>
    req.pathname === "/api/cap/job1" ? { status: 200, body: { id: "job1", capability: "c", status: "failed", error: "boom" } } : cannedResponse(req)],
  ["plugin_docs", {}],
  ["forge_rules_save", { repo: "github.com/o/r", yaml: "on: {}\n" }],
  ["forge_rules_save", { repo: "github.com/o/r", yaml: "invalid" }],
  ["forge_rules_save", { repo: "github.com/o/r", yaml: "z" }, only("POST /api/forge-rules", { status: 200, body: { ok: true, webhook: { error: "no token" } } })],
  ["forge_rules_save", { repo: "github.com/o/r", yaml: "z" }, only("POST /api/forge-rules", { status: 200, body: { ok: true } })],
  ["forge_rules_get", { repo: "github.com/o/r" }],
  ["forge_rules_get", { repo: "github.com/o/missing" }],
  ["forge_rules_list", {}],
  ["forge_rules_list", {}, only("GET /api/forge-rules", { status: 200, body: { rules: [] } })],
  ["forge_rules_docs", {}],
  ["manta_compact_session", {}],
  ["manta_compact_session", {}, only("POST /api/app-control", { status: 200, body: { ok: false } })],
  ["manta_switch_model", { query: "opus" }],
  ["manta_switch_model", { query: "nomodel" }],
  ["manta_rename_session", { name: "new name" }],
  ["manta_list_sessions", {}],
  ["box_read", { tool: "list_sessions", args: {} }],
  ["box_read", { tool: "context_search", args: { query: "retry" } }],
  ["box_read", { tool: "read_inbox", args: {} }],
  ["box_read", { tool: "x", args: {} }, () => ({ status: 409, body: { ok: false, error: "denied", code: "plan_mode", retrySafe: true } })],
  ["box_read", { tool: "x", args: {} }, () => ({ status: 500, body: {} })],
  ["model_list", {}],
  ["model_list", {}, err(500, "Couldn't read the model list. Try again.")],
  ["resource_snapshot", {}],
  ["resource_snapshot", {}, only("GET /api/resource-snapshot", { status: 200, body: { capturedAt: "t", status: "critical", memory: {}, cpu: {}, disk: {}, containers: { available: false } } })],
  ["resource_snapshot", {}, err(503, "snapshot unavailable")],
];

async function settle(fn) {
  try {
    return { ok: await fn() };
  } catch (e) {
    return { threw: String(e?.message ?? e) };
  }
}

describe("behavioural parity (V1 vs V2 against the same fake manta-server)", () => {
  SCENARIOS.forEach(([name, args, handler], i) => {
    test(`#${i} ${name} ${JSON.stringify(args).slice(0, 60)}`, async () => {
      const twin = v2.allTools.find((t) => t.name === name);
      assert.ok(twin, `${name} registered`);

      const v1Calls = installFakeFetch(handler);
      const v1Result = await settle(() => v1.tools[name].execute(structuredClone(args), { ...CTX }));
      const v2Calls = installFakeFetch(handler);
      const v2Result = await settle(() => twin.execute(structuredClone(args), { ...CTX }));

      assert.deepEqual(v2Calls, v1Calls, "identical manta-server requests (method, url, headers, body)");
      assert.deepEqual(v2Result, v1Result, "identical returned string / thrown message");
      for (const c of v2Calls) {
        assert.equal(c.headers.authorization, `Bearer ${TOKEN}`, "bearer token sent");
      }
    });
  });

  test("every V1 tool has at least one behavioural scenario", async () => {
    const inv = await parseV1Inventory();
    const have = new Set(SCENARIOS.map((s) => s[0]));
    for (const i of inv) assert.ok(have.has(i.name), `no scenario for ${i.name}`);
  });
});

// ---------------------------------------------------------------------------
// Plugin entry (index.ts) wiring
// ---------------------------------------------------------------------------

describe("session-link tools", () => {
  test("link/unlink pass the caller and target through the shared authenticated registrar", async () => {
    for (const action of ["link", "unlink"]) {
      const calls = installFakeFetch(() => ({ status: 200, body: { ok: true } }));
      const tool = v2.allTools.find((t) => t.name === `session_${action}`);
      const out = await tool.execute({ sessionId: "ses_driven" }, CTX);
      assert.match(out, action === "link" ? /linked/ : /unlinked/);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "http://manta.test/api/session-links");
      assert.equal(calls[0].method, "POST");
      assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
      assert.deepEqual(calls[0].body, { action, sessionID: CTX.sessionID, target: "ses_driven" });
      installFakeFetch(() => ({ status: 400, body: { ok: false, error: "This link would create a cycle." } }));
      await assert.rejects(() => tool.execute({ sessionId: "ses_driven" }, CTX), /cycle/);
    }
  });
});

describe("question_withdraw", () => {
  test("posts the call's own ids with the arguments and answers the box's sentence; a refusal is a sentence", async () => {
    const tool = v2.allTools.find((t) => t.name === "question_withdraw");
    assert.deepEqual(tool.input.required, ["id"]);
    let calls = installFakeFetch(() => ({ status: 200, body: { ok: true, message: "Withdrawn: sq_1." } }));
    assert.equal(await tool.execute({ id: "sq_1", reason: "done" }, { ...CTX, callID: "call_1" }), "Withdrawn: sq_1.");
    assert.equal(calls[0].url, "http://manta.test/api/agent/question-withdraw");
    assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(calls[0].body, { id: "sq_1", reason: "done", sessionID: CTX.sessionID, messageID: CTX.messageID, callID: "call_1" });
    installFakeFetch(() => ({ status: 200, body: { ok: false, error: "That question isn't from this conversation" } }));
    assert.equal(await tool.execute({ id: "sq_1" }, CTX), "Not done: That question isn't from this conversation");
    installFakeFetch(() => ({ status: 403, body: { ok: false, error: "Couldn't verify which session is withdrawing this question" } }));
    assert.match(await tool.execute({ id: "sq_1" }, CTX), /^Not done: Couldn't verify/);
  });
});

describe("delegate / agent_handoff `base`", () => {
  const post = async (v, name, args) => {
    const calls = installFakeFetch(() => ({ status: 200, body: { ok: true, job: { id: "job1", name: "n" }, jobId: "job1", agentName: "Dev" } }));
    await (v === 1 ? v1.tools[name] : v2.allTools.find((t) => t.name === name)).execute(structuredClone(args), { ...CTX });
    return calls[0].body;
  };
  test("a named base is posted (both generations); none posts none", async () => {
    for (const v of [1, 2]) {
      assert.equal((await post(v, "delegate", { prompt: "x", base: "job-earlier" })).base, "job-earlier");
      assert.equal("base" in (await post(v, "delegate", { prompt: "x" })), false);
    }
    const handoff = { agent: "dev", title: "t", brief: "b" };
    assert.equal((await post(2, "agent_handoff", { ...handoff, base: "feature/x" })).base, "feature/x");
    assert.equal("base" in (await post(2, "agent_handoff", handoff)), false);
  });
});

describe("plugin entry", () => {
  test("setup registers every tool once, wrapping results as { content }", async () => {
    const mod = await import(v2.indexUrl);
    const def = mod.default;
    assert.equal(def.id, "manta");
    const added = [];
    let transformCalls = 0;
    const pluginCtx = {
      location: { directory: "/work/proj" },
      tool: {
        transform: async (cb) => {
          transformCalls++;
          cb({ add: (t) => added.push(t), update() {} });
        },
      },
    };
    await def.setup(pluginCtx);
    assert.equal(transformCalls, 1);
    // every tool once, direct; the rare ones also have a Code Mode copy under a namespace (the trial: codemode.test.mjs proves which, and when)
    const direct = added.filter((t) => t.options?.codemode === false);
    assert.equal(direct.length, v2.allTools.length);
    assert.equal(new Set(direct.map((t) => t.name)).size, v2.allTools.length);
    assert.ok(added.filter((t) => t.options?.codemode !== false).every((t) => t.options.codemode === true && t.options.namespace === "manta"));

    const calls = installFakeFetch();
    const sched = direct.find((t) => t.name === "schedule_list");
    const out = await sched.execute({}, { sessionID: "ses_abc", messageID: "msg_1" });
    assert.equal(typeof out.content, "string");
    assert.match(out.content, /job12345/);
    assert.equal(calls[0].url, "http://manta.test/api/schedule?sessionID=ses_abc");

    // directory comes from the plugin's location, not the execute context
    const secrets = direct.find((t) => t.name === "secrets_list");
    await secrets.execute({}, { sessionID: "ses_abc", messageID: "msg_1" });
    assert.equal(new URL(calls[1].url).searchParams.get("directory"), "/work/proj");

    // failures propagate as thrown errors with the V1 message
    installFakeFetch(err(500, "kaboom"));
    await assert.rejects(() => direct.find((t) => t.name === "schedule_cancel").execute({ id: "x" }, { sessionID: "s" }), /kaboom/);
  });
});
