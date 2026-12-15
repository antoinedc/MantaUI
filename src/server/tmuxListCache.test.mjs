import { test } from "node:test";
import assert from "node:assert/strict";
import { listProjects, run, _setRun, PROJECT_LIST_TTL_MS } from "./tmux.mjs";

const FS = "\t"; // the field separator parseSessions splits on (tmux.mjs)

function fakeTmux() {
  const calls = [];
  let windows = ["w1"];
  let gate = null;
  let failKill = false;
  const impl = async (cmd, args) => {
    calls.push(args[0]);
    if (args[0] === "list-sessions") return { stdout: `proj${FS}0${FS}/tmp/proj\n`, stderr: "" };
    if (args[0] === "list-windows") return { stdout: windows.map((n, i) => `proj${FS}${i + 1}${FS}${n}${FS}0${FS}/tmp/proj${FS}${FS}${FS}${FS}`).join("\n") + "\n", stderr: "" };
    if (args[0] === "kill-window") {
      if (gate) await gate;
      windows = windows.slice(1);
      if (failKill) throw new Error("kill failed after the window went");
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "new-window") { windows = [...windows, `w${windows.length + 1}`]; return { stdout: "", stderr: "" }; }
    return { stdout: "", stderr: "" };
  };
  return { impl, calls, hold: () => { let open; gate = new Promise((r) => { open = r; }); return open; }, failKill: () => { failKill = true; }, lists: () => calls.filter((c) => c === "list-windows").length };
}

test("concurrent and back-to-back listings share one tmux listing", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  const [a, b] = await Promise.all([listProjects("/none"), listProjects("/none")]);
  await listProjects("/none");
  assert.equal(f.lists(), 1);
  assert.deepEqual(a, b);
});

test("each caller gets its own copy", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  const a = await listProjects("/none");
  a[0].tmuxSession = "changed";
  a[0].windows.push({ index: 99 });
  const b = await listProjects("/none");
  assert.equal(b[0].tmuxSession, "proj");
  assert.equal(b[0].windows.length, 1);
});

test("a tmux command that changes something is seen by the very next listing", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  assert.equal((await listProjects("/none"))[0].windows.length, 1);
  await run("tmux", ["new-window", "-t", "proj"]);
  assert.equal((await listProjects("/none"))[0].windows.length, 2);
  assert.equal(f.lists(), 2);
});

test("a read-only tmux command keeps the shared listing", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  await listProjects("/none");
  await run("tmux", ["capture-pane", "-t", "proj:1", "-p"]);
  await listProjects("/none");
  assert.equal(f.lists(), 1);
});

test("the listing is read again once it is older than the TTL", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => { t.mock.timers.reset(); _setRun(null); });
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  await listProjects("/none");
  t.mock.timers.tick(PROJECT_LIST_TTL_MS + 1);
  await listProjects("/none");
  assert.equal(f.lists(), 2);
});

test("a failed listing is not reused", async (t) => {
  let fail = true;
  const f = fakeTmux();
  _setRun(async (cmd, args) => {
    if (fail && args[0] === "list-sessions") throw new Error("boom");
    return f.impl(cmd, args);
  });
  t.after(() => _setRun(null));
  await assert.rejects(listProjects("/none"));
  fail = false;
  assert.equal((await listProjects("/none")).length, 1);
});

test("a listing made while a change is still running is not reused once the change has settled", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  assert.equal((await listProjects("/none"))[0].windows.length, 1);
  const release = f.hold();
  const killing = run("tmux", ["kill-window", "-t", "proj:1"]);
  assert.equal((await listProjects("/none"))[0].windows.length, 1, "in between: the window is still there");
  release();
  await killing;
  assert.equal((await listProjects("/none"))[0].windows.length, 0, "after it settled: the listing is read again");
});

test("the same when the change fails: a listing made while it ran is dropped when it settles", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  f.failKill();
  await listProjects("/none");
  const release = f.hold();
  const killing = run("tmux", ["kill-window", "-t", "proj:1"]);
  await listProjects("/none");
  release();
  await assert.rejects(killing, /kill failed/);
  assert.equal((await listProjects("/none"))[0].windows.length, 0);
});
