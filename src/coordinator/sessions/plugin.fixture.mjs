// Test fixture standing in for the machines plugin: it has no engine route. When asked, it makes a
// machine and leaves its enrol code in a file.
import { existsSync, writeFileSync } from "node:fs";

export function createPlugin({ core, gateway, config: { enrol } }) {
  if (enrol && !existsSync(enrol.file)) {
    core.addWorker({ id: enrol.workerId, kind: "freestyle-task", jobId: enrol.jobId });
    writeFileSync(enrol.file, gateway.mintEnrol({ workerId: enrol.workerId }).code);
  }
  return {};
}
