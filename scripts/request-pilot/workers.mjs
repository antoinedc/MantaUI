import { execFile } from "node:child_process";
import { promisify } from "node:util";
export async function identity(pid) {
  if (!Number.isInteger(pid) || pid < 1) throw new Error("Invalid fixture process identity");
  try { process.kill(pid, 0); } catch (e) { if (e.code === "ESRCH") return null; throw e; }
  try { return (await promisify(execFile)("ps", ["-p", String(pid), "-o", "lstart="], { timeout: 2000, maxBuffer: 1024 })).stdout.trim() || null; }
  catch (e) { if (e.code === 1) return null; throw e; }
}
export async function alive(worker) {
  if (!worker?.pid) return false;
  const observed = await identity(worker.pid);
  return observed !== null && (!worker.started || observed === worker.started);
}
