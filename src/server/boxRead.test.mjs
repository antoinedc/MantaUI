// boxRead.test.mjs — box_read, the read-only history & usage gateway.
//
// GOLDEN: fixtures/boxReadGolden.json holds what the read gateway box_read replaced answered for every kept verb,
// recorded from its code with the deterministic fake box of fixtures/boxReadFixtures.mjs. Each kept verb, called through
// the gateway with the same arguments, must answer byte-for-byte the same.

import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { statePath } from "../shared/paths.mjs";
import { createBoxRead } from "./boxRead.mjs";
import { fakeBoxDeps, GOLDEN_CALLS, D6_VERBS } from "./fixtures/boxReadFixtures.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/boxReadGolden.json", import.meta.url), "utf8"));
const label = (g) => `${g.tool} ${JSON.stringify(g.args)}${g.ctx ? ` ctx=${JSON.stringify(g.ctx)}` : ""}`;

test("the golden file covers exactly the calls of the fixtures", () => {
  assert.deepEqual(golden.map((g) => [g.tool, g.args, g.ctx]), GOLDEN_CALLS.map((c) => [c.tool, c.args, c.ctx]));
});

test("every kept read verb (except describe_tools, which lists the verbs, and background_items, which has its own tests below) has a golden call", () => {
  const covered = new Set(golden.map((g) => g.tool));
  for (const verb of D6_VERBS.filter((v) => v !== "describe_tools" && v !== "background_items")) assert.ok(covered.has(verb), `no golden call for ${verb}`);
});

for (const g of golden) {
  test(`golden: ${label(g)} answers as before`, async () => {
    const box = createBoxRead(fakeBoxDeps());
    assert.deepEqual(await box.dispatch(g.tool, g.args, g.ctx ?? {}), g.result);
  });
}

test("security: get_config never returns a secret — whole config, object path, or a path straight to a scalar secret", async () => {
  const box = createBoxRead(fakeBoxDeps());
  const answers = [await box.dispatch("get_config", {}), await box.dispatch("get_config", { path: "nested" })];
  for (const path of ["groqApiKey", "boxToken", "nested.token", "nested.list.0.apiKey"]) {
    const out = await box.dispatch("get_config", { path });
    assert.deepEqual(out, { ok: true, data: { path, value: null } }, path);
    answers.push(out);
  }
  assert.doesNotMatch(JSON.stringify(answers), /SECRET-/);
  assert.equal((await box.dispatch("get_config", { path: "nested.keep" })).data.value, 1, "non-secret scalars still resolve");
  assert.equal((await box.dispatch("get_config", { path: "nested.list.0.ok" })).data.value, true);
});

test("describe_tools lists exactly the kept verbs, and no description names the retired tool", async () => {
  const box = createBoxRead(fakeBoxDeps());
  const out = await box.dispatch("describe_tools", {});
  assert.equal(out.ok, true);
  assert.deepEqual(out.data.tools.map((t) => t.name).sort(), [...D6_VERBS].sort());
  for (const t of out.data.tools) {
    assert.equal(t.mode, "auto", t.name);
    assert.doesNotMatch(`${t.name} ${t.description} ${JSON.stringify(t.params)}`, /\bcto\b/i, t.name);
  }
  const prefixed = await box.dispatch("describe_tools", { prefix: "sessions_" });
  assert.deepEqual(prefixed.data.tools.map((t) => t.name).sort(), ["sessions_inspect", "sessions_list", "sessions_usage"]);
});

test("a verb box_read does not have — a dropped one included — answers the plain unknown-verb error, like any other", async () => {
  const box = createBoxRead(fakeBoxDeps());
  for (const verb of ["read_inbox", "read_facts", "read_profile", "read_toolregistry", "read_rollups", "read_ledger", "watch", "unwatch", "list_watches", "list_projects", "work_create", "work_dispatch", "projects_remove", "sessions_create", "sessions_remove", "frobnicate"]) {
    const out = await box.dispatch(verb, {});
    assert.equal(out.ok, false, verb);
    assert.match(out.error, new RegExp(`^unknown box_read tool: ${verb} \\(known: .*list_sessions`), verb);
    assert.doesNotMatch(out.error, /not available|knowledge_note|notify|use projects_list/, verb);
  }
});

test("dispatch never throws: a verb whose engine blows up answers {ok:false, error}", async () => {
  const box = createBoxRead({ ...fakeBoxDeps(), contextSearch: async () => { throw new Error("db exploded"); }, listProjects: async () => { throw new Error("tmux exploded"); } });
  assert.deepEqual(await box.dispatch("context_search", { query: "x" }), { ok: false, error: "context_search failed: db exploded" });
  const out = await box.dispatch("list_sessions", {});
  assert.equal(out.ok, false);
  assert.match(out.error, /tmux exploded/);
});

test("a quiet box answers every verb without throwing (no deps wired at all)", async () => {
  const box = createBoxRead({ observeOpencodeProjectId: async () => null, contextProjects: async () => ({ status: "ok" }), contextSearch: async () => ({ status: "ok" }), contextAround: async () => ({ status: "ok" }), gitStatus: async () => "", gitBranch: async () => null, gitLog: async () => "" });
  for (const g of GOLDEN_CALLS) {
    const out = await box.dispatch(g.tool, g.args, g.ctx ?? {});
    assert.equal(typeof out.ok, "boolean", label(g));
  }
});

test("no kept verb writes state: running every golden call creates nothing under the box state directory", async () => {
  const box = createBoxRead(fakeBoxDeps());
  for (const g of golden) await box.dispatch(g.tool, g.args, g.ctx ?? {});
  assert.equal(existsSync(statePath()), false);
});

test("the box-read route is wired: dispatch only, no gate, no confirmation; the old /api/cto routes are gone", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const route = index.split('if (path === "/api/box-read") {')[1]?.split('// ---------- Inline media')[0];
  assert.ok(route, "the /api/box-read route exists");
  assert.match(route, /getBoxRead\(\)\.dispatch\(body\?\.tool, body\?\.args \?\? \{\}, \{ sessionID: body\?\.sessionID, cwd: body\?\.directory \}\)/);
  assert.match(route, /respondJson\(res, result\.ok \? 200 : 400, result\)/);
  assert.doesNotMatch(route, /gate|approve|trustedActions/);
  assert.doesNotMatch(index, /"\/api\/cto/, "no /api/cto route is left");
  assert.match(index, /createBoxRead\(\{[\s\S]*?usableModels:[\s\S]*?configGet: \(\) => local\.configGet\(\),\s*\}\)/, "wired to the box's real engines");
});

test("background_items: filters reach the store's read, rows come back as plain facts, the clamps hold", async () => {
  const seen = [];
  const rows = [{ at: 1_700_000_000_000, project_slug: "p1", origin: "webhook", action: "quiet", summary: "Run finished", reason: null, tokens_in: 900, tokens_out: 30, queue_id: "hidden", target_session_id: "hidden" }];
  const box = createBoxRead({ ...fakeBoxDeps(), backgroundItems: (f) => (seen.push(f), rows) });
  const out = await box.dispatch("background_items", { project: " p1 ", origin: "webhook", sinceHours: 99999, query: "run", limit: 9999 });
  assert.deepEqual(seen[0], { project: "p1", origin: "webhook", sinceMs: 720 * 3_600_000, query: "run", limit: 100 });
  assert.deepEqual(out, { ok: true, data: { available: true, sinceHours: 720, items: [{ at: "2023-11-14T22:13:20.000Z", project: "p1", origin: "webhook", source: "Webhook", action: "quiet", summary: "Run finished", reason: null, tokens_in: 900, tokens_out: 30 }] } });
  await box.dispatch("background_items", {});
  assert.deepEqual(seen[1], { project: null, origin: null, sinceMs: 168 * 3_600_000, query: null, limit: 30 });
});

test("background_items: no routing on the box answers plainly, and a failing read is a structured error", async () => {
  const none = await createBoxRead(fakeBoxDeps()).dispatch("background_items", {});
  assert.deepEqual(none, { ok: true, data: { available: false, items: [], note: "Background message routing is not running on this box." } });
  const bad = await createBoxRead({ ...fakeBoxDeps(), backgroundItems: () => { throw new Error("disk gone"); } }).dispatch("background_items", {});
  assert.deepEqual(bad, { ok: false, error: "background items read failed: disk gone" });
});
