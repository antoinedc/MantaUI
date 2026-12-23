// Run on the task's machine as the worker's user: the engine's own records of a session and every subagent below it, as it has them.
import { writeFileSync } from "node:fs";
import { createEngine } from "/opt/manta/src/worker/engine.mjs";

const [sessionId, out] = process.argv.slice(2);
const home = "/home/manta-worker";
const engine = createEngine({ binary: "/opt/opencode/opencode", env: { HOME: home, PATH: process.env.PATH }, cwd: home, logFile: "/tmp/export.log" });
if (!(await engine.attach())) throw new Error("the engine does not answer");
const { sessions } = await engine.state(sessionId);
const all = {};
for (const id of sessions) all[id] = (await engine.records(id)).map((r) => r.record);
writeFileSync(out, JSON.stringify(all));
