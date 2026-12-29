import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");

test("index.mjs starts the latency reporter and the freeze profiler once, at boot", () => {
  assert.equal((index.match(/startLatencyReporter\(\)/g) ?? []).length, 1);
  assert.equal((index.match(/startBlockProfiler\(/g) ?? []).length, 1);
  assert.match(index, /const cpuProfileDir = resolveProfileDir\(process\.env, bootConfig\);\nconst stopBlockProfiler = startBlockProfiler\(\{ dir: cpuProfileDir \}\)/);
});

test("the HTTP entry records every request before any early return (CORS preflight, auth, routes)", () => {
  const entry = index.indexOf("const handleRequest = async (req, res) => {");
  const track = index.indexOf("trackHttpLatency(req, res, path);", entry);
  const firstReturn = index.indexOf("return;", entry);
  assert.ok(entry > 0 && track > entry, "trackHttpLatency is called in handleRequest");
  assert.ok(track < firstReturn, "and before the first return");
});

test("the hand-rolled sweeps that the spec names are timed", () => {
  for (const [file, label] of [["chatSupervisor", "chat-supervisor"], ["foreignResume", "foreign-resume"], ["stoppedReconcile", "stopped-reconcile"]]) {
    const src = readFileSync(new URL(`./${file}.mjs`, import.meta.url), "utf8");
    assert.match(src, new RegExp(`latency\\.time\\("poller", "${label}"`), file);
  }
  assert.match(index, /latency\.time\("poller", "sync-state"/);
});

test("both HTTP listeners run each request under its route's opencode source", () => {
  assert.match(index, /runAsRouteOcSource\(req\.method, req\.url, \(\) => handleRequest\(req, res\)\)/);
  assert.equal((index.match(/createServer\(httpDrain\.wrap\(handleRouted\)\)/g) ?? []).length, 2);
});
