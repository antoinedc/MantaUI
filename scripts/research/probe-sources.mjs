#!/usr/bin/env node
// probe-sources.mjs — the weekly source-health probe: one generic query per built-in research source, through the real network transport
// and the real adapters, printing each source's status and a verdict (see src/server/research/probe.mjs). Run by hand, before a release, and
// weekly by a routine on the box:
//
//   node scripts/research/probe-sources.mjs [--json] [--only hn,youtube]
//
// Exit code 0 when every source is ok (or blocked where that is by design), 1 when any needs attention, 2 when the probe itself couldn't run.
// Nothing is stored (a throwaway folder is removed at the end), no secret is read (GitHub is probed without a token), and no agent session is
// involved. The queries are generic public ones, so the outside-query check is skipped; the requests still go through the guarded transport.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createResearchEngine } from "../../src/server/research.mjs";
import { CHECKS, runProbe, formatReport, exitCodeOf } from "../../src/server/research/probe.mjs";

const args = process.argv.slice(2);
const json = args.includes("--json");
const onlyIndex = args.indexOf("--only");
const only = onlyIndex >= 0 && args[onlyIndex + 1] ? args[onlyIndex + 1].split(",").map((s) => s.trim()).filter(Boolean) : null;
if (only && !CHECKS.some((c) => only.includes(c.id) || only.includes(c.source))) {
  console.error(`No check matches --only ${only.join(",")}. Checks: ${CHECKS.map((c) => c.id).join(", ")}`);
  process.exit(2);
}

const dir = await mkdtemp(join(tmpdir(), "research-probe-"));
try {
  const engine = createResearchEngine({
    bind: async (b) => ({ childSessionID: b.sessionID || "probe" }),
    root: join(dir, "research"),
    outside: { check: async () => ({ ok: true }) },
    loadSecretsStrict: async () => [],
    log: { warn: (m) => console.error(m), info: () => {} },
  });
  const results = await runProbe({ engine, only });
  console.log(json ? JSON.stringify({ at: new Date().toISOString(), results }, null, 2) : formatReport(results));
  process.exitCode = exitCodeOf(results);
} catch (e) {
  console.error(`The probe couldn't run: ${e?.message ?? e}`);
  process.exitCode = 2;
} finally {
  await rm(dir, { recursive: true, force: true });
}
