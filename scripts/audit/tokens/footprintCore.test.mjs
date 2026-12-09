// The pure half of the footprint report: which kind a ledger row is, the per-kind summary, and the split of one request into surfaces.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytes, tok, kindOfLedgerRow, summarizeFirstRequests, surfacesOf, renderCaptureTable, renderLedgerTable } from "./footprintCore.mjs";

test("tokens are bytes / 4, rounded; bytes count UTF-8 bytes, not characters", () => {
  assert.equal(tok(400), 100);
  assert.equal(tok(402), 101);
  assert.equal(bytes("abcd"), 4);
  assert.equal(bytes("é"), 2);
  assert.equal(bytes({ a: 1 }), 7); // {"a":1}
});

test("a row's kind comes from its agent: plain top-level `build` is a lead chat, agent-dev / agent-architect are their own, other agent-* are others, the rest isn't ours", () => {
  assert.equal(kindOfLedgerRow({ agent: "build", child: false }), "lead chat");
  assert.equal(kindOfLedgerRow({ agent: "build", child: true }), null, "a subagent that ran as build is not a chat");
  assert.equal(kindOfLedgerRow({ agent: "agent-dev", child: true }), "@dev task");
  assert.equal(kindOfLedgerRow({ agent: "agent-dev", child: false }), "@dev task", "Dev's own conversation too");
  assert.equal(kindOfLedgerRow({ agent: "agent-architect", child: true }), "@architect task");
  assert.equal(kindOfLedgerRow({ agent: "agent-reviewer", child: true }), "other agent task");
  assert.equal(kindOfLedgerRow({ agent: "explore", child: true }), null);
  assert.equal(kindOfLedgerRow({ agent: undefined, child: false }), null);
});

test("summary: prompt tokens are input + cache read + cache write; quantiles per kind and place; rows that are not ours are left out", () => {
  const repoRe = /better-ui/;
  const row = (agent, dir, input, cacheRead, cacheWrite, child = true) => ({ agent, dir, input, cacheRead, cacheWrite, child });
  const rows = [
    row("agent-dev", "/p/better-ui-x", 1, 100, 9), // 110
    row("agent-dev", "/p/better-ui-y", 1, 200, 9), // 210
    row("agent-dev", "/p/better-ui-z", 1, 300, 9), // 310
    row("agent-dev", "/p/ronda", 4, 10, 6), // 20, elsewhere
    row("build", "/p/ronda", 2, 0, 28, false), // 30, a lead chat
    row("title", "/p/ronda", 9, 9, 9), // not ours
  ];
  const s = summarizeFirstRequests(rows, { repoRe });
  assert.deepEqual(s, [
    { kind: "lead chat", place: "other folders", n: 1, median: 30, p25: 30, p75: 30 },
    { kind: "@dev task", place: "this repository", n: 3, median: 210, p25: 110, p75: 210 }, // index floor((n-1)*q): 1, 0, 1
    { kind: "@dev task", place: "other folders", n: 1, median: 20, p25: 20, p75: 20 },
  ]);
});

test("surfaces: a system block holding the global and project AGENTS.md is split by removing each known text; the rest is OpenCode's own", () => {
  const GUIDE = "G".repeat(40);
  const PROJECT = "P".repeat(80);
  const BRIEF = "B".repeat(20);
  const body = {
    system: [{ type: "text", text: "base prompt ".repeat(10) }, { type: "text", text: `# Code Mode\ncatalog\n${GUIDE}\n${PROJECT}\n` }, { type: "text", text: BRIEF }],
    tools: [{ name: "read", d: "x" }, { name: "agent_propose" }, { name: "agent_handoff" }, { name: "agent_start_task" }, { name: "schedule_create" }],
    messages: [{ role: "user", content: "hi" }],
  };
  const manta = new Map([["agent_propose", "architect"], ["agent_handoff", "lead"], ["agent_start_task", "ownChat"], ["schedule_create", "other"]]);
  const s = surfacesOf(body, { known: { guidance: GUIDE, projectAgents: PROJECT, leadBrief: BRIEF }, manta });
  assert.equal(s.system.guidance, 40);
  assert.equal(s.system.projectAgents, 80);
  assert.equal(s.system.leadBrief, 20);
  assert.equal(s.system.agentPrompt, 0);
  assert.equal(s.system.systemOther, 120 + bytes("# Code Mode\ncatalog\n\n\n")); // the base prompt block + what is left of the second
  assert.equal(s.tools.opencode, bytes({ name: "read", d: "x" }));
  assert.equal(s.tools.architect, bytes({ name: "agent_propose" }));
  assert.equal(s.tools.lead, bytes({ name: "agent_handoff" }));
  assert.equal(s.tools.ownChat, bytes({ name: "agent_start_task" }));
  assert.equal(s.tools.otherManta, bytes({ name: "schedule_create" }));
  assert.equal(s.toolCount, 5);
  assert.equal(s.total, s.systemTotal + s.toolsTotal + s.messages);
  assert.equal(s.systemTotal, 40 + 80 + 20 + s.system.systemOther);
});

test("surfaces: a known text that isn't in the request is counted as nothing, and a text present twice is only taken out once", () => {
  const s = surfacesOf({ system: ["aaa X bbb X"], tools: [] }, { known: { guidance: "X", leadBrief: "NOT THERE" } });
  assert.equal(s.system.guidance, 1);
  assert.equal(s.system.leadBrief, 0);
  assert.equal(s.system.systemOther, bytes("aaa  bbb X"));
});

test("the tables print tokens (bytes / 4) and the change per kind", () => {
  const mk = (tools, total) => ({ system: { agentPrompt: 0, systemOther: 400, projectAgents: 0, guidance: 0, leadBrief: 0 }, tools: { opencode: 400, architect: 0, lead: 0, ownChat: 0, otherManta: tools }, total });
  const rows = [{ kind: "@dev task", scenario: "elsewhere", before: mk(4000, 4800), after: mk(2400, 3200) }];
  const table = renderCaptureTable(rows, "elsewhere");
  assert.match(table, /\| @dev task \| 100 \| 0 \| 0 \| 0 \| 100 \| 1\.0k \| 600 \| \*\*1\.2k\*\* \| \*\*800\*\* \| -33% \|/);
  assert.equal(renderCaptureTable(rows, "this repo").split("\n").length, 2, "no rows for another scenario");
  const ledger = renderLedgerTable([{ kind: "lead chat", place: "other folders", n: 3, median: 115_500, p25: 110_000, p75: 120_000 }]);
  assert.match(ledger, /\| lead chat \| other folders \| 3 \| 115\.5k \| 110\.0k \| 120\.0k \|/);
});
