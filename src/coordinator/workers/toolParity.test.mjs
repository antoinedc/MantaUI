// Every Manta tool a handed-off task's rules allow works from a machine: its route and all its arguments pass `tools.mjs`, or the
// exception is listed here with its reason. A tool newly allowed without an entry fails.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { ARCHITECT_SLUG } from "../../shared/agentsShared.mjs";
import { isArchitectRun } from "../../shared/workerProtocol/knows.mjs";
import { SPECIALIST_TASK_TOOLS } from "../../shared/researchTools.mjs";
import { GIT_PUBLISH_TOOLS, SECRET_TOOLS, TRACKER_TOOLS, WORKTREE_AGENT_GRANTS, buildArchitectRuleset } from "../../server/delegate.mjs";
import { routeOf } from "./tools.mjs";

const PLUGIN = new URL("../../../docs/opencode-plugins-v2/manta/tools/", import.meta.url);
/** OpenCode's own tools: they call no route. */
const BUILT_IN = ["bash", "write", "edit", "read", "webfetch", "websearch", "question"];
/** Answered by the machine itself (src/worker/loopback.mjs). */
const ON_MACHINE = ["git_fetch", "resource_snapshot"];
/** Added to a request-tracked task's rules, or granted by name (delegate.mjs). */
const ALSO = ["routine_report", "request_context", "request_report", "resource_snapshot"];
const ROUTES = {
  progress_report: "POST /api/progress",
  routine_report: "POST /api/routines/report",
  secrets_list: "GET /api/secrets",
  secrets_provide: "POST /api/secrets/provide",
  request_context: "GET /api/requests/context",
  request_report: "POST /api/requests/report",
  knowledge_search: "GET /api/knowledge/search",
  knowledge_read: "GET /api/knowledge/page",
  research_fetch: "POST /api/research/fetch",
  research_read: "POST /api/research/read",
  research_search: "POST /api/research/search",
  research_library_find: "POST /api/research-library/find",
  research_library_save: "POST /api/research-library/save",
  knowledge_search: "GET /api/knowledge/search",
  knowledge_read: "GET /api/knowledge/page",
  question_withdraw: "POST /api/agent/question-withdraw",
  model_list: "GET /api/model-list",
  agent_propose: "POST /api/agents/propose",
  agent_read: "POST /api/agents/read",
  skills_installed: "POST /api/agents/skills-installed",
  agent_trial: "POST /api/agents/trial",
  agent_trial_wait: "POST /api/agents/trial-wait",
  agent_trial_read: "POST /api/agents/trial-read",
  git_publish: "POST /api/agent/publish",
  ...Object.fromEntries(TRACKER_TOOLS.map((t) => [t, t === "tracker_read" ? "POST /api/tracker/read" : `POST /api/tracker/${t.slice("tracker_".length)}`])),
};
/** `sinks`: a task's progress is its card only, never a notification. `project`: the box takes it from the task. `requestId`: a task reports on its own request. */
const NOT_SENT = { progress_report: ["sinks"], request_report: ["requestId"], tracker_file: ["project"], tracker_read: ["project"], tracker_set: ["project"] };

test("every tool a handed-off task may use passes from a machine, with all its arguments", async () => {
  const tools = new Map();
  for (const file of readdirSync(PLUGIN).filter((f) => f !== "index.ts")) {
    for (const tool of (await import(new URL(file, PLUGIN))).tools ?? []) tools.set(tool.name, tool);
  }
  const allowed = [...WORKTREE_AGENT_GRANTS.map((g) => g.permission), ...SPECIALIST_TASK_TOOLS, ...GIT_PUBLISH_TOOLS, ...TRACKER_TOOLS, ...SECRET_TOOLS, ...ALSO, ...buildArchitectRuleset().filter((r) => r.action === "allow" && /_/.test(r.permission) && r.permission !== "external_directory").map((r) => r.permission)];
  for (const name of new Set(allowed)) {
    if (BUILT_IN.includes(name) || ON_MACHINE.includes(name)) continue;
    assert.ok(ROUTES[name], `${name} has no entry`);
    const [method, path] = ROUTES[name].split(" ");
    const route = routeOf(path, method);
    assert.ok(route, `${name}: ${ROUTES[name]} is refused`);
    const args = Object.keys(tools.get(name).input.properties ?? {}).filter((a) => !NOT_SENT[name]?.includes(a));
    assert.deepEqual(args.filter((a) => !route.args.includes(a)), [], `${name}: arguments lost`);
  }
});

test("the protocol names the Architect as the box does", () => {
  assert.equal(isArchitectRun({ session: { agent: `agent-${ARCHITECT_SLUG}` } }), true);
});

test("the check before a shell command passes", () => {
  assert.deepEqual(routeOf("/api/agent/command-check", "POST")?.args, ["tool", "command"]);
});
