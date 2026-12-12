#!/usr/bin/env node
// What each instruction surface costs BEFORE the user types anything, baseline vs revised, plus what is on offer from loading
// fewer tools. No model call, no network: sizes only, in UTF-8 bytes and "tokens" = bytes / 4 (the convention of
// src/server/contextReport.mjs: a tokenizer is a dependency for a number only used to compare).
//
//   node --experimental-strip-types scripts/audit/unhobbling/measure-static.mjs   # markdown table
//   node --experimental-strip-types scripts/audit/unhobbling/measure-static.mjs --json
//
// Needs the repo's node_modules (the server modules import `yaml`). The flag lets node 22 load the plugin's .ts tool files;
// without it the tool-definition row is left out.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { guidance, jobPrompt, leadBrief, ROOT } from "./variants.mjs";

const bytes = (s) => Buffer.byteLength(s, "utf-8");
const tok = (b) => Math.round(b / 4);
const row = (surface, base, rev) => ({ surface, baseBytes: base, revBytes: rev, baseTok: tok(base), revTok: rev == null ? null : tok(rev), change: rev == null ? null : (rev - base) / base });

const rows = [];
rows.push(row("GUIDANCE.md (synced into every box's global AGENTS.md)", bytes(guidance("baseline")), bytes(guidance("revised"))));
for (const team of [["dev"], ["dev", "architect", "seo"]]) {
  rows.push(row(`lead brief, team ${team.join("+")} (every led chat)`, bytes(leadBrief("baseline", team)), bytes(leadBrief("revised", team))));
}
const jobArgs = { prompt: "x", worktree: "/wt", branch: "job/x", ceilingMs: 4 * 3600_000 };
rows.push(row("job opening prompt boilerplate (per background job, task text excluded)", bytes(jobPrompt("baseline", jobArgs)) - 1, bytes(jobPrompt("revised", jobArgs)) - 1));

// the repo's own AGENTS.md: loaded into every agent session that works in this repository
const agentsMd = readFileSync(join(ROOT, "AGENTS.md"), "utf-8");
const sections = agentsMd.split(/^(?=## )/m);
rows.push(row("repo AGENTS.md (every agent session working in this repo; no revision proposed here, see report F-02)", bytes(agentsMd), null));

// tool definitions: every registered tool rides every request of every session
let tools = null;
if (process.execArgv.includes("--experimental-strip-types")) {
  const dir = new URL(`file://${join(ROOT, "docs", "opencode-plugins-v2", "manta", "tools")}/`);
  const defs = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".ts") || f === "index.ts") continue;
    const m = await import(new URL(f, dir).href);
    for (const t of m.tools ?? (m.createTools ? Object.values(m.createTools(async () => ({}))) : [])) {
      defs.push({ name: t.name, bytes: bytes(String(t.description ?? "")) + bytes(JSON.stringify(t.input ?? {})) });
    }
  }
  const sum = (re) => defs.filter((d) => re.test(d.name)).reduce((a, d) => a + d.bytes, 0);
  const total = defs.reduce((a, d) => a + d.bytes, 0);
  tools = {
    count: defs.length,
    total,
    architectOnly: sum(/^(agent_propose|agent_trial|agent_trial_wait|agent_trial_read|agent_read|skills_installed|agent_change)$/),
    cto: sum(/^(cto|cto_fact|cto_verdict|send_to_cto)$/),
  };
  rows.push(row(`tool definitions, all ${tools.count} tools (descriptions + schemas; every session)`, total, null));
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ rows, tools, agentsMdSections: sections.length }, null, 2));
  process.exit(0);
}
const kb = (b) => `${(b / 1024).toFixed(1)} KB`;
console.log("| surface | baseline | ≈tokens | revised | ≈tokens | change |");
console.log("|---|---|---|---|---|---|");
for (const r of rows) {
  console.log(`| ${r.surface} | ${kb(r.baseBytes)} | ${r.baseTok.toLocaleString("en")} | ${r.revBytes == null ? "—" : kb(r.revBytes)} | ${r.revTok == null ? "—" : r.revTok.toLocaleString("en")} | ${r.change == null ? "—" : `${(r.change * 100).toFixed(0)}%`} |`);
}
if (tools) {
  console.log(`\nTools loaded for every session but used by one kind of session: Architect-only ${kb(tools.architectOnly)} (${((tools.architectOnly / tools.total) * 100).toFixed(0)}% of the tool bytes), CTO ${kb(tools.cto)} (${((tools.cto / tools.total) * 100).toFixed(0)}%).`);
}
