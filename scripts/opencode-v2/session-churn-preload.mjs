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
import inspector from "node:inspector";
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

  // The same for READS: a store parsed on every tick or event costs main-thread time and garbage even when nothing is written.
  const reads = {};
  const noteRead = (path, bytes) => {
    const name = basename(String(path)).replace(/\.tmp-.*$/, "");
    const r = (reads[name] ??= { n: 0, bytes: 0 });
    r.n++;
    r.bytes += bytes;
  };
  // CHURN_TRACE_READS=<basename[,basename]>: also count WHO reads those files (the first src/ frames of the call stack).
  const traced = new Set((process.env.CHURN_TRACE_READS ?? "").split(",").filter(Boolean));
  const readSites = {};
  const noteSite = (path, bytes) => {
    const name = basename(String(path));
    if (!traced.has(name)) return;
    const frames = String(new Error().stack).split("\n").slice(2).filter((l) => l.includes("/src/") && !l.includes("session-churn")).slice(0, 4)
      .map((l) => l.trim().replace(/^at /, "").replace(/\(?file:\/\/[^)]*?\/src\//, "(").replace(/^file:\/\/.*?\/src\//, ""));
    const key = `${name} <- ${frames.join(" <- ")}`;
    const e = (readSites[key] ??= { n: 0, bytes: 0 });
    e.n++;
    e.bytes += bytes;
  };
  const origReadSync = fs.readFileSync;
  fs.readFileSync = function (path, ...rest) {
    const out = origReadSync.call(this, path, ...rest);
    try { if (typeof path === "string" || path instanceof URL) { noteRead(path, out?.length ?? 0); noteSite(path, out?.length ?? 0); } } catch { /* counting only */ }
    return out;
  };
  const origRead = fsp.readFile;
  fsp.readFile = function (path, ...rest) {
    return origRead.call(this, path, ...rest).then((out) => {
      try { if (typeof path === "string" || path instanceof URL) { noteRead(path, out?.length ?? 0); noteSite(path, out?.length ?? 0); } } catch { /* counting only */ }
      return out;
    });
  };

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
    if (path.startsWith("/readsites")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(readSites));
      return;
    }
    if (path.startsWith("/reads")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reads));
      return;
    }
    if (path.startsWith("/writes")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(writes));
      return;
    }
    if (path.startsWith("/profile")) {
      // A CPU profile of THIS (main) thread for ?ms=N milliseconds, written to ?file= (the inspector in-process: same data as attaching to
      // a live server with SIGUSR1, without a debugger port). Summarise it with cpuprofile-summary.mjs.
      const q = new URL(`http://x${path}`).searchParams;
      const ms = Number(q.get("ms") ?? 25_000);
      const file = q.get("file");
      const session = new inspector.Session();
      session.connect();
      const post = (method, params) => new Promise((ok, fail) => session.post(method, params, (e, r) => (e ? fail(e) : ok(r))));
      (async () => {
        await post("Profiler.enable");
        await post("Profiler.setSamplingInterval", { interval: 1000 });
        await post("Profiler.start");
        await new Promise((r) => setTimeout(r, ms));
        const { profile } = await post("Profiler.stop");
        session.disconnect();
        fs.writeFileSync(file, JSON.stringify(profile));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ file }));
      })().catch((e) => {
        res.statusCode = 500;
        res.end(String(e?.message ?? e));
      });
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
