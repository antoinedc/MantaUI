import { test } from "node:test";
import assert from "node:assert/strict";
import { listProjects, findWindowByName, findWindowBySessionId, run, _setRun, PROJECT_LIST_TTL_MS } from "./tmux.mjs";
import { answerListing } from "./fixtures/fakeTmuxListing.mjs";

const FS = "\t"; // the field separator parseSessions splits on (tmux.mjs)

function fakeTmux() {
  const calls = [];
  let windows = ["w1"];
  let gate = null;
  let failKill = false;
  const spawns = [];
  const impl = async (cmd, args) => {
    spawns.push(args);
    calls.push(args[0]);
    // one tmux process answers a whole listing: sessions, a separator line, windows
    const windowLines = () => windows.map((n, i) => `proj${FS}${i + 1}${FS}${n}${FS}0${FS}/tmp/proj${FS}${FS}${FS}${FS}`).join("\n") + "\n";
    const listing = answerListing(args, { sessions: `proj${FS}0${FS}/tmp/proj\n`, windows: windowLines() });
    if (listing) return listing;
    if (args[0] === "kill-window") {
      if (gate) await gate;
      windows = windows.slice(1);
      if (failKill) throw new Error("kill failed after the window went");
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "new-window") { windows = [...windows, `w${windows.length + 1}`]; return { stdout: "", stderr: "" }; }
    return { stdout: "", stderr: "" };
  };
  return { impl, calls, hold: () => { let open; gate = new Promise((r) => { open = r; }); return open; }, failKill: () => { failKill = true; }, lists: () => calls.filter((c) => c === "list-sessions").length, spawns };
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

// ---------------------------------------------------------------------------
// Corpus gate for the tmux spawn tax: one process per question (BET #59). Every tmux process costs the server's main
// thread a fork, more the bigger the server is, so these count processes, not queries.
// ---------------------------------------------------------------------------

test("one listing is one tmux process, answering sessions and windows together", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  const projects = await listProjects("/none");
  assert.equal(f.spawns.length, 1);
  assert.ok(f.spawns[0].includes("list-sessions") && f.spawns[0].includes("list-windows"));
  assert.equal(projects[0].windows.length, 1);
});

test("20 concurrent listings are one tmux process", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  const all = await Promise.all(Array.from({ length: 20 }, () => listProjects("/none")));
  assert.equal(f.spawns.length, 1);
  assert.equal(all.length, 20);
});

test("independent readers asking at once (find by name, find by session, a plain listing) share one tmux process", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  await Promise.all([findWindowByName("w1"), findWindowBySessionId("ses_none"), listProjects()]);
  assert.equal(f.spawns.length, 1);
});

test("a window created while a listing is in flight is seen by the next listing, which starts a new process", async (t) => {
  const f = fakeTmux();
  let release;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  _setRun(async (cmd, args) => {
    const hold = first && args[0] === "list-sessions";
    first = false;
    const answered = f.impl(cmd, args); // the answer is taken now: it holds the state from before the new window
    if (hold) await gate;
    return answered;
  });
  t.after(() => _setRun(null));
  const inFlight = listProjects("/none");
  await run("tmux", ["new-window", "-t", "proj"]);
  const after = await listProjects("/none");
  assert.equal(f.spawns.filter((a) => a[0] === "list-sessions").length, 2, "a second listing process was started");
  assert.equal(after[0].windows.length, 2);
  release();
  assert.equal((await inFlight)[0].windows.length, 1, "the listing that was already running keeps its own answer");
});

test("a command that changes something is not hidden by a read-only command leading its process", async (t) => {
  const f = fakeTmux();
  _setRun(f.impl);
  t.after(() => _setRun(null));
  await listProjects("/none");
  await run("tmux", ["capture-pane", "-p", "-t", "proj:1", ";", "display-message", "-p", "x"]);
  await listProjects("/none");
  assert.equal(f.lists(), 1, "an all-read-only process keeps the shared listing");
  await run("tmux", ["display-message", "-p", "x", ";", "new-window", "-t", "proj"]);
  await listProjects("/none");
  assert.equal(f.lists(), 2, "one changing command among read-only ones drops it");
});

test("the separator is new for every listing and a name that looks like one cannot split the output", async (t) => {
  const seen = [];
  _setRun(async (cmd, args) => {
    const sep = args[args.indexOf("display-message") + 2];
    seen.push(sep);
    // a session and a window both named like the previous listing's separator
    const name = seen.length > 1 ? seen[0] : "plain";
    return answerListing(args, { sessions: `${name}${FS}0${FS}/tmp/p\n`, windows: `${name}${FS}1${FS}${name}${FS}1${FS}/tmp/p${FS}${FS}${FS}${FS}\n` });
  });
  t.after(() => _setRun(null));
  await listProjects("/none");
  await run("tmux", ["new-window"]); // drops the shared listing
  const second = await listProjects("/none");
  assert.notEqual(seen[0], seen[1]);
  assert.match(seen[0], /^[A-Za-z0-9_]+$/, "nothing tmux's display-message would expand");
  assert.equal(second.length, 1);
  assert.equal(second[0].tmuxSession, seen[0]);
  assert.equal(second[0].windows[0].name, seen[0]);
});

test("output that lost the separator is a fault, not an empty box", async (t) => {
  _setRun(async () => ({ stdout: "proj\t0\t/tmp/proj\n", stderr: "" }));
  t.after(() => _setRun(null));
  await assert.rejects(listProjects("/none"), /separator/);
});
