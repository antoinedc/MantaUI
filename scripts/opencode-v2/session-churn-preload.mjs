// Preload for scripts/opencode-v2/session-churn.mjs — `node --expose-gc --import <this> src/server/index.mjs`.
//
// Runs the REAL manta-server entry against a SANDBOX opencode: it points the opencode client at the sandbox
// (`_setApiBase`; the password comes from MANTA_OPENCODE_PASSWORD) and opens a loopback side port that answers
// memory probes, so the harness can measure what the server RETAINS (heap after a forced GC) and take heap
// snapshots on demand. Test/diagnostic only — nothing in production loads this.

import { createServer } from "node:http";
import { writeHeapSnapshot } from "node:v8";
import { _setApiBase } from "../../src/server/opencode.mjs";

const url = process.env.CHURN_OC_URL;
const port = Number(process.env.CHURN_PROBE_PORT);
if (!url || !port) throw new Error("session-churn-preload needs CHURN_OC_URL and CHURN_PROBE_PORT");
if (/:(4096|8787)\b/.test(url)) throw new Error("refusing to point at a live port");
_setApiBase(url);

createServer((req, res) => {
  const path = req.url ?? "/";
  if (path.startsWith("/mem")) {
    globalThis.gc?.();
    globalThis.gc?.();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(process.memoryUsage()));
    return;
  }
  if (path.startsWith("/snap")) {
    globalThis.gc?.();
    const file = new URL(`http://x${path}`).searchParams.get("file");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ file: writeHeapSnapshot(file) }));
    return;
  }
  res.statusCode = 404;
  res.end();
}).listen(port, "127.0.0.1").unref();
