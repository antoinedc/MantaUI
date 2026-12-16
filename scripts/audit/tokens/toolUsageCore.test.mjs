import { test } from "node:test";
import assert from "node:assert/strict";
import { kindOfCall, usageByKind, usedOnAtLeast, placementReport, renderUsage } from "./toolUsageCore.mjs";

test("a call's kind: plain top-level build is a lead chat, agent-* is a task, the rest is not ours", () => {
  assert.equal(kindOfCall({ agent: "build", child: false }), "lead chat");
  assert.equal(kindOfCall({ agent: "build", child: true }), null);
  assert.equal(kindOfCall({ agent: "agent-dev", child: true }), "task");
  assert.equal(kindOfCall({ agent: "agent-tech-lead", child: false }), "task");
  assert.equal(kindOfCall({ agent: "title", child: false }), null);
  assert.equal(kindOfCall({ agent: undefined, child: false }), null);
});

const calls = [{ kind: "lead chat", n: 1000 }, { kind: "task", n: 4000 }, { kind: null, n: 99 }];
const tools = [
  { kind: "lead chat", tool: "shell", n: 500 },
  { kind: "lead chat", tool: "schedule_create", n: 20 },
  { kind: "lead chat", tool: "webhook_list", n: 4 },
  { kind: "lead chat", tool: "manta.webhook_list", n: 3 },
  { kind: "task", tool: "progress_report", n: 400 },
  { kind: "task", tool: "shell", n: 3000 },
  { kind: "other", tool: "x", n: 9 },
];

test("shares are per kind, of that kind's model calls; a nested call counts under its own name; other kinds are dropped", () => {
  const u = usageByKind(calls, tools);
  assert.equal(u["lead chat"].calls, 1000);
  assert.deepEqual(u["lead chat"].tools.map((t) => [t.tool, t.n, t.pct]), [["shell", 500, 50], ["schedule_create", 20, 2], ["webhook_list", 7, 0.7]]);
  assert.deepEqual(u.task.tools.map((t) => [t.tool, t.pct]), [["shell", 75], ["progress_report", 10]]);
});

test("the tools used on at least 1% of a kind's calls", () => {
  const u = usageByKind(calls, tools);
  assert.deepEqual(usedOnAtLeast(u, "lead chat", 1), ["shell", "schedule_create"]);
  assert.deepEqual(usedOnAtLeast(u, "task", 10), ["shell", "progress_report"]);
});

test("a tool used on >= 1% of lead-chat calls that sits behind Code Mode is a violation; one used less is not", () => {
  const u = usageByKind(calls, tools);
  const ok = placementReport(u, { registered: ["schedule_create", "webhook_list", "unused"], codeMode: ["webhook_list", "unused"] });
  assert.deepEqual(ok.violations, []);
  const bad = placementReport(u, { registered: ["schedule_create", "webhook_list"], codeMode: ["schedule_create", "webhook_list"] });
  assert.deepEqual(bad.violations, ["schedule_create"]);
  assert.match(renderUsage(u, bad), /VIOLATION: .*schedule_create/);
  assert.match(renderUsage(u, ok), /no tool used on >= 1%/);
});
