// The per-request fingerprint log of the manta-claude-max plugin (docs/specs/token-optimisation.md, Brief R3, step 5):
// one content-free JSON line per Anthropic / OpenAI request, naming the first section that differs from the session's
// previous request, so a prompt-cache loss can be attributed. Pure logic + a temp dir; no OpenCode, no network.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fingerprintLines, loadClaudeMax } from "./claude-max-kit.mjs";

const { tree, load } = await loadClaudeMax();
const fp = await load("fingerprint");
const exchange = await load("exchange");
const creds = await load("creds");

const scratch = mkdtempSync(join(tmpdir(), "manta-fp-test-"));
after(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await tree.cleanup();
});
let n = 0;
const freshDir = () => join(scratch, `d${n++}`);

const SECRET = "sk-ant-oat01-SUPERSECRET-token-value";
const PRIVATE_TEXT = "my private plan for the acquisition of ACME";
const text = (t, extra = {}) => ({ type: "text", text: t, ...extra });
const user = (t) => ({ role: "user", content: [text(t)] });
const asst = (t) => ({ role: "assistant", content: [text(t)] });
const body = (over = {}) =>
  JSON.stringify({
    model: "claude-opus-5-5",
    system: [text("You are Claude Code, Anthropic's official CLI for Claude."), text("agent prompt"), text(`lead brief with ${SECRET}`)],
    tools: [{ name: "shell", description: `runs commands; key ${SECRET}`, input_schema: { type: "object" } }],
    messages: [user(`hello ${PRIVATE_TEXT}`), asst("hi"), user("go on")],
    ...over,
  });
const input = (over = {}) => ({ sessionID: "ses_1", kind: "primary", provider: "claude", model: "claude-opus-5-5", seat: "seat-a", incoming: body(), outgoing: body(), ...over });
const make = (over = {}) => {
  const dir = freshDir();
  let t = 1_000;
  const logs = [];
  const f = fp.createFingerprinter({ dir: () => dir, now: () => (t += 10), log: (tag, fields) => logs.push([tag, fields]), ...over });
  const lines = () => fingerprintLines(f, dir, fp.FINGERPRINT_FILE); // the lines are written after the request has been handed off: the queue is worked off first
  return { f, dir, lines, logs };
};

describe("one line per request, no content", () => {
  test("the line names time, session, provider, model, seat, hashes of tools and of each system block, the message count and the ttls sent", () => {
    const { f, lines } = make();
    f.record(input({ outgoing: body({ cache_control: { type: "ephemeral" }, tools: [{ name: "shell", cache_control: { type: "ephemeral", ttl: "1h" } }] }) }));
    const [l] = lines();
    assert.equal(l.t, 1_010);
    assert.equal(l.sid, "ses_1");
    assert.equal(l.prov, "anthropic");
    assert.equal(l.model, "claude-opus-5-5");
    assert.equal(l.seat, "seat-a");
    assert.equal(l.kind, "primary");
    assert.match(l.tools, /^[0-9a-f]{10}$/);
    assert.equal(l.sys.length, 3);
    for (const h of l.sys) assert.match(h, /^[0-9a-f]{10}$/);
    assert.equal(l.msgs, 3);
    assert.deepEqual(l.ttl, ["1h", "default"]);
    assert.equal(l.diff, "start", "nothing to compare with yet");
  });

  test("the file holds no message text, no system text, no tool text and no secret", () => {
    const { f, dir, lines } = make();
    f.record(input());
    f.record(input({ incoming: body({ messages: [user(`hello ${PRIVATE_TEXT}`), asst("hi"), user("go on"), asst("more")] }) }));
    f.flushSync();
    const raw = readFileSync(join(dir, fp.FINGERPRINT_FILE), "utf8");
    for (const leak of [SECRET, "SUPERSECRET", PRIVATE_TEXT, "acquisition", "agent prompt", "lead brief", "runs commands", "Claude Code", "go on"]) {
      assert.equal(raw.includes(leak), false, `leaked: ${leak}`);
    }
    assert.equal(lines().length, 2);
  });

  test("the OpenAI (ChatGPT Codex) body: instructions are system[0], input is the messages", () => {
    const { f, lines } = make();
    const b = JSON.stringify({ model: "gpt-6.2-sol", instructions: `long instructions ${SECRET}`, input: [{ role: "user", content: "hi" }], tools: [{ type: "function", name: "x" }] });
    f.record(input({ provider: "codex", model: "gpt-6.2-sol", seat: "live", incoming: b, outgoing: b }));
    const [l] = lines();
    assert.equal(l.prov, "openai");
    assert.equal(l.sys.length, 1);
    assert.equal(l.msgs, 1);
    assert.deepEqual(l.ttl, []);
  });

  test("a body that is not JSON, or has no body at all, still leaves a line and never throws", () => {
    const { f, lines } = make();
    f.record(input({ incoming: "not json", outgoing: "not json" }));
    f.record(input({ sessionID: "ses_2", incoming: null, outgoing: null }));
    const [a, b] = lines();
    assert.equal(a.msgs, 0);
    assert.deepEqual(a.sys, []);
    assert.equal(b.sid, "ses_2");
  });
});

describe("the first section that differs from the session's previous request", () => {
  const second = (over, base = {}) => {
    const { f, lines } = make();
    f.record(input(base));
    f.record(input(over));
    return lines()[1];
  };
  const grown = (extra) => body({ messages: [user(`hello ${PRIVATE_TEXT}`), asst("hi"), user("go on"), ...extra] });

  test("plain growth of the conversation is 'none'", () => {
    assert.equal(second({ incoming: grown([asst("done")]) }).diff, "none");
  });

  test("a changed system block is named by its position, and the blocks before it are not blamed", () => {
    const changed = body({ system: [text("You are Claude Code, Anthropic's official CLI for Claude."), text("agent prompt"), text("lead brief CHANGED")] });
    const l = second({ incoming: changed });
    assert.equal(l.diff, "system[2]");
  });

  test("a block that appears is the first section that differs (request N+1 gained what request N lacked)", () => {
    const two = body({ system: [text("You are Claude Code, Anthropic's official CLI for Claude."), text("agent prompt")] });
    assert.equal(second({ incoming: body() }, { incoming: two }).diff, "system[2]");
    assert.equal(second({ incoming: two }, { incoming: body() }).diff, "system[2]", "and one that disappears");
  });

  test("a changed tool list, model and seat each name themselves; the tool list wins over a later system change", () => {
    assert.equal(second({ incoming: body({ tools: [{ name: "other" }] }) }).diff, "tools");
    assert.equal(second({ incoming: body({ tools: [{ name: "other" }], system: [text("x")] }) }).diff, "tools");
    assert.equal(second({ model: "claude-sonnet-5-5" }).diff, "model");
    assert.equal(second({ seat: "seat-b" }).diff, "seat");
    assert.equal(second({ seat: "live", model: "claude-sonnet-5-5" }).diff, "model", "model comes first: it changes everything after it too");
  });

  test("a rewritten earlier message is 'messages' with its position; a shorter history too; a moved cache_control is not a change", () => {
    const l = second({ incoming: body({ messages: [user("EDITED"), asst("hi"), user("go on")] }) });
    assert.equal(l.diff, "messages");
    assert.equal(l.at, 0);
    assert.equal(second({ incoming: body({ messages: [user(`hello ${PRIVATE_TEXT}`)] }) }).diff, "messages");
    const marked = (i) => body({ messages: [user(`hello ${PRIVATE_TEXT}`), asst("hi"), { role: "user", content: [text("go on", i ? { cache_control: { type: "ephemeral" } } : {})] }] });
    assert.equal(second({ incoming: marked(0) }, { incoming: marked(1) }).diff, "none");
    const sysMarked = body({ system: [text("You are Claude Code, Anthropic's official CLI for Claude."), text("agent prompt", { cache_control: { type: "ephemeral" } }), text(`lead brief with ${SECRET}`)] });
    assert.equal(second({ incoming: sysMarked }).diff, "none", "a breakpoint on a block is not a change of the block");
  });

  test("the billing header's version (a changed Claude Code version claim) is named 'billing'", () => {
    const out = (v) => body({ system: [{ type: "text", text: `x-anthropic-billing-header: cc_version=${v}.abc; cc_entrypoint=sdk-cli; cch=12345;` }] });
    assert.equal(second({ outgoing: out("2.1.300") }, { outgoing: out("2.1.293") }).diff, "billing");
    assert.equal(second({ outgoing: out("2.1.300") }, { outgoing: out("2.1.300") }).diff, "none");
  });

  test("another session, and another kind of request of the same session (a title), are compared with their own history", () => {
    const { f, lines } = make();
    f.record(input());
    f.record(input({ sessionID: "ses_other", incoming: body({ tools: [] }) }));
    f.record(input({ kind: "title", incoming: body({ system: [text("title agent")] }) }));
    f.record(input({ incoming: grown([asst("x")]) }));
    assert.deepEqual(lines().map((l) => l.diff), ["start", "start", "start", "none"]);
  });

  test("the history of a session is bounded", () => {
    const { f, lines } = make({ maxSessions: 3 });
    for (let i = 0; i < 4; i++) f.record(input({ sessionID: `s${i}` }));
    f.record(input({ sessionID: "s0" })); // forgotten
    f.record(input({ sessionID: "s3" })); // remembered
    assert.deepEqual(lines().slice(-2).map((l) => l.diff), ["start", "none"]);
  });
});

// OpenCode 2.6.7 sends the system prompt as the first `developer` item of `input`, not as `instructions`, and a WebSocket continuation
// (`previous_response_id`) sends none at all.
describe("the OpenAI system prompt as the first developer message", () => {
  const developer = (content) => ({ role: "developer", content });
  const hi = { role: "user", content: [{ type: "input_text", text: "hi" }] };
  const more = { role: "user", content: [{ type: "input_text", text: "more" }] };
  const full = (prompt = "the system prompt", extra = []) => ({ model: "gpt-6.3-astra", input: [developer(prompt), hi, ...extra] });
  const continuation = (items = [more]) => ({ model: "gpt-6.3-astra", previous_response_id: "resp_1", input: items });
  const record = (bodies) => {
    const { f, lines } = make();
    for (const b of bodies) {
      const s = JSON.stringify(b);
      f.record(input({ provider: "codex", model: "gpt-6.3-astra", seat: "live", incoming: s, outgoing: s }));
    }
    return lines();
  };

  test("it is the system block, and is not counted as a message or as a tool output", () => {
    const [a, b] = record([full("the system prompt"), full("the system prompt CHANGED")]);
    assert.equal(a.sys.length, 1);
    assert.equal(a.msgs, 1);
    assert.equal(b.diff, "system[0]");
  });

  test("`at` and `tool` count from the message after the system prompt", () => {
    const out = (o) => ({ type: "function_call_output", call_id: "c", output: o });
    const [, b] = record([full("p", [out("long")]), full("p", [out("pruned")])]);
    assert.deepEqual([b.diff, b.at, b.tool], ["messages", 1, true]);
  });

  test("a prompt as a list of text parts is the same prompt", () => {
    const [a, b, c] = record([full([{ type: "input_text", text: "the system prompt" }]), full("the system prompt"), full([{ type: "input_text", text: "other" }])]);
    assert.equal(a.sys.length, 1);
    assert.equal(a.msgs, 1);
    assert.equal(b.diff, "none");
    assert.equal(c.diff, "system[0]");
  });

  test("full, continuation, full with the same prompt: the system prompt never looks changed", () => {
    const [a, b, c] = record([full(), continuation(), full("the system prompt", [more])]);
    assert.deepEqual([b.diff, c.diff], ["none", "none"]);
    assert.deepEqual(b.sys, [], "the line says what was sent");
    assert.deepEqual(c.sys, a.sys);
  });

  test("a prompt changed by the last full frame is compared with the last full frame", () => {
    const [, b, c] = record([full(), continuation(), full("the system prompt CHANGED", [more])]);
    assert.deepEqual([b.diff, c.diff], ["none", "system[0]"]);
  });

  test("first line after a restart is a continuation, then a full frame: no system difference", () => {
    const [a, b] = record([continuation(), full()]);
    assert.deepEqual([a.diff, b.diff], ["start", "none"]);
  });

  test("a developer message inside a continuation is a message, never the system prompt", () => {
    const [, b, c] = record([full(), continuation([developer("a reminder"), more]), full()]);
    assert.deepEqual([b.sys, b.msgs, b.diff], [[], 2, "none"]);
    assert.equal(c.diff, "none");
  });

  test("the `instructions` shape is still read, and then a developer item is a message", () => {
    const old = (instructions) => ({ model: "gpt-6.3-astra", instructions, input: [developer("x"), hi] });
    const [a, b] = record([old("sys"), old("sys 2")]);
    assert.equal(a.sys.length, 1);
    assert.equal(a.msgs, 2);
    assert.equal(b.diff, "system[0]");
  });
});

describe("off the request's path (N1)", () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  test("record returns before anything is parsed, hashed or written; the line follows once the caller has yielded", async () => {
    const { f, dir } = make();
    const file = join(dir, fp.FINGERPRINT_FILE);
    f.record(input());
    assert.equal(existsSync(file), false, "nothing is written while the request is still being built");
    await tick();
    await tick();
    assert.equal(existsSync(file), true);
    assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 1);
  });

  test("a request is not delayed by hashing: record itself does no work on a large body", () => {
    const calls = [];
    const { f } = make({ schedule: (fn) => calls.push(fn) });
    const big = body({ messages: Array.from({ length: 4000 }, (_, i) => user(`m${i} ${"x".repeat(900)}`)) });
    const started = process.hrtime.bigint();
    f.record(input({ incoming: big, outgoing: big }));
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(calls.length, 1, "the work is handed to the scheduler, not done in the call");
    assert.ok(ms < 5, `record took ${ms} ms`);
  });

  test("the comparison with the session's previous request stays in the order the requests were issued", async () => {
    const { f, lines } = make();
    const grown = (n) => body({ messages: [user("a"), ...Array.from({ length: n }, (_, i) => asst(`r${i}`))] });
    f.record(input({ incoming: grown(1) }));
    f.record(input({ incoming: grown(2) }));
    f.record(input({ incoming: body({ tools: [] }) })); // a changed tool list, issued third
    f.record(input({ sessionID: "ses_other" }));
    for (let i = 0; i < 6; i++) await tick();
    const out = lines();
    assert.deepEqual(out.map((l) => [l.sid, l.diff]), [["ses_1", "start"], ["ses_1", "none"], ["ses_1", "tools"], ["ses_other", "start"]]);
    assert.deepEqual(out.map((l) => l.t), [1010, 1020, 1030, 1040], "the time is the one of the request, not of the write");
  });

  test("an unbounded burst does not pile up request bodies: past the cap the oldest are worked off inline, in order", () => {
    const { f, lines } = make({ schedule: () => {} });
    for (let i = 0; i < 100; i++) f.record(input({ incoming: body({ messages: [user(`m${i}`)] }) }));
    assert.ok(lines().length === 100, "every request still leaves its line");
  });
});

describe("the bounded file", () => {
  test("it lives under the state dir with a mode that only the user can read, and is rotated at the limit keeping ONE old file", () => {
    const dir = freshDir();
    const f = fp.createFingerprinter({ dir: () => dir, maxBytes: 600, now: () => 1 });
    for (let i = 0; i < 40; i++) f.record(input({ sessionID: `s${i}` }));
    f.flushSync();
    const names = readdirSync(dir).sort();
    assert.deepEqual(names, [fp.FINGERPRINT_FILE, `${fp.FINGERPRINT_FILE}.1`]);
    assert.ok(statSync(join(dir, fp.FINGERPRINT_FILE)).size <= 600 + 400, "the live file stays near the limit");
    assert.ok(statSync(join(dir, `${fp.FINGERPRINT_FILE}.1`)).size > 0);
    assert.equal(statSync(join(dir, fp.FINGERPRINT_FILE)).mode & 0o077, 0, "0600");
    // every line of both files is a whole JSON line
    for (const name of names) for (const l of readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean)) JSON.parse(l);
  });

  test("a file that is already over the limit at start is rotated before the first append", () => {
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fp.FINGERPRINT_FILE), "x".repeat(2000) + "\n");
    const f = fp.createFingerprinter({ dir: () => dir, maxBytes: 1000, now: () => 1 });
    f.record(input());
    f.flushSync();
    assert.equal(readFileSync(join(dir, `${fp.FINGERPRINT_FILE}.1`), "utf8").length, 2001);
    assert.equal(readFileSync(join(dir, fp.FINGERPRINT_FILE), "utf8").split("\n").filter(Boolean).length, 1);
  });

  test("the default directory is <state home>/.manta, state home honouring MANTA_STATE_HOME", () => {
    assert.equal(fp.fingerprintDir({ MANTA_STATE_HOME: "/tmp/sandbox" }), join("/tmp/sandbox", ".manta"));
    assert.match(fp.fingerprintDir({}), /\.manta$/);
  });

  test("a write that fails is reported (an _error line, once per distinct message) and never throws", () => {
    const logs = [];
    const notADir = join(scratch, "a-file");
    writeFileSync(notADir, "x");
    const f = fp.createFingerprinter({ dir: () => join(notADir, "inside"), log: (tag, fields) => logs.push([tag, fields]) });
    f.record(input());
    f.record(input());
    f.flushSync();
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], "fingerprint_error");
    assert.equal(JSON.stringify(logs[0][1]).includes(SECRET), false);
  });
});

describe("the exchange's one call site", () => {
  const stateRoot = join(scratch, "ex-state");
  const liveFile = join(scratch, "live.json");
  writeFileSync(liveFile, JSON.stringify({ claudeAiOauth: { accessToken: "LIVE-TOKEN", expiresAt: Date.now() + 3_600_000 } }));
  const writeSeat = (name, token) => {
    const f = join(stateRoot, ".manta-secrets", "accounts", "claude", name, ".credentials.json");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: Date.now() + 3_600_000 } }));
    return f;
  };
  const resolver = (seatFor) => ({
    seatFor: async (...a) => ({ ok: true, result: await seatFor(...a) }),
    refresh: async () => null,
    limit: async () => null,
    forget: () => {},
    remember: () => {},
  });
  const make2 = (seatFor, extra = {}) =>
    exchange.createExchange({
      resolver: resolver(seatFor),
      credentials: creds.createCredentialReader({ rootDir: () => join(stateRoot, ".manta-secrets", "accounts"), liveFile: () => liveFile }),
      parentOf: async () => null,
      send: async () => new Response("{}"),
      sleep: async () => {},
      env: { ANTHROPIC_CLI_VERSION: "2.1.300" },
      ...extra,
    });
  const req = () => new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: body() });

  test("a signed request is fingerprinted with the identity it was sent under and the body as OpenCode built it vs as sent", async () => {
    const seen = [];
    const ex = make2(async () => ({ seatId: null, live: true }), { fingerprint: (r) => seen.push(r) });
    await ex.onRequest({ request: req(), sessionID: "ses_x", kind: "primary", model: { id: "claude-opus-5-5" } });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].sessionID, "ses_x");
    assert.equal(seen[0].provider, "claude");
    assert.equal(seen[0].model, "claude-opus-5-5");
    assert.equal(seen[0].seat, "live");
    assert.equal(seen[0].kind, "primary");
    assert.equal(seen[0].incoming, body());
    assert.match(seen[0].outgoing, /x-anthropic-billing-header/);
  });

  test("the seat id is what is logged for a seat; a request nobody could sign says 'none'; a request with no session is not logged", async () => {
    const seen = [];
    const ex = make2(async () => ({ seatId: "seat-9", live: true }), { fingerprint: (r) => seen.push(r) });
    await ex.onRequest({ request: req(), sessionID: "ses_x" });
    assert.equal(seen[0].seat, "live", "the live login signed it, whatever seat the conversation is placed on");
    const seat = writeSeat("seat-9", "TOKEN-9");
    const onSeat = make2(async () => ({ seatId: "seat-9", live: false, credentialFile: seat }), { fingerprint: (r) => seen.push(r) });
    await onSeat.onRequest({ request: req(), sessionID: "ses_z" });
    assert.equal(seen.pop().seat, "seat-9");
    const none = make2(async () => ({ seatId: null, live: true }), { fingerprint: (r) => seen.push(r), credentials: creds.createCredentialReader({ rootDir: () => stateRoot, liveFile: () => join(scratch, "nope.json") }) });
    await none.onRequest({ request: req(), sessionID: "ses_y" });
    assert.equal(seen[1].seat, "none");
    await ex.onRequest({ request: req() });
    assert.equal(seen.length, 2);
  });

  test("a fingerprint that throws changes nothing about the request: it is still signed, and the failure is reported", async () => {
    const logs = [];
    const ex = make2(async () => ({ seatId: null, live: true }), {
      fingerprint: () => {
        throw new Error("disk full");
      },
      log: (tag, fields) => logs.push([tag, fields]),
    });
    const event = { request: req(), sessionID: "ses_x" };
    await ex.onRequest(event);
    assert.equal(event.request.headers.get("authorization"), "Bearer LIVE-TOKEN");
    assert.ok(logs.some(([tag]) => tag === "fingerprint_error"));
  });

  test("without the dependency nothing is written and nothing changes", async () => {
    const ex = make2(async () => ({ seatId: null, live: true }));
    const event = { request: req(), sessionID: "ses_x" };
    await ex.onRequest(event);
    assert.equal(event.request.headers.get("authorization"), "Bearer LIVE-TOKEN");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Token savings 7: attribution without an idle gap (docs/superpowers/specs/2026-12-16-token-savings-wave1.md). Observation only.
// ---------------------------------------------------------------------------------------------------------------------------------

const toolResult = (id, t) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [text(t)] }] });
const toolUse = (id) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "shell", input: {} }] });
/** A history of `n` tool round trips after one user message. */
const history = (n, outputOf = (i) => `output ${i}`) => [user("go"), ...Array.from({ length: n }, (_, i) => [toolUse(`t${i}`), toolResult(`t${i}`, outputOf(i))]).flat()];

describe("AC7.1 a pruned tool output shows up with the message's index and as a tool output", () => {
  const lineAfter = (first, second) => {
    const { f, lines } = make();
    f.record(input({ incoming: body({ messages: first }), outgoing: body({ messages: first }) }));
    f.record(input({ incoming: body({ messages: second }), outgoing: body({ messages: second }) }));
    return lines()[1];
  };

  test("the third-oldest tool output replaced by OpenCode's pruning: diff messages, its index, tool true", () => {
    const before = history(5);
    // tool outputs sit at indexes 2, 4, 6, 8, 10 → the third-oldest is index 6
    const after = history(5, (i) => (i === 2 ? "[Old tool result content cleared]" : `output ${i}`));
    const l = lineAfter(before, [...after, asst("next")]);
    assert.equal(l.diff, "messages");
    assert.equal(l.at, 6, "the number of messages before the first one that differs");
    assert.equal(l.tool, true);
  });

  test("an edited message that is not a tool output says tool false", () => {
    const before = history(3);
    const after = before.map((m, i) => (i === 0 ? user("EDITED") : m));
    const l = lineAfter(before, after);
    assert.deepEqual([l.diff, l.at, l.tool], ["messages", 0, false]);
  });

  test("the OpenAI shape (function_call_output items) counts as a tool output", () => {
    const items = (out) => [{ role: "user", content: "go" }, { type: "function_call", call_id: "c", name: "x", arguments: "{}" }, { type: "function_call_output", call_id: "c", output: out }];
    const mk = (out) => JSON.stringify({ model: "gpt-6.2-sol", instructions: "i", input: items(out) });
    const { f, lines } = make();
    f.record(input({ provider: "codex", model: "gpt-6.2-sol", incoming: mk("a"), outgoing: mk("a") }));
    f.record(input({ provider: "codex", model: "gpt-6.2-sol", incoming: mk("[cleared]"), outgoing: mk("[cleared]") }));
    const l = lines()[1];
    assert.deepEqual([l.diff, l.at, l.tool], ["messages", 2, true]);
  });

  test("growth and a moved breakpoint carry no tool field; the line stays small however long the history is (no per-message hashes on it)", () => {
    const { f, lines } = make();
    const long = history(300);
    f.record(input({ incoming: body({ messages: long }), outgoing: body({ messages: long }) }));
    f.record(input({ incoming: body({ messages: [...long, asst("x")] }), outgoing: body({ messages: [...long, asst("x")] }) }));
    const [a, b] = lines();
    assert.equal(b.diff, "none");
    assert.equal("tool" in b, false);
    assert.equal(a.msgs, 601);
    assert.ok(JSON.stringify(a).length < 700 && JSON.stringify(b).length < 700, `a line is ${JSON.stringify(b).length} bytes`);
  });
});

describe("what else a line says: effort, agent, process, parallel requests, compactions, the seat move", () => {
  test("effort comes from the body (Anthropic output_config / thinking, OpenAI reasoning) or the variant; a change of it is named 'effort', after tools and system, before messages", () => {
    const { f, lines } = make();
    f.record(input({ incoming: body({ output_config: { effort: "high" } }), agent: "build" }));
    f.record(input({ incoming: body({ output_config: { effort: "low" } }), agent: "build" }));
    f.record(input({ incoming: body({ output_config: { effort: "low" }, messages: [user("different")] }), variant: "max" }));
    const [a, b, c] = lines();
    assert.deepEqual([a.eff, a.agent], ["high", "build"]);
    assert.deepEqual([b.diff, b.eff], ["effort", "low"]);
    assert.equal(c.diff, "messages", "same effort as before: the history change is what is named");
    const t = make();
    t.f.record(input({ incoming: body({ thinking: { type: "enabled", budget_tokens: 8000 } }) }));
    t.f.record(input({ incoming: body({ thinking: { type: "enabled", budget_tokens: 16000 }, tools: [{ name: "x" }] }) }));
    const [t1, t2] = t.lines();
    assert.equal(t1.eff, "enabled:8000");
    assert.equal(t2.diff, "tools", "a changed tool list is the first section in the order the cache reads");
    const o = make();
    const oa = JSON.stringify({ model: "gpt-6.2-sol", instructions: "i", input: [], reasoning: { effort: "medium" } });
    o.f.record(input({ provider: "codex", incoming: oa, outgoing: oa }));
    assert.equal(o.lines()[0].eff, "medium");
    const v = make();
    v.f.record(input({ variant: "high" }));
    assert.equal(v.lines()[0].eff, "high");
  });

  test("effort and agent are short enumerations: anything else is cut and stripped, never free text", () => {
    const { f, lines } = make();
    f.record(input({ incoming: body({ output_config: { effort: `high ${PRIVATE_TEXT} ${"y".repeat(100)}` } }), agent: `agent with spaces ${"z".repeat(100)}` }));
    const [l] = lines();
    assert.ok(l.eff.length <= 24 && !/\s/.test(l.eff));
    assert.ok(l.agent.length <= 40 && !/\s/.test(l.agent));
  });

  test("every line carries the process id and a counter that moves when the plugin is set up again (a reload)", () => {
    const a = make({ proc: 4242 });
    const b = make({ proc: 4242 });
    a.f.record(input());
    b.f.record(input());
    const [la] = a.lines();
    const [lb] = b.lines();
    assert.equal(la.proc, 4242);
    assert.equal(lb.gen, la.gen + 1);
  });

  test("compaction requests since the session's previous primary line are counted on that line", () => {
    const { f, lines } = make();
    f.record(input());
    f.record(input({ kind: "compaction" }));
    f.record(input({ kind: "compaction" }));
    f.record(input({ incoming: body({ messages: [user("summary")] }) }));
    f.record(input({ incoming: body({ messages: [user("summary"), asst("a")] }) }));
    const out = lines();
    assert.equal(out[3].cmp, 2);
    assert.equal("cmp" in out[4], false, "counted once");
  });

  test("a request sent while another request of the same session still waits for its response says par", () => {
    const { f, lines } = make();
    f.record(input({ awaitResult: true }));
    f.record(input({ awaitResult: true }));
    f.record(input({ sessionID: "other", awaitResult: true }));
    f.record(input({ kind: "title", awaitResult: true }));
    const out = lines();
    assert.equal("par" in out[0], false);
    assert.equal(out[1].par, 1);
    assert.equal("par" in out[2], false, "another session's request is not parallel");
    assert.equal("par" in out[3], false, "nor is another kind of request of the same session (a title has its own prefix)");
  });

  test("AC7.3 a seat move: the second line names the seat, the seat it left and the move's reason; the first line names no move", () => {
    const { f, lines } = make();
    f.record(input({ seat: "seat-1" }));
    f.record(input({ seat: "seat-2", moveReason: "exhausted" }));
    f.record(input({ seat: "seat-2", moveReason: "exhausted" }));
    f.record(input({ seat: "seat-3" }));
    const [a, b, c, d] = lines();
    assert.equal("from" in a && "mv" in a, false);
    assert.deepEqual([b.diff, b.seat, b.from, b.mv], ["seat", "seat-2", "seat-1", "exhausted"]);
    assert.equal("from" in c, false, "a reason is only recorded on the line where the seat changed");
    assert.deepEqual([d.seat, d.from, "mv" in d], ["seat-3", "seat-2", false], "a move whose reason is not known says so by saying nothing");
  });

  test("an OpenAI frame that continues an earlier response carries only the new messages: inc, and the history is not compared", () => {
    const full = (input_) => JSON.stringify({ type: "response.create", model: "gpt-6.2-sol", instructions: "i", input: input_ });
    const inc = JSON.stringify({ type: "response.create", model: "gpt-6.2-sol", instructions: "i", input: [{ type: "function_call_output", call_id: "c", output: "o" }], previous_response_id: "resp_1" });
    const { f, lines } = make();
    const p = { provider: "codex", model: "gpt-6.2-sol", seat: "live" };
    f.record(input({ ...p, incoming: full([{ role: "user", content: "go" }]), outgoing: full([{ role: "user", content: "go" }]) }));
    f.record(input({ ...p, incoming: inc, outgoing: inc }));
    f.record(input({ ...p, incoming: full([{ role: "user", content: "go" }, { type: "reasoning" }, { type: "function_call_output", call_id: "c", output: "o" }]), outgoing: "{}" }));
    const [a, b, c] = lines();
    assert.equal("inc" in a, false);
    assert.deepEqual([b.inc, b.msgs, b.diff], [1, 1, "none"]);
    assert.equal(c.diff, "none", "no false 'messages' diff after a continuation");
  });
});

describe("the cache result on the line", () => {
  const ok = { status: 200, read: 9000, write: 100, input: 5 };

  test("the line waits for the response's result and is written with it: out {s, cr, cw, in}", async () => {
    const { f, lines, dir } = make();
    const id = f.record(input({ awaitResult: true }));
    await new Promise((resolve) => setImmediate(resolve)); // the request is processed; its line waits
    assert.equal(existsSync(join(dir, fp.FINGERPRINT_FILE)), false);
    f.result(id, ok);
    assert.deepEqual(lines()[0].out, { s: 200, cr: 9000, cw: 100, in: 5 });
  });

  test("a result that arrives before the request was processed still lands on its line", () => {
    const { f, lines } = make({ schedule: () => {} });
    const id = f.record(input({ awaitResult: true }));
    f.result(id, ok);
    assert.deepEqual(lines()[0].out, { s: 200, cr: 9000, cw: 100, in: 5 });
  });

  test("a response that never ended is written without a result: when flushed, once it is AWAIT_MS old, or when too many wait", async () => {
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const flushed = make();
    flushed.f.record(input({ awaitResult: true }));
    assert.equal("out" in flushed.lines()[0], false);

    let t = 1_000;
    const old = make({ now: () => t });
    old.f.record(input({ sessionID: "x", awaitResult: true }));
    await tick();
    t += fp.AWAIT_MS + 1;
    old.f.record(input({ sessionID: "y", awaitResult: true })); // processing it writes the old one
    await tick();
    const file = join(old.dir, fp.FINGERPRINT_FILE);
    const onDisk = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(onDisk.map((l) => l.sid), ["x"]);
    assert.equal("out" in onDisk[0], false);

    const many = make();
    for (let i = 0; i < 130; i++) many.f.record(input({ sessionID: `s${i}`, awaitResult: true }));
    for (let i = 0; i < 80; i++) await tick(); // drain the queue: 130 lines are now waiting for a response, 128 is the cap
    const written = readFileSync(join(many.dir, fp.FINGERPRINT_FILE), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).sid);
    assert.deepEqual(written, ["s0", "s1"], "the two oldest were written without a result");
  });

  test("a plugin reload (a new fingerprinter in the same process) writes the lines the old one still held, without a result", () => {
    const old = make();
    old.f.record(input({ sessionID: "held", awaitResult: true }));
    // process the request so its line is held (waiting for the response), then "reload"
    return new Promise((resolve) =>
      setImmediate(() => {
        assert.equal(existsSync(join(old.dir, fp.FINGERPRINT_FILE)), false, "held, nothing on disk");
        fp.createFingerprinter({ dir: () => freshDir() });
        const written = readFileSync(join(old.dir, fp.FINGERPRINT_FILE), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
        assert.deepEqual(written.map((l) => [l.sid, "out" in l]), [["held", false]]);
        resolve();
      }),
    );
  });

  test("a process that exits with lines held writes them, without a result", () => {
    const dir = freshDir();
    const script = `
      import { pathToFileURL } from "node:url";
      const fp = await import(pathToFileURL(${JSON.stringify(join(tree.dir, "lib", "fingerprint.mjs"))}).href);
      const f = fp.createFingerprinter({ dir: () => ${JSON.stringify(dir)} });
      f.record({ sessionID: "held-at-exit", kind: "primary", provider: "claude", model: "m", seat: "live", incoming: "{}", outgoing: "{}", awaitResult: true });
      setImmediate(() => process.exit(0)); // the line is built and waiting for a response that never ends
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const written = readFileSync(join(dir, fp.FINGERPRINT_FILE), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(written.map((l) => [l.sid, "out" in l]), [["held-at-exit", false]]);
  });

  test("a result for a line that was already written adds nothing", () => {
    const { f, dir } = make();
    const id = f.record(input({ awaitResult: true }));
    f.flushSync();
    f.result(id, ok);
    assert.equal(readFileSync(join(dir, fp.FINGERPRINT_FILE), "utf8").split("\n").filter(Boolean).length, 1);
  });
});

describe("usage tap and the response is untouched", () => {
  const usage = load("usage");
  const sse = (events) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  const anthropic = sse([
    ["message_start", { type: "message_start", message: { id: "m", usage: { input_tokens: 7, cache_creation_input_tokens: 300, cache_read_input_tokens: 90000, output_tokens: 1 } } }],
    ["content_block_delta", { type: "content_block_delta", delta: { type: "text_delta", text: `secret ${PRIVATE_TEXT}` } }],
    ["message_delta", { type: "message_delta", usage: { output_tokens: 55 } }],
    ["message_stop", { type: "message_stop" }],
  ]);

  test("Anthropic: message_start's counts; a later message_delta without them changes nothing; one with them restates", async () => {
    const m = await usage;
    const results = [];
    const res = m.tapResponse(new Response(anthropic, { status: 200 }), "claude", (r) => results.push(r));
    assert.equal(await res.text(), anthropic, "the body is byte-identical");
    assert.deepEqual(results, [{ status: 200, read: 90000, write: 300, input: 7 }]);
    const tap = m.createUsageTap("claude");
    tap.push(anthropic);
    tap.push(sse([["message_delta", { type: "message_delta", usage: { input_tokens: 8, cache_read_input_tokens: 91000, output_tokens: 60 } }]]));
    assert.deepEqual(tap.counts(), { read: 91000, write: 300, input: 8 });
  });

  test("a non-streamed JSON body (no event boundary) is read at the end; a body split anywhere is read the same", async () => {
    const m = await usage;
    const json = JSON.stringify({ id: "m", usage: { input_tokens: 3, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 } });
    const tap = m.createUsageTap("claude");
    tap.push(json);
    assert.deepEqual(tap.counts(), { read: 10, write: 0, input: 3 });
    const split = m.createUsageTap("claude");
    for (let i = 0; i < anthropic.length; i += 7) split.push(anthropic.slice(i, i + 7));
    assert.deepEqual(split.counts(), { read: 90000, write: 300, input: 7 });
  });

  test("OpenAI: response.completed's cached tokens, and the uncached input is the rest; no write is reported", async () => {
    const m = await usage;
    const done = sse([["response.output_text.delta", { type: "response.output_text.delta", delta: "hi" }], ["response.completed", { type: "response.completed", response: { usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 5 } } }]]);
    const tap = m.createUsageTap("codex");
    tap.push(done);
    assert.deepEqual(tap.counts(), { read: 900, write: null, input: 100 });
  });

  test("a response with no usage reports its status and null counts; a response with no body reports at once; a cancelled body reports what it had", async () => {
    const m = await usage;
    const none = [];
    await m.tapResponse(new Response("{}", { status: 200 }), "claude", (r) => none.push(r)).text();
    assert.deepEqual(none, [{ status: 200, read: null, write: null, input: null }]);
    const nobody = [];
    m.tapResponse(new Response(null, { status: 204 }), "claude", (r) => nobody.push(r));
    assert.deepEqual(nobody, [{ status: 204, read: null, write: null, input: null }]);
    const cut = [];
    const enc = new TextEncoder();
    const body = new ReadableStream({ start(c) { c.enqueue(enc.encode(anthropic.slice(0, anthropic.indexOf("event: content_block_delta")))); } });
    const res = m.tapResponse(new Response(body, { status: 200 }), "claude", (r) => cut.push(r));
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel("abort");
    assert.deepEqual(cut, [{ status: 200, read: 90000, write: 300, input: 7 }]);
  });

  test("an observer that throws cannot touch the response", async () => {
    const m = await usage;
    const res = m.tapResponse(new Response(anthropic), "claude", () => {
      throw new Error("boom");
    });
    assert.equal(await res.text(), anthropic);
  });
});

describe("AC7.2 OpenAI requests are logged with the same fields and the response's cached / uncached tokens", () => {
  const liveFile = join(scratch, "codex-live.json");
  writeFileSync(liveFile, JSON.stringify({}));
  /** An exchange wired to `f` (the fingerprinter), signing nothing: the live Codex login. */
  const codexExchange = (f) =>
    exchange.createExchange({
      resolver: { seatFor: async () => ({ ok: true, result: { seatId: null, live: true } }), refresh: async () => null, limit: async () => null, forget() {}, remember() {} },
      credentials: creds.createCredentialReader({ rootDir: () => join(scratch, "codex-no-seats"), liveFile: () => liveFile }),
      parentOf: async () => null,
      send: async () => new Response("{}"),
      env: {},
      fingerprint: f.record,
      fingerprintResult: f.result,
    });
  const setup = () => {
    const dir = freshDir();
    const f = fp.createFingerprinter({ dir: () => dir, now: (() => { let t = 5_000; return () => (t += 10); })() });
    return { ex: codexExchange(f), lines: () => fingerprintLines(f, dir, fp.FINGERPRINT_FILE), dir };
  };
  const frame = (over = {}) => JSON.stringify({ type: "response.create", model: "gpt-6.2-sol", instructions: `system ${SECRET}`, input: [{ role: "user", content: `hi ${PRIVATE_TEXT}` }], tools: [{ type: "function", name: "x" }], reasoning: { effort: "high" }, ...over });
  const completed = (cached, total) => JSON.stringify({ type: "response.completed", response: { id: "resp_1", usage: { input_tokens: total, input_tokens_details: { cached_tokens: cached }, output_tokens: 4 } } });
  const ctx = { sessionID: "ses_o", agent: "build", kind: "primary", model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" } };

  test("a WebSocket primary request: one line with the same fields and the response's counts, written when the response completes", () => {
    const { ex, lines, dir } = setup();
    const frameIn = frame();
    const e = { ...ctx, frame: frameIn };
    ex.onWsSend(e);
    assert.equal(e.frame, frameIn, "the frame is never changed");
    ex.onWsReceive({ ...ctx, frame: JSON.stringify({ type: "response.output_text.delta", delta: "x" }) });
    ex.onWsReceive({ ...ctx, frame: completed(900, 1000) });
    const [l] = lines();
    assert.deepEqual([l.prov, l.model, l.seat, l.kind, l.agent, l.eff, l.msgs, l.diff], ["openai", "gpt-6.2-sol", "live", "primary", "build", "high", 1, "start"]);
    assert.equal(l.sys.length, 1);
    assert.match(l.tools, /^[0-9a-f]{10}$/);
    assert.deepEqual(l.out, { s: null, cr: 900, cw: null, in: 100 });
    const raw = readFileSync(join(dir, fp.FINGERPRINT_FILE), "utf8");
    for (const leak of [SECRET, PRIVATE_TEXT, "system "]) assert.equal(raw.includes(leak), false, leak);
  });

  test("the next frame is compared with the previous one: a pruned tool output in a full frame is named", () => {
    const { ex, lines } = setup();
    const msgs = (out) => [{ role: "user", content: "go" }, { type: "function_call", call_id: "c", name: "x", arguments: "{}" }, { type: "function_call_output", call_id: "c", output: out }];
    ex.onWsSend({ ...ctx, frame: frame({ input: msgs("full output") }) });
    ex.onWsReceive({ ...ctx, frame: completed(0, 500) });
    ex.onWsSend({ ...ctx, frame: frame({ input: msgs("[cleared]") }) });
    const out = lines();
    assert.deepEqual([out[1].diff, out[1].at, out[1].tool], ["messages", 2, true]);
  });

  test("a response that fails (response.failed) or a request whose next frame comes first is written, with no counts", () => {
    const { ex, lines } = setup();
    ex.onWsSend({ ...ctx, frame: frame() });
    ex.onWsReceive({ ...ctx, frame: JSON.stringify({ type: "response.failed", response: { id: "r" } }) });
    ex.onWsSend({ ...ctx, frame: frame() });
    ex.onWsSend({ ...ctx, frame: frame() });
    const out = lines();
    assert.equal(out.length, 3);
    assert.deepEqual(out[0].out, { s: null, cr: null, cw: null, in: null });
    assert.deepEqual(out[1].out, { s: null, cr: null, cw: null, in: null });
  });

  test("AC7.5 the send hook does no parsing or hashing: a 4 MB frame costs the request under 5 ms", () => {
    const calls = [];
    const dir = freshDir();
    const f = fp.createFingerprinter({ dir: () => dir, schedule: (fn) => calls.push(fn) });
    const ex = codexExchange(f);
    const big = frame({ input: Array.from({ length: 4000 }, (_, i) => ({ role: "user", content: `m${i} ${"x".repeat(900)}` })) });
    const started = process.hrtime.bigint();
    ex.onWsSend({ ...ctx, frame: big });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(calls.length, 1, "the work is handed to the scheduler");
    assert.ok(ms < 5, `onWsSend took ${ms} ms`);
  });

  test("frames with no session, no text or unparseable never throw and never log a thing they cannot read", () => {
    const { ex, lines } = setup();
    ex.onWsSend({ frame: frame() });
    ex.onWsSend({ ...ctx, frame: 42 });
    ex.onWsReceive({ ...ctx, frame: completed(1, 2) });
    ex.onWsReceive({});
    ex.onWsSend({ ...ctx, frame: "not json" });
    assert.equal(lines().length, 1);
  });

  test("the HTTP fallback (compaction / title on the Codex endpoint) gets its counts from the SSE response, which passes through unchanged", async () => {
    const { ex, lines } = setup();
    const req = new Request("https://chatgpt.com/backend-api/codex/responses", { method: "POST", headers: { "content-type": "application/json" }, body: frame() });
    const event = { request: req, sessionID: "ses_h", kind: "compaction", agent: "compaction", model: { id: "gpt-6.2-sol" } };
    await ex.onRequest(event);
    const sseBody = `event: response.completed\ndata: ${completed(40, 100)}\n\n`;
    const response = new Response(sseBody, { status: 200 });
    const resEvent = { request: event.request, response };
    await ex.onResponse(resEvent);
    assert.equal(await resEvent.response.text(), sseBody);
    const [l] = lines();
    assert.deepEqual([l.prov, l.kind, l.agent], ["openai", "compaction", "compaction"]);
    assert.deepEqual(l.out, { s: 200, cr: 40, cw: null, in: 60 });
  });
});

describe("AC7.3/AC7.2 through the Anthropic exchange: the result and the move reason land on the line", () => {
  const liveFile = join(scratch, "anth-live.json");
  writeFileSync(liveFile, JSON.stringify({ claudeAiOauth: { accessToken: "LIVE-TOKEN", expiresAt: Date.now() + 3_600_000 } }));
  const seatFile = (name) => {
    const f = join(scratch, "anth-seats", "claude", name, ".credentials.json");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ claudeAiOauth: { accessToken: `TOKEN-${name}`, expiresAt: Date.now() + 3_600_000 } }));
    return f;
  };
  const setup = (answers, send) => {
    const dir = freshDir();
    const f = fp.createFingerprinter({ dir: () => dir });
    let i = 0;
    const ex = exchange.createExchange({
      resolver: { seatFor: async () => ({ ok: true, result: answers[Math.min(i++, answers.length - 1)] }), refresh: async () => null, limit: async () => answers[answers.length - 1], forget() {}, remember() {} },
      credentials: creds.createCredentialReader({ rootDir: () => join(scratch, "anth-seats"), liveFile: () => liveFile }),
      parentOf: async () => null,
      send: send ?? (async () => new Response("{}")),
      sleep: async () => {},
      env: { ANTHROPIC_CLI_VERSION: "2.1.300" },
      fingerprint: f.record,
      fingerprintResult: f.result,
    });
    return { ex, lines: () => fingerprintLines(f, dir, fp.FINGERPRINT_FILE) };
  };
  const req = () => new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: body() });
  const sseOk = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 5000 } } })}\n\n`;

  test("the response's cache counts, the HTTP status of a refused request, and the server's reason for a seat move", async () => {
    const s1 = seatFile("seat-1");
    const s2 = seatFile("seat-2");
    const { ex, lines } = setup([
      { seatId: "seat-1", live: false, credentialFile: s1 },
      { seatId: "seat-2", live: false, credentialFile: s2, moveReason: "load" },
    ]);
    const a = { request: req(), sessionID: "ses_m", kind: "primary", agent: "build", model: { id: "claude-opus-5-5" } };
    await ex.onRequest(a);
    a.response = new Response(sseOk, { status: 200 });
    await ex.onResponse(a);
    assert.equal(await a.response.text(), sseOk.replace(/mcp_/g, ""), "the response is delivered as before");
    const b = { request: req(), sessionID: "ses_m", kind: "primary", agent: "build", model: { id: "claude-opus-5-5" } };
    await ex.onRequest(b);
    b.response = new Response(JSON.stringify({ error: { type: "overloaded_error" } }), { status: 500 });
    await ex.onResponse(b);
    await b.response.text();
    const [l1, l2] = lines();
    assert.deepEqual(l1.out, { s: 200, cr: 5000, cw: 0, in: 4 });
    assert.deepEqual([l2.diff, l2.seat, l2.from, l2.mv], ["seat", "seat-2", "seat-1", "load"]);
    assert.deepEqual(l2.out, { s: 500, cr: null, cw: null, in: null });
  });

  test("a 429 that moves the conversation to another seat: the next request's line says limit", async () => {
    const s1 = seatFile("seat-1");
    const s2 = seatFile("seat-2");
    const sent = [];
    const { ex, lines } = setup(
      [
        { seatId: "seat-1", live: false, credentialFile: s1 },
        { seatId: "seat-2", live: false, credentialFile: s2 },
      ],
      async (r) => (sent.push(r), new Response(sseOk, { status: 200 })),
    );
    const a = { request: req(), sessionID: "ses_l", kind: "primary", model: { id: "claude-opus-5-5" } };
    await ex.onRequest(a);
    a.response = new Response(JSON.stringify({ error: { type: "rate_limit_error" } }), { status: 429, headers: { "retry-after": "86400" } });
    await ex.onResponse(a);
    await a.response.text();
    const b = { request: req(), sessionID: "ses_l", kind: "primary", model: { id: "claude-opus-5-5" } };
    await ex.onRequest(b);
    const [, l2] = lines();
    assert.deepEqual([l2.diff, l2.seat, l2.from, l2.mv], ["seat", "seat-2", "seat-1", "limit"]);
  });
});

describe("the plugin entry registers the frame hooks, and an unknown hook never stops the plugin", () => {
  const run = async (hookFails) => {
    const m = await import(pathToFileURL(join(tree.dir, "index.mjs")).href);
    const registered = [];
    const ctx = {
      session: {
        hook: async (name, fn, opts) => {
          if (hookFails && name.startsWith("experimental.ws.")) throw new Error(`unknown hook ${name}`);
          registered.push([name, opts?.providerID ?? null]);
        },
        get: async () => ({}),
      },
      provider: { transform: async () => {} },
    };
    await m.default.setup(ctx);
    return registered;
  };

  test("both frame hooks are registered for openai next to the http hooks", async () => {
    const reg = await run(false);
    assert.ok(reg.some(([n, p]) => n === "experimental.ws.send" && p === "openai"));
    assert.ok(reg.some(([n, p]) => n === "experimental.ws.receive" && p === "openai"));
    assert.ok(reg.some(([n, p]) => n === "http.request" && p === "anthropic"));
  });

  test("a frame hook that this OpenCode refuses leaves every other hook registered", async () => {
    const reg = await run(true);
    assert.ok(reg.some(([n, p]) => n === "http.request" && p === "openai"));
    assert.ok(reg.some(([n]) => n === "context"));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// A very large body (docs/superpowers/specs/2026-12-29-opencode-slow-page-images.md): the recorder costs it no parse of its own.
// ---------------------------------------------------------------------------------------------------------------------------------

describe("a body over 4,000,000 characters is not analysed", () => {
  const image = (chars) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(chars) } });
  const anthropicBody = (chars) => body({ messages: [{ role: "user", content: [image(chars), text("read the page")] }] });
  const openaiBody = (chars) =>
    JSON.stringify({ type: "response.create", model: "gpt-6.2-sol", instructions: "sys", input: [{ role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${"A".repeat(chars)}` }] }] });

  /** A real fingerprinter whose queue runs only when the test works it off, so what the recorder parses can be told apart. */
  const held = () => make({ schedule: () => {}, proc: 7 });
  /** Runs `fn` and returns the lengths of the strings it gave to JSON.parse. */
  const parsedLengths = (fn) => {
    const real = JSON.parse;
    const seen = [];
    JSON.parse = (s, ...rest) => (seen.push(String(s).length), real(s, ...rest));
    try {
      fn();
    } finally {
      JSON.parse = real;
    }
    return seen;
  };
  // the line the recorder wrote for this 1 MB request before there was a limit (captured at ace8606a)
  const LINE_1MB = { t: 1010, sid: "ses_1", prov: "anthropic", model: "claude-opus-5-5", seat: "seat-a", kind: "primary", tools: "2b19a95e3c", sys: ["2719b7a469", "4b17bf8d59", "3c56545e99"], billing: null, msgs: 1, ttl: [], diff: "start", proc: 7 };
  const TOO_LARGE_KEYS = ["agent", "bytes", "diff", "gen", "kind", "model", "out", "proc", "prov", "seat", "sid", "t"];

  test("a 10 MB Anthropic image body: the recorder does not parse it and writes one line with its cache result", () => {
    const { f, lines } = held();
    const big = anthropicBody(10_000_000);
    const id = f.record(input({ incoming: big, outgoing: big, agent: "general", awaitResult: true }));
    const parsed = parsedLengths(() => {
      f.result(id, { status: 200, read: 90_000, write: 300, input: 7 });
      f.flushSync();
    });
    assert.deepEqual(parsed, []);
    const all = lines();
    assert.equal(all.length, 1);
    const [l] = all;
    assert.deepEqual(Object.keys(l).sort(), TOO_LARGE_KEYS);
    assert.deepEqual(
      [l.sid, l.prov, l.model, l.seat, l.kind, l.agent, l.bytes, l.diff, l.out],
      ["ses_1", "anthropic", "claude-opus-5-5", "seat-a", "primary", "general", Buffer.byteLength(big), "too-large", { s: 200, cr: 90_000, cw: 300, in: 7 }],
    );
  });

  test("a 10 MB OpenAI WebSocket frame: the same, and the frame is not changed", () => {
    const { f, lines } = held();
    const ex = exchange.createExchange({
      resolver: { seatFor: async () => ({ ok: true, result: { seatId: null, live: true } }), refresh: async () => null, limit: async () => null, forget() {}, remember() {} },
      credentials: creds.createCredentialReader({ rootDir: () => join(scratch, "large-no-seats"), liveFile: () => join(scratch, "large-nope.json") }),
      parentOf: async () => null,
      send: async () => new Response("{}"),
      env: {},
      fingerprint: f.record,
      fingerprintResult: f.result,
    });
    const frame = openaiBody(10_000_000);
    const ctx = { sessionID: "ses_o", agent: "build", kind: "primary", model: { providerID: "openai", id: "gpt-6.2-sol" } };
    const event = { ...ctx, frame };
    ex.onWsSend(event);
    assert.equal(event.frame, frame);
    const parsed = parsedLengths(() => f.flushSync()); // the line is written without a result here, so the result goes first below
    assert.deepEqual(parsed, []);
    const [first] = lines();
    assert.deepEqual([first.prov, first.diff, first.agent, first.bytes], ["openai", "too-large", "build", Buffer.byteLength(frame)]);
    ex.onWsSend({ ...ctx, frame });
    ex.onWsReceive({ ...ctx, frame: JSON.stringify({ type: "response.completed", response: { id: "r", usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 } } } }) });
    const out = lines();
    assert.equal(out.length, 2);
    assert.deepEqual(out[1].out, { s: null, cr: 900, cw: null, in: 100 });
  });

  test("a 1 MB body gives the line it always gave", () => {
    const { f, lines } = make({ proc: 7 });
    const b = anthropicBody(1_000_000);
    f.record(input({ incoming: b, outgoing: b }));
    const [{ gen, ...l }] = lines();
    assert.deepEqual(l, LINE_1MB);
  });

  test("the limit: 4,000,000 characters are analysed, one more is not", () => {
    const { f, lines } = make();
    const at = (length) => {
      const overhead = anthropicBody(0).length;
      return anthropicBody(length - overhead);
    };
    assert.equal(at(4_000_000).length, 4_000_000);
    f.record(input({ incoming: at(4_000_000) }));
    f.record(input({ sessionID: "ses_2", incoming: at(4_000_001) }));
    assert.deepEqual(lines().map((l) => l.diff), ["start", "too-large"]);
  });

  test("small, large, small in one session: start, too-large, start; another session keeps its history", () => {
    const { f, lines } = make();
    f.record(input({ sessionID: "ses_other" }));
    f.record(input());
    f.record(input({ incoming: anthropicBody(5_000_000) }));
    f.record(input());
    f.record(input({ sessionID: "ses_other" }));
    assert.deepEqual(lines().map((l) => l.diff), ["start", "start", "too-large", "start", "none"]);
  });

  test("what is sent is byte for byte the same with the recorder as without it", async () => {
    const liveFile = join(scratch, "large-live.json");
    writeFileSync(liveFile, JSON.stringify({ claudeAiOauth: { accessToken: "LIVE-TOKEN", expiresAt: Date.now() + 3_600_000 } }));
    const { f } = held();
    const sentBody = async (extra) => {
      const ex = exchange.createExchange({
        resolver: { seatFor: async () => ({ ok: true, result: { seatId: null, live: true } }), refresh: async () => null, limit: async () => null, forget() {}, remember() {} },
        credentials: creds.createCredentialReader({ rootDir: () => join(scratch, "large-no-seats"), liveFile: () => liveFile }),
        parentOf: async () => null,
        send: async () => new Response("{}"),
        env: { ANTHROPIC_CLI_VERSION: "2.1.300" },
        ...extra,
      });
      const event = { request: new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: anthropicBody(10_000_000) }), sessionID: "ses_b", kind: "primary", model: { id: "claude-opus-5-5" } };
      await ex.onRequest(event);
      f.flushSync();
      return event.request.text();
    };
    const without = await sentBody({});
    const withIt = await sentBody({ fingerprint: f.record, fingerprintResult: f.result });
    assert.ok(without.length > 10_000_000);
    assert.ok(withIt === without, "the outgoing body differs");
  });
});
