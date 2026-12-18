// A9.1 for the context text: every statement the engine runs answers from an index, never a table scan (spec §9), and the engine's modules read
// no job store, routines store or opencode database (A9.3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openFixture } from "./artifactFixture.mjs";
import { STATEMENTS } from "./contextText.mjs";

const planOf = (fx, sql) => {
  const args = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 1);
  return fx.handle.all(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r) => r.detail);
};

test("A9.1 no context statement scans a table; the pass reads the partial due index in time order", () => {
  const fx = openFixture();
  try {
    const tables = new Set(fx.handle.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name));
    const bad = [];
    for (const [name, sql] of Object.entries(STATEMENTS)) {
      const plan = planOf(fx, sql);
      const scan = plan.filter((d) => /^SCAN (\w+)/.test(d) && tables.has(/^SCAN (\w+)/.exec(d)[1]));
      if (scan.length) bad.push(`${name}: ${plan.join(" | ")}`);
    }
    assert.deepEqual(bad, []);
    for (const name of ["dueRows", "retryRows", "recheckRows"]) {
      const plan = planOf(fx, STATEMENTS[name]).join(" | ");
      assert.match(plan, /SEARCH context_text USING INDEX context_due \(state=\? AND next_at<\?\)/, name);
      assert.doesNotMatch(plan, /TEMP B-TREE/, `${name} needs no sort`);
    }
    assert.match(planOf(fx, STATEMENTS.settledOld).join(" | "), /context_settled/);
    assert.match(planOf(fx, STATEMENTS.finalFallbackOld).join(" | "), /SEARCH context_text USING INDEX context_due \(state=\? AND next_at<\?\)/);
    assert.match(planOf(fx, STATEMENTS.latestSeq).join(" | "), /item_event_item/);
    assert.match(planOf(fx, STATEMENTS.byKey).join(" | "), /SEARCH context_text USING INDEX sqlite_autoindex_context_text_\d \(key=\?\)/);
  } finally { fx.close(); }
});

test("A9.3 the context modules import no job store, routines store or opencode database", () => {
  for (const f of ["contextText.mjs", "contextSchema.mjs", "contextOutput.mjs", "contextFacts.mjs", "contextPrompt.mjs", "contextAsk.mjs", "contextWiring.mjs"]) {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
    const imports = [...src.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]);
    assert.deepEqual(imports.filter((m) => /delegate|routines|opencodeDb|dbTasks|jsonStore/.test(m)), [], `${f} imports`);
  }
});
