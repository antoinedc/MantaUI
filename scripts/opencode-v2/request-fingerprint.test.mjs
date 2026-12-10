// The per-request fingerprint log of the manta-claude-max plugin (docs/specs/token-optimisation.md, Brief R3, step 5):
// one content-free JSON line per Anthropic / OpenAI request, naming the first section that differs from the session's
// previous request, so a prompt-cache loss can be attributed. Pure logic + a temp dir; no OpenCode, no network.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta-claude-max");
const tree = await transpileTree(PLUGIN, {
  rewrite: (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`),
});
const load = (n) => import(pathToFileURL(join(tree.dir, "lib", `${n}.mjs`)).href);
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
  const lines = () => {
    f.flushSync(); // the lines are written after the request has been handed off: work the queue off before reading
    const file = join(dir, fp.FINGERPRINT_FILE);
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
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
