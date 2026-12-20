import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CAPTURE_LIMITS, createCpuProfileRoute, parseCaptureRequest } from "./cpuProfileRoute.mjs";

test("parseCaptureRequest: seconds 1-300, interval 250-10000 (default 1000); anything else says what is allowed", () => {
  assert.deepEqual(parseCaptureRequest({ seconds: 60 }), { ok: true, seconds: 60, intervalUs: 1000 });
  assert.deepEqual(parseCaptureRequest({ seconds: 1, intervalUs: 250 }), { ok: true, seconds: 1, intervalUs: 250 });
  assert.deepEqual(parseCaptureRequest({ seconds: 300, intervalUs: 10_000 }), { ok: true, seconds: 300, intervalUs: 10_000 });
  assert.deepEqual(CAPTURE_LIMITS, { minSeconds: 1, maxSeconds: 300, minIntervalUs: 250, maxIntervalUs: 10_000, defaultIntervalUs: 1000 });
  for (const bad of [null, [], "x", {}, { seconds: 0 }, { seconds: 301 }, { seconds: "60" }, { seconds: NaN }]) {
    assert.match(parseCaptureRequest(bad).error, /^(seconds must be a number from 1 to 300|body must be a JSON object)/, JSON.stringify(bad));
  }
  for (const bad of [249, 10_001, 1000.5, "1000", null]) {
    assert.match(parseCaptureRequest({ seconds: 5, intervalUs: bad }).error, /^intervalUs must be a whole number from 250 to 10000$/, String(bad));
  }
});

function build({ capture, list, jsonError, body }) {
  const out = { status: null, body: null };
  const respondJson = (_res, status, b) => { out.status = status; out.body = b; };
  const warns = [];
  const route = createCpuProfileRoute({
    capture,
    list,
    dir: "/big/cpu-profiles",
    readJsonBody: async () => { if (jsonError) throw new SyntaxError(jsonError); return body; },
    respondJson,
    warn: (...a) => warns.push(a.join(" ")),
  });
  return { out, warns, go: async (method, path) => ({ handled: await route({ method }, {}, new URL(`http://box${path}`)), ...out }) };
}

test("POST /api/diagnostics/cpu-profile waits for the capture and answers {file, bytes, line}; the worker gets the parsed numbers", async () => {
  const seen = [];
  const t = build({ body: { seconds: 2 }, capture: async (r) => { seen.push(r); return { file: "/big/cpu-profiles/cpu-x.cpuprofile", bytes: 9, line: "L" }; } });
  const r = await t.go("POST", "/api/diagnostics/cpu-profile");
  assert.deepEqual([r.handled, r.status, r.body], [true, 200, { file: "/big/cpu-profiles/cpu-x.cpuprofile", bytes: 9, line: "L" }]);
  assert.deepEqual(seen, [{ seconds: 2, intervalUs: 1000 }]);
});

test("the capture route: busy is a 409 with what is running; bad input is a 400 and starts nothing; a failure is a 500 saying what failed", async () => {
  let called = 0;
  const busy = build({ body: { seconds: 5 }, capture: async () => ({ busy: true, current: { kind: "freeze", forMs: 1800 } }) });
  const b = await busy.go("POST", "/api/diagnostics/cpu-profile");
  assert.deepEqual([b.status, b.body], [409, { error: "busy", current: { kind: "freeze", forMs: 1800 } }]);

  const bad = build({ body: { seconds: 999 }, capture: async () => { called++; return {}; } });
  assert.equal((await bad.go("POST", "/api/diagnostics/cpu-profile")).status, 400);
  const badJson = build({ jsonError: "Unexpected token", capture: async () => { called++; return {}; } });
  const bj = await badJson.go("POST", "/api/diagnostics/cpu-profile");
  assert.equal(bj.status, 400);
  assert.match(bj.body.error, /invalid JSON body: Unexpected token/);
  assert.equal(called, 0);

  const failing = build({ body: { seconds: 5 }, capture: async () => { throw new Error("the CPU profiler is off (MANTA_BLOCK_PROFILER=off)"); } });
  const f = await failing.go("POST", "/api/diagnostics/cpu-profile");
  assert.deepEqual([f.status, f.body], [500, { error: "the CPU profiler is off (MANTA_BLOCK_PROFILER=off)" }]);
  assert.equal(failing.warns.length, 1);
});

test("GET /api/diagnostics/cpu-profiles lists the files with the folder; wrong methods are 405; other paths are not handled", async () => {
  const files = [{ name: "cpu-a.cpuprofile", size: 3, mtime: "2026-12-20T00:00:00.000Z" }];
  const t = build({ list: async () => files, capture: async () => ({}) });
  const r = await t.go("GET", "/api/diagnostics/cpu-profiles");
  assert.deepEqual([r.handled, r.status, r.body], [true, 200, { dir: "/big/cpu-profiles", files }]);
  assert.equal((await t.go("POST", "/api/diagnostics/cpu-profiles")).status, 405);
  assert.equal((await t.go("GET", "/api/diagnostics/cpu-profile")).status, 405);
  const other = await build({ capture: async () => ({}) }).go("POST", "/api/diagnostics/ios");
  assert.equal(other.handled, false);
  const broken = build({ list: async () => { throw new Error("EACCES"); }, capture: async () => ({}) });
  assert.deepEqual([(await broken.go("GET", "/api/diagnostics/cpu-profiles")).status], [500]);
});

test("wiring: index.mjs mounts the route behind the /api gate, with the live profiler's capture and the same folder the profiler writes to", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  assert.match(index, /import \{ createCpuProfileRoute \} from "\.\/cpuProfileRoute\.mjs"/);
  assert.match(index, /const stopBlockProfiler = startBlockProfiler\(\{ dir: cpuProfileDir \}\)/);
  assert.match(index, /createCpuProfileRoute\(\{ capture: \(r\) => stopBlockProfiler\.capture\(r\), list: \(\) => listProfiles\(cpuProfileDir\), dir: cpuProfileDir,/);
  const gate = index.indexOf("/api/diagnostics/ios");
  assert.ok(gate > 0 && index.indexOf("await cpuProfileRoute(req, res, url)") > gate, "mounted next to the other diagnostics route, inside the /api handler");
});
