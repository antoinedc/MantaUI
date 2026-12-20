// Brief R1 (docs/specs/token-optimisation.md): the manta-claude-max plugin asks Anthropic for the 1-hour cache for
// CONVERSATIONS and leaves background work (jobs, subagents, routine runs, one-shots) on OpenCode's own 5 minutes, unless the
// user chose a TTL in Settings. Pure logic + injected I/O; no OpenCode, no network.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadClaudeMax } from "./claude-max-kit.mjs";

const { tree, load } = await loadClaudeMax();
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
/** The block-level cache_control values of a parsed body (tools, system, message blocks, tool_result contents). */
const breakpoints = (p) => {
  const messageBlocks = (p.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  const nested = messageBlocks.filter((b) => b.type === "tool_result").flatMap((b) => b.content ?? []);
  return [...(p.tools ?? []), ...(p.system ?? []), ...messageBlocks, ...nested].map((b) => b.cache_control).filter(Boolean);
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

  test("5m is the default: every block-level ttl is removed, count unchanged; a body that already has none is not changed", () => {
    const p = { system: [{ type: "text", text: "a", cache_control: eph("1h") }], messages: [{ role: "user", content: [{ type: "text", text: "b", cache_control: eph() }] }] };
    assert.equal(body.setBreakpointTtl(p, "5m"), true);
    assert.deepEqual(breakpoints(p), [eph(), eph()]);
    assert.equal(body.setBreakpointTtl(p, "5m"), false);
    const raw = JSON.stringify(opencodeBody());
    assert.deepEqual(body.normalizeCacheControlBody(raw, "5m"), { body: raw, changed: false }, "OpenCode's own 5-minute breakpoints: byte-identical");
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

  test("never chosen: a child session (job, subagent) and an internal root (routine run, one-shot) → 5m, OpenCode's own default", async () => {
    assert.equal(await make("never-chosen")("job"), "5m");
    assert.equal(await make("never-chosen")("routine"), "5m");
  });

  test("an explicit choice is imposed on every session, whatever it is (and without looking the session up)", async () => {
    for (const stored of ["5m", "1h"]) {
      for (const id of ["chat", "job", "routine", "nobody"]) assert.equal(await make(stored)(id), stored, `${stored} ${id}`);
    }
    let lookups = 0;
    const counting = policy.createCacheTtlPolicy({ facts: async () => (lookups++, null), stored: () => "1h" });
    assert.equal(await counting("any"), "1h");
    assert.equal(lookups, 0);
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

describe("a background session that pauses keeps a 1-hour cache from then on (job-cache-1h-after-first-pause, US-1..US-4)", () => {
  const MIN = 60_000;
  const TABLE = {
    chat: { root: true, internal: false },
    job: { root: false, internal: false },
    routine: { root: true, internal: true },
  };
  /** A policy with an injected clock and (by default) its own empty history, i.e. a freshly started process. */
  const rig = ({ stored = "never-chosen", table = TABLE, history = policy.createRequestHistory() } = {}) => {
    const clock = { t: 1_000_000 };
    const ask = policy.createCacheTtlPolicy({ facts: async (id) => table[id] ?? null, stored: () => stored, now: () => clock.t, history });
    return { ask, clock, history };
  };

  test("US-1: a job whose request comes 10 minutes after its previous one gets 1h on that request and every later one", async () => {
    const { ask, clock } = rig();
    assert.equal(await ask("job", "primary"), "5m", "the first request: as OpenCode built it");
    clock.t += 2 * MIN;
    assert.equal(await ask("job", "primary"), "5m", "a 2-minute gap is not a pause");
    clock.t += 10 * MIN;
    assert.equal(await ask("job", "primary"), "1h", "after the 10-minute pause");
    clock.t += 1_000;
    assert.equal(await ask("job", "primary"), "1h", "and for the rest of the session");
    clock.t += 59 * MIN;
    assert.equal(await ask("job", "primary"), "1h");
  });

  test("the threshold is MORE than 5 minutes between two request starts", async () => {
    const exact = rig();
    await exact.ask("job", "primary");
    exact.clock.t += 5 * MIN;
    assert.equal(await exact.ask("job", "primary"), "5m", "exactly 5 minutes: the cache is still warm");
    const over = rig();
    await over.ask("job", "primary");
    over.clock.t += 5 * MIN + 1;
    assert.equal(await over.ask("job", "primary"), "1h");
  });

  test("US-2: a job that never pauses is never switched (every gap is at most 5 minutes, however long it runs)", async () => {
    const { ask, clock } = rig();
    for (let i = 0; i < 40; i++) {
      assert.equal(await ask("job", "primary"), "5m", `request ${i}`);
      clock.t += 4 * MIN;
    }
  });

  test("a routine run (internal root) switches the same way; a conversation is 1h regardless", async () => {
    const { ask, clock } = rig();
    await ask("routine", "primary");
    await ask("chat", "primary");
    clock.t += 8 * MIN;
    assert.equal(await ask("routine", "primary"), "1h");
    assert.equal(await ask("chat", "primary"), "1h");
  });

  test("US-3: a stored choice wins whatever the gap", async () => {
    for (const stored of ["5m", "1h"]) {
      const { ask, clock } = rig({ stored });
      await ask("job", "primary");
      clock.t += 30 * MIN;
      assert.equal(await ask("job", "primary"), stored);
    }
  });

  test("US-3: …and the requests are still stamped while a choice is stored, so removing the choice later sees the real gap", async () => {
    const state = { stored: "5m" };
    const clock = { t: 1_000_000 };
    const ask = policy.createCacheTtlPolicy({ facts: async (id) => TABLE[id] ?? null, stored: () => state.stored, now: () => clock.t, history: policy.createRequestHistory() });
    await ask("job", "primary");
    clock.t += 10 * MIN;
    await ask("job", "primary");
    state.stored = "never-chosen";
    clock.t += 1_000;
    assert.equal(await ask("job", "primary"), "1h", "the 10-minute gap was seen while the choice was in force");
  });

  test("US-4: an unreadable setting or unknown session stays null, but the request is still stamped (the next request sees the gap)", async () => {
    const unknown = rig({ table: {} });
    assert.equal(await unknown.ask("job", "primary"), null);
    unknown.clock.t += 10 * MIN;
    assert.equal(await unknown.ask("job", "primary"), null, "unknown session: nothing imposed");

    const state = { stored: "unreadable" };
    const clock = { t: 1_000_000 };
    const ask = policy.createCacheTtlPolicy({ facts: async (id) => TABLE[id] ?? null, stored: () => state.stored, now: () => clock.t, history: policy.createRequestHistory() });
    assert.equal(await ask("job", "primary"), null);
    clock.t += 10 * MIN;
    state.stored = "never-chosen";
    assert.equal(await ask("job", "primary"), "1h", "the unreadable request still counted as the previous request");
  });

  test("US-4: a throwing clock or history never throws out of the policy", async () => {
    const boom = () => { throw new Error("boom"); };
    const ask = policy.createCacheTtlPolicy({ facts: async (id) => TABLE[id] ?? null, stored: () => "never-chosen", now: boom });
    assert.equal(await ask("job", "primary"), "5m", "no stamp possible: the job is simply not switched");
  });

  test("a session's requests of different kinds keep their own history", async () => {
    const { ask, clock } = rig();
    await ask("job", "primary");
    clock.t += 10 * MIN;
    assert.equal(await ask("job", "compaction"), "5m", "the first compaction request has no previous request of its kind");
    assert.equal(await ask("job", "primary"), "1h");
  });

  test("a plugin RELOAD keeps the switch: a second policy built the same way (same process) sees the first one's history", async () => {
    const clock = { t: 1_000_000 };
    const id = `job-reload-${Math.random()}`; // unique: the default history is shared by the whole process
    const table = { [id]: { root: false, internal: false } };
    const setup = () => policy.createCacheTtlPolicy({ facts: async (s) => table[s] ?? null, stored: () => "never-chosen", now: () => clock.t });
    const first = setup();
    await first(id, "primary");
    clock.t += 10 * MIN;
    assert.equal(await first(id, "primary"), "1h");
    const reloaded = setup();
    clock.t += 1_000;
    assert.equal(await reloaded(id, "primary"), "1h", "a reload does not send the job back to 5 minutes");
  });

  test("a process RESTART loses it (fresh history): 5m again until the next pause, which switches again", async () => {
    const one = rig();
    await one.ask("job", "primary");
    one.clock.t += 10 * MIN;
    assert.equal(await one.ask("job", "primary"), "1h");
    const restarted = rig({ history: policy.createRequestHistory() });
    restarted.clock.t = one.clock.t + 1_000;
    assert.equal(await restarted.ask("job", "primary"), "5m");
    restarted.clock.t += 12 * MIN;
    assert.equal(await restarted.ask("job", "primary"), "1h");
  });

  test("the history is bounded and least-recently-used: the longest-idle session is forgotten, a recently used one is kept", () => {
    const h = policy.createRequestHistory(3);
    h.note("a", "primary", 1);
    h.note("b", "primary", 2);
    h.note("c", "primary", 3);
    h.note("a", "primary", 4); // refreshes a
    h.note("d", "primary", 5); // evicts b
    assert.equal(h.size(), 3);
    assert.equal(h.note("a", "primary", 4 + 10 * MIN), true, "a survived and its gap counts");
    assert.equal(h.note("b", "primary", 6 + 10 * MIN), false, "b was forgotten: no previous request");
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

  test("the policy is told the session and the request's kind; a job's request after a 10-minute pause goes out with 1h on every breakpoint", async () => {
    const asked = [];
    const clock = { t: 1_000_000 };
    const real = policy.createCacheTtlPolicy({ facts: async () => ({ root: false, internal: false }), stored: () => "never-chosen", now: () => clock.t, history: policy.createRequestHistory() });
    const cacheTtlFor = (sessionID, kind) => (asked.push([sessionID, kind]), real(sessionID, kind));
    const bodyAt = async () => {
      const event = { request: request(), sessionID: "j", kind: "primary" };
      await make({ cacheTtlFor }, false).onRequest(event);
      return breakpoints(JSON.parse(await event.request.text()));
    };
    assert.ok((await bodyAt()).every((c) => c.ttl === undefined));
    clock.t += 10 * 60_000;
    assert.deepEqual(await bodyAt(), [eph("1h"), eph("1h"), eph("1h"), eph("1h")]);
    assert.deepEqual(asked, [["j", "primary"], ["j", "primary"]]);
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

describe("the chosen lifetime reaches EVERY Anthropic model (token savings 4a)", () => {
  const liveFile = join(scratch, "ttl-live.json");
  writeFileSync(liveFile, JSON.stringify({ claudeAiOauth: { accessToken: "LIVE", expiresAt: Date.now() + 3_600_000 } }));
  const TABLE = { chat: { root: true, internal: false }, job: { root: false, internal: false } };
  /** The whole plugin pipeline with the REAL policy, a stored setting and the REAL fingerprint writer; returns the body that went out and the log line. */
  const send = async ({ stored, sessionID, model, extra = {} }) => {
    const dir = mkdtempSync(join(scratch, "fp-"));
    const fp = (await load("fingerprint")).createFingerprinter({ dir: () => dir });
    const ex = exchange.createExchange({
      resolver: { seatFor: async () => ({ ok: true, result: { seatId: null, live: true } }), refresh: async () => null, limit: async () => null, forget() {}, remember() {} },
      credentials: creds.createCredentialReader({ rootDir: () => join(scratch, "ttl-no-seats"), liveFile: () => liveFile }),
      parentOf: async () => null,
      send: async () => new Response("{}"),
      env: { ANTHROPIC_CLI_VERSION: "2.1.300" },
      cacheTtlFor: policy.createCacheTtlPolicy({ facts: async (id) => TABLE[id] ?? null, stored: () => stored }),
      fingerprint: fp.record,
    });
    const request = new Request("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...cleanBody(), model, ...extra }),
    });
    const event = { request, sessionID, kind: "primary", model: { id: model } };
    await ex.onRequest(event);
    fp.flushSync();
    const lines = readFileSync(join(dir, "request-fingerprints.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    return { sent: JSON.parse(await event.request.text()), line: lines[0] };
  };
  const ttls = (sent) => [...new Set(breakpoints(sent).map((c) => c.ttl ?? "default"))];
  // opencodeBody() plants a tool input that has a `cache_control` key (data, not a breakpoint); the fingerprint's ttl scan is textual, so keep it out
  const cleanBody = () => {
    const b = opencodeBody();
    b.messages[1].content[0].input = { x: 1 };
    return b;
  };

  // AC4.1: the choice is "1h" and OpenCode's per-model list has no entry for the model (it stops before the 5.5 models).
  test("AC4.1 a stored 1h reaches claude-opus-5-5 (no per-model option, no top-level cache_control): every breakpoint 1h, ≤ 4, the log line says ttl 1h", async () => {
    for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"]) {
      const { sent, line } = await send({ stored: "1h", sessionID: "chat", model });
      assert.equal(sent.cache_control, undefined, model);
      assert.ok(breakpoints(sent).length >= 1 && breakpoints(sent).length <= 4, `${model}: at most 4 breakpoints`);
      assert.deepEqual(ttls(sent), ["1h"], model);
      assert.deepEqual(line.ttl, ["1h"], `${model}: the fingerprint line reads ttl ["1h"]`);
    }
  });

  test("AC4.1 a listed model (OpenCode already added a top-level 1h cache_control) still ends at ≤ 4 breakpoints, all 1h", async () => {
    const { sent, line } = await send({ stored: "1h", sessionID: "chat", model: "claude-opus-5", extra: { cache_control: eph("1h") } });
    assert.equal(sent.cache_control, undefined);
    assert.ok(breakpoints(sent).length <= 4);
    assert.deepEqual(line.ttl, ["1h"]);
  });

  // AC4.2: nothing about the model is consulted, so a model added after the choice was saved needs no new save.
  test("AC4.2 a model added after the choice was saved carries the chosen lifetime on its first request, for any session kind", async () => {
    for (const sessionID of ["chat", "job"]) {
      const { sent } = await send({ stored: "1h", sessionID, model: "claude-opus-9-9-brand-new" });
      assert.deepEqual(ttls(sent), ["1h"], `1h everywhere: ${sessionID}`);
    }
  });

  // AC4.3 / Q1 option A: the saved "1h" is cleared: conversations 1h, background work the 5-minute default.
  test("AC4.3 nothing chosen: a conversation's request carries 1h, a background job's carries the 5-minute default, on a model no list has", async () => {
    const chat = await send({ stored: "never-chosen", sessionID: "chat", model: "claude-opus-5-5" });
    assert.deepEqual(ttls(chat.sent), ["1h"]);
    assert.deepEqual(chat.line.ttl, ["1h"]);
    const job = await send({ stored: "never-chosen", sessionID: "job", model: "claude-opus-5-5" });
    assert.deepEqual(ttls(job.sent), ["default"]);
    assert.deepEqual(job.line.ttl, ["default"]);
  });

  // Q1 option B: 1h everywhere, background work included.
  test("1h everywhere (a stored 1h): a background job's request carries 1h too", async () => {
    const job = await send({ stored: "1h", sessionID: "job", model: "claude-opus-5-5" });
    assert.deepEqual(job.line.ttl, ["1h"]);
  });

  test("an explicit 5m is the default lifetime on every breakpoint, even where a stale per-model 1h option is still in OpenCode's config", async () => {
    const { sent, line } = await send({ stored: "5m", sessionID: "chat", model: "claude-opus-5", extra: { cache_control: eph("1h") } });
    assert.equal(sent.cache_control, undefined);
    assert.deepEqual(ttls(sent), ["default"]);
    assert.deepEqual(line.ttl, ["default"]);
  });

  test("an unreadable setting leaves the request as OpenCode built it", async () => {
    const { sent } = await send({ stored: "unreadable", sessionID: "chat", model: "claude-opus-5-5" });
    assert.deepEqual(ttls(sent), ["default"]);
  });
});
