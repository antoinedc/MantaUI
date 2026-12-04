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

test("every kept read verb (except describe_tools, which lists the verbs) has a golden call", () => {
  const covered = new Set(golden.map((g) => g.tool));
  for (const verb of D6_VERBS.filter((v) => v !== "describe_tools")) assert.ok(covered.has(verb), `no golden call for ${verb}`);
});

for (const g of golden) {
  test(`golden: ${label(g)} answers as before`, async () => {
    const box = createBoxRead(fakeBoxDeps());
    assert.deepEqual(await box.dispatch(g.tool, g.args, g.ctx ?? {}), g.result);
  });
}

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

test("a verb of the retired tool that box_read dropped answers why and names the replacement", async () => {
  const box = createBoxRead(fakeBoxDeps());
  for (const verb of ["read_inbox", "read_facts", "read_profile", "read_toolregistry", "read_rollups", "read_ledger", "watch", "unwatch", "list_watches"]) {
    const out = await box.dispatch(verb, {});
    assert.equal(out.ok, false, verb);
    assert.match(out.error, new RegExp(`^${verb} is not available in box_read`), verb);
    assert.match(out.error, /knowledge_note/, verb);
    assert.match(out.error, /notify/, verb);
  }
  assert.match((await box.dispatch("list_projects", {})).error, /use projects_list/);
  for (const verb of ["work_create", "work_dispatch", "projects_remove", "sessions_create", "sessions_remove"]) {
    assert.match((await box.dispatch(verb, {})).error, new RegExp(`^${verb} is not available in box_read, which is read-only`), verb);
  }
  const unknown = await box.dispatch("frobnicate", {});
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /^unknown box_read tool: frobnicate \(known: .*list_sessions/);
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
