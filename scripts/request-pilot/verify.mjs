// Distinct verifier process. No caller-supplied program/URL/check list.
import { readFile } from "node:fs/promises";
import { writeFile, rename } from "node:fs/promises";
import { identity } from "./workers.mjs";
import { PLAN, verifyHtml, sha256 } from "./fixture.mjs";
const root = process.argv[2];
const runId = process.argv[3];
if (!/^verify_[a-f0-9-]+$/.test(runId ?? "")) throw new Error("A registered independent verifier run is required");
const runPath = `${root}/${runId}.json`;
const run = JSON.parse(await readFile(runPath, "utf8"));
if (run.state !== "prepared" || run.runId !== runId) throw new Error("The verifier run isn't reserved");
run.state = "running"; run.worker = { pid: process.pid, started: await identity(process.pid) };
await writeFile(`${runPath}.tmp`, JSON.stringify(run), { mode: 0o600 }); await rename(`${runPath}.tmp`, runPath);
const descriptor = JSON.parse(await readFile(`${root}/descriptor.json`, "utf8"));
if (descriptor.environment !== "test" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(descriptor.baseUrl) || descriptor.planHash !== PLAN.hash) throw new Error("Unregistered or changed fixture plan");
async function manifest() {
  const res = await fetch(`${descriptor.baseUrl}/version`, { redirect: "error", signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error("The test target manifest is unavailable");
  return res.json();
}
const observations = [];
for (const criterionId of PLAN.criterionIds) {
  const beforeManifest = await manifest();
  const res = await fetch(`${descriptor.baseUrl}/`, { redirect: "error", signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error("The running fixture HTML is unavailable");
  const html = await res.text();
  if (sha256(html) !== beforeManifest.artifactSha256) throw new Error("The running HTML changed");
  const run = verifyHtml(html);
  const observation = run.observations.find((o) => o.criterionId === criterionId);
  observations.push({ ...observation, beforeManifest, afterManifest: await manifest(), outputSha256: sha256(JSON.stringify(observation.actual)) });
}
const result = { planHash: PLAN.hash, harnessHash: PLAN.harnessHash, expectedDatasetHash: PLAN.expectedDatasetHash, observations, finalManifest: await manifest(), result: observations.every((o) => o.result === "passed") ? "passed" : "failed", actor: "fixture-verifier", pid: process.pid };
await writeFile(`${runPath}.tmp`, JSON.stringify({ ...run, state: "completed", completedAt: Date.now(), result }), { mode: 0o600 }); await rename(`${runPath}.tmp`, runPath);
process.stdout.write(JSON.stringify(result));
