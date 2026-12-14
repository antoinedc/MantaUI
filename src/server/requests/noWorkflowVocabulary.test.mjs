// Tracking records plain facts; the team and its process are the user's. This fails when workflow vocabulary or agent-name logic comes
// back into the code that tracks requests (spec 2026-12-05 AC-6). Tests and the schema 3 migration (it reads what older versions wrote)
// are the only exceptions, and it says why.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const EXEMPT = new Set([
  "src/server/requests/schema3.mjs", // reads the kinds older versions wrote in order to convert them
]);
function sources() {
  const out = [];
  for (const dir of ["src/server/requests", "src/renderer/requests", "docs/opencode-plugins-v2/manta/tools/requests.ts", "src/server/tracker", "docs/opencode-plugins-v2/manta/tools/tracker.ts", "src/server/topics"]) {
    const walk = (rel) => {
      let entries;
      try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { out.push(rel); return; }
      for (const e of entries) {
        const next = `${rel}/${e.name}`;
        if (e.isDirectory()) { if (e.name !== "fixtures") walk(next); }
        else if (/\.(mjs|ts|tsx|css)$/.test(e.name) && !/\.test(-support)?\./.test(e.name) && !EXEMPT.has(next)) out.push(next);
      }
    };
    walk(dir);
  }
  return out;
}
// Vocabulary of a built-in process: review, verdicts, phases, delivery gates. (The word "verified" is about a verified call and stays allowed.)
const WORKFLOW = /\b(review\w*|verdict\w*|approved|changes[-_ ]required|resolvedFinding\w*|findingEvidence\w*|reviewing|fixing|deployed|deployment|phase|fixture)\b/i;
// A comparison that treats an agent by what it is called or by who wrote what.
const AGENT_LOGIC = [/\bagent\b\s*[!=]==/, /[!=]==\s*[\w.?]*\.agent\b/, /\.agent\)?\.(includes|match|startsWith|endsWith|test)\(/, /\b(callerAgent|agentName)\b\s*[!=]==/];

test("no code that tracks requests carries a workflow word or reads an agent's name", () => {
  const files = sources();
  assert.ok(files.length > 20, "the scan found the tracking code");
  assert.ok(files.some((f) => f.startsWith("src/server/tracker/") && f.endsWith("engine.mjs")), "the scan covers the work-item tracker (labels and links are a project's data, never product code)");
  assert.ok(files.some((f) => f.startsWith("src/server/topics/") && f.endsWith("migration.mjs")), "the scan covers the topic planner (topics record facts, never a process)");
  const hits = [];
  for (const file of files) {
    readFileSync(join(root, file), "utf8").split("\n").forEach((line, i) => {
      if (WORKFLOW.test(line)) hits.push(`${file}:${i + 1} workflow word: ${line.trim().slice(0, 100)}`);
      if (AGENT_LOGIC.some((re) => re.test(line))) hits.push(`${file}:${i + 1} agent-name logic: ${line.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(hits, []);
});

test("the scan itself catches what it is for", () => {
  assert.match("if (agent.slug === \"reviewer\") return", WORKFLOW);
  assert.ok(AGENT_LOGIC.some((re) => re.test("if (job.agent === 'qa') x")));
  assert.ok(AGENT_LOGIC.some((re) => re.test("producer.agent === reviewer.agent")));
  assert.doesNotMatch("a verified call with an agent name shown as given", WORKFLOW);
});
