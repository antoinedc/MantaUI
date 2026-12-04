// boxRead.test.mjs — box_read, the read-only history & usage gateway (the former `cto` tool's kept read verbs).
//
// GOLDEN: fixtures/boxReadGolden.json holds what the former /api/cto read gateway answered for every kept verb,
// recorded from its code with the deterministic fake box of fixtures/boxReadFixtures.mjs. Each kept verb, called through
// the new gateway with the same arguments, must answer byte-for-byte the same — and, until the old route is removed,
// so must the old engine (it now serves the same verbs through the same code).

import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { statePath } from "../shared/paths.mjs";
import { createBoxRead } from "./boxRead.mjs";
import { createCtoEngine } from "./cto.mjs";
import { createCtoMantaControl } from "./ctoMantaTools.mjs";
import { fakeBoxDeps, GOLDEN_CALLS, D6_VERBS, FIXED_NOW } from "./fixtures/boxReadFixtures.mjs";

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
  test(`golden: ${label(g)} answers as /api/cto did`, async () => {
    const box = createBoxRead(fakeBoxDeps());
    assert.deepEqual(await box.dispatch(g.tool, g.args, g.ctx ?? {}), g.result);
  });
}

// The old engine is built exactly as the golden generator built it: control store empty, clock fixed.
function oldEngine() {
  const deps = fakeBoxDeps();
  let data = { v: 1 };
  const store = { name: "golden-control", path: "mem://golden-control", load: async () => structuredClone(data), save: async (d) => { data = structuredClone(d); } };
  const mantaControl = createCtoMantaControl({
    store, now: () => FIXED_NOW, listProjects: deps.listProjects, listSessions: deps.listSessions, listModels: deps.listModels,
    configGet: deps.configGet, gitStatus: deps.gitStatus, observeOpencodeProjectId: deps.observeOpencodeProjectId,
  });
  return createCtoEngine({ ...deps, mantaControl });
}

test("until it is removed, the old /api/cto engine answers every kept verb as before (same code, same answers)", async () => {
  const engine = oldEngine();
  for (const g of golden) assert.deepEqual(await engine.dispatch(g.tool, g.args, g.ctx ?? {}), g.result, label(g));
});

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

test("describe_tools lists exactly the kept verbs, and no description names the CTO", async () => {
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

test("a verb of the former cto tool that box_read dropped answers why and names the replacement", async () => {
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

test("box_read needs no CTO module: its dependency graph imports nothing named cto*", () => {
  for (const file of ["boxRead.mjs", "projectIdentity.mjs", "boxReadContext.mjs"]) {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    const specifiers = [...source.matchAll(/from\s+["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g)].map((m) => m[1] ?? m[2]);
    assert.ok(specifiers.length > 0, `${file} imports something`);
    for (const s of specifiers) assert.doesNotMatch(s, /\/cto[A-Za-z]*\.mjs$/, `${file} imports ${s}`);
  }
});

test("the box-read route is wired next to the old one: dispatch only, no gate, no confirmation, no CTO conversation check", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const route = index.split('if (path === "/api/box-read") {')[1]?.split('if (path === "/api/cto") {')[0];
  assert.ok(route, "the /api/box-read route exists, before the old /api/cto route");
  assert.match(route, /getBoxRead\(\)\.dispatch\(body\?\.tool, body\?\.args \?\? \{\}, \{ sessionID: body\?\.sessionID, cwd: body\?\.directory \}\)/);
  assert.match(route, /respondJson\(res, result\.ok \? 200 : 400, result\)/);
  assert.doesNotMatch(route, /gate|approve|trustedActions|ctoConversation/);
  assert.match(index, /createBoxRead\(\{[\s\S]*?usableModels:[\s\S]*?configGet: \(\) => local\.configGet\(\),\s*\}\)/, "wired to the box's real engines");
});
