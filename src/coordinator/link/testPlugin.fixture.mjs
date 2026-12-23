// Test fixture standing in for unit D: an engine route that makes a worker for a run, mints its code and offers the run.
import { readJson } from "./common.mjs";

export function createPlugin({ core, gateway }) {
  return {
    async engine(req, res) {
      const { workerId, jobId } = await readJson(req);
      core.addWorker({ id: workerId, kind: "freestyle-task", jobId });
      res.end(JSON.stringify(gateway.mintEnrol({ workerId })));
    },
  };
}
