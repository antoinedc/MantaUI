import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeToolPart, statsOfSession, sessionsFromRecords, compareArms, verdictOf, renderComparison, MIN_SESSIONS_PER_ARM } from "./codemodeTrialCore.mjs";

const tool = (name, state) => ({ type: "tool", name, state });
const ok = (name) => tool(name, { status: "completed", input: {}, content: [{ type: "text", text: "fine" }] });
const exec = (code, { out = "fine", calls = [] } = {}) => tool("execute", { status: "completed", input: { code }, content: [{ type: "text", text: out }], metadata: { toolCalls: calls } });

test("a tool part that ended in an error counts, a user interrupt does not", () => {
  assert.deepEqual(judgeToolPart(tool("read", { status: "error", error: { type: "tool.execution", message: "Search path does not exist" } })), { error: true, missing: false, searchOnly: false });
  assert.equal(judgeToolPart(tool("read", { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } })).error, false);
  assert.equal(judgeToolPart(ok("read")).error, false);
});

test("a tool that does not exist is told apart from an ordinary failure", () => {
  assert.equal(judgeToolPart(tool("nope", { status: "error", error: { type: "tool.unknown", message: "Unknown tool: nope" } })).missing, true);
});

test("an `execute` call fails when its code or a nested tool failed, even though the part itself completed", () => {
  assert.equal(judgeToolPart(exec("return tools.manta.nope()", { out: "TypeError: tools.manta.nope is not a function" })).error, true);
  assert.equal(judgeToolPart(exec("return tools.manta.nope()", { out: "TypeError: tools.manta.nope is not a function" })).missing, true);
  assert.equal(judgeToolPart(exec("return search('x')", { out: "Invalid input for tool 'search': SchemaError(Expected object)" })).error, true);
  assert.equal(judgeToolPart(exec("return tools.manta.webhook_list()", { calls: [{ tool: "manta.webhook_list", status: "failed" }] })).error, true);
  assert.equal(judgeToolPart(exec("return tools.manta.webhook_list()", { calls: [{ tool: "manta.webhook_list", status: "completed" }] })).error, false);
});

test("an `execute` call that only searched is counted as such; one that also called a tool is not", () => {
  assert.equal(judgeToolPart(exec("return search({ query: 'peers' })")).searchOnly, true);
  assert.equal(judgeToolPart(exec("const r = search({query:'a'}); return await tools.manta.peers_list()", { calls: [{ tool: "manta.peers_list", status: "completed" }] })).searchOnly, false);
  assert.equal(judgeToolPart(ok("read")).searchOnly, false);
});

const msg = (parts, tokens = { input: 10, cache: { read: 90, write: 0 } }) => ({ type: "assistant", data: { content: parts, tokens } });
const user = () => ({ type: "user", data: {} });

test("a session's numbers: model calls, user messages, tool calls, failures, prompt tokens per call", () => {
  const s = statsOfSession([user(), msg([ok("read"), tool("read", { status: "error", error: { type: "tool.execution", message: "x" } })]), msg([exec("return search({query:'a'})")], { input: 5, cache: { read: 0, write: 195 } }), user(), msg([{ type: "text", text: "hi" }])]);
  assert.deepEqual({ ...s, prefix: undefined }, { calls: 3, userMessages: 2, toolCalls: 3, errors: 1, missing: 0, searchOnly: 1, prefix: undefined });
  assert.deepEqual(s.prefix, [100, 200, 100]);
});

test("records: one entry per session with the arm its id gave and whether Code Mode was ever there; junk lines and old sessions are dropped", () => {
  const out = sessionsFromRecords([
    { t: 100, sid: "a", intended: "codemode", applied: "direct", execute: true },
    { t: 200, sid: "a", intended: "codemode", applied: "codemode", execute: true },
    { t: 150, sid: "b", intended: "direct", applied: "direct", execute: false },
    { t: 10, sid: "old", intended: "direct", applied: "direct", execute: true },
    { t: 1, sid: 5 },
    null,
    { t: 1, sid: "x", intended: "weird" },
  ], { since: 50 });
  assert.deepEqual(out.map((s) => [s.sid, s.intended, s.execute, [...s.applied].sort()]), [["a", "codemode", true, ["codemode", "direct"]], ["b", "direct", false, ["direct"]]]);
});

const sess = (intended, { calls = 10, userMessages = 5, toolCalls = 10, errors = 0, prefix = 100, execute = true } = {}) => ({ intended, execute, stats: { calls, userMessages, toolCalls, errors, missing: 0, searchOnly: 0, prefix: [prefix] } });
const many = (n, intended, over) => Array.from({ length: n }, () => sess(intended, over));

test("per arm: errors per 100 tool calls, model calls per user message, median prompt tokens; a task without Code Mode is counted apart", () => {
  const cmp = compareArms([...many(2, "codemode", { errors: 1, prefix: 80 }), ...many(2, "direct", { prefix: 120 }), sess("direct", { execute: false })]);
  assert.equal(cmp.arms.codemode.errorsPer100, 10);
  assert.equal(cmp.arms.direct.errorsPer100, 0);
  assert.equal(cmp.arms.codemode.callsPerMessage, 2);
  assert.equal(cmp.arms.codemode.medianPrefix, 80);
  assert.equal(cmp.arms.direct.medianPrefix, 120);
  assert.equal(cmp.withoutCodeMode.sessions, 1);
  assert.equal(cmp.arms.direct.sessions, 2, "the session without Code Mode is not in the arm");
});

test("verdict: too few sessions is not a decision", () => {
  const v = compareArms([...many(MIN_SESSIONS_PER_ARM - 1, "codemode"), ...many(MIN_SESSIONS_PER_ARM, "direct")]).verdict;
  assert.equal(v.decision, "not enough data");
});

test("verdict: keep when errors rise by no more than 1 per 100 tool calls and calls per message by no more than 5%", () => {
  const near = compareArms([...many(MIN_SESSIONS_PER_ARM, "codemode", { errors: 0, toolCalls: 100, calls: 10.5 }), ...many(MIN_SESSIONS_PER_ARM, "direct", { errors: 0, toolCalls: 100, calls: 10 })]).verdict;
  assert.equal(near.decision, "keep Code Mode", "exactly +5% calls per message is allowed");
});

test("verdict: revert when calls per user message rise by more than 5%, or errors by more than 1 per 100", () => {
  const slow = compareArms([...many(MIN_SESSIONS_PER_ARM, "codemode", { calls: 10.6, toolCalls: 100 }), ...many(MIN_SESSIONS_PER_ARM, "direct", { calls: 10, toolCalls: 100 })]).verdict;
  assert.equal(slow.decision, "revert");
  assert.match(slow.why, /\+6\.0%/);
  const errs = compareArms([...many(MIN_SESSIONS_PER_ARM, "codemode", { errors: 2, toolCalls: 100 }), ...many(MIN_SESSIONS_PER_ARM, "direct", { errors: 0, toolCalls: 100 })]).verdict;
  assert.equal(errs.decision, "revert");
  assert.equal(verdictOf({ codemode: { sessions: 99, errorsPer100: 1, callsPerMessage: 1 }, direct: { sessions: 99, errorsPer100: 0, callsPerMessage: 1 } }).decision, "keep Code Mode", "+1.00 exactly is within the limit");
});

test("the table prints both arms and the verdict", () => {
  const text = renderComparison(compareArms([...many(2, "codemode"), ...many(2, "direct")]));
  assert.match(text, /codemode\s+direct/);
  assert.match(text, /errors per 100 tool calls/);
  assert.match(text, /verdict: not enough data/);
});
