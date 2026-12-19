// Brief R2 (docs/specs/token-optimisation.md F3): on GPT-6.2 and later the system prompt is billed uncached
// every request when it sits in top-level `instructions`; the manta-claude-max plugin moves it, verbatim, into
// a leading developer message of `input`. Pure logic + the request hook with injected I/O: no OpenCode, no
// network, no credentials. The bodies are what the pinned OpenCode 2.0.30 really sent
// (fixtures/gpt62-bodies.json, recorded by gpt62-body.e2e.mjs; the Codex one was zstd-compressed on the wire).

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const codex = await load("codex");
const exchange = await load("exchange");
const creds = await load("creds");
const scratch = mkdtempSync(join(tmpdir(), "manta-r2-test-"));
after(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await tree.cleanup();
});

const fixtures = JSON.parse(readFileSync(join(HERE, "fixtures", "gpt62-bodies.json"), "utf8"));
const CODEX_BODY = fixtures.codex[0].body;
const API_BODY = fixtures["apikey-default-url"][0].body;
const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";
const API_URL = "https://api.openai.com/v1/responses";
const HAS_ZSTD = typeof zlib.zstdCompressSync === "function";
const clone = (o) => JSON.parse(JSON.stringify(o));
const developerText = (b) => b.input[0].content[0].text;

describe("fixtures are what OpenCode sends", () => {
  test("the whole system prompt is top-level `instructions`; input starts with the user", () => {
    for (const b of [CODEX_BODY, API_BODY]) {
      assert.equal(b.model, "gpt-6.2-sol");
      assert.ok(b.instructions.length > 5_000);
      assert.equal(b.input[0].role, "user");
      assert.ok(b.tools.length > 0);
    }
    assert.equal(fixtures.codex[0].contentEncoding, "zstd");
    assert.equal(fixtures["apikey-default-url"][0].url, API_URL);
  });
});

describe("rewriteResponsesBody", () => {
  test("moves the system text, verbatim, into a leading developer message; the stub stays in `instructions`", () => {
    const r = codex.rewriteResponsesBody(JSON.stringify(CODEX_BODY), codex.CODEX_INSTRUCTIONS_STUB);
    assert.equal(r.changed, true);
    const out = JSON.parse(r.body);
    assert.deepEqual(out.input[0], { type: "message", role: "developer", content: [{ type: "input_text", text: CODEX_BODY.instructions }] });
    assert.deepEqual(out.input.slice(1), CODEX_BODY.input);
    assert.equal(out.instructions, codex.CODEX_INSTRUCTIONS_STUB);
    // nothing else changed, key order included
    assert.deepEqual(Object.keys(out), Object.keys(CODEX_BODY));
    const { input: _i, instructions: _s, ...rest } = out;
    const { input: _i0, instructions: _s0, ...rest0 } = CODEX_BODY;
    assert.deepEqual(rest, rest0);
    assert.deepEqual(out.tools, CODEX_BODY.tools);
  });

  test("with `leave: null` the field is removed (the OpenAI API does not require it)", () => {
    const out = JSON.parse(codex.rewriteResponsesBody(JSON.stringify(API_BODY), null).body);
    assert.equal("instructions" in out, false);
    assert.equal(developerText(out), API_BODY.instructions);
  });

  test("idempotent: a rewritten body is left alone", () => {
    for (const leave of [codex.CODEX_INSTRUCTIONS_STUB, null]) {
      const once = codex.rewriteResponsesBody(JSON.stringify(CODEX_BODY), leave);
      const twice = codex.rewriteResponsesBody(once.body, leave);
      assert.equal(twice.changed, false);
      assert.equal(twice.body, once.body);
    }
  });

  test("a body that already starts with a developer message keeps it, after the system text", () => {
    const own = { type: "message", role: "developer", content: [{ type: "input_text", text: "already here" }] };
    const b = { ...clone(CODEX_BODY), input: [own, ...clone(CODEX_BODY.input)] };
    const out = JSON.parse(codex.rewriteResponsesBody(JSON.stringify(b), codex.CODEX_INSTRUCTIONS_STUB).body);
    assert.equal(developerText(out), CODEX_BODY.instructions);
    assert.deepEqual(out.input[1], own);
    assert.equal(out.input.length, b.input.length + 1);
  });

  test("byte-identical across the requests of a session: the first input item does not change as the conversation grows", () => {
    const later = clone(CODEX_BODY);
    later.input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }, { type: "message", role: "user", content: [{ type: "input_text", text: "again" }] });
    const a = JSON.parse(codex.rewriteResponsesBody(JSON.stringify(CODEX_BODY), codex.CODEX_INSTRUCTIONS_STUB).body);
    const b = JSON.parse(codex.rewriteResponsesBody(JSON.stringify(later), codex.CODEX_INSTRUCTIONS_STUB).body);
    assert.equal(JSON.stringify(a.input[0]), JSON.stringify(b.input[0]));
    assert.equal(a.instructions, b.instructions);
  });

  test("nothing to move → untouched: no instructions, empty, not JSON, no input array", () => {
    for (const text of [JSON.stringify({ model: "gpt-6.2-sol", input: [] }), JSON.stringify({ model: "x", input: [], instructions: "  " }), "not json", JSON.stringify({ instructions: "x" }), JSON.stringify([1])]) {
      const r = codex.rewriteResponsesBody(text, null);
      assert.equal(r.changed, false);
      assert.equal(r.body, text);
    }
  });
});

describe("the allow-list", () => {
  test("is `gpt-6.2` by default (live probe 2026-12-12): 6.2 and later on, 6.1 and others off", () => {
    assert.deepEqual(codex.DEFAULT_SYSTEM_AS_DEVELOPER, ["gpt-6.2"]);
    const rules = codex.systemAsDeveloperRules({});
    assert.deepEqual(rules, ["gpt-6.2"]);
    for (const m of ["gpt-6.2-sol", "gpt-6.3-sol", "gpt-7"]) assert.equal(codex.systemAsDeveloperApplies(m, rules), true, m);
    for (const m of ["gpt-6.1-sol", "gpt-5.5", "claude-opus-5-5"]) assert.equal(codex.systemAsDeveloperApplies(m, rules), false, m);
  });

  test("the API-key default is empty: no rule without the env, the env still applies, `off` still turns off", () => {
    assert.deepEqual(codex.DEFAULT_SYSTEM_AS_DEVELOPER_API, []);
    assert.deepEqual(codex.systemAsDeveloperRules({}, codex.DEFAULT_SYSTEM_AS_DEVELOPER_API), []);
    const env = (v) => ({ [codex.SYSTEM_AS_DEVELOPER_ENV]: v });
    assert.deepEqual(codex.systemAsDeveloperRules(env("gpt-6.2"), codex.DEFAULT_SYSTEM_AS_DEVELOPER_API), ["gpt-6.2"]);
    assert.deepEqual(codex.systemAsDeveloperRules(env("off"), codex.DEFAULT_SYSTEM_AS_DEVELOPER_API), []);
  });

  test("the env override turns it off: `off` and an empty value both leave no rule", () => {
    for (const v of ["off", "", "  ", "OFF"]) {
      assert.deepEqual(codex.systemAsDeveloperRules({ [codex.SYSTEM_AS_DEVELOPER_ENV]: v }), [], JSON.stringify(v));
      assert.equal(codex.systemAsDeveloperApplies("gpt-6.2-sol", codex.systemAsDeveloperRules({ [codex.SYSTEM_AS_DEVELOPER_ENV]: v })), false);
    }
  });

  test("`gpt-6.2` means 6.2 and later; older, unknown and other families never match", () => {
    const rules = codex.systemAsDeveloperRules({ [codex.SYSTEM_AS_DEVELOPER_ENV]: "gpt-6.2" });
    const yes = ["gpt-6.2", "gpt-6.2-sol", "gpt-6.2-astra-fast", "gpt-6.3-sol", "gpt-6.10-sol", "gpt-7", "gpt-7.0-sol"];
    const no = ["gpt-6.1-sol", "gpt-6-sol", "gpt-6", "gpt-5.5", "gpt-4o", "gpt-6.20x", "claude-opus-5-5", "o3", "", "gpt-", "chatgpt-6.2"];
    for (const m of yes) assert.equal(codex.systemAsDeveloperApplies(m, rules), true, m);
    for (const m of no) assert.equal(codex.systemAsDeveloperApplies(m, rules), false, m);
  });

  test("the env value: `gpt-6.2*` and `gpt-6.2+` read as a minimum version, `off` / empty / garbage match nothing", () => {
    const rules = (v) => codex.systemAsDeveloperRules({ [codex.SYSTEM_AS_DEVELOPER_ENV]: v });
    assert.deepEqual(rules("gpt-6.2*"), ["gpt-6.2"]);
    assert.deepEqual(rules("GPT-6.2+, off"), ["gpt-6.2"]);
    assert.deepEqual(rules(""), []);
    for (const v of ["off", "banana", "6.2"]) assert.equal(codex.systemAsDeveloperApplies("gpt-6.2-sol", rules(v)), false, v);
  });
});

describe("the request hook", () => {
  const stateRoot = join(scratch, "state");
  const liveFile = join(scratch, "live.json");
  writeFileSync(liveFile, JSON.stringify({ claudeAiOauth: { accessToken: "LIVE-TOKEN", expiresAt: Date.now() + 3_600_000 } }));
  const resolver = (answer) => ({
    seatFor: async () => ({ ok: true, result: answer }),
    refresh: async () => null,
    limit: async () => null,
    forget() {},
    remember() {},
  });
  const make = (answer, env, extra = {}) =>
    exchange.createExchange({
      resolver: resolver(answer ?? { seatId: null, live: true }),
      credentials: creds.createCredentialReader({ rootDir: () => join(stateRoot, ".manta-secrets", "accounts"), liveFile: () => liveFile }),
      parentOf: async () => null,
      send: async () => new Response("{}"),
      sleep: async () => {},
      env: { ANTHROPIC_CLI_VERSION: "2.1.300", ...env },
      ...extra,
    });
  const ON = { [codex.SYSTEM_AS_DEVELOPER_ENV]: "gpt-6.2" };
  const OFF = { [codex.SYSTEM_AS_DEVELOPER_ENV]: "off" };
  const zstd = (text) => new Uint8Array(zlib.zstdCompressSync(Buffer.from(text)));
  const unzstd = (bytes) => Buffer.from(zlib.zstdDecompressSync(bytes)).toString("utf8");
  const codexRequest = (body, { encoding = "zstd", headers = {} } = {}) => {
    const text = JSON.stringify(body);
    const bytes = encoding === "zstd" ? zstd(text) : new TextEncoder().encode(text);
    return new Request(CODEX_URL, {
      method: "POST",
      headers: { authorization: "Bearer opencode-own", "content-type": "application/json", ...(encoding === "zstd" ? { "content-encoding": "zstd" } : {}), "content-length": String(bytes.length), ...headers },
      body: bytes,
    });
  };
  const bodyOf = async (req, encoding = "zstd") => {
    const bytes = new Uint8Array(await req.clone().arrayBuffer());
    return JSON.parse(encoding === "zstd" ? unzstd(bytes) : new TextDecoder().decode(bytes));
  };
  const apiRequest = (body, url = API_URL) =>
    new Request(url, { method: "POST", headers: { authorization: "Bearer sk-fake", "content-type": "application/json", "content-length": "1" }, body: JSON.stringify(body) });
  const run = async (ex, request, extra = {}) => {
    const event = { request, sessionID: "s1", kind: "primary", model: { id: "gpt-6.2-sol" }, ...extra };
    await ex.onRequest(event);
    return event;
  };

  test("API key: GPT-6.2 → system text in a leading developer message, `instructions` gone, everything else as it was", async () => {
    const e = await run(make(null, ON), apiRequest(API_BODY));
    const out = JSON.parse(await e.request.text());
    assert.equal(developerText(out), API_BODY.instructions);
    assert.equal("instructions" in out, false);
    assert.deepEqual(out.input.slice(1), API_BODY.input);
    assert.deepEqual(out.tools, API_BODY.tools);
    assert.equal(e.request.url, API_URL);
    assert.equal(e.request.headers.get("authorization"), "Bearer sk-fake");
    assert.equal(e.request.headers.get("content-length"), null, "the length changed");
  });

  test("API key: GPT-6.1, another host, another path, no session and the switched-off allow-list are untouched", async () => {
    const ok = make(null, ON);
    const cases = [
      [ok, apiRequest({ ...clone(API_BODY), model: "gpt-6.1-sol" }), { model: { id: "gpt-6.1-sol" } }],
      [ok, apiRequest(API_BODY, "https://openai-proxy.example/v1/responses"), {}],
      [ok, apiRequest(API_BODY, "https://api.openai.com/v1/chat/completions"), {}],
      [ok, apiRequest(API_BODY), { sessionID: undefined }],
      [make(null, OFF), apiRequest(API_BODY), {}],
    ];
    for (const [ex, request, extra] of cases) {
      const e = await run(ex, request, extra);
      assert.equal(e.request, request, "the very same Request object");
    }
  });

  test("Codex, live login, GPT-6.2: the body is rewritten and stays zstd; the identity stays OpenCode's own", { skip: !HAS_ZSTD }, async () => {
    const e = await run(make(null, ON), codexRequest(CODEX_BODY));
    const out = await bodyOf(e.request);
    assert.equal(developerText(out), CODEX_BODY.instructions);
    assert.equal(out.instructions, codex.CODEX_INSTRUCTIONS_STUB);
    assert.deepEqual(out.input.slice(1), CODEX_BODY.input);
    assert.deepEqual(out.tools, CODEX_BODY.tools);
    assert.equal(e.request.headers.get("content-encoding"), "zstd");
    assert.equal(e.request.headers.get("content-length"), null);
    assert.equal(e.request.headers.get("authorization"), "Bearer opencode-own");
    assert.equal(e.request.url, CODEX_URL);
  });

  test("Codex, an uncompressed body is rewritten uncompressed", async () => {
    const e = await run(make(null, ON), codexRequest(CODEX_BODY, { encoding: "identity" }));
    const out = await bodyOf(e.request, "identity");
    assert.equal(developerText(out), CODEX_BODY.instructions);
    assert.equal(e.request.headers.get("content-encoding"), null);
  });

  test("Codex, GPT-6.1 or the allow-list switched off: the request is not touched at all", { skip: !HAS_ZSTD }, async () => {
    for (const [ex, body, model] of [
      [make(null, ON), { ...clone(CODEX_BODY), model: "gpt-6.1-sol" }, "gpt-6.1-sol"],
      [make(null, OFF), CODEX_BODY, "gpt-6.2-sol"],
    ]) {
      const request = codexRequest(body);
      const e = await run(ex, request, { model: { id: model } });
      assert.equal(e.request, request);
    }
  });

  test("with no env at all (the default): Codex GPT-6.2 is rewritten, Codex GPT-6.1 is not, the API-key request is untouched and unread", { skip: !HAS_ZSTD }, async () => {
    const e = await run(make(null, {}), codexRequest(CODEX_BODY));
    assert.equal(developerText(await bodyOf(e.request)), CODEX_BODY.instructions);
    const old = codexRequest({ ...clone(CODEX_BODY), model: "gpt-6.1-sol" });
    const e2 = await run(make(null, {}), old, { model: { id: "gpt-6.1-sol" } });
    assert.equal(e2.request, old);
    const apiReq = apiRequest(API_BODY);
    const api = await run(make(null, {}), apiReq);
    assert.equal(api.request, apiReq);
    assert.equal(apiReq.bodyUsed, false); // not even read
    assert.deepEqual(JSON.parse(await apiReq.text()), API_BODY);
  });

  test("env `off` leaves the Codex and the API-key request both untouched", { skip: !HAS_ZSTD }, async () => {
    const c = codexRequest(CODEX_BODY);
    const a = apiRequest(API_BODY);
    assert.equal((await run(make(null, OFF), c)).request, c);
    assert.equal((await run(make(null, OFF), a)).request, a);
  });

  test("an explicit env value turns on both paths", { skip: !HAS_ZSTD }, async () => {
    const c = await run(make(null, ON), codexRequest(CODEX_BODY));
    assert.equal(developerText(await bodyOf(c.request)), CODEX_BODY.instructions);
    const a = await run(make(null, ON), apiRequest(API_BODY));
    assert.equal(developerText(JSON.parse(await a.request.text())), API_BODY.instructions);
  });

  test("Codex, a body that cannot be read (unknown encoding) is left alone", async () => {
    const request = new Request(CODEX_URL, { method: "POST", headers: { "content-encoding": "br" }, body: new Uint8Array([1, 2, 3]) });
    const e = await run(make(null, ON), request);
    assert.equal(e.request, request);
  });

  test("Codex, a seat: signed as before, and the compressed body reaches the wire byte for byte (rewritten or not)", { skip: !HAS_ZSTD }, async () => {
    const file = join(stateRoot, ".manta-secrets", "accounts", "codex", "seat-c", "auth.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ openai: { type: "oauth", access: "CODEX-TOKEN", accountId: "acct-9", expires: Date.now() + 9e6 } }));
    const answer = { seatId: "seat-c", live: false, credentialFile: file };

    // not on the allow-list: the original bytes, unchanged (a text round trip would corrupt them)
    const plain = codexRequest(CODEX_BODY);
    const original = new Uint8Array(await plain.clone().arrayBuffer());
    const e1 = await run(make(answer, OFF), plain);
    assert.equal(e1.request.headers.get("authorization"), "Bearer CODEX-TOKEN");
    assert.deepEqual(new Uint8Array(await e1.request.arrayBuffer()), original);

    // on the allow-list: rewritten AND signed
    const e2 = await run(make(answer, ON), codexRequest(CODEX_BODY));
    assert.equal(e2.request.headers.get("authorization"), "Bearer CODEX-TOKEN");
    assert.equal(e2.request.headers.get("ChatGPT-Account-Id"), "acct-9");
    assert.equal(developerText(await bodyOf(e2.request)), CODEX_BODY.instructions);
  });

  test("two requests of one session carry the same first input item, byte for byte", { skip: !HAS_ZSTD }, async () => {
    const ex = make(null, ON);
    const later = clone(CODEX_BODY);
    later.input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] });
    const [a, b] = [await run(ex, codexRequest(CODEX_BODY)), await run(ex, codexRequest(later))];
    assert.equal(JSON.stringify((await bodyOf(a.request)).input[0]), JSON.stringify((await bodyOf(b.request)).input[0]));
  });

  test("Anthropic requests are never touched by the allow-list", async () => {
    const body = JSON.stringify({ model: "claude-haiku-5-5", instructions: "x", input: [], system: [{ type: "text", text: "sys" }], messages: [] });
    const withEnv = await run(make(null, ON), new Request("https://api.anthropic.com/v1/messages", { method: "POST", body }), { model: { id: "claude-haiku-5-5" } });
    const without = await run(make(null, {}), new Request("https://api.anthropic.com/v1/messages", { method: "POST", body }), { model: { id: "claude-haiku-5-5" } });
    assert.equal(await withEnv.request.text(), await without.request.text());
  });

  // ── round 2 of the review of PR #1881: the default path, and the composition with the R3 fingerprint ──────────────────────
  const seatAnswer = () => {
    const file = join(stateRoot, ".manta-secrets", "accounts", "codex", "seat-d", "auth.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ openai: { type: "oauth", access: "CODEX-TOKEN", accountId: "acct-9", expires: Date.now() + 9e6 } }));
    return { seatId: "seat-d", live: false, credentialFile: file };
  };
  const wireRequest = (bytes, headers) =>
    new Request(CODEX_URL, { method: "POST", headers: { authorization: "Bearer opencode-own", "content-type": "application/json", ...headers, "content-length": String(bytes.length) }, body: bytes });
  const wireBytes = async (req) => new Uint8Array(await req.clone().arrayBuffer());

  describe("fingerprint (R3) composes with the Codex byte body", () => {
    const record = () => {
      const seen = [];
      const logs = [];
      return { seen, logs, extra: { fingerprint: (r) => seen.push(r), log: (tag, f) => logs.push([tag, f]) } };
    };
    const cases = [
      ["list off", OFF],
      ["list on", ON],
    ];
    for (const [name, env] of cases) {
      for (const [who, answer] of [["live login", null], ["seat", "seat"]]) {
        test(`zstd Codex request, ${name}, ${who}: the fingerprint gets STRINGS and no fingerprint_error is logged`, { skip: !HAS_ZSTD }, async () => {
          const r = record();
          await run(make(answer === "seat" ? seatAnswer() : null, env, r.extra), codexRequest(CODEX_BODY));
          assert.equal(r.seen.length, 1);
          assert.equal(typeof r.seen[0].incoming, "string");
          assert.equal(typeof r.seen[0].outgoing, "string");
          assert.deepEqual(JSON.parse(r.seen[0].incoming), CODEX_BODY, "incoming is what OpenCode built");
          const out = JSON.parse(r.seen[0].outgoing);
          if (name === "list on") {
            assert.equal(developerText(out), CODEX_BODY.instructions, "outgoing is the REWRITTEN text");
            assert.equal(out.instructions, codex.CODEX_INSTRUCTIONS_STUB);
          } else assert.deepEqual(out, CODEX_BODY, "nothing rewritten: outgoing is the decoded original");
          assert.deepEqual(r.logs.filter(([tag]) => tag === "fingerprint_error"), []);
        });
      }
    }

    test("the real fingerprinter writes a line for a zstd Codex request with the list on", { skip: !HAS_ZSTD }, async () => {
      const fp = await load("fingerprint");
      const dir = join(scratch, "fp-state");
      const logs = [];
      const f = fp.createFingerprinter({ dir: () => join(dir, ".manta"), log: (tag, x) => logs.push([tag, x]) });
      await run(make(null, ON, { fingerprint: f.record, log: (tag, x) => logs.push([tag, x]) }), codexRequest(CODEX_BODY));
      f.flushSync();
      const lines = readFileSync(join(dir, ".manta", fp.FINGERPRINT_FILE), "utf8").trim().split("\n");
      assert.equal(lines.length, 1);
      assert.deepEqual(logs.filter(([tag]) => tag === "fingerprint_error"), []);
    });

    test("the Codex body is decoded only when something needs the text; the model then comes from the body, else from the event", { skip: !HAS_ZSTD }, async () => {
      const modelsSeen = [];
      const spy = (answer) => ({ ...resolver(answer), seatFor: async (_provider, ids) => (modelsSeen.push(ids.model), { ok: true, result: answer }) });
      const go = (env, extra) => run(make(null, env, { resolver: spy(seatAnswer()), ...extra }), codexRequest(CODEX_BODY), { model: { id: "event-model-id" } });
      await go(OFF, {}); // list off, no fingerprint dep: not decoded
      await go(OFF, { fingerprint() {} }); // fingerprint wired: decoded
      await go(ON, {}); // list on: decoded
      assert.deepEqual(modelsSeen, ["event-model-id", "gpt-6.2-sol", "gpt-6.2-sol"]);
    });
  });

  describe("allow-list switched off: the bytes OpenCode built are the bytes sent", () => {
    const text = JSON.stringify(CODEX_BODY);
    const bodies = [
      ["plain UTF-8 JSON", () => new TextEncoder().encode(text), {}],
      ["zstd", () => zstd(text), { "content-encoding": "zstd" }],
      ["gzip (an encoding the plugin cannot read)", () => new Uint8Array(zlib.gzipSync(Buffer.from(text))), { "content-encoding": "gzip" }],
      ["invalid UTF-8", () => Uint8Array.from([0x7b, 0x22, 0xc3, 0x28, 0xff, 0xfe, 0x22, 0x7d]), {}],
    ];
    for (const [name, make_, headers] of bodies) {
      if (name === "zstd" && !HAS_ZSTD) continue;
      for (const withFingerprint of [false, true]) {
        test(`seat, ${name}${withFingerprint ? ", fingerprint wired" : ""}: forwarded byte for byte, content-length and content-encoding unchanged`, async () => {
          const bytes = make_();
          const request = wireRequest(bytes, headers);
          const e = await run(make(seatAnswer(), OFF, withFingerprint ? { fingerprint() {} } : {}), request);
          assert.equal(e.request.headers.get("authorization"), "Bearer CODEX-TOKEN", "signed with the seat");
          assert.deepEqual(await wireBytes(e.request), bytes);
          assert.equal(e.request.headers.get("content-length"), String(bytes.length));
          assert.equal(e.request.headers.get("content-encoding"), headers["content-encoding"] ?? null);
        });
      }
      test(`live login, ${name}: the very same Request object`, async () => {
        const request = wireRequest(make_(), headers);
        const e = await run(make(null, OFF), request);
        assert.equal(e.request, request);
      });
    }
  });
  // ── the endpoint refuses the rewritten body (tracker #35): resend the original once, then pause the rewrite for an hour ──────
  describe("fallback: the endpoint refuses the rewritten body", { skip: !HAS_ZSTD }, () => {
    const refusal = (status = 400) => new Response(JSON.stringify({ detail: "Instructions are not valid" }), { status, headers: { "content-type": "application/json" } });
    const ok = (tag = "ok") => new Response(JSON.stringify({ tag }), { status: 200 });
    /** An exchange with a recording `send` that answers from a queue, a movable clock and a log capture. */
    const rig = (answer, env, queue = []) => {
      const sends = [];
      const logs = [];
      const clock = { t: Date.now() };
      const ex = make(answer, env, {
        send: async (request) => (sends.push(request), queue.shift() ?? ok()),
        now: () => clock.t,
        log: (tag, f) => logs.push([tag, f]),
      });
      const lines = (tag) => logs.filter(([t]) => t === tag).map(([, f]) => f);
      return { ex, sends, logs, clock, lines };
    };
    /** Run the request hook, then the response hook with `response`. Returns the event (its `response` is what OpenCode gets). */
    const exchangeOnce = async (ex, request, response, extra = {}) => {
      const event = await run(ex, request, extra);
      const sentRequest = event.request;
      event.response = response;
      await ex.onResponse(event);
      return { event, sentRequest };
    };
    const originalBytes = async () => await wireBytes(codexRequest(CODEX_BODY));
    // zstd output is deterministic for the same input, so the bytes OpenCode built can be rebuilt for comparison
    const sameBytes = (a, b) => assert.deepEqual(Array.from(a), Array.from(b));

    test("live login: 400 → exactly one more request carrying the original wire bytes; the caller gets its 200; the next request is not rewritten; an hour later it is again", async () => {
      const r = rig(null, ON, [ok("second")]);
      const original = codexRequest(CODEX_BODY);
      const wire = await wireBytes(original);
      const { event, sentRequest } = await exchangeOnce(r.ex, original, refusal(400));
      assert.notEqual(sentRequest, original, "the first request was the rewritten one");
      assert.equal(developerText(await bodyOf(sentRequest)), CODEX_BODY.instructions);
      assert.equal(r.sends.length, 1);
      sameBytes(await wireBytes(r.sends[0]), wire);
      assert.equal(r.sends[0].url, CODEX_URL);
      assert.equal(r.sends[0].method, "POST");
      assert.equal(r.sends[0].headers.get("authorization"), "Bearer opencode-own");
      assert.equal(r.sends[0].headers.get("content-encoding"), "zstd");
      assert.equal(r.sends[0].headers.get("content-length"), null);
      assert.equal(event.response.status, 200);
      assert.deepEqual(await event.response.json(), { tag: "second" });
      const fb = r.lines("system_as_developer_fallback");
      assert.equal(fb.length, 1);
      assert.deepEqual(fb[0], { provider: "codex", via: "live", sessionID: "s1", model: "gpt-6.2-sol", status: 400, fallbackStatus: 200 });
      const paused = r.lines("system_as_developer_paused");
      assert.equal(paused.length, 1);
      assert.equal(paused[0].until, new Date(r.clock.t + 60 * 60_000).toISOString());

      // paused: the next GPT-6.2 request goes out exactly as OpenCode built it
      const next = codexRequest(CODEX_BODY);
      assert.equal((await run(r.ex, next)).request, next);
      // 59 minutes later: still paused. Past the hour: rewritten again.
      r.clock.t += 59 * 60_000;
      const still = codexRequest(CODEX_BODY);
      assert.equal((await run(r.ex, still)).request, still);
      r.clock.t += 2 * 60_000;
      const again = await run(r.ex, codexRequest(CODEX_BODY));
      assert.equal(developerText(await bodyOf(again.request)), CODEX_BODY.instructions);
    });

    test("one resend per request, ever: the same request answered 400 again is not resent; its map entry is gone", async () => {
      const r = rig(null, ON);
      const { event, sentRequest } = await exchangeOnce(r.ex, codexRequest(CODEX_BODY), refusal(400));
      assert.equal(r.sends.length, 1);
      event.request = sentRequest;
      event.response = refusal(400);
      await r.ex.onResponse(event);
      assert.equal(r.sends.length, 1);
      assert.equal(event.response.status, 400, "left untouched");
    });

    test("422 is treated like 400", async () => {
      const r = rig(null, ON);
      const { event } = await exchangeOnce(r.ex, codexRequest(CODEX_BODY), refusal(422));
      assert.equal(r.sends.length, 1);
      assert.equal(event.response.status, 200);
      assert.equal(r.lines("system_as_developer_fallback")[0].status, 422);
    });

    test("seat: 422 → the original is resent on the same seat identity and its 200 handed on; then a 429 on the resent request goes through the existing ladder WITH the original bytes", async () => {
      const wire = await originalBytes();
      const r = rig(seatAnswer(), ON, [new Response("{}", { status: 429, headers: { "retry-after": "0" } }), ok("last")]);
      const { event } = await exchangeOnce(r.ex, codexRequest(CODEX_BODY), refusal(422));
      assert.equal(r.sends.length, 2, "the original, then the ladder's own retry");
      for (const sentOne of r.sends) {
        sameBytes(await wireBytes(sentOne), wire);
        assert.equal(sentOne.headers.get("authorization"), "Bearer CODEX-TOKEN");
        assert.equal(sentOne.headers.get("ChatGPT-Account-Id"), "acct-9");
        assert.equal(sentOne.headers.get("content-length"), null);
      }
      assert.equal(event.response.status, 200);
      const fb = r.lines("system_as_developer_fallback");
      assert.equal(fb.length, 1);
      assert.deepEqual(fb[0], { provider: "codex", via: "seat", sessionID: "s1", model: "gpt-6.2-sol", status: 422, fallbackStatus: 429 });
      assert.deepEqual(r.lines("system_as_developer_paused"), [], "the original did not succeed: nothing is latched");
    });

    test("seat: 400 then the original's 200 → handed on, and the rewrite pauses for later requests (seat and live alike)", async () => {
      const r = rig(seatAnswer(), ON);
      const { event } = await exchangeOnce(r.ex, codexRequest(CODEX_BODY), refusal(400));
      assert.equal(r.sends.length, 1);
      assert.equal(event.response.status, 200);
      assert.equal(r.lines("system_as_developer_paused").length, 1);
      const next = await run(r.ex, codexRequest(CODEX_BODY));
      assert.equal(next.request.headers.get("authorization"), "Bearer CODEX-TOKEN");
      sameBytes(await wireBytes(next.request), await originalBytes());
    });

    test("API key (explicit env): 400 → the original, with `instructions`, is resent with the same headers; the pause then leaves the API path unread", async () => {
      const r = rig(null, ON);
      const { event } = await exchangeOnce(r.ex, apiRequest(API_BODY), refusal(400));
      assert.equal(r.sends.length, 1);
      assert.deepEqual(JSON.parse(await r.sends[0].text()), API_BODY);
      assert.equal(r.sends[0].url, API_URL);
      assert.equal(r.sends[0].headers.get("authorization"), "Bearer sk-fake");
      assert.equal(r.sends[0].headers.get("content-length"), null);
      assert.equal(event.response.status, 200);
      assert.deepEqual(r.lines("system_as_developer_fallback")[0], { provider: "openai-api", via: "api", sessionID: "s1", model: "gpt-6.2-sol", status: 400, fallbackStatus: 200 });
      const apiReq = apiRequest(API_BODY);
      assert.equal((await run(r.ex, apiReq)).request, apiReq);
      assert.equal(apiReq.bodyUsed, false, "not even read while paused");
    });

    test("neighbours: GPT-6.1 Codex 400 (not rewritten; live login and seat) is not resent", async () => {
      for (const answer of [null, seatAnswer()]) {
        const r = rig(answer, ON);
        const old = codexRequest({ ...clone(CODEX_BODY), model: "gpt-6.1-sol" });
        const a = await exchangeOnce(r.ex, old, refusal(400), { model: { id: "gpt-6.1-sol" } });
        assert.equal(a.event.response.status, 400, answer ? "seat" : "live");
        assert.equal(r.sends.length, 0, answer ? "seat" : "live");
        assert.deepEqual(r.lines("system_as_developer_fallback"), []);
        assert.deepEqual(r.lines("system_as_developer_paused"), []);
      }
    });

    test("neighbours: an Anthropic 400 is not resent", async () => {
      const r = rig(null, ON);
      const claude = new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify({ model: "claude-haiku-5-5", system: [{ type: "text", text: "s" }], messages: [{ role: "user", content: "hi" }] }) });
      const b = await exchangeOnce(r.ex, claude, new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad" } }), { status: 400 }), { model: { id: "claude-haiku-5-5" } });
      assert.equal(b.event.response.status, 400);
      assert.equal(r.sends.length, 0);
      assert.deepEqual(r.lines("system_as_developer_paused"), []);
    });

    test("neighbours: a rewritten request answered 401 / 429 / 529 is not a fallback (live login and seat)", async () => {
      for (const answer of [null, seatAnswer()]) {
        const r = rig(answer, ON);
        for (const [status, headers] of [[401, {}], [429, { "retry-after": "999" }], [529, { "retry-after": "999" }]]) {
          const { event } = await exchangeOnce(r.ex, codexRequest(CODEX_BODY), new Response("{}", { status, headers }));
          assert.equal(event.response.status, status);
        }
        assert.equal(r.sends.length, 0, answer ? "seat" : "live");
        assert.deepEqual(r.lines("system_as_developer_fallback"), []);
      }
    });

    test("a live-login request answered 429 gets no seat ladder: nothing is retried", async () => {
      const r = rig(null, ON);
      const { event } = await exchangeOnce(r.ex, codexRequest(CODEX_BODY), new Response("{}", { status: 429, headers: { "retry-after": "0" } }));
      assert.equal(r.sends.length, 0);
      assert.equal(event.response.status, 429);
    });

    test("when the original is refused too: exactly two requests, the caller gets the second 400, nothing is latched (seat and live)", async () => {
      for (const answer of [null, seatAnswer()]) {
        const r = rig(answer, ON, [new Response(JSON.stringify({ detail: "other" }), { status: 400 })]);
        const { event } = await exchangeOnce(r.ex, codexRequest(CODEX_BODY), refusal(400));
        assert.equal(r.sends.length, 1, "one resend");
        assert.equal(event.response.status, 400);
        assert.deepEqual(await event.response.json(), { detail: "other" });
        assert.deepEqual(r.lines("system_as_developer_paused"), []);
        const next = await run(r.ex, codexRequest(CODEX_BODY));
        assert.equal(developerText(await bodyOf(next.request)), CODEX_BODY.instructions, "still rewriting");
      }
    });

    test("an aborted request is not resent (seat and live)", async () => {
      for (const answer of [null, seatAnswer()]) {
        const r = rig(answer, ON);
        const ctl = new AbortController();
        const bytes = zstd(JSON.stringify(CODEX_BODY));
        const request = new Request(CODEX_URL, { method: "POST", headers: { authorization: "Bearer opencode-own", "content-encoding": "zstd" }, body: bytes, signal: ctl.signal });
        const event = await run(r.ex, request);
        ctl.abort();
        event.response = refusal(400);
        await r.ex.onResponse(event);
        assert.equal(r.sends.length, 0);
        assert.equal(event.response.status, 400);
      }
    });

    test("a 200 changes nothing and sends nothing extra; a later 400 for the same request is left alone", async () => {
      for (const answer of [null, seatAnswer()]) {
        const r = rig(answer, ON);
        const good = new Response("{}", { status: 200 });
        const { event, sentRequest } = await exchangeOnce(r.ex, codexRequest(CODEX_BODY), good);
        assert.equal(event.response, good);
        assert.equal(r.sends.length, 0);
        event.request = sentRequest;
        event.response = refusal(400);
        await r.ex.onResponse(event);
        assert.equal(r.sends.length, 0, "the entry was removed by the first response");
      }
    });

    test("env `off` or GPT-6.1 never registers a fallback: a 400 is just handed on", async () => {
      const r = rig(null, OFF);
      const { event } = await exchangeOnce(r.ex, codexRequest(CODEX_BODY), refusal(400));
      assert.equal(event.response.status, 400);
      assert.equal(r.sends.length, 0);
    });

    test("the two fallback tags print without MANTA_CLAUDE_MAX_DEBUG; ordinary tags still do not", () => {
      for (const tag of ["system_as_developer_fallback", "system_as_developer_paused", "http_response_error"]) assert.equal(exchange.logsWithoutDebug(tag), true, tag);
      for (const tag of ["system_as_developer", "signed", "unsigned", "system_as_developer_fallback_x"]) assert.equal(exchange.logsWithoutDebug(tag), false, tag);
    });

    test("a resend that itself throws leaves the refusal in place and logs the error (never thrown into OpenCode)", async () => {
      const logs = [];
      const ex = make(null, ON, { send: async () => { throw new Error("network down"); }, log: (tag, f) => logs.push([tag, f]) });
      const { event } = await exchangeOnce(ex, codexRequest(CODEX_BODY), refusal(400));
      assert.equal(event.response.status, 400);
      assert.equal(logs.filter(([t]) => t === "http_response_error").length, 1);
    });
  });
});
