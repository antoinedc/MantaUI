// Test fixture standing in for unit D: an engine route that makes a worker for a run, mints its code and offers the run; with `say`, it
// sends that text to the server as an event instead.
import { readJson } from "./common.mjs";

export function createPlugin({ core, gateway, events }) {
  return {
    capacity: (projectId, server) => ({ projectId, server }), // what it was asked
    async engine(req, res) {
      const { workerId, jobId, say } = await readJson(req);
      if (say) return void res.end(JSON.stringify(events.emit("conv", { text: say })));
      core.addWorker({ id: workerId, kind: "freestyle-task", jobId });
      res.end(JSON.stringify(gateway.mintEnrol({ workerId })));
    },
  };
}
