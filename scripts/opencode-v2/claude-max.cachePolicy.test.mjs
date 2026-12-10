// Brief R1 (docs/specs/token-optimisation.md): the manta-claude-max plugin asks Anthropic for the 1-hour cache for
// CONVERSATIONS and leaves background work (jobs, subagents, routine runs, one-shots) on OpenCode's own 5 minutes, unless the
// user chose a TTL in Settings. Pure logic + injected I/O; no OpenCode, no network.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
const body = await load("body");
const policy = await load("cachePolicy");
const creds = await load("creds");
const exchange = await load("exchange");

const scratch = mkdtempSync(join(tmpdir(), "manta-cm-cache-"));
after(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await tree.cleanup();
});

const eph = (ttl) => (ttl === undefined ? { type: "ephemeral" } : { type: "ephemeral", ttl });
/** The block-level cache_control values of a parsed body, in document order. */
const breakpoints = (p) => {
  const out = [];
  const walk = (x) => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (x && typeof x === "object") {
      if (x.cache_control) out.push(x.cache_control);
      // (a tool_use's input is user data, never request shape)
      for (const [k, v] of Object.entries(x)) if (k !== "cache_control" && !(x.type === "tool_use" && k === "input")) walk(v);
    }
  };
  const { cache_control: _top, ...rest } = p;
  walk(rest);
  return out;
};
/** What OpenCode builds for a tool-bearing turn on V2: four block-level breakpoints, no ttl, no top-level cache_control. */
const opencodeBody = () => ({
  model: "claude-haiku-5-5",
  tools: [{ name: "shell", input_schema: {}, cache_control: eph() }],
  system: [{ type: "text", text: "sys", cache_control: eph() }],
  messages: [
    { role: "user", content: [{ type: "text", text: "u", cache_control: eph() }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "shell", input: { cache_control: { x: 1 } } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "r", cache_control: eph() }] }] },
  ],
});

describe("setBreakpointTtl / normalizeCacheControlBody(raw, ttl)", () => {
  test("every block-level breakpoint gets the ttl; the count (4) is unchanged; ordering holds (all the same)", () => {
    const p = opencodeBody();
    assert.equal(body.setBreakpointTtl(p, "1h"), true);
    assert.deepEqual(breakpoints(p), [eph("1h"), eph("1h"), eph("1h"), eph("1h")]);
    assert.deepEqual(p.messages[1].content[0].input.cache_control, { x: 1 }, "a tool input's own 'cache_control' key is data, not a breakpoint");
  });

  test("mixed block ttls (5m, none) all become 1h", () => {
    const p = { system: [{ type: "text", text: "a", cache_control: eph("5m") }], messages: [{ role: "user", content: [{ type: "text", text: "b", cache_control: eph() }] }] };
    body.setBreakpointTtl(p, "1h");
    assert.deepEqual(breakpoints(p), [eph("1h"), eph("1h")]);
  });

  test("a body that still carries a top-level cache_control (an explicit choice, or automatic caching) is left alone", () => {
    const p = { cache_control: eph("1h"), system: [] , messages: [{ role: "user", content: "hi" }] };
    const before = JSON.stringify(p);
    assert.equal(body.setBreakpointTtl(p, "1h"), false);
    assert.equal(JSON.stringify(p), before);
  });

  test("a body with no breakpoints is left alone (nothing to extend)", () => {
    const raw = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
    assert.deepEqual(body.normalizeCacheControlBody(raw, "1h"), { body: raw, changed: false });
  });

  test("text wrapper: with a ttl the body changes; without one it is the SAME string (byte-identical to today)", () => {
    const raw = JSON.stringify(opencodeBody());
    assert.deepEqual(body.normalizeCacheControlBody(raw), { body: raw, changed: false });
    assert.deepEqual(body.normalizeCacheControlBody(raw, null), { body: raw, changed: false });
    const r = body.normalizeCacheControlBody(raw, "1h");
    assert.equal(r.changed, true);
    assert.deepEqual(breakpoints(JSON.parse(r.body)), [eph("1h"), eph("1h"), eph("1h"), eph("1h")]);
  });

  test("an already-folded top-level 1h plus a ttl is still just 1h on every breakpoint, never more than 4", () => {
    const p = { ...opencodeBody(), cache_control: eph("1h") };
    const r = body.normalizeCacheControlBody(JSON.stringify(p), "1h");
    const out = JSON.parse(r.body);
    assert.equal(out.cache_control, undefined);
    assert.equal(breakpoints(out).length, 4);
    assert.ok(breakpoints(out).every((c) => c.ttl === "1h"));
  });

  test("transformBody (Max path): the ttl lands on every surviving breakpoint (≤ 4); without it the output is unchanged", () => {
    const raw = JSON.stringify(opencodeBody());
    const env = { ANTHROPIC_CLI_VERSION: "2.1.300" };
    const plain = JSON.parse(body.transformBody(raw, env).body);
    const withTtl = JSON.parse(body.transformBody(raw, env, "1h").body);
    assert.ok(breakpoints(plain).length >= 1 && breakpoints(plain).every((c) => c.ttl === undefined));
    assert.equal(breakpoints(withTtl).length, breakpoints(plain).length);
    assert.ok(breakpoints(withTtl).length <= 4);
    assert.ok(breakpoints(withTtl).every((c) => c.type === "ephemeral" && c.ttl === "1h"));
    assert.equal(body.transformBody(raw, env, null).body, body.transformBody(raw, env).body);
  });
});

describe("storedCacheTtl (the user's Settings choice, read from the box config)", () => {
  const home = (name) => join(scratch, name);
  const put = (name, text, mtime) => {
    const f = join(home(name), ".manta", "config.json");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
    if (mtime) utimesSync(f, mtime, mtime);
    return f;
  };
  const read = (name) => policy.storedCacheTtl({ MANTA_STATE_HOME: home(name) });

  test("no config file → never chosen", () => {
    assert.equal(read("stored-none"), "never-chosen");
  });

  test("no cacheTtl key (or null, or an unknown value) → never chosen", () => {
    put("stored-absent", JSON.stringify({ projects: [] }));
    assert.equal(read("stored-absent"), "never-chosen");
    put("stored-null", JSON.stringify({ cacheTtl: null }));
    assert.equal(read("stored-null"), "never-chosen");
    put("stored-weird", JSON.stringify({ cacheTtl: "2h" }));
    assert.equal(read("stored-weird"), "never-chosen");
  });

  test("a stored 5m / 1h is a choice", () => {
    put("stored-5m", JSON.stringify({ cacheTtl: "5m" }));
    put("stored-1h", JSON.stringify({ cacheTtl: "1h" }));
    assert.equal(read("stored-5m"), "5m");
    assert.equal(read("stored-1h"), "1h");
  });

  test("a file that exists but cannot be parsed is unreadable (the policy then changes nothing)", () => {
    put("stored-bad", "{ not json");
    assert.equal(read("stored-bad"), "unreadable");
    put("stored-array", "[]");
    assert.equal(read("stored-array"), "unreadable");
  });

  test("a change is picked up on the next call (mtime), without a restart", () => {
    const t0 = new Date(Date.now() - 20_000);
    put("stored-live", JSON.stringify({}), t0);
    assert.equal(read("stored-live"), "never-chosen");
    put("stored-live", JSON.stringify({ cacheTtl: "5m" }), new Date(t0.getTime() + 5_000));
    assert.equal(read("stored-live"), "5m");
  });

  test("no state home at all → unreadable, never a throw", () => {
    assert.equal(policy.storedCacheTtl({}), "unreadable");
  });
});

describe("createSessionFactsLookup", () => {
  test("root / child / internal-marked / housekeeping-agent records, bare or wrapped in {data}", async () => {
    const records = {
      root: { id: "root" },
      kid: { data: { id: "kid", parentID: "root" } },
      routine: { id: "routine", metadata: { manta: { internal: true, routineId: "r" } } },
      title: { id: "title", agent: "title" },
      chat: { id: "chat", metadata: { manta: { agentChat: true } } },
    };
    const look = policy.createSessionFactsLookup(async (id) => records[id]);
    assert.deepEqual(await look("root"), { root: true, internal: false });
    assert.deepEqual(await look("kid"), { root: false, internal: false });
    assert.deepEqual(await look("routine"), { root: true, internal: true });
    assert.deepEqual(await look("title"), { root: true, internal: true });
    assert.deepEqual(await look("chat"), { root: true, internal: false });
  });

  test("each session is read once (its kind is fixed for its life); a failed or empty read is null and asked again", async () => {
    let n = 0;
    const look = policy.createSessionFactsLookup(async (id) => (n++, id === "ok" ? { id } : id === "empty" ? undefined : Promise.reject(new Error("down"))));
    await look("ok");
    await look("ok");
    assert.equal(n, 1);
    assert.equal(await look("bad"), null);
    assert.equal(await look("empty"), null);
    assert.equal(await look("bad"), null);
    assert.equal(n, 4, "failures are not cached");
  });
});

describe("createCacheTtlPolicy", () => {
  const facts = (table) => async (id) => table[id] ?? null;
  const TABLE = {
    chat: { root: true, internal: false },
    job: { root: false, internal: false },
    routine: { root: true, internal: true },
  };
  const make = (stored, table = TABLE) => policy.createCacheTtlPolicy({ facts: facts(table), stored: () => stored });

  test("never chosen: a root, non-internal session → 1h", async () => {
    assert.equal(await make("never-chosen")("chat"), "1h");
  });

  test("never chosen: a child session (job, subagent) and an internal root (routine run, one-shot) → untouched", async () => {
    assert.equal(await make("never-chosen")("job"), null);
    assert.equal(await make("never-chosen")("routine"), null);
  });

  test("an explicit choice overrides the default for every session: nothing imposed (a 1h pick already reaches OpenCode's own config)", async () => {
    for (const stored of ["5m", "1h"]) {
      for (const id of ["chat", "job", "routine"]) assert.equal(await make(stored)(id), null, `${stored} ${id}`);
    }
  });

  test("an unreadable setting, an unknown session and a throwing lookup all leave the request as OpenCode built it", async () => {
    assert.equal(await make("unreadable")("chat"), null);
    assert.equal(await make("never-chosen")("nobody"), null);
    const throwing = policy.createCacheTtlPolicy({ facts: async () => { throw new Error("boom"); }, stored: () => "never-chosen" });
    assert.equal(await throwing("chat"), null);
    const stat = policy.createCacheTtlPolicy({ facts: facts(TABLE), stored: () => { throw new Error("stat"); } });
    assert.equal(await stat("chat"), null);
  });
});

describe("exchange applies the session's cache policy to Anthropic requests", () => {
  const liveFile = join(scratch, "policy-live.json");
  writeFileSync(liveFile, JSON.stringify({ claudeAiOauth: { accessToken: "LIVE", expiresAt: Date.now() + 3_600_000 } }));
  const resolver = (ok = true) => ({
    seatFor: async () => (ok ? { ok: true, result: { seatId: null, live: true } } : { ok: false, why: "unreachable" }),
    refresh: async () => null, limit: async () => null, forget() {}, remember() {},
  });
  const make = (extra = {}, signed = true) =>
    exchange.createExchange({
      resolver: resolver(signed),
      credentials: creds.createCredentialReader({ rootDir: () => join(scratch, "policy-no-seats"), liveFile: () => (signed ? liveFile : join(scratch, "policy-none.json")) }),
      parentOf: async () => null,
      send: async () => new Response("{}"),
      env: { ANTHROPIC_CLI_VERSION: "2.1.300" },
      ...extra,
    });
  const request = (over = {}) =>
    new Request("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "sk-ant-x" },
      body: JSON.stringify({ ...opencodeBody(), ...over }),
    });
  const sentBody = async (extra, signed = true, over = {}) => {
    const event = { request: request(over), sessionID: "s", kind: "primary", model: { id: "claude-haiku-5-5" } };
    await make(extra, signed).onRequest(event);
    return JSON.parse(await event.request.text());
  };
  const root = (sessionID) => Promise.resolve(sessionID === "s" ? "1h" : null);

  test("Max path, conversation: every breakpoint is 1h, still ≤ 4, no top-level cache_control", async () => {
    const sent = await sentBody({ cacheTtlFor: root });
    const bps = breakpoints(sent);
    assert.ok(bps.length >= 1 && bps.length <= 4);
    assert.ok(bps.every((c) => c.ttl === "1h"));
    assert.equal(sent.cache_control, undefined);
  });

  test("Max path, a job / subagent / routine run (policy says null): the body is byte-identical to a plugin with no policy at all", async () => {
    const withNull = await (async () => {
      const event = { request: request(), sessionID: "s", kind: "primary" };
      await make({ cacheTtlFor: async () => null }).onRequest(event);
      return event.request.text();
    })();
    const without = await (async () => {
      const event = { request: request(), sessionID: "s", kind: "primary" };
      await make({}).onRequest(event);
      return event.request.text();
    })();
    assert.equal(withNull, without);
    assert.ok(breakpoints(JSON.parse(without)).every((c) => c.ttl === undefined), "…and that body keeps OpenCode's own 5-minute breakpoints");
  });

  test("unsigned path (API key, no identity): a conversation gets 1h on every breakpoint; headers and the rest of the body are untouched", async () => {
    const event = { request: request(), sessionID: "s", kind: "primary" };
    await make({ cacheTtlFor: root }, false).onRequest(event);
    assert.equal(event.request.headers.get("x-api-key"), "sk-ant-x");
    assert.equal(event.request.headers.get("authorization"), null);
    const sent = JSON.parse(await event.request.text());
    assert.equal(sent.tools[0].name, "shell", "no tool prefixing on the API-key path");
    assert.deepEqual(breakpoints(sent), [eph("1h"), eph("1h"), eph("1h"), eph("1h")]);
  });

  test("unsigned path, not a conversation: the very same Request object goes out", async () => {
    const original = request();
    const event = { request: original, sessionID: "s", kind: "primary" };
    await make({ cacheTtlFor: async () => null }, false).onRequest(event);
    assert.equal(event.request, original);
  });

  test("a request with no session id is never touched by the policy (it cannot be classified)", async () => {
    const original = request();
    const event = { request: original };
    let asked = 0;
    await make({ cacheTtlFor: async () => (asked++, "1h") }, false).onRequest(event);
    assert.equal(asked, 0);
    assert.equal(event.request, original);
  });

  test("an explicit top-level cache_control (a 1h pick, folded by OpenCode) keeps working with the policy on: all 1h, ≤ 4", async () => {
    const sent = await sentBody({ cacheTtlFor: root }, true, { cache_control: eph("1h") });
    assert.equal(sent.cache_control, undefined);
    const bps = breakpoints(sent);
    assert.ok(bps.length >= 1 && bps.length <= 4 && bps.every((c) => c.ttl === "1h"));
  });

  test("a policy that throws leaves the request as OpenCode built it (and the request still goes out signed)", async () => {
    const event = { request: request(), sessionID: "s", kind: "primary" };
    await make({ cacheTtlFor: async () => { throw new Error("lookup failed"); } }).onRequest(event);
    assert.equal(event.request.headers.get("authorization"), "Bearer LIVE");
    assert.ok(breakpoints(JSON.parse(await event.request.text())).every((c) => c.ttl === undefined));
  });

  test("non-Anthropic requests are never given a ttl", async () => {
    const other = new Request("https://example.com/v1/messages", { method: "POST", body: JSON.stringify(opencodeBody()) });
    const event = { request: other, sessionID: "s" };
    await make({ cacheTtlFor: root }, false).onRequest(event);
    assert.equal(event.request, other);
  });

  test("end to end with the real policy: a root session → 1h, its child → untouched, an explicit 5m → untouched", async () => {
    const table = { s: { root: true, internal: false }, kid: { root: false, internal: false } };
    const run = async (stored, sessionID) => {
      const event = { request: request(), sessionID, kind: "primary" };
      await make({ cacheTtlFor: policy.createCacheTtlPolicy({ facts: async (id) => table[id] ?? null, stored: () => stored }) }, false).onRequest(event);
      return breakpoints(JSON.parse(await event.request.text()));
    };
    assert.ok((await run("never-chosen", "s")).every((c) => c.ttl === "1h"));
    assert.ok((await run("never-chosen", "kid")).every((c) => c.ttl === undefined));
    assert.ok((await run("5m", "s")).every((c) => c.ttl === undefined));
  });
});
