// The weekly team check-up routine ("fleet-checkup") only starts its task when the routines engine is handed the agents engine's `checkup`
// (routines.mjs `startRefreshRun` refuses with "The team check-up isn't available on this box yet." otherwise). On the box that hands-over is
// ONE object literal in index.mjs, which cannot be imported by a test, so this reads the real startup call (same approach as the other
// index.mjs wiring tests) and checks each hook is present and forwards, at call time, to the agents engine method of the same name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf-8");
const askSource = readFileSync(new URL("./tracker/ask.mjs", import.meta.url), "utf-8");
const source = ts.createSourceFile("index.mjs", index, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function routinesAgentHooks() {
  let hooks = null;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === "createRoutinesEngine") {
      const arg = node.arguments[0];
      const prop = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(source) === "agents") : null;
      if (prop && ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) hooks = prop.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hooks;
}

test("the routines engine is given the check-up hooks, each forwarding to the agents engine at call time", () => {
  const hooks = routinesAgentHooks();
  assert.ok(hooks, "createRoutinesEngine({ agents: { … } }) must exist in index.mjs");
  const byName = new Map(hooks.properties.filter(ts.isPropertyAssignment).map((p) => [p.name.getText(source), p.initializer]));
  for (const name of ["refresh", "checkup", "checkupHighlights"]) {
    const fn = byName.get(name);
    assert.ok(fn, `agents.${name} is wired`);
    assert.ok(ts.isArrowFunction(fn) && fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword), `agents.${name} is an async wrapper (a call before the engine exists is a rejection, not a throw)`);
    assert.match(fn.body.getText(source), new RegExp(`^agentsEngine\\.${name}\\(`), `agents.${name} forwards to agentsEngine.${name}`);
  }
});

// The conversation summaries reach the check-up's fact sheet only if index.mjs gives the agents engine the summariser, and the summariser only
// stays private if it is built over the scanner and the budgeted learning class (a new work type would add a Settings row; a missing scanner would read raw text).
function callArgument(name) {
  let arg = null;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === name) {
      const a = node.arguments[0];
      if (a && ts.isObjectLiteralExpression(a)) arg = a;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return arg;
}

test("the tracker's sorter and chaser ask on the continuous tracker-triage work type, not on the batch learning one", () => {
  assert.match(index, /const trackerAsk = makeTrackerAsk\(knowledgeRunner\)/);
  assert.match(askSource, /workType: "tracker-triage"/);
  // the engine says which answer it expects; dropping that on the way would silently turn the reply check off
  assert.match(index, /ask: \(prompt, opts\) => trackerAsk\(prompt, opts\)/);
});

test("the agents engine is given the conversation summariser, built over the secret scanner and the budgeted agent-learning class", () => {
  const engine = callArgument("createAgentsEngine");
  assert.ok(engine, "createAgentsEngine({ … }) must exist in index.mjs");
  assert.ok(engine.properties.some((p) => p.name?.getText(source) === "checkupSummaries"), "createAgentsEngine gets checkupSummaries");
  // without it the check-up describes no project, and the Architect can't tell a project's own work from a gap in the team
  assert.ok(engine.properties.some((p) => p.name?.getText(source) === "projectOverview"), "createAgentsEngine gets projectOverview");
  const summaries = callArgument("createCheckupSummaries");
  assert.ok(summaries, "createCheckupSummaries({ … }) must exist in index.mjs");
  const text = summaries.getText(source);
  assert.match(text, /scanner: trialScanner/, "the raw text is cleaned by the one secret scanner");
  assert.match(text, /ask: askThroughRunner\(knowledgeRunner\)/, "the call goes through the budgeted runner, with the check-up's dispatch gate");
  for (const dep of ["listSessions", "listMessages", "isUserAuthored", "typedSessions", "listJobs", "successorOf", "chainOf", "homeOf", "store"]) {
    assert.ok(summaries.properties.some((p) => p.name?.getText(source) === dep), `${dep} is wired`);
  }
  // `oc.listSessions()` is the 500 newest sessions (a couple of days on a busy box): the check-up must list the whole window
  const list = summaries.properties.find((p) => p.name?.getText(source) === "listSessions");
  assert.match(list.initializer.getText(source), /oc\.listSessionsSince\(since\)/, "the sessions are listed since the start of the window");
  // a session only a script drives through opencode has no prompt typed in Manta: the candidates come from the box's record of what the user typed
  const typed = summaries.properties.find((p) => p.name?.getText(source) === "typedSessions");
  assert.match(typed.initializer.getText(source), /promptOrigins\.userSessions\(\)/, "the conversations are the ones with a prompt recorded as typed by the user");
});
