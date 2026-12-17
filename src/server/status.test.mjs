import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStatus, countSubagents, collectPanes, terminalTargets, createStatusPublisher, MARK } from "./status.mjs";

// ----------------------------------------------------------------------------
// countSubagents — pure helper
// ----------------------------------------------------------------------------

test("countSubagents returns 0 when no Task headers", () => {
  const body = "some output\nmore text\n⎿  Running…\n";
  assert.equal(countSubagents(body), 0);
});

test("countSubagents counts a Task with Running immediately after", () => {
  const body = "● Task(write a file)\n⎿  Running…\n";
  assert.equal(countSubagents(body), 1);
});

test("countSubagents counts multiple in-flight tasks", () => {
  const body = [
    "● Task(task one)",
    "⎿  Running…",
    "● Task(task two)",
    "⎿  Running…",
  ].join("\n");
  assert.equal(countSubagents(body), 2);
});

test("countSubagents does not count a Task whose next ⎿ line is not Running", () => {
  // Task produced output — it's no longer in-flight
  const body = "● Task(task done)\n⎿  Result of the task\n";
  assert.equal(countSubagents(body), 0);
});

test("countSubagents ignores plain ⎿ Running lines without a preceding Task", () => {
  // A Bash tool running — shouldn't count as a subagent
  const body = "● Bash(ls)\n⎿  Running…\n";
  assert.equal(countSubagents(body), 0);
});

// ----------------------------------------------------------------------------
// parseStatus — parses tmux capture-pane output batched with MARK sentinels
// ----------------------------------------------------------------------------

function mkStdout(entries) {
  // Simulates the shell loop output:
  //   \n__MANTA_PANE__<session>:<index>__MANTA_PANE__\n<body>
  return entries
    .map(({ target, body }) => `\n${MARK}${target}${MARK}\n${body}`)
    .join("");
}

test("parseStatus returns empty array for empty stdout", () => {
  assert.deepEqual(parseStatus(""), []);
});

test("parseStatus parses a single idle window", () => {
  const stdout = mkStdout([{ target: "myproject:0", body: "some terminal output\n" }]);
  const out = parseStatus(stdout);
  assert.equal(out.length, 1);
  assert.equal(out[0].session, "myproject");
  assert.equal(out[0].windowIndex, 0);
  assert.equal(out[0].running, false);
  assert.equal(out[0].subagents, 0);
});

test("parseStatus detects running window from BUSY_RE pattern", () => {
  // Exact pattern: spinner glyph at col 0, non-empty word + …, then (…·…)
  const busyLine = "✻ Ruminating… (27s · still thinking)";
  const stdout = mkStdout([{ target: "work:1", body: `${busyLine}\n` }]);
  const out = parseStatus(stdout);
  assert.equal(out.length, 1);
  assert.equal(out[0].session, "work");
  assert.equal(out[0].windowIndex, 1);
  assert.equal(out[0].running, true);
});

test("parseStatus detects ascii spinner variant", () => {
  const busyLine = "* Cogitating… (12s · ↑ 1.2k tokens)";
  const stdout = mkStdout([{ target: "alpha:2", body: `${busyLine}\n` }]);
  const out = parseStatus(stdout);
  assert.equal(out[0].running, true);
});

test("parseStatus does NOT mark as running a past-tense line (no ellipsis)", () => {
  const doneLine = "✻ Cogitated for 39s";
  const stdout = mkStdout([{ target: "beta:0", body: `${doneLine}\n` }]);
  const out = parseStatus(stdout);
  assert.equal(out[0].running, false);
});

test("parseStatus handles session names with colons (uses lastIndexOf)", () => {
  // session names cannot contain ':' per tmux but our parser uses lastIndexOf
  // to be safe; windowIndex must still parse correctly.
  const stdout = mkStdout([{ target: "my-project:3", body: "" }]);
  const out = parseStatus(stdout);
  assert.equal(out.length, 1);
  assert.equal(out[0].session, "my-project");
  assert.equal(out[0].windowIndex, 3);
});

test("parseStatus parses multiple windows", () => {
  const busy = "✳ Ruminating… (5s · still thinking)";
  const stdout = mkStdout([
    { target: "proj:0", body: "idle output\n" },
    { target: "proj:1", body: `${busy}\n` },
    { target: "other:0", body: "also idle\n" },
  ]);
  const out = parseStatus(stdout);
  assert.equal(out.length, 3);
  const running = out.filter((w) => w.running);
  assert.equal(running.length, 1);
  assert.equal(running[0].windowIndex, 1);
});

test("parseStatus includes subagents count", () => {
  const body = [
    "✻ Ruminating… (10s · still thinking)",
    "● Task(write something)",
    "⎿  Running…",
  ].join("\n");
  const stdout = mkStdout([{ target: "work:0", body }]);
  const out = parseStatus(stdout);
  assert.equal(out[0].running, true);
  assert.equal(out[0].subagents, 1);
});

// ----------------------------------------------------------------------------
// collectPanes — bounded-concurrency parallel pane capture (order-preserving)
// ----------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A fake tmux that runs an invocation the way tmux does: its `;`-separated commands in order, their stdout joined, the whole
// process failing (stdout lost) at the first command that fails — a capture of a window that is gone.
// `panes` maps target → captured text; a target missing from it is a window that no longer exists.
function fakeTmux({ list, panes }) {
  const spawns = [];
  const run = async (cmd, args) => {
    spawns.push(args);
    const cmds = [[]];
    for (const a of args) a === ";" ? cmds.push([]) : cmds.at(-1).push(a);
    let out = "";
    for (const c of cmds) {
      if (c[0] === "list-windows") out += list;
      else if (c[0] === "capture-pane") {
        const target = c[c.indexOf("-t") + 1];
        if (!(target in panes)) throw new Error(`tmux exited 1: can't find session: ${target}`);
        out += panes[target];
      } else if (c[0] === "display-message") out += `${c[c.indexOf("-p") + 1]}\n`;
      else throw new Error(`unexpected tmux command ${c[0]}`);
    }
    return { stdout: out, stderr: "" };
  };
  return { run, spawns };
}

// The same fake, refusing any `;`-joined invocation: what collectPanes was before it batched (one capture per process).
function perWindowOnly(fake) {
  return async (cmd, args) => {
    if (args.includes(";")) throw new Error("batched invocation refused");
    return fake.run(cmd, args);
  };
}

test("collectPanes (per-window fallback) preserves target order regardless of capture-pane resolve order", async () => {
  const targets = ["a:0", "b:1", "c:2"];
  // Delays chosen so "a:0" (index 0) resolves LAST despite being first in
  // target order — proving the output is ordered by target index, not by
  // which capture-pane call settles first.
  const delays = { "a:0": 30, "b:1": 10, "c:2": 5 };

  const fakeRun = async (cmd, args) => {
    if (args.includes(";")) throw new Error("batched invocation refused"); // force the per-window fallback
    if (args[0] === "list-windows") {
      return { stdout: targets.join("\n") + "\n" };
    }
    // args: ["capture-pane", "-t", target, "-p", "-S", ...]
    const target = args[2];
    await sleep(delays[target]);
    return { stdout: `body-${target}\n` };
  };

  const stdout = await collectPanes(fakeRun);
  const parsed = parseStatus(stdout);

  assert.equal(parsed.length, 3);
  assert.deepEqual(
    parsed.map((w) => `${w.session}:${w.windowIndex}`),
    targets,
  );

  // Also verify the raw MARK ordering directly (belt-and-suspenders — parseStatus
  // could theoretically reorder, though it doesn't).
  const markPositions = targets.map((t) => stdout.indexOf(`${MARK}${t}${MARK}`));
  assert.deepEqual(
    [...markPositions].sort((x, y) => x - y),
    markPositions,
  );
});

test("collectPanes (per-window fallback) isolates a capture-pane failure without rejecting the whole call", async () => {
  const targets = ["a:0", "b:1", "c:2"];

  const fakeRun = async (cmd, args) => {
    if (args.includes(";")) throw new Error("batched invocation refused"); // force the per-window fallback
    if (args[0] === "list-windows") {
      return { stdout: targets.join("\n") + "\n" };
    }
    const target = args[2];
    if (target === "b:1") {
      throw new Error("window killed between list and capture");
    }
    return { stdout: `body-${target}\n` };
  };

  const stdout = await collectPanes(fakeRun);
  const parsed = parseStatus(stdout);

  assert.equal(parsed.length, 3);
  assert.deepEqual(
    parsed.map((w) => `${w.session}:${w.windowIndex}`),
    targets,
  );
  // The failed window's body is empty (no captured text), but it still
  // produced a slot — the whole tick did not reject.
  assert.equal(parsed[1].running, false);
  assert.equal(parsed[1].subagents, 0);
});

test("terminalTargets keeps terminal windows and drops chat-mode (stamped) ones", () => {
  const out = "a:0\t\nb:1\tses_abc\nc:2\t\n\nlegacy:3\n";
  assert.deepEqual(terminalTargets(out), ["a:0", "c:2", "legacy:3"]);
});

test("collectPanes never captures a chat-mode window", async () => {
  const fake = fakeTmux({ list: "p:1\tses_one\np:2\t\np:3\tses_two\n", panes: { "p:1": "x", "p:2": "", "p:3": "x" } });
  const parsed = parseStatus(await collectPanes(fake.run));
  const captured = fake.spawns.flatMap((a) => a.flatMap((v, i) => (a[i - 1] === "-t" ? [v] : [])));
  assert.deepEqual(captured, ["p:2"]);
  assert.deepEqual(parsed.map((w) => `${w.session}:${w.windowIndex}`), ["p:2"]);
});

test("collectPanes spawns nothing beyond the list when every window is chat-mode", async () => {
  let calls = 0;
  const fakeRun = async (cmd, args) => {
    calls++;
    if (args[0] === "list-windows") return { stdout: "p:1\tses_one\np:2\tses_two\n" };
    throw new Error("capture-pane must not run");
  };
  assert.equal(await collectPanes(fakeRun), "");
  assert.equal(calls, 1);
});

test("collectPanes returns empty string when no windows exist", async () => {
  const fakeRun = async (cmd, args) => {
    if (args[0] === "list-windows") return { stdout: "" };
    throw new Error("should not be called");
  };
  assert.equal(await collectPanes(fakeRun), "");
});

test("collectPanes returns empty string when list-windows itself fails", async () => {
  const fakeRun = async () => {
    throw new Error("no tmux server running");
  };
  assert.equal(await collectPanes(fakeRun), "");
});

// ----------------------------------------------------------------------------
// collectPanes — one tmux process per tick (the corpus gate for the batched poll)
// ----------------------------------------------------------------------------

const windowsFixture = (k) => {
  const names = Array.from({ length: k }, (_, i) => `s${i % 3}:${i}`);
  const panes = Object.fromEntries(names.map((n, i) => [n, i % 2 ? `idle ${n}\n` : `✻ Thinking… (${i}s · esc to interrupt)\n● Task(x)\n  ⎿  Running…\n`]));
  return { list: names.map((n) => `${n}\t`).join("\n") + (k ? "\n" : ""), panes };
};

for (const k of [0, 1, 3, 30]) {
  test(`collectPanes with ${k} terminal windows spawns at most 2 tmux processes, and reads the same as one capture per window`, async () => {
    const { list, panes } = windowsFixture(k);
    const batched = fakeTmux({ list, panes });
    const out = await collectPanes(batched.run);
    assert.ok(batched.spawns.length <= 2, `${batched.spawns.length} spawns`);
    const oneByOne = fakeTmux({ list, panes });
    assert.equal(out, await collectPanes(perWindowOnly(oneByOne)), "byte for byte the same output");
    assert.deepEqual(parseStatus(out).map((w) => w.running), Array.from({ length: k }, (_, i) => i % 2 === 0));
  });
}

test("collectPanes falls back to one capture per window when the batch aborts on a window that just closed", async () => {
  const { list, panes } = windowsFixture(3);
  delete panes["s1:1"]; // listed, then closed before the capture
  const fake = fakeTmux({ list, panes });
  const out = await collectPanes(fake.run);
  // list + the failed batch + one capture per listed window
  assert.equal(fake.spawns.length, 1 + 1 + 3);
  assert.equal(out, await collectPanes(perWindowOnly(fakeTmux({ list, panes }))), "the same batch as the per-window path");
  assert.deepEqual(parseStatus(out).map((w) => [w.session, w.windowIndex, w.running]), [["s0", 0, true], ["s1", 1, false], ["s2", 2, true]]);
});

test("collectPanes falls back when the batch output does not carry every separator", async () => {
  const { list, panes } = windowsFixture(2);
  const fake = fakeTmux({ list, panes });
  const run = async (cmd, args) => {
    const r = await fake.run(cmd, args);
    return args.includes(";") && args[0] === "capture-pane" ? { stdout: "garbled", stderr: "" } : r;
  };
  const out = await collectPanes(run);
  assert.equal(out, await collectPanes(perWindowOnly(fakeTmux({ list, panes }))));
});

test("collectPanes keeps a window whose name holds % # ; and the marker text apart from the separators", async () => {
  const names = ["we%ird#{x};y:1", "we%ird#{x};y:2"];
  const panes = { [names[0]]: `${MARK}${names[1]}${MARK}\n__MANTA_CAP_0__\nbusy\n`, [names[1]]: "✻ Thinking… (1s · esc to interrupt)\n" };
  const fake = fakeTmux({ list: names.map((n) => `${n}\t`).join("\n") + "\n", panes });
  const out = await collectPanes(fake.run);
  assert.equal(fake.spawns.length, 2);
  assert.equal(out, await collectPanes(perWindowOnly(fakeTmux({ list: names.map((n) => `${n}\t`).join("\n") + "\n", panes }))));
});

test("createStatusPublisher publishes only changed batches and replays the last one as a snapshot", () => {
  const published = [];
  const pub = createStatusPublisher({ publish: (e) => published.push(e) });
  assert.deepEqual(pub.snapshot(), [], "nothing to replay before the first batch");
  const a = [{ session: "p", windowIndex: 1, running: true, subagents: 0 }];
  assert.equal(pub.publish(a), true);
  assert.equal(pub.publish([{ ...a[0] }]), false, "an identical batch is not re-sent");
  assert.equal(published.length, 1);
  const b = [{ ...a[0], running: false }];
  assert.equal(pub.publish(b), true);
  assert.equal(pub.publish([]), true, "a window disappearing is a change");
  assert.equal(pub.publish([]), false);
  assert.deepEqual(published.map((e) => e.payload.length), [1, 1, 0]);
  assert.deepEqual(pub.snapshot(), [{ kind: "status", payload: [] }]);
});

test("an empty first batch is still published once (a client learns there are no terminal windows)", () => {
  const published = [];
  const pub = createStatusPublisher({ publish: (e) => published.push(e) });
  assert.equal(pub.publish([]), true);
  assert.equal(pub.publish([]), false);
  assert.deepEqual(pub.snapshot(), [{ kind: "status", payload: [] }]);
});
