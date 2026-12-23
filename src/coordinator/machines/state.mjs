// The one file this folder keeps: task machines, the spend ledger and the project snapshots. Written before the thing it describes
// is created, atomically and synchronously (a few KB). No credential, enrol code or login is ever put in it.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function openState(file) {
  let data = { machines: {}, builds: {}, snapshots: {}, days: {} };
  try {
    data = { ...data, ...JSON.parse(readFileSync(file, "utf8")) };
  } catch (e) {
    // a file that is there but unreadable must stop us: going on with an empty one would delete every machine as unknown
    if (e.code !== "ENOENT") throw new Error(`can't read the machines file ${file}: ${e.message}`);
  }
  return {
    data,
    save() {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    },
    /** Everything being billed now. */
    openRuns: () => [...Object.values(data.machines), ...Object.values(data.builds)].map((r) => r.billing).filter(Boolean),
  };
}
