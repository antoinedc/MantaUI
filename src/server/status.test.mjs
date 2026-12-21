import { test } from "node:test";
import assert from "node:assert/strict";
import { chainFake } from "./fixtures/tmuxChainFake.mjs";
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

test("collectPanes preserves target order regardless of capture-pane resolve order", async () => {
  const targets = ["a:0", "b:1", "c:2"];
  // Delays chosen so "a:0" (index 0) resolves LAST despite being first in
  // target order — proving the output is ordered by target index, not by
  // which capture-pane call settles first.
  const delays = { "a:0": 30, "b:1": 10, "c:2": 5 };

  const fakeRun = chainFake(async (cmd, args) => {
    if (args[0] === "list-windows") {
      return { stdout: targets.join("\n") + "\n" };
    }
    // args: ["capture-pane", "-t", target, "-p", "-S", ...]
    const target = args[2];
    await sleep(delays[target]);
    return { stdout: `body-${target}\n` };
  });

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

test("collectPanes isolates a per-window capture-pane failure without rejecting the whole call", async () => {
  const targets = ["a:0", "b:1", "c:2"];

  const fakeRun = chainFake(async (cmd, args) => {
    if (args[0] === "list-windows") {
      return { stdout: targets.join("\n") + "\n" };
    }
    const target = args[2];
    if (target === "b:1") {
      throw new Error("window killed between list and capture");
    }
    return { stdout: `body-${target}\n` };
  });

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
  const captured = [];
  const fakeRun = chainFake(async (cmd, args) => {
    if (args[0] === "list-windows") {
      assert.ok(args.includes("#{session_name}:#{window_index}\t#{@manta-session-id}"));
      return { stdout: "p:1\tses_one\np:2\t\np:3\tses_two\n" };
    }
    captured.push(args[2]);
    return { stdout: "" };
  });
  const parsed = parseStatus(await collectPanes(fakeRun));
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
// one fork for all captures (#59): a spawn from the big server process costs ~12 ms of main-thread time
// ----------------------------------------------------------------------------

// A box with `k` terminal windows (`t<i>:0`, body `body-<i>`) and a few chat windows, answered like tmux does.
function boxWith(k, { gone = [] } = {}) {
  const terminals = Array.from({ length: k }, (_, i) => `t${i}:0`);
  const list = [...terminals.map((t) => `${t}\t`), "chat:1\tses_a", "chat:2\tses_b"].join("\n") + "\n";
  const body = (t) => `body-${t}\n● Task(x)\n⎿  Running…\n`;
  return {
    terminals,
    body,
    transport: chainFake(async (cmd, args) => {
      if (args[0] === "list-windows") return { stdout: list };
      if (args[0] === "capture-pane") {
        const t = args[args.indexOf("-t") + 1];
        if (gone.includes(t)) throw new Error(`tmux exited 1: can't find window: ${t}`);
        return { stdout: body(t) };
      }
      throw new Error(`unexpected tmux command ${args[0]}`);
    }),
  };
}

for (const k of [1, 3, 30]) {
  test(`a status tick over ${k} terminal windows is two spawns: the list and one capture batch`, async () => {
    const box = boxWith(k);
    const stdout = await collectPanes(box.transport);
    assert.equal(box.transport.spawns.length, 2);
    assert.deepEqual(parseStatus(stdout).map((w) => w.session), box.terminals.map((t) => t.split(":")[0]));
  });
}

test("a status tick over no terminal window is one spawn", async () => {
  const box = boxWith(0);
  assert.equal(await collectPanes(box.transport), "");
  assert.equal(box.transport.spawns.length, 1);
});

test("the batch gives the same text as capturing the windows one by one, byte for byte", async () => {
  const batched = boxWith(3);
  const oneByOne = boxWith(3);
  // a transport that refuses any chain, so every capture is its own process
  const refuseChains = async (cmd, args) => {
    if (args.includes(";")) throw new Error("chains refused");
    return oneByOne.transport(cmd, args);
  };
  const a = await collectPanes(batched.transport);
  const b = await collectPanes(refuseChains);
  assert.equal(a, b);
  assert.ok(a.includes(`${MARK}t1:0${MARK}\nbody-t1:0\n`));
});

test("a window that closes between the list and the capture: the batch aborts and the windows are captured one by one", async () => {
  const box = boxWith(3, { gone: ["t1:0"] });
  const stdout = await collectPanes(box.transport);
  const parsed = parseStatus(stdout);
  assert.deepEqual(parsed.map((w) => w.session), ["t0", "t1", "t2"]);
  assert.deepEqual(parsed.map((w) => w.subagents), [1, 0, 1], "the vanished window has an empty body, as before");
  assert.equal(stdout, `\n${MARK}t0:0${MARK}\n${box.body("t0:0")}\n${MARK}t1:0${MARK}\n\n${MARK}t2:0${MARK}\n${box.body("t2:0")}`);
  assert.equal(box.transport.spawns.length, 1 + 1 + 3, "list, the aborted batch, then one capture per window");
});

test("a capture whose answers cannot be told apart is a fault, not an empty status", async () => {
  const transport = async (cmd, args) => {
    if (args[0] === "list-windows") return { stdout: "a:0\t\nb:1\t\n" };
    return { stdout: "no separators here\n" };
  };
  await assert.rejects(collectPanes(transport), /one capture per window/);
});

test("a window whose screen shows the splitter text cannot cut another window's capture", async () => {
  const transport = chainFake(async (cmd, args) => {
    if (args[0] === "list-windows") return { stdout: "a:0\t\nb:1\t\n" };
    return { stdout: args[args.indexOf("-t") + 1] === "a:0" ? "__MANTA_CAPTURE_END__ ### @@\n" : "● Task(x)\n⎿  Running…\n" };
  });
  const parsed = parseStatus(await collectPanes(transport));
  assert.deepEqual(parsed.map((w) => w.subagents), [0, 1]);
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
