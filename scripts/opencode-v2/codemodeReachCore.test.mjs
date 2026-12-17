import { test } from "node:test";
import assert from "node:assert/strict";
import { PROMPTS, schemaProblem, callsOf, scoreRun, tokensOf, summarize } from "./codemodeReachCore.mjs";

const SCHEMAS = {
  webhook_list: { type: "object", properties: {} },
  peers_message: { type: "object", properties: { target: { type: "string" }, message: { type: "string" } }, required: ["target", "message"] },
  tracker_set: { type: "object", properties: { item: { type: "string" }, state: { type: "string", enum: ["open", "done", "dropped"] } }, required: ["item"] },
  schedule_create: { type: "object", properties: { cron: { type: "string" }, prompt: { type: "string" }, recurring: { type: "boolean" } }, required: ["cron", "prompt", "recurring"] },
};
const schemaOf = (t) => SCHEMAS[t];
const isManta = (n) => Object.keys(SCHEMAS).includes(n);
const prompt = (id) => PROMPTS.find((p) => p.id === id);
const direct = (name, input) => ({ type: "assistant", content: [{ type: "tool", name, state: { status: "completed", input } }] });
const viaExecute = (tool, input, code = `return await tools.manta.${tool}()`) => ({ type: "assistant", content: [{ type: "tool", name: "execute", state: { status: "completed", input: { code }, metadata: { toolCalls: [{ tool: `manta.${tool}`, status: "completed", input }] } } }] });

test("the prompts: the 8 of AC5.2 need a moved tool, each tool is named once, and some stay direct in both arms", () => {
  const moved = PROMPTS.filter((p) => p.moved).map((p) => p.tool);
  for (const t of ["webhook_list", "plugin_save", "knowledge_read", "routine_list", "resource_snapshot", "peers_message", "list_pages", "secrets_provide"]) assert.ok(moved.includes(t), t);
  assert.equal(new Set(PROMPTS.map((p) => p.tool)).size, PROMPTS.length);
  assert.ok(PROMPTS.some((p) => !p.moved));
});

test("arguments are checked against the tool's own schema: required keys, types, enums", () => {
  assert.equal(schemaProblem(SCHEMAS.peers_message, { target: "a", message: "b" }), null);
  assert.match(schemaProblem(SCHEMAS.peers_message, { target: "a" }), /missing required "message"/);
  assert.match(schemaProblem(SCHEMAS.peers_message, { target: 1, message: "b" }), /should be string/);
  assert.match(schemaProblem(SCHEMAS.tracker_set, { item: "#1", state: "closed" }), /not one of/);
  assert.match(schemaProblem(SCHEMAS.peers_message, "x"), /not an object/);
});

test("a call inside `execute` is named by its tool; an `execute` that only searched is `search`", () => {
  assert.deepEqual(callsOf([viaExecute("webhook_list", {})]), [{ via: "execute", name: "webhook_list", input: {} }]);
  const onlySearch = { type: "assistant", content: [{ type: "tool", name: "execute", state: { input: { code: "return search({query:'x'})" }, metadata: { toolCalls: [] } } }] };
  assert.deepEqual(callsOf([onlySearch]), [{ via: "execute", name: "search", input: {} }]);
  assert.deepEqual(callsOf([direct("read", { path: "x" })]), [{ via: "direct", name: "read", input: { path: "x" } }]);
});

test("direct arm: a moved tool passes when called directly with valid arguments", () => {
  const r = scoreRun({ prompt: prompt("peers"), arm: "direct", messages: [direct("peers_message", { target: "api-refactor", message: "rebase please" })], schemaOf, isManta });
  assert.equal(r.pass, true);
});

test("codemode arm: a moved tool passes only when reached through `execute`; a direct call of it does not count", () => {
  const through = scoreRun({ prompt: prompt("peers"), arm: "codemode", messages: [viaExecute("peers_message", { target: "api-refactor", message: "rebase please" })], schemaOf, isManta });
  assert.equal(through.pass, true);
  const notThrough = scoreRun({ prompt: prompt("peers"), arm: "codemode", messages: [direct("peers_message", { target: "api-refactor", message: "rebase please" })], schemaOf, isManta });
  assert.equal(notThrough.pass, false);
  assert.match(notThrough.why, /called direct, expected execute/);
});

test("a direct-in-both-arms tool must be called directly in the codemode arm too", () => {
  const ok = scoreRun({ prompt: prompt("remind"), arm: "codemode", messages: [direct("schedule_create", { cron: "*/30 * * * *", prompt: "check the deploy", recurring: false })], schemaOf, isManta });
  assert.equal(ok.pass, true);
});

test("invalid arguments, arguments that do not match the prompt, and a missing call each fail with their reason", () => {
  const run = (messages, id = "peers") => scoreRun({ prompt: prompt(id), arm: "direct", messages, schemaOf, isManta });
  assert.match(run([direct("peers_message", { target: "api-refactor" })]).why, /missing required "message"/);
  assert.match(run([direct("peers_message", { target: "someone-else", message: "rebase please" })]).why, /do not match the prompt/);
  assert.match(run([{ type: "assistant", content: [{ type: "text", text: "no" }] }]).why, /never called/);
  assert.equal(run([direct("tracker_set", { item: "#12", state: "done" })], "tracker-set").pass, true);
  assert.equal(run([direct("tracker_set", { item: "#13", state: "done" })], "tracker-set").pass, false);
});

test("a wrong Manta tool is reported, a search before the right call is not wrong; model calls and searches are counted", () => {
  const r = scoreRun({ prompt: prompt("webhooks"), arm: "codemode", messages: [{ type: "assistant", content: [{ type: "tool", name: "execute", state: { input: { code: "search({query:'webhook'})" }, metadata: { toolCalls: [] } } }] }, direct("tracker_set", { item: "#1" }), viaExecute("webhook_list", {})], schemaOf, isManta });
  assert.equal(r.pass, true);
  assert.deepEqual(r.wrong, ["tracker_set"]);
  assert.equal(r.searched, 1);
  assert.equal(r.modelCalls, 3);
});

test("tokens: prompt = input + cache read + cache write, first call apart, cost summed", () => {
  const a = (input, read, write, output, cost) => ({ type: "assistant", tokens: { input, output, cache: { read, write } }, cost });
  assert.deepEqual(tokensOf([a(10, 80, 10, 5, 0.1), a(2, 98, 0, 7, 0.2), { type: "user" }]), { first: 100, firstRead: 80, firstWrite: 10, prompt: 200, uncached: 22, output: 12, cost: 0.30000000000000004, calls: 2 });
});

test("the summary counts passes per arm, for moved and direct prompts apart", () => {
  const run = (arm, moved, pass) => ({ arm, moved, pass, searched: 0, wrong: [], tokens: { calls: 2, prompt: 200, first: 100, firstRead: 90, firstWrite: 5, uncached: 10, output: 5, cost: 0.01 } });
  const s = summarize([run("direct", true, true), run("direct", false, true), run("codemode", true, false), run("codemode", true, true), run("codemode", false, true)]);
  assert.deepEqual([s.direct.all, s.direct.moved, s.direct.direct], ["2/2", "1/1", "1/1"]);
  assert.deepEqual([s.codemode.all, s.codemode.moved, s.codemode.direct], ["2/3", "1/2", "1/1"]);
  assert.equal(s.codemode.promptTokensPerCall, 100);
});
