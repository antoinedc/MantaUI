// The box's own git runner: no shell, its own timeout (not tmux's 10 s helper), and errors that name git.
import test from "node:test";
import assert from "node:assert/strict";
import { createGitRunner, DEFAULT_GIT_TIMEOUT_MS } from "./gitExec.mjs";
import { HARDENED_GIT_CONFIG } from "./gitHardening.mjs";

// A git that never ends. It holds a live handle, as a real child does: the deadline's timer is unref'd, so without one Node
// 20/22 empty the event loop and cancel the test.
function hungGit(onKill) {
  const alive = setInterval(() => {}, 1000);
  return { kill() { clearInterval(alive); onKill?.(); } };
}

test("the default timeout is far above tmux's 10 s helper", () => {
  assert.ok(DEFAULT_GIT_TIMEOUT_MS >= 60_000);
});

test("runs git with the argv as given (no shell) and returns stdout", async () => {
  const calls = [];
  const git = createGitRunner({
    execFileImpl: (cmd, args, opts, cb) => { calls.push({ cmd, args, opts }); cb(null, "out", ""); return { kill() {} }; },
  });
  const r = await git(["-C", "/a b; rm -rf /", "status"]);
  assert.equal(r.stdout, "out");
  assert.equal(calls[0].cmd, "git");
  // the caller's argv, untouched and last, behind the hardening settings (hooks and fsmonitor off)
  assert.deepEqual(calls[0].args, [...HARDENED_GIT_CONFIG, "-C", "/a b; rm -rf /", "status"]);
  assert.ok(!calls[0].opts.shell);
  assert.equal(calls[0].opts.timeout, undefined, "the timeout is the shared child deadline, not execFile's bare timer");
});

test("a per-call timeout wins over the default", async () => {
  const git = createGitRunner({ execFileImpl: () => hungGit(), defaultTimeoutMs: 60_000 });
  const t0 = Date.now();
  await assert.rejects(git(["clone", "a", "b"], { timeoutMs: 200 }), /git clone timed out after 0s/);
  assert.ok(Date.now() - t0 < 2000);
});

test("a per-call env is added on top of the server's environment for that call only", async () => {
  const seen = [];
  const git = createGitRunner({ execFileImpl: (c, a, opts, cb) => { seen.push(opts.env); cb(null, "", ""); return { kill() {} }; } });
  await git(["fetch"], { env: { GIT_ASKPASS: "/tmp/askpass.sh", PATH: "/override" } });
  await git(["status"]);
  assert.equal(seen[0].GIT_ASKPASS, "/tmp/askpass.sh");
  assert.equal(seen[0].PATH, "/override");
  assert.equal(seen[0].HOME, process.env.HOME); // the rest of the server's environment is kept
  assert.equal("GIT_ASKPASS" in seen[1], false);
  assert.equal(seen[1].PATH, process.env.PATH);
});

test("a failing git names git and carries its stderr, never 'tmux'", async () => {
  const git = createGitRunner({
    execFileImpl: (c, a, o, cb) => { const e = new Error("Command failed"); e.code = 128; cb(e, "", "fatal: not a git repository\n"); return { kill() {} }; },
  });
  await assert.rejects(git(["status"]), (e) => /git exited 128: fatal: not a git repository/.test(e.message) && !/tmux/.test(e.message));
});

test("a timed-out git says which command timed out and after how long", async () => {
  let killed = false;
  const git = createGitRunner({ execFileImpl: () => hungGit(() => { killed = true; }) });
  await assert.rejects(git(["-C", "/x", "clone", "x", "y"], { timeoutMs: 1500 }), (e) => /^Error: git clone timed out after 2s$/.test(String(e)) && !/tmux/.test(e.message));
  assert.ok(killed);
});

test("really kills a git that outlives its timeout", async () => {
  const git = createGitRunner();
  const t0 = Date.now();
  // reads stdin forever (the pipe is never written to), so only the timeout can end it
  await assert.rejects(git(["hash-object", "--stdin"], { timeoutMs: 300 }), /git hash-object timed out after/);
  assert.ok(Date.now() - t0 < 5000);
});

test("real git works", async () => {
  const git = createGitRunner();
  assert.match((await git(["--version"])).stdout, /^git version/);
});
