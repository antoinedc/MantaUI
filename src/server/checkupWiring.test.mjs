// The weekly team check-up routine ("fleet-checkup") only starts its task when the routines engine is handed the agents engine's `checkup`
// (routines.mjs `startRefreshRun` refuses with "The team check-up isn't available on this box yet." otherwise). On the box that hands-over is
// ONE object literal in index.mjs, which cannot be imported by a test, so this reads the real startup call (same approach as the other
// index.mjs wiring tests) and checks each hook is present and forwards, at call time, to the agents engine method of the same name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf-8");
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
