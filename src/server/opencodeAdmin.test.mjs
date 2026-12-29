// Tests for src/server/opencodeAdmin.mjs
//
// `exec` is injected so these never actually run systemctl.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  restartOpencode,
  runServerSelfUpdate,
  parseProgressLine,
  reloadOpencodeConfig,
  listOpencodeModels,
} from "./opencodeAdmin.mjs";
import { _setApiBase, _setOcTransport, getProviders } from "./opencode.mjs";
import { statePath } from "../shared/paths.mjs";

// A fake detached child that exits with `code` once the caller has attached
// its listeners. Shared because several cases differ ONLY in the exit code and
// what they assert afterwards — inlining it three times is what the
// duplication gate (rightly) flagged.
function exitingChild(code) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.unref = () => {};
  return () => {
    setImmediate(() => setTimeout(() => child.emit("exit", code), 0));
    return child;
  };
}

// The provider catalogue is cached on the box; the admin actions below must mark it
// stale. Observable effect: after priming it, the next getProviders() re-reads opencode
// (a second /api/provider) only when an action invalidated it.
async function primedCatalogue() {
  let reads = 0;
  const ok = (body) => Response.json(body);
  _setOcTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/provider") { reads += 1; return ok({ data: [{ id: "p", name: "P", activation: "enabled" }] }); }
    if (path === "/api/integration" || path === "/api/model") return ok({ data: [] });
    return ok({ data: null });
  });
  await getProviders();
  return { reads: () => reads, refetched: async () => { await getProviders(); return reads > 1; } };
}

// `failing` must leave the primed catalogue cached; `succeeding` must invalidate it.
async function assertInvalidatesOnSuccessOnly(failing, succeeding) {
  let cat = await primedCatalogue();
  await failing();
  assert.equal(await cat.refetched(), false, "a failed action leaves the cache alone");
  _setOcTransport(null);
  cat = await primedCatalogue();
  await succeeding();
  assert.equal(await cat.refetched(), true);
}

describe("restartOpencode", () => {
  afterEach(() => _setOcTransport(null));

  it("invalidates the cached provider catalogue on success only", async () => {
    await assertInvalidatesOnSuccessOnly(
      () => restartOpencode(async () => { throw new Error("nope"); }),
      () => restartOpencode(async () => ({ stdout: "", stderr: "" })),
    );
  });

  it("invokes systemctl --user restart opencode-serve with a fixed argv (no shell string)", async () => {
    const calls = [];
    const exec = async (cmd, args) => { calls.push({ cmd, args }); return { stdout: "", stderr: "" }; };
    const result = await restartOpencode(exec);
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "systemctl");
    assert.deepEqual(calls[0].args, ["--user", "restart", "opencode-serve"]);
  });

  it("returns ok:false with the error message when the command fails", async () => {
    const exec = async () => { throw new Error("Unit opencode-serve.service not found."); };
    const result = await restartOpencode(exec);
    assert.equal(result.ok, false);
    assert.equal(result.error, "Unit opencode-serve.service not found.");
  });

  it("never interpolates arguments into a single shell string", async () => {
    // Defense-in-depth regression guard: args must always be an array of
    // fixed literals, never a caller-influenced string that could carry
    // shell metacharacters. This function takes no external input at all,
    // so the array is always exactly these three literals.
    const calls = [];
    const exec = async (cmd, args) => { calls.push({ cmd, args }); };
    await restartOpencode(exec);
    for (const arg of calls[0].args) {
      assert.equal(typeof arg, "string");
    }
    assert.equal(calls[0].args.join(" "), "--user restart opencode-serve");
  });
});

// #335: the update restarts the server that started it, and launchd kills whatever is left in the server's process
// group. A real server stand-in leads its own group, starts an updater the way production does, and its group is killed.
describe("the updater outlives the server's process group", () => {
  async function waitFor(file) {
    for (let i = 0; i < 1000 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 20));
    return existsSync(file);
  }

  async function updaterSurvivesGroupKill(t, moduleName, call) {
    const dir = mkdtempSync(join(tmpdir(), "manta-updater-"));
    const [started, go, marker, script, server] = ["started", "go", "marker", "update.sh", "server.mjs"].map((n) => join(dir, n));
    // Waits for "go" (written after the kill), so the outcome never depends on timing; gives up after 10 s.
    writeFileSync(
      script,
      `#!/bin/sh\n: > "${started}"\ni=0\nwhile [ ! -e "${go}" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i + 1)); done\n[ -e "${go}" ] && : > "${marker}"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      server,
      `import * as m from ${JSON.stringify(new URL(moduleName, import.meta.url).href)};\nconst script = ${JSON.stringify(script)};\nsetInterval(() => {}, 1000);\nawait ${call};\n`,
    );
    const child = spawn(process.execPath, [server], { detached: true, stdio: "ignore" });
    t.after(() => {
      writeFileSync(go, ""); // releases an updater left waiting
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      rmSync(dir, { recursive: true, force: true });
    });
    assert.ok(await waitFor(started), "the updater never started");
    const exited = once(child, "exit");
    process.kill(-child.pid, "SIGKILL");
    await exited;
    writeFileSync(go, "");
    assert.ok(await waitFor(marker), "the updater was killed with the server's process group");
  }

  it("a box update (runServerSelfUpdate, default launcher)", async (t) => {
    await updaterSurvivesGroupKill(t, "./opencodeAdmin.mjs", "m.runServerSelfUpdate(script)");
  });

  it("a rollback re-install (runSelfUpdateTo)", async (t) => {
    await updaterSurvivesGroupKill(t, "./upgradeV2.mjs", 'm.runSelfUpdateTo({ script, sha: "abc1234" })');
  });
});

describe("runServerSelfUpdate", () => {
  // The injection here uses the callback-shaped execFile (not the
  // promisified one) because the production path needs the raw
  // ChildProcess handle to .unref() it. A quiet stub returns a fake child
  // with a fixed pid and a no-op unref (and NO exit/error emitters), so the
  // watch simply times out → ok:true. A scripted stub extends EventEmitter
  // and lets the test emit `exit`/`error` to exercise the early-failure path.
  function quietSpawn(records, pid = 4242) {
    return (cmd, args, opts) => {
      records.push({ cmd, args, opts });
      return { pid, unref() {} };
    };
  }

  it("spawns the script detached + unref'd with no argv (fire-and-forget)", async () => {
    const calls = [];
    const result = await runServerSelfUpdate("/abs/scripts/self-update.sh", quietSpawn(calls), {
      timeoutMs: 10,
    });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "/abs/scripts/self-update.sh");
    assert.deepEqual(calls[0].args, []);
    // detached:true is the load-bearing flag — without it the child would
    // keep the manta-server alive after the restart. stdio:"ignore" keeps
    // the script's stdout/stderr from blowing up manta-server's stdio.
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.stdio, "ignore");
  });

  it("returns ok:false with the error message when spawn throws (script missing, no exec bit)", async () => {
    const spawn = () => {
      throw new Error("spawn /abs/scripts/self-update.sh EACCES");
    };
    const result = await runServerSelfUpdate("/abs/scripts/self-update.sh", spawn, {
      timeoutMs: 10,
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, "spawn /abs/scripts/self-update.sh EACCES");
  });

  it("never interpolates arguments into a single shell string", async () => {
    // Same defense-in-depth guard as restartOpencode: this function takes
    // no caller input (the script path is resolved at module load from
    // import.meta.url), so the argv array must always be exactly [].
    const calls = [];
    await runServerSelfUpdate("/abs/scripts/self-update.sh", quietSpawn(calls), { timeoutMs: 10 });
    assert.deepEqual(calls[0].args, []);
  });

  it("resolves ok:false with the log's last line when the child exits non-zero fast", async () => {
    // BET-640: an early failure (before the server restart) is knowable. The
    // script writes its output to the state-dir log; a non-zero exit inside
    // the watch window must surface as ok:false with that line — NOT as a
    // silent "ok:true". Stub a child that emits `exit` non-zero after the log
    // holds a failure line.
    const logPath = statePath("self-update.log");
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "▸ self-update: fetching manifest\n✗ self-update: manifest fetch failed: https://mantaui.com/releases/\n");

    const result = await runServerSelfUpdate("/abs/scripts/self-update.sh", exitingChild(1), {
      timeoutMs: 500,
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, "self-update: manifest fetch failed: https://mantaui.com/releases/");
  });

  it("strips SGR colour codes and the leading status glyph from the last log line", async () => {
    // The self-update shell helpers colour their output and prefix a glyph;
    // lastLogLine is the one point every consumer of the banner flows through.
    // A coloured+glyph failure line must reach the banner clean: no escape
    // bytes, no leading ✗ (which would read as a doubled error under
    // "Update failed: …").
    const logPath = statePath("self-update.log");
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(
      logPath,
      "\u001b[31m✗ release payload: copy failed for runtime: cp: No space left on device\u001b[0m\n",
    );

    const result = await runServerSelfUpdate("/abs/scripts/self-update.sh", exitingChild(1), {
      timeoutMs: 500,
    });
    assert.equal(result.ok, false);
    assert.ok(!/\u001b/.test(result.error), "no escape bytes may reach the banner");
    assert.equal(
      result.error,
      "release payload: copy failed for runtime: cp: No space left on device",
    );
  });

  it("resolves ok:true when the child exits zero fast", async () => {
    // An early clean exit ("already at version", no update needed) is success.
    const result = await runServerSelfUpdate("/abs/scripts/self-update.sh", exitingChild(0), {
      timeoutMs: 500,
    });
    assert.equal(result.ok, true);
  });

  it("resolves ok:true when the child is still running at the watch timeout", async () => {
    // BET-640: the normal case — the script reached the server restart, which
    // kills manta-server in a sibling process, so the child may keep running
    // (or die with our process). Still-running-at-timeout must resolve ok:true
    // and never hang the RPC past the window.
    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {};
    const calls = [];
    const spawn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return child;
    };
    const result = await runServerSelfUpdate("/abs/scripts/self-update.sh", spawn, {
      timeoutMs: 5,
    });
    assert.equal(result.ok, true);
    // And the child was detached + unref'd even though it kept running.
    assert.equal(calls[0].opts.detached, true);
  });

  // #288: after the watch window the caller has already been told "ok", so a later failure must go out on the bus.
  // Real script and real spawn: it is the child outliving the answer that matters.
  async function runLateScript(exitCode) {
    const logPath = statePath("self-update.log");
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "");
    const script = join(dirname(logPath), "late-update.sh");
    writeFileSync(
      script,
      `#!/bin/sh\nsleep 0.3\necho "✗ self-update: download failed" > "${logPath}"\nexit ${exitCode}\n`,
      { mode: 0o755 },
    );
    const events = [];
    let child;
    const launch = (...args) => (child = spawn(...args));
    const result = await runServerSelfUpdate(script, launch, { timeoutMs: 50, publish: (e) => events.push(e) });
    assert.deepEqual(events, [], "nothing to report while the script is still running");
    await once(child, "close");
    return { result, events };
  }

  it("publishes serverUpdateFailed with the log's reason when the script fails after the watch window", async () => {
    const { result, events } = await runLateScript(1);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(events, [{ kind: "serverUpdateFailed", payload: { error: "self-update: download failed" } }]);
  });

  it("publishes no failure when the script succeeds after the watch window", async () => {
    const { events } = await runLateScript(0);
    assert.deepEqual(events, []);
  });

  it("publishes no failure when the server restart's SIGTERM stops the script", async () => {
    const child = new EventEmitter();
    child.unref = () => {};
    const events = [];
    await runServerSelfUpdate("/abs/scripts/self-update.sh", () => child, { timeoutMs: 5, publish: (e) => events.push(e) });
    child.emit("exit", null, "SIGTERM");
    assert.deepEqual(events, []);
  });

  it("publishes each new progress step in ascending order and never republishes one already sent", async () => {
    // The self-update script emits `MANTA_PROGRESS <step>/<total> <label>`
    // markers into its log; runServerSelfUpdate tails the log and republishes
    // each strictly-increasing step as a `serverUpdateProgress` bus event.
    const logPath = statePath("self-update.log");
    mkdirSync(dirname(logPath), { recursive: true });
    // Seed the log with three markers (and unrelated log noise). The poll runs
    // every 500ms; with a longer timeout the first tick reads all three.
    writeFileSync(
      logPath,
      [
        "MANTA_PROGRESS 1/7 Checking for updates",
        "▸ self-update: fetching origin/main",
        "MANTA_PROGRESS 2/7 Updating command-line tools",
        "MANTA_PROGRESS 3/7 Downloading update",
        "",
      ].join("\n"),
    );

    const events = [];
    const publish = (e) => events.push(e);

    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {};
    const spawn = () => {
      // Exit cleanly a little after the first poll tick fires so the poller
      // has a chance to read the seeded markers.
      setTimeout(() => child.emit("exit", 0), 600);
      return child;
    };

    const result = await runServerSelfUpdate("/abs/scripts/self-update.sh", spawn, {
      timeoutMs: 5000,
      publish,
    });
    assert.equal(result.ok, true);

    const progress = events.filter((e) => e.kind === "serverUpdateProgress");
    assert.equal(progress.length, 3);
    assert.deepEqual(
      progress.map((e) => e.payload.step),
      [1, 2, 3],
    );
    assert.deepEqual(progress[0].payload, {
      step: 1,
      total: 7,
      label: "Checking for updates",
    });
    assert.deepEqual(progress[2].payload, {
      step: 3,
      total: 7,
      label: "Downloading update",
    });
  });

  // A slow update outlives the watch window: the RPC answers ok, the script
  // keeps going, and the steps it reaches afterwards must still be published.
  function slowUpdate() {
    const logPath = statePath("self-update.log");
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "MANTA_PROGRESS 1/7 Checking for updates\n");
    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {};
    const steps = [];
    const run = () =>
      runServerSelfUpdate("/abs/scripts/self-update.sh", () => child, {
        timeoutMs: 20,
        publish: (e) => steps.push(e.payload.step),
      });
    const reach = (line) => appendFileSync(logPath, `${line}\n`);
    return { child, steps, run, reach };
  }
  const pollTicks = () => new Promise((r) => setTimeout(r, 1100));

  it("keeps publishing steps reached after it has answered ok", async () => {
    const { child, steps, run, reach } = slowUpdate();
    assert.deepEqual(await run(), { ok: true });
    reach("MANTA_PROGRESS 4/7 Installing dependencies");
    await pollTicks();
    assert.deepEqual(steps, [1, 4]);
    child.emit("exit", 0);
  });

  it("publishes a step written just before the script exits, then stops reading", async () => {
    const { child, steps, run, reach } = slowUpdate();
    await run();
    reach("MANTA_PROGRESS 6/7 Restarting opencode");
    child.emit("exit", 0);
    assert.deepEqual(steps, [1, 6]);
    reach("MANTA_PROGRESS 7/7 Restarting box server");
    await pollTicks();
    assert.deepEqual(steps, [1, 6]);
  });

  it("does not throw when publish is omitted (no polling)", async () => {
    const result = await runServerSelfUpdate("/abs/scripts/self-update.sh", exitingChild(0), {
      timeoutMs: 500,
    });
    assert.equal(result.ok, true);
  });
});

describe("parseProgressLine", () => {
  it("parses a well-formed MANTA_PROGRESS line", () => {
    assert.deepEqual(parseProgressLine("MANTA_PROGRESS 3/6 Installing dependencies"), {
      step: 3,
      total: 6,
      label: "Installing dependencies",
    });
  });

  it("returns null for a non-matching line, empty string, null and undefined", () => {
    assert.equal(parseProgressLine("▸ self-update: fetching origin/main"), null);
    assert.equal(parseProgressLine(""), null);
    assert.equal(parseProgressLine(null), null);
    assert.equal(parseProgressLine(undefined), null);
  });

  it("returns null when step > total and when step < 1", () => {
    assert.equal(parseProgressLine("MANTA_PROGRESS 7/6 Too far"), null);
    assert.equal(parseProgressLine("MANTA_PROGRESS 0/6 Zero"), null);
  });

  it("tolerates surrounding whitespace", () => {
    assert.deepEqual(parseProgressLine("   MANTA_PROGRESS 2/6 Downloading update   "), {
      step: 2,
      total: 6,
      label: "Downloading update",
    });
  });
});

// ---------------------------------------------------------------------------
// Config reload + model list (OpenCode V2, contract K1)
// ---------------------------------------------------------------------------

// The shared K1 helpers (opencode.mjs) supply the URL + Basic auth.
function useSandboxedOpencode() {
  beforeEach(() => { process.env.MANTA_OPENCODE_PASSWORD = "pw"; _setApiBase("http://127.0.0.1:5999"); });
  afterEach(() => { delete process.env.MANTA_OPENCODE_PASSWORD; _setApiBase(null); });
}

const basic = (pw) => `Basic ${Buffer.from(`opencode:${pw}`).toString("base64")}`;

describe("reloadOpencodeConfig", () => {
  useSandboxedOpencode();
  afterEach(() => _setOcTransport(null));

  it("invalidates the cached provider catalogue after a successful reload, not after a refused one", async () => {
    await assertInvalidatesOnSuccessOnly(
      () => reloadOpencodeConfig({ fetchFn: async () => new Response("bad", { status: 500 }) }),
      () => reloadOpencodeConfig({ fetchFn: async () => new Response(null, { status: 204 }) }),
    );
  });

  it("POSTs /api/location/reload with Basic auth and treats 204 as reloaded", async () => {
    const seen = [];
    const fetchFn = async (url, init) => { seen.push({ url, init }); return new Response(null, { status: 204 }); };
    const r = await reloadOpencodeConfig({ fetchFn });
    assert.deepEqual(r, { ok: true, reloaded: true });
    assert.equal(seen[0].url, "http://127.0.0.1:5999/api/location/reload");
    assert.equal(seen[0].init.method, "POST");
    assert.equal(seen[0].init.headers.authorization, basic("pw"));
    assert.equal(seen[0].init.body, "{}");
  });

  it("an error status is ok:false — the live config may still be the old one", async () => {
    const fetchFn = async () => new Response("config invalid", { status: 500 });
    const r = await reloadOpencodeConfig({ fetchFn });
    assert.equal(r.ok, false);
    assert.match(r.error, /reload failed \(500\): config invalid/);
  });

  it("a 401 is ok:false too (never silently treated as 'not running')", async () => {
    const r = await reloadOpencodeConfig({ fetchFn: async () => new Response("", { status: 401 }) });
    assert.equal(r.ok, false);
    assert.match(r.error, /401/);
  });

  it("opencode not listening is ok:true reloaded:false — the edit applies at its next start", async () => {
    const fetchFn = async () => { throw new TypeError("fetch failed: ECONNREFUSED"); };
    const r = await reloadOpencodeConfig({ fetchFn });
    assert.equal(r.ok, true);
    assert.equal(r.reloaded, false);
    assert.match(r.reason, /unreachable/);
  });
});

describe("reloadOpencodeConfig — stale locations", () => {
  useSandboxedOpencode();

  const STALE = "/home/dev/projects/cantina-gone-worktree";
  const staleBody = (dir) => JSON.stringify({ _tag: "ServiceUnavailableError", message: `FileSystem.DirectoryNotFoundError: Directory not found: ${dir} …` });

  // A fake opencode: reload fails while any `stale` location is still registered; evicting one forgets it.
  function fakeOpencode({ stale, known = [], evictStatus = 204, listStatus = 200 }) {
    const state = { stale: [...stale], known: [...known], calls: [] };
    const fetchFn = async (url, init = {}) => {
      const u = new URL(url);
      const method = init.method ?? "GET";
      state.calls.push({ method, path: u.pathname, dir: u.searchParams.get("location[directory]") });
      if (u.pathname === "/api/location/reload") {
        return state.stale.length === 0 ? new Response(null, { status: 204 }) : new Response(staleBody(state.stale[0]), { status: 503 });
      }
      if (u.pathname === "/api/debug/location" && method === "GET") {
        return listStatus === 200 ? Response.json([...state.stale, ...state.known].map((directory) => ({ directory }))) : new Response("nope", { status: listStatus });
      }
      if (u.pathname === "/api/debug/location" && method === "DELETE") {
        if (evictStatus !== 204) return new Response("nope", { status: evictStatus });
        const dir = u.searchParams.get("location[directory]");
        state.stale = state.stale.filter((d) => d !== dir);
        state.known = state.known.filter((d) => d !== dir);
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected", { status: 500 });
    };
    const evicted = () => state.calls.filter((c) => c.method === "DELETE").map((c) => c.dir);
    return { state, fetchFn, evicted };
  }
  const existsOnly = (...dirs) => async (d) => dirs.includes(d);

  it("evicts a deleted folder OpenCode still knows as a location, then reloads — and reports the reload as applied", async () => {
    const oc = fakeOpencode({ stale: [STALE], known: ["/home/dev/projects/live"] });
    const r = await reloadOpencodeConfig({ fetchFn: oc.fetchFn, dirExists: existsOnly("/home/dev/projects/live") });
    assert.equal(r.ok, true);
    assert.equal(r.reloaded, true);
    assert.deepEqual(r.evicted, [STALE]);
    assert.deepEqual(oc.evicted(), [STALE], "a folder that still exists is never evicted");
    assert.equal(oc.state.calls.filter((c) => c.path === "/api/location/reload").length, 2, "reloaded again after the eviction");
  });

  it("evicts every stale location, including ones the first error did not name", async () => {
    const oc = fakeOpencode({ stale: [STALE, "/home/dev/projects/leasebot-routine-1"] });
    const r = await reloadOpencodeConfig({ fetchFn: oc.fetchFn, dirExists: existsOnly() });
    assert.equal(r.ok, true);
    assert.deepEqual([...r.evicted].sort(), [STALE, "/home/dev/projects/leasebot-routine-1"].sort());
  });

  it("evicts the folder the error names even when the location list is unavailable", async () => {
    const oc = fakeOpencode({ stale: [STALE], listStatus: 404 });
    const r = await reloadOpencodeConfig({ fetchFn: oc.fetchFn, dirExists: existsOnly() });
    assert.equal(r.ok, true);
    assert.deepEqual(oc.evicted(), [STALE]);
  });

  it("never evicts a folder that exists on disk: the failure is reported, not hidden", async () => {
    const oc = fakeOpencode({ stale: [STALE] });
    const r = await reloadOpencodeConfig({ fetchFn: oc.fetchFn, dirExists: existsOnly(STALE) });
    assert.equal(r.ok, false);
    assert.match(r.error, /reload failed \(503\)/);
    assert.deepEqual(oc.evicted(), []);
  });

  it("an eviction that fails is ok:false (the agent is not loaded), with the original error", async () => {
    const oc = fakeOpencode({ stale: [STALE], evictStatus: 500 });
    const r = await reloadOpencodeConfig({ fetchFn: oc.fetchFn, dirExists: existsOnly() });
    assert.equal(r.ok, false);
    assert.match(r.error, /reload failed \(503\)/);
    assert.match(r.error, /DirectoryNotFoundError/);
  });

  it("gives up after a bounded number of rounds and says the reload did not happen", async () => {
    // every reload names a NEW missing folder, forever
    let n = 0;
    const fetchFn = async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname === "/api/location/reload") return new Response(staleBody(`/gone/${++n}`), { status: 503 });
      if (u.pathname === "/api/debug/location" && (init.method ?? "GET") === "GET") return Response.json([]);
      return new Response(null, { status: 204 });
    };
    const r = await reloadOpencodeConfig({ fetchFn, dirExists: existsOnly() });
    assert.equal(r.ok, false);
    assert.ok(n <= 12, `bounded (${n} reloads)`);
  });

  it("another kind of 503 (not a missing folder) never touches the locations", async () => {
    const calls = [];
    const fetchFn = async (url, init = {}) => {
      calls.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
      return new Response('{"message":"config invalid"}', { status: 503 });
    };
    const r = await reloadOpencodeConfig({ fetchFn, dirExists: existsOnly() });
    assert.equal(r.ok, false);
    assert.deepEqual(calls, ["POST /api/location/reload"]);
  });
});

describe("listOpencodeModels", () => {
  useSandboxedOpencode();

  it("GETs /api/model with Basic auth and returns data[]", async () => {
    const seen = [];
    const fetchFn = async (url, init) => { seen.push({ url, init }); return Response.json({ data: [{ providerID: "a", modelID: "m" }] }); };
    assert.deepEqual(await listOpencodeModels({ fetchFn }), [{ providerID: "a", modelID: "m" }]);
    assert.equal(seen[0].url, "http://127.0.0.1:5999/api/model");
    assert.equal(seen[0].init.headers.authorization, basic("pw"));
  });

  it("an unexpected body is an empty list; an HTTP error throws", async () => {
    assert.deepEqual(await listOpencodeModels({ fetchFn: async () => Response.json({}) }), []);
    await assert.rejects(() => listOpencodeModels({ fetchFn: async () => new Response("", { status: 503 }) }), /503/);
  });
});

describe("listOpencodeModels for a folder", () => {
  it("names the folder, and asks again while OpenCode has not loaded it yet", async () => {
    const asked = [];
    const fetchFn = async (url) => (asked.push(String(url)), Response.json({ data: asked.length < 3 ? [] : [{ providerID: "a", modelID: "m" }] }));
    assert.deepEqual(await listOpencodeModels({ fetchFn, directory: "/work/a b", emptyWaits: [1, 1, 1] }), [{ providerID: "a", modelID: "m" }]);
    assert.equal(asked.length, 3);
    assert.match(asked[0], /\/api\/model\?location%5Bdirectory%5D=%2Fwork%2Fa%20b$/);
  });
});
