// preload.mjs — `node --import` hook for the sandboxed manta-server (see harness.mjs).
//
// 1. Refuses to run unless the process's HOME and state home are INSIDE the throwaway root
//    (MANTA_CONTRACT_ROOT): a misconfigured launch must fail here, not write the real ~/.manta.
// 2. Points the server's opencode client at the sandbox opencode (it otherwise talks to 127.0.0.1:4096,
//    the box's live opencode). This is the same seam scripts/opencode-v2/c1-smoke.mjs uses
//    (`_setApiBase`); no server code changes.

import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { sep } from "node:path";

const root = process.env.MANTA_CONTRACT_ROOT;
if (!root) throw new Error("contract preload: MANTA_CONTRACT_ROOT is not set — refusing to start a server outside the sandbox");
const real = realpathSync(root) + sep;
const inside = (p) => {
  try {
    return realpathSync(p) + sep;
  } catch {
    return String(p) + sep;
  }
};
for (const [what, p] of [["os.homedir()", homedir()], ["MANTA_STATE_HOME", process.env.MANTA_STATE_HOME ?? ""]]) {
  if (!p || !inside(p).startsWith(real)) throw new Error(`contract preload: ${what} (${p}) is outside the sandbox root ${root} — refusing to start`);
}
const url = process.env.MANTA_CONTRACT_OPENCODE_URL;
if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || /:(4096|8787)$/.test(url)) {
  throw new Error(`contract preload: MANTA_CONTRACT_OPENCODE_URL must be a sandbox opencode on a free loopback port (got ${url})`);
}
const oc = await import("../../../src/server/opencode.mjs");
oc._setApiBase(url);
