// Fixed activation worker. The operator wrote this exact approved run before
// spawning us; agent-written stdout/JSON is never an activation receipt.
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { PLAN, sha256 } from "./fixture.mjs";
import { identity } from "./workers.mjs";
const [root, operationId] = process.argv.slice(2);
if (!/^op_[a-f0-9-]+$/.test(operationId)) throw new Error("Invalid fixture operation");
const path = join(root, `${operationId}.json`);
const run = JSON.parse(await readFile(path, "utf8"));
const desc = JSON.parse(await readFile(join(root, "descriptor.json"), "utf8"));
if (run.operationId !== operationId || run.approval !== "confirmed" || desc.environment !== "test" || desc.planHash !== PLAN.hash) throw new Error("This build/target operation has no human confirmation");
if (run.state === "completed") { process.stdout.write(JSON.stringify(run.receipt)); process.exit(0); }
if (run.state !== "approved") throw new Error("An uncertain activation must be reconciled, not re-executed");
run.state = "sending";
run.worker = { pid: process.pid, started: await identity(process.pid) };
await writeFile(`${path}.tmp`, JSON.stringify(run), { mode: 0o600 }); await rename(`${path}.tmp`, path);
let previous = null;
try { previous = JSON.parse(await readFile(join(root, "serving.json"), "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
const html = Buffer.from(run.html, "base64");
if (sha256(html) !== run.manifest.artifactSha256 || run.manifest.targetId !== desc.targetId) throw new Error("The approved build changed");
const manifest = { ...run.manifest, targetGeneration: (previous?.manifest.targetGeneration ?? 0) + 1 };
// Persist the intended tuple before swapping. Without a completed receipt,
// recovery keeps this run unknown rather than executing the swap again.
run.deployed = manifest;
await writeFile(`${path}.tmp`, JSON.stringify(run), { mode: 0o600 }); await rename(`${path}.tmp`, path);
await writeFile(join(root, "serving.json.tmp"), JSON.stringify({ manifest, html: run.html }), { mode: 0o600 });
await rename(join(root, "serving.json.tmp"), join(root, "serving.json"));
const receipt = { operationId, runnerRunId: run.runnerRunId, exitCode: 0, deployed: manifest, pid: process.pid };
run.state = "completed"; run.receipt = receipt;
await writeFile(`${path}.tmp`, JSON.stringify(run), { mode: 0o600 }); await rename(`${path}.tmp`, path);
process.stdout.write(JSON.stringify(receipt));
