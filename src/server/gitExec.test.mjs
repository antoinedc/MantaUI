// The box's own git runner: no shell, its own timeout (not tmux's 10 s helper), and errors that name git.
import test from "node:test";
import assert from "node:assert/strict";
import { createGitRunner, DEFAULT_GIT_TIMEOUT_MS } from "./gitExec.mjs";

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
  assert.deepEqual(calls[0].args, ["-C", "/a b; rm -rf /", "status"]);
  assert.ok(!calls[0].opts.shell);
  assert.equal(calls[0].opts.timeout, undefined, "the timeout is the shared child deadline, not execFile's bare timer");
});

test("a per-call timeout wins over the default", async () => {
  const git = createGitRunner({ execFileImpl: () => ({ kill() {} }), defaultTimeoutMs: 60_000 });
  const t0 = Date.now();
  await assert.rejects(git(["clone", "a", "b"], { timeoutMs: 200 }), /git clone timed out after 0s/);
  assert.ok(Date.now() - t0 < 2000);
});

test("a failing git names git and carries its stderr, never 'tmux'", async () => {
  const git = createGitRunner({
    execFileImpl: (c, a, o, cb) => { const e = new Error("Command failed"); e.code = 128; cb(e, "", "fatal: not a git repository\n"); return { kill() {} }; },
  });
  await assert.rejects(git(["status"]), (e) => /git exited 128: fatal: not a git repository/.test(e.message) && !/tmux/.test(e.message));
});

test("a timed-out git says which command timed out and after how long", async () => {
  let killed = false;
  const git = createGitRunner({ execFileImpl: () => ({ kill() { killed = true; } }) });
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
