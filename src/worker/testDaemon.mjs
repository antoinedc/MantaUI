// Test support, not API: the daemon with the scripted engine as a process of its own, so a test can kill it (SIGKILL) at a step.
// DIR profile folder · HOME_DIR the agent's home · ENGINE the engine's file · KILL_AT the step to die at, once.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startWorker } from "./index.mjs";
import { fakeEngine, fakeRunner } from "./testRunner.mjs";

const { DIR, HOME_DIR, ENGINE, KILL_AT } = process.env;
const marker = join(HOME_DIR, `killed-at-${KILL_AT}`);
const worker = startWorker({
  dir: DIR,
  home: HOME_DIR,
  loopbackPort: 0,
  pollMs: 200,
  createEngine: fakeEngine(ENGINE),
  createRunner: fakeRunner({
    at(step) {
      if (step !== KILL_AT || existsSync(marker)) return;
      writeFileSync(marker, "1");
      process.kill(process.pid, "SIGKILL");
    },
  }),
});
process.exitCode = await worker.done;
