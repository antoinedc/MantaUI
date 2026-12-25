// A follow-up round of a task whose kept machine is on Freestyle, with the test switch on and a server added: where does it go?
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "../../../../../src/coordinator/runs/ownPlugin.mjs";
const dir = mkdtempSync(join(tmpdir(), "manta-fu-"));
const create = ({ provider }) => ({
  records: () => (provider ? {} : { "job:1": { runKey: "job:1", state: "paused", keep: true } }),
  holds: (job) => !provider && job === "job",
  admit: () => (console.log("round 2 is given to:", provider ? "the user's server (a new workspace)" : "Freestyle (its kept machine)"), null),
  worker() {}, stop() {},
});
const plugin = createPlugin({ core: {}, store: {}, events: {}, create, log() {}, config: { machines: { box: "b", stateFile: join(dir, "m.json"), releaseRoot: dir, settings: {}, own: { servers: [{ id: "s1", address: "https://box.example" }] } } } });
plugin.admit({ jobId: "job", attempt: 2, params: {}, server: { id: "s1", address: "https://box.example" } }); // remoteJobs.nextRound sends `server` whenever one is reachable
plugin.stop();
rmSync(dir, { recursive: true });
