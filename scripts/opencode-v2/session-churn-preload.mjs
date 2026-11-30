// Preload for scripts/opencode-v2/session-churn.mjs — `node --expose-gc --import <this> src/server/index.mjs`.
//
// Runs the REAL manta-server entry against a SANDBOX opencode: it points the opencode client at the sandbox
// (`_setApiBase`; the password comes from MANTA_OPENCODE_PASSWORD) and opens a loopback side port that answers
// memory probes, so the harness can measure what the server RETAINS (heap after a forced GC) and take heap
// snapshots on demand. Test/diagnostic only — nothing in production loads this.

import { createServer } from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { basename } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { writeHeapSnapshot } from "node:v8";
import { isMainThread } from "node:worker_threads";
import { _setApiBase } from "../../src/server/opencode.mjs";

// The server's db workers inherit `--import`; only the main thread points at the sandbox and listens.
if (isMainThread) {
  const url = process.env.CHURN_OC_URL;
  const port = Number(process.env.CHURN_PROBE_PORT);
  if (!url || !port) throw new Error("session-churn-preload needs CHURN_OC_URL and CHURN_PROBE_PORT");
  if (/:(4096|8787)\b/.test(url)) throw new Error("refusing to point at a live port");
  _setApiBase(url);

  // Count and size the writes the server makes to its own stores (basename without the temp suffix): which store is
  // rewritten how often, and how big, while sessions churn.
  const writes = {};
  const note = (path, bytes) => {
    const name = basename(String(path)).replace(/\.tmp-.*$/, "");
    const w = (writes[name] ??= { n: 0, bytes: 0 });
    w.n++;
    w.bytes += bytes;
  };
  const size = (d) => (typeof d === "string" ? d.length : (d?.byteLength ?? 0));
  for (const [obj, key] of [[fsp, "writeFile"], [fsp, "appendFile"], [fs, "writeFileSync"], [fs, "appendFileSync"]]) {
    const orig = obj[key];
    obj[key] = function (path, data, ...rest) {
      try { note(path, size(data)); } catch { /* counting only */ }
      return orig.call(this, path, data, ...rest);
    };
  }

  syncBuiltinESMExports(); // named `import { writeFile } from "node:fs/promises"` bindings see the wrappers

  createServer((req, res) => {
    const path = req.url ?? "/";
    if (path.startsWith("/mem")) {
      if (!path.includes("nogc")) {
        globalThis.gc?.();
        globalThis.gc?.();
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(process.memoryUsage()));
      return;
    }
    if (path.startsWith("/writes")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(writes));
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
}
