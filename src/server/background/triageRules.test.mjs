import test from "node:test";
import assert from "node:assert/strict";
import { buildTriageRuleset, chatEffectFor, DECISION_TOOLS, READ_TOOLS, TRIAGE_ALLOWED_TOOLS } from "./triageRules.mjs";

const effect = (rules, action) => chatEffectFor(rules, action);
const allowed = (rules) => rules.filter((r) => r.effect === "allow" && r.action !== "external_directory").map((r) => r.action);

test("deny everything, then allow the decision tools and the read tools: nothing that writes, schedules, sends or starts work", () => {
  const rules = buildTriageRuleset({ origin: "schedule", projectDir: "/work/p" });
  assert.deepEqual(rules[0], { action: "*", resource: "*", effect: "deny" });
  assert.deepEqual(allowed(rules).sort(), [...DECISION_TOOLS, ...READ_TOOLS, "shell"].sort());
  for (const bad of ["edit", "write", "task", "subagent", "delegate", "schedule_create", "webhook_create", "plugin_run", "peers_message", "notify", "send_file", "serve_page", "agent_handoff", "routine_create", "secret_provide"]) {
    assert.equal(effect(rules, bad), "deny", bad);
  }
  assert.deepEqual(rules.at(-1), { action: "question", resource: "*", effect: "deny" });
  assert.deepEqual(rules.find((r) => r.action === "external_directory"), { action: "external_directory", resource: "/work/p/**", effect: "allow" });
});

test("a webhook's check-in has no shell and no write tool; any other source has the shell", () => {
  const hook = buildTriageRuleset({ origin: "webhook", projectDir: "/work/p" });
  assert.equal(effect(hook, "shell"), "deny");
  assert.equal(effect(hook, "read"), "allow");
  assert.equal(effect(hook, "bg_chat"), "allow", "it can still hand the message back to the chat");
  for (const origin of ["schedule", "plugin", "peer", "tracker"]) assert.equal(effect(buildTriageRuleset({ origin, projectDir: "/work/p" }), "shell"), "allow", origin);
});

test("the chat's own deny wins: never more rights than the chat", () => {
  const chat = [
    { action: "webfetch", resource: "*", effect: "deny" },
    { action: "shell", resource: "rm *", effect: "deny" },
    { action: "read", resource: "*.env", effect: "ask" },
  ];
  const rules = buildTriageRuleset({ origin: "schedule", projectDir: "/work/p", chatRules: chat });
  assert.equal(effect(rules, "webfetch"), "deny");
  assert.equal(effect(rules, "read"), "allow", "a rule about one kind of file does not take the whole tool away");
  for (const r of chat) assert.ok(rules.some((x) => x.action === r.action && x.resource === r.resource && x.effect === r.effect), `${r.action} ${r.resource} is kept as written`);
  // and it is later than our allow, so it is the one that applies
  assert.ok(rules.findLastIndex((x) => x.action === "shell" && x.resource === "rm *") > rules.findIndex((x) => x.action === "shell" && x.effect === "allow"));
});

test("a catch-all rule of the chat does not switch the decision tools off, and a tool the chat denies by catch-all stays denied", () => {
  const rules = buildTriageRuleset({
    origin: "schedule",
    projectDir: "/work/p",
    chatRules: [
      { action: "*", resource: "*", effect: "ask" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "allow" },
    ],
  });
  assert.equal(effect(rules, "bg_quiet"), "allow");
  assert.equal(effect(rules, "read"), "allow");
  assert.equal(effect(rules, "shell"), "allow");
  assert.equal(effect(rules, "glob"), "deny", "the chat would have had to ask for it");

  const strict = buildTriageRuleset({ origin: "schedule", projectDir: "/work/p", chatRules: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }] });
  assert.equal(effect(strict, "bg_tell"), "allow");
  assert.equal(effect(strict, "read"), "allow");
  assert.equal(effect(strict, "grep"), "deny");
  assert.equal(effect(strict, "shell"), "deny");
});

test("the chat's own external_directory rules are about its folder and don't take the project's folder away", () => {
  const rules = buildTriageRuleset({ origin: "schedule", projectDir: "/work/p/", chatRules: [{ action: "external_directory", resource: "*", effect: "ask" }] });
  assert.equal(rules.some((r) => r.action === "external_directory" && r.effect === "ask"), false);
  assert.ok(rules.some((r) => r.action === "external_directory" && r.resource === "/work/p/**" && r.effect === "allow"));
});

test("the allow list names exactly the decision tools, the read tools and the shell", () => {
  assert.deepEqual([...TRIAGE_ALLOWED_TOOLS].sort(), [...DECISION_TOOLS, ...READ_TOOLS, "bash"].sort());
  assert.deepEqual([...DECISION_TOOLS].sort(), ["bg_ask", "bg_card", "bg_chat", "bg_quiet", "bg_tell"]);
  const noRules = buildTriageRuleset({ origin: "schedule", projectDir: "" });
  assert.equal(noRules.some((r) => r.action === "external_directory"), false, "no project folder, no outside folder");
});
