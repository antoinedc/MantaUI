// Unit tests for the shell-output cap (docs/opencode-plugins-v2/manta/lib/shellCap.ts + its `execute.after` registration in the manta
// plugin's index.ts; token savings 6, spec docs/superpowers/specs/2026-12-16-token-savings-wave1.md AC6.1–AC6.3). Pure: no network,
// no opencode binary. The proof on the real pinned binary is scripts/opencode-v2/shell-cap.e2e.mjs.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManta } from "./manta-plugin-kit.mjs";

const { tree, imp } = await loadManta("9a8b".repeat(8));
const scratch = mkdtempSync(join(tmpdir(), "shell-cap-test-"));
after(() => {
  tree.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});
const { capShellText, createShellCap, createShellCapArmLookup, saveFullOutput, SHELL_CAP_LIMIT, SHELL_CAP_HEAD, SHELL_CAP_TAIL, SHELL_CAP_FAILURES } = await imp("lib/shellCap.mjs");
const pluginDef = (await imp("index.mjs")).default;

// ---- fixtures ----

/** `size` characters of numbered log lines, one failing test on line `failAt`. */
function log(size, failAt = null) {
  const lines = [];
  let total = 0;
  for (let i = 1; total < size; i++) {
    const line = i === failAt ? "FAIL src/parser.test.mjs > parses a nested list: expected 3, got 2" : `ok line ${String(i).padStart(5, "0")} the quick brown fox jumps over`;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join("\n").slice(0, size);
}

/** What OpenCode hands the hook for a finished shell call (`result.output` is the tool's own object, `content` what the model reads). */
function shellEvent(text, extra = {}) {
  return {
    tool: "shell",
    sessionID: "ses_job",
    agent: "build",
    status: "completed",
    input: { command: "npm test" },
    result: { output: { output: text, truncated: false, status: "completed", exit: 1 }, content: [{ type: "text", text }, { type: "text", text: "Exited with code 1" }], metadata: { status: "completed", truncated: false, exit: 1 } },
    ...extra,
  };
}

// A result OpenCode 2.6.7 already cut: the two ends of the output with a note between them, `truncated` and the file in the structured result.
function cutByOpencode(whole, file) {
  const text = `${whole.slice(0, 1_500)}\n\n[lines 30-500 of 2000 cut (8 KB); full output saved to ${file}]\n\n${whole.slice(-49_500)}`;
  const event = shellEvent(text);
  Object.assign(event.result.output, { truncated: true, fullOutputPath: file });
  return event;
}

const on = async () => "on";
const capWith = (over = {}) => createShellCap({ armOf: on, save: (text) => saveFullOutput(text, scratch), ...over });
const seenText = (event) => event.result.content[0].text;

// ---- AC6.1 ----

describe("AC6.1: a long shell result is capped, with the failure and the way back to the full output", () => {
  test("60,000 characters with one failing test in the middle: the model sees <= 20,000 characters, including the failing test's line and the path; the path holds all 60,000", async () => {
    const full = log(60_000, 480); // line 480 starts at ~ char 20,000: inside the cut middle
    assert.equal(full.length, 60_000);
    assert.ok(full.indexOf("FAIL src/parser") > SHELL_CAP_HEAD && full.indexOf("FAIL src/parser") < full.length - SHELL_CAP_TAIL, "fixture: the failure is in the cut part");
    const event = shellEvent(full);
    await capWith().afterExecute(event);

    const seen = seenText(event);
    assert.ok(seen.length <= SHELL_CAP_LIMIT, `${seen.length} characters`);
    assert.ok(seen.length < full.length / 2, "and it really is cut");
    assert.ok(seen.includes("FAIL src/parser.test.mjs > parses a nested list: expected 3, got 2"), "the failing test's line is kept");
    assert.ok(seen.startsWith(full.slice(0, SHELL_CAP_HEAD)), "the start is kept");
    assert.ok(seen.endsWith(full.slice(-SHELL_CAP_TAIL)), "the end is kept");
    const path = /Full output: (\S+) /.exec(seen)?.[1];
    assert.ok(path && path.startsWith(scratch), `the note names the path (${path})`);
    assert.equal(readFileSync(path, "utf8"), full, "reading that path returns all 60,000 characters");
    assert.equal(readFileSync(path, "utf8").length, 60_000);
    // the model's other content (the exit-code line) and the tool's own structured output follow the same text
    assert.equal(event.result.content[1].text, "Exited with code 1");
    assert.equal(event.result.output.output, seen, "the stored output says what the model saw");
  });

  test("a result OpenCode already cut keeps OpenCode's own file path and is cut from that file: the real start and a failure OpenCode dropped are kept", async () => {
    const whole = log(60_000, 150); // the failure is on line 150 (~6,700 characters in): past the kept start, inside the first 9,000 OpenCode drops
    const osFile = join(scratch, "sh_opencode.out");
    writeFileSync(osFile, whole);
    const event = cutByOpencode(whole, osFile);
    const arrived = event.result.content[0].text;
    await capWith({ save: () => assert.fail("no copy is made when OpenCode already named the file") }).afterExecute(event);
    const seen = seenText(event);
    assert.ok(seen.length <= SHELL_CAP_LIMIT);
    assert.ok(seen.includes(`Full output: ${osFile} `));
    assert.ok(!seen.includes("[lines 30-500"), "OpenCode's own note is replaced, not repeated");
    assert.ok(seen.startsWith(whole.slice(0, SHELL_CAP_HEAD)), "the true start of the output");
    assert.ok(whole.indexOf("FAIL src/parser") > SHELL_CAP_HEAD && whole.indexOf("FAIL src/parser") < 9_000, "fixture: the failure is in what OpenCode dropped");
    assert.ok(!arrived.includes("FAIL src/parser"), "and not in what it sent");
    assert.ok(seen.includes("FAIL src/parser.test.mjs"), "the failure in the part OpenCode dropped");
    assert.ok(seen.endsWith(whole.slice(-SHELL_CAP_TAIL)));
    // its file unreadable: the result is left exactly as OpenCode cut it, and the failure is logged
    const gone = cutByOpencode(whole, join(scratch, "nope.out"));
    const before = structuredClone(gone);
    const logged = [];
    await capWith({ log: (tag) => logged.push(tag) }).afterExecute(gone);
    assert.deepEqual(gone, before);
    assert.deepEqual(logged, ["shell_cap_error"]);
  });

  test("the whole result stays within 20,000 characters in the worst case: a long path, and far more failure lines than the budget", async () => {
    const lines = [];
    for (let i = 0; i < 6_000; i++) lines.push(`error: step ${i} failed with a rather long explanation of what went wrong in this stage of the build`);
    const longDir = join(scratch, "x".repeat(120));
    const event = shellEvent(lines.join("\n"));
    await createShellCap({ armOf: on, save: (text) => saveFullOutput(text, longDir) }).afterExecute(event);
    const seen = seenText(event);
    assert.ok(seen.length <= SHELL_CAP_LIMIT, `${seen.length} characters`);
    const keptPart = seen.slice(seen.indexOf("\n", seen.indexOf("failure lines found")) + 1, seen.indexOf("[end of the cut part"));
    const kept = keptPart.split("\n").filter((l) => l.startsWith("error: step"));
    assert.ok(keptPart.length <= SHELL_CAP_FAILURES, `failure lines are kept up to 3,000 characters (${keptPart.length})`);
    assert.ok(kept.length > 10, "and the first of them are kept");
    assert.match(seen, /[\d,]+ more failure lines were not kept/);
  });

  test("failure lines of the cut middle are kept in order; a '0 failed' summary is not a failure; a middle without any says so", () => {
    const filler = (n) => Array.from({ length: n }, (_, i) => `progress ${i} ........ fine`).join("\n");
    const text = [filler(400), "FAIL a > one", filler(200), "0 failed, 12 passed", filler(100), "panic: runtime error: index out of range", filler(100), "Traceback (most recent call last):", filler(600)].join("\n");
    const capped = capShellText(text, "/tmp/full");
    assert.ok(capped);
    const order = ["FAIL a > one", "panic: runtime error", "Traceback (most recent call last):"].map((s) => capped.text.indexOf(s));
    assert.ok(order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2], JSON.stringify(order));
    assert.ok(!capped.text.includes("0 failed, 12 passed"));
    const clean = capShellText(filler(2_000), "/tmp/full");
    assert.match(clean.text, /no lines matching common failure words were kept; the full output is at \/tmp\/full /);
  });

  test("the failure lines real tools print are all found in the cut middle (and a '0 failed' summary does not hide '3 errors' on its line)", () => {
    const real = [
      "TypeError: Cannot read properties of undefined (reading 'items')",
      "    at parseList (/app/src/parser.js:12:9)",
      "Traceback (most recent call last):",
      "ValueError: invalid literal for int() with base 10: 'x'",
      "E   AssertionError: assert 2 == 3",
      "E       assert 2 == 3",
      "./main.go:12:2: cannot use x (variable of type int) as string value",
      "./main.go:12:2: undefined: foo",
      'Exception in thread "main" java.lang.NullPointerException',
      " × parses a nested list 3ms",
      "thread 'main' panicked at src/main.rs:5:5:",
      "npm ERR! code ELIFECYCLE",
      "Segmentation fault (core dumped)",
      "Tests: 0 failed, 3 errors",
    ];
    const filler = (n) => Array.from({ length: n }, (_, i) => `progress ${i} ........ fine`).join("\n");
    const capped = capShellText([filler(500), ...real.flatMap((line) => [line, filler(40)]), filler(900)].join("\n"), "/tmp/full");
    assert.ok(capped);
    for (const line of real) assert.ok(capped.text.includes(line), `kept: ${line}`);
    assert.ok(!capped.text.includes("no lines matching common failure words"));
  });

  test("a cut never splits a character in two (emoji at the boundaries)", () => {
    const text = "😀".repeat(10_000); // 20,000 UTF-16 units: over the limit by one pair below
    const capped = capShellText(`${text}😀`, "/tmp/full");
    assert.ok(capped);
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(capped.text) && !/(?<![\ud800-\udbff])[\udc00-\udfff]/.test(capped.text), "no lone surrogate");
  });
});

// ---- AC6.2 ----

describe("AC6.2: an output within the limit is passed unchanged", () => {
  test("19,000 characters (and exactly 20,000): untouched, no copy made; 20,001: capped", async () => {
    for (const size of [19_000, 20_000]) {
      const event = shellEvent(log(size, 100));
      const before = structuredClone(event);
      await capWith({ save: () => assert.fail("no copy for a result that is passed unchanged") }).afterExecute(event);
      assert.deepEqual(event, before, `${size} characters`);
    }
    const over = shellEvent(log(20_001, 100));
    await capWith().afterExecute(over);
    assert.ok(seenText(over).length < 20_001 && seenText(over).includes("Full output:"));
  });
});

// ---- AC6.3 ----

describe("AC6.3: what is already in the history is never changed afterwards", () => {
  test("capping a new result leaves every earlier result byte-identical; capping a capped result changes nothing more", async () => {
    const cap = capWith();
    const earlierSmall = shellEvent(log(1_000));
    const earlierBig = shellEvent(log(45_000, 200));
    await cap.afterExecute(earlierBig);
    await cap.afterExecute(earlierSmall);
    const frozen = JSON.stringify([earlierSmall, earlierBig]);

    await cap.afterExecute(shellEvent(log(80_000, 700)));
    assert.equal(JSON.stringify([earlierSmall, earlierBig]), frozen, "earlier results are not touched by a later call");

    await cap.afterExecute(earlierBig); // the same result seen again (a replayed hook) is already within the limit
    assert.equal(JSON.stringify([earlierSmall, earlierBig]), frozen, "a capped result is stable");
  });

  test("the plugin acts only through the per-call `execute.after` hook: it registers no hook that rewrites the message history", async () => {
    const tool = [];
    const session = [];
    await pluginDef.setup({
      location: { directory: "/work/proj" },
      session: { get: async () => ({ metadata: { manta: { shellCap: "on" } } }), hook: async (name) => void session.push(name) },
      tool: { transform: async () => undefined, hook: async (name, fn) => void tool.push({ name, fn }) },
    });
    // the other `execute.after` hook adds a line to an empty port lookup (lib/shellLock.ts)
    // the five `execute.before` hooks are the web, file, merge and command guards and the shell-wait rule; all act on the call being made, never on the history
    assert.deepEqual(tool.map((t) => t.name).sort(), ["execute.after", "execute.after", "execute.before", "execute.before", "execute.before", "execute.before", "execute.before"]);
    assert.ok(!session.includes("messages"), "no message-history hook");
  });
});

// ---- the A/B: only the "on" arm is capped, and nothing breaks when the arm can't be known ----

describe("the trial arm decides, and every doubt means 'do not cut'", () => {
  test("a session whose record says on is capped; off, unstamped and unreadable are not", async () => {
    const records = { ses_on: { metadata: { manta: { shellCap: "on" } } }, ses_off: { metadata: { manta: { shellCap: "off" } } }, ses_chat: { metadata: {} } };
    const armOf = createShellCapArmLookup(async (id) => {
      if (!(id in records)) throw new Error("session read failed");
      return { data: records[id] };
    });
    const cap = createShellCap({ armOf, save: (text) => saveFullOutput(text, scratch) });
    const run = async (sessionID) => {
      const event = shellEvent(log(30_000, 200), { sessionID });
      await cap.afterExecute(event);
      return seenText(event).length;
    };
    assert.ok((await run("ses_on")) <= SHELL_CAP_LIMIT);
    assert.equal(await run("ses_off"), 30_000);
    assert.equal(await run("ses_chat"), 30_000);
    assert.equal(await run("ses_missing"), 30_000);
    records.ses_missing = { metadata: { manta: { shellCap: "on" } } };
    assert.ok((await run("ses_missing")) <= SHELL_CAP_LIMIT, "a failed read is not remembered");
  });

  test("the session record is read once per session", async () => {
    let reads = 0;
    const armOf = createShellCapArmLookup(async () => (reads++, { metadata: { manta: { shellCap: "on" } } }));
    await armOf("ses_a");
    await armOf("ses_a");
    assert.equal(reads, 1);
  });

  test("only a finished shell call is touched: another tool's long result, and a failed call, are left alone", async () => {
    for (const patch of [{ tool: "read" }, { tool: "grep" }, { status: "error" }]) {
      const event = shellEvent(log(40_000), patch);
      const before = structuredClone(event);
      await capWith().afterExecute(event);
      assert.deepEqual(event, before, JSON.stringify(patch));
    }
  });

  test("when no copy of the full output can be made, the result is NOT cut (the model would have no way back) and the failure is logged", async () => {
    const logged = [];
    const event = shellEvent(log(40_000, 100));
    const before = structuredClone(event);
    await createShellCap({ armOf: on, save: () => { throw new Error("disk full"); }, log: (tag, fields) => logged.push({ tag, ...fields }) }).afterExecute(event);
    assert.deepEqual(event, before);
    assert.deepEqual(logged, [{ tag: "shell_cap_error", msg: "disk full" }]);
  });
});

// ---- registration through the plugin entry ----

describe("plugin entry: the execute.after hook", () => {
  test("registered on the real plugin, it caps a long shell result of an on session and leaves an off session's", async () => {
    const hooks = {};
    const sessions = { ses_on: { metadata: { manta: { shellCap: "on" } } }, ses_off: { metadata: { manta: { shellCap: "off" } } } };
    process.env.XDG_DATA_HOME = scratch;
    await pluginDef.setup({
      location: { directory: "/work/proj" },
      session: { get: async ({ sessionID }) => sessions[sessionID], hook: async () => undefined },
      tool: { transform: async () => undefined, hook: async (name, fn) => void (hooks[name] = fn) },
    });
    const onEvent = shellEvent(log(50_000, 300), { sessionID: "ses_on" });
    const offEvent = shellEvent(log(50_000, 300), { sessionID: "ses_off" });
    await hooks["execute.after"](onEvent);
    await hooks["execute.after"](offEvent);
    assert.ok(seenText(onEvent).length <= SHELL_CAP_LIMIT);
    assert.ok(seenText(onEvent).includes(join(scratch, "opencode", "tool-output", "tool_")), "the default copy lands in OpenCode's tool-output folder");
    assert.equal(seenText(offEvent).length, 50_000);
  });

  test("an instance with no tool hook, or one whose registration throws, still sets up (fail open)", async () => {
    for (const toolHook of [undefined, async () => { throw new Error("no such hook"); }]) {
      await pluginDef.setup({ location: { directory: "/work/proj" }, tool: { transform: async () => undefined, ...(toolHook ? { hook: toolHook } : {}) } });
    }
  });
});
