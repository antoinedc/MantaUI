import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listProjects, run, _setRun, PROJECT_LIST_TTL_MS, findWindowByName,
  addOwnedSession, _resetOwnedSessionsCache, _setOwnedSessionsPath,
} from "./tmux.mjs";
import { chainFake } from "./fixtures/tmuxChainFake.mjs";

const FS = "\t"; // the field separator parseSessions splits on (tmux.mjs)

function fakeTmux() {
  const calls = [];
  let windows = ["w1"];
  let gate = null;
  let failKill = false;
  const impl = chainFake(async (cmd, args) => {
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
  });
  return { impl, calls, hold: () => { let open; gate = new Promise((r) => { open = r; }); return open; }, failKill: () => { failKill = true; }, lists: () => calls.filter((c) => c === "list-windows").length, spawns: () => impl.spawns.length };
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

// ---- one fork per listing (#59): spawning tmux from this large process costs ~12 ms of main-thread time each -----------

test("one listing is one tmux spawn, not one per query", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  const projects = await listProjects("/none");
  assert.equal(f.spawns(), 1);
  assert.equal(projects[0].tmuxSession, "proj");
  assert.equal(projects[0].windows[0].name, "w1");
});

test("20 concurrent listings are one spawn", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  await Promise.all(Array.from({ length: 20 }, () => listProjects("/none")));
  assert.equal(f.spawns(), 1);
});

test("a window created while a listing is in flight: the next listing is a new spawn", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  const inFlight = listProjects("/none");
  await run("tmux", ["new-window", "-t", "proj"]);
  const after = await listProjects("/none");
  await inFlight;
  assert.equal(after[0].windows.length, 2);
  assert.equal(f.spawns(), 3, "listing + new-window + a fresh listing");
});

test("push's session label lookup and a project name lookup fired together share the one listing", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  const [labels, byName] = await Promise.all([
    listProjects("/none").then((ps) => ps.map((p) => p.tmuxSession)),
    findWindowByName("w1", () => listProjects("/none")),
  ]);
  assert.deepEqual(labels, ["proj"]);
  assert.equal(byName?.sessionName, "proj");
  assert.equal(f.spawns(), 1);
});

test("the line that splits the two answers is new on every spawn", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  await listProjects("/none");
  await run("tmux", ["new-window", "-t", "proj"]);
  await listProjects("/none");
  const seps = f.impl.spawns.filter((a) => a[0] === "list-sessions").map((a) => a[a.indexOf("display-message") + 2]);
  assert.equal(seps.length, 2);
  assert.notEqual(seps[0], seps[1]);
  assert.ok(!/[#\s]/.test(seps[0]), "it is a plain word: tmux would expand a # in it");
});

test("a session or window name that looks like the splitter cannot cut the listing in the wrong place", async (t) => {
  const evil = "__MANTA_LIST_SEP__ @@ --- ###";
  _setRun(chainFake(async (cmd, args) => {
    if (args[0] === "list-sessions") return { stdout: `${evil}${FS}0${FS}/tmp/p\nplain${FS}0${FS}/tmp/q\n` };
    if (args[0] === "list-windows") return { stdout: `${evil}${FS}1${FS}${evil}${FS}1${FS}/tmp/p${FS}${FS}${FS}${FS}\nplain${FS}2${FS}w${FS}0${FS}/tmp/q${FS}${FS}${FS}${FS}\n` };
    return { stdout: "" };
  }));
  t.after(() => _setRun(null));
  const ps = await listProjects("/none");
  assert.deepEqual(ps.map((p) => p.tmuxSession), [evil, "plain"]);
  assert.deepEqual(ps.map((p) => p.windows.map((w) => w.name)), [[evil], ["w"]]);
});

test("a listing whose two answers cannot be told apart is a fault, not an empty box", async (t) => {
  _setRun(async () => ({ stdout: `proj${FS}0${FS}/tmp/proj\n`, stderr: "" }));
  t.after(() => _setRun(null));
  await assert.rejects(listProjects("/none"), /separator/i);
});

test("no tmux server is still an empty, swallowed listing: the ownership record is not pruned", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tmux-list-noserver-"));
  const path = join(dir, "tmux-sessions.json");
  t.after(async () => { _setRun(null); _resetOwnedSessionsCache(); await rm(dir, { recursive: true, force: true }); });
  _resetOwnedSessionsCache();
  _setOwnedSessionsPath(path);
  await addOwnedSession("alpha", { path });
  _setRun(async () => { throw new Error("tmux exited 1: no server running on /tmp/tmux-1000/default"); });
  assert.deepEqual(await listProjects("/none"), []);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).sessions, ["alpha"]);
});

test("another tmux error is still thrown", async (t) => {
  _setRun(async () => { throw new Error("tmux exited 1: lost server"); });
  t.after(() => _setRun(null));
  await assert.rejects(listProjects("/none"), /lost server/);
});
