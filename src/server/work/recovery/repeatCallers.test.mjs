// "No automatic repeat happens without a yes from the gate" (failed-tasks design §13): every place in the server that can start work
// again by itself is listed here with what keeps it behind the gate. A new one fails this test until it is listed.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../..", import.meta.url));
const sources = readdirSync(SERVER, { recursive: true })
  .filter((f) => f.endsWith(".mjs") && !/\.(test|e2e)\.mjs$/.test(f) && !f.includes("node_modules") && !/fixtures/.test(f))
  .map((f) => [relative(SERVER, join(SERVER, f)), readFileSync(join(SERVER, f), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "")]);

const CALLERS = [
  { what: "the restart Resume", call: /\bautoResume\(/, files: ["delegate.mjs"], guard: /mayRepeat\(\{ jobId: live\.id, how: offBox\(live\) \? "retry" : "resume" \}\)[\s\S]{0,600}deps\.autoResume\(/ },
  { what: "the box's own Resume", call: /\bresumeAfterRestart\(/, files: ["index.mjs"], guard: /autoResume: async \(job, \{ cut, sent \}\)/ },
  { what: "the tracker's dispatcher (retries, limit waits)", call: /\blaunchRow\(/, files: ["tracker/engine.mjs"], guard: /await repeatAllowed\(row\)\)\) continue;\s*const claim = claimRow\(row\.id\);[\s\S]{0,200}launchRow\(claim\)/ },
  { what: "a headless routine run's resume", call: /\bsendCutRunResume\(/, files: ["routines.mjs"], guard: /await mayRepeat\(\{ jobId: run\.id, how: "resume"[\s\S]{0,900}await sendCutRunResume\(\{ \.\.\.run, resume \}\)/ },
  { what: "the recovery engine's own retry", call: /\bcreateRecoveryEngine\(/, files: ["work/recovery/engine.mjs", "index.mjs"], guard: /export function createRecoveryEngine[\s\S]*const may = await allowed\([\s\S]{0,600}await startAgain\(row, jobs, \{ note:|createRecoveryEngine\(\{[\s\S]{0,300}gate: await repeatGateLater/ },
  { what: "the chat supervisor's wake", call: /\bcreateChatSupervisor\(/, files: ["chatSupervisor.mjs", "index.mjs"], guard: /createChatSupervisor\(\{\s*isSupervised: createIsSupervised\(|export function createChatSupervisor/ },
];

for (const c of CALLERS) {
  test(`${c.what} is behind the gate`, () => {
    const found = sources.filter(([, text]) => c.call.test(text)).map(([file]) => file).sort();
    assert.deepEqual(found, [...c.files].sort());
    for (const [file, text] of sources) if (found.includes(file)) assert.match(text, c.guard, file);
  });
}

// (that the job engine honours it: delegateRemote.test.mjs)
test("a resume recovery asks for stays where the run was", () => {
  const index = sources.find(([file]) => file === "index.mjs")[1];
  assert.match(index, /resume: async \(job, \{ prompt, model \} = \{\}\) =>\s*must\(await delegateEngine\.continueJob\(job\.id, \{[^}]*stayOnBox: true/);
});
