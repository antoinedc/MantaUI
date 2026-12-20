// Per-session tool scoping, the plugin half (docs/specs/token-optimisation.md, step 1):
//   - tools/scopes.ts: the three groups of tools only some conversations can use; every name in it is a real tool, no tool is in two groups,
//     and the group names are the ones the box answers with (src/server/toolScopes.mjs);
//   - lib/toolScope.ts: asks the box which groups this session keeps and removes the others from the request's tool definitions.
//     Each kind of conversation gets EXACTLY its tools; anything that goes wrong keeps ALL of them; the answer is cached like the lead brief;
//   - the plugin entry: the same context hook does it.
// Pure — no network, no opencode binary.

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";
import { TOOL_SCOPE_NAMES } from "../../src/server/toolScopes.mjs";
import { ARCHITECT_SKILL_TOOLS, ARCHITECT_TRIAL_TOOLS } from "../../src/shared/agentsShared.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MANTA_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const stub = (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`);

process.env.MANTA_SERVER_URL = "http://manta.test";
process.env.MANTA_BOX_TOKEN = "9a8b".repeat(8);

const tree = await transpileTree(MANTA_DIR, { rewrite: stub });
after(() => tree.cleanup());
const imp = (rel) => import(pathToFileURL(join(tree.dir, rel)).href);
const { createToolScope, TOOL_SCOPE_FAIL_TTL_MS } = await imp("lib/toolScope.mjs");
const { TOOL_SCOPES } = await imp("tools/scopes.mjs");
const { allTools } = await imp("tools/index.mjs");
const pluginDef = (await imp("index.mjs")).default;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ALL = allTools.map((t) => t.name);
const OPENCODE_OWN = ["read", "edit", "shell", "grep", "glob", "skill", "question", "subagent", "websearch", "webfetch", "execute"]; // never ours to remove
const scopeNames = (...groups) => groups.flatMap((g) => TOOL_SCOPES[g]);

/** What a request's `event.tools` looks like on OpenCode 2.0.30: an OBJECT keyed by tool name, `{ description, input }` values. */
const requestTools = () => Object.fromEntries([...ALL, ...OPENCODE_OWN].map((n) => [n, { description: n, input: {} }]));
const ev = (sessionID, tools = requestTools()) => ({ sessionID, system: [], messages: [], tools });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fake box: one answer for GET /api/agents/tool-set (`answer(call)` → { status?, body }, or "throw"), every call recorded. */
function box(answer) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, sessionID: u.searchParams.get("sessionID"), headers: init.headers, method: init.method });
    if (u.pathname !== "/api/agents/tool-set") return new Response("{}", { status: 404 });
    const out = typeof answer === "function" ? await answer(calls.length) : answer;
    if (out === "throw") throw new Error("connection refused");
    return new Response(JSON.stringify(out.body), { status: out.status ?? 200 });
  };
  return { calls, fetchFn };
}
const scoper = (srv, extra = {}) => createToolScope({ fetch: srv.fetchFn, base: () => "http://manta.test", headers: () => ({ authorization: "Bearer t" }), ...extra });
const kept = (event) => Object.keys(event.tools).sort();
const sorted = (names) => [...names].sort();

describe("the table of scoped tools", () => {
  test("every name in it is a tool the plugin registers", () => {
    for (const [group, names] of Object.entries(TOOL_SCOPES)) for (const n of names) assert.ok(ALL.includes(n), `${group}: ${n} is not a registered tool`);
  });

  test("no tool is in two groups, and no group is empty", () => {
    const seen = new Map();
    for (const [group, names] of Object.entries(TOOL_SCOPES)) {
      assert.ok(names.length > 0, `${group} is empty`);
      for (const n of names) {
        assert.equal(seen.get(n), undefined, `${n} is in both ${seen.get(n)} and ${group}`);
        seen.set(n, group);
      }
    }
  });

  test("the groups are exactly the ones the box names", () => {
    assert.deepEqual(sorted(Object.keys(TOOL_SCOPES)), sorted(TOOL_SCOPE_NAMES));
  });

  test("the Architect's group is its six tools, the lead's is the two it alone can use plus its four topic tools, an agent's own conversation has agent_start_task", () => {
    assert.deepEqual(sorted(TOOL_SCOPES.architect), ["agent_propose", "agent_read", "agent_trial", "agent_trial_read", "agent_trial_wait", "skills_installed"]);
    assert.deepEqual(sorted(TOOL_SCOPES.lead), ["agent_change", "agent_handoff", "project_remove", "topic_done", "topic_start", "topic_suggest", "topic_title"]);
    assert.deepEqual(TOOL_SCOPES.ownChat, ["agent_start_task"]);
  });

  test("the Architect's group is the box's own list of Architect tools (a tool added on one side only fails here)", () => {
    assert.deepEqual(sorted(TOOL_SCOPES.architect), sorted([...ARCHITECT_TRIAL_TOOLS, ...ARCHITECT_SKILL_TOOLS, "agent_propose"]));
  });
});

describe("each kind of conversation gets exactly its tools", () => {
  // what the box says each kind keeps (src/server/agentsToolSet.test.mjs proves the box says it) → the tools the request then carries
  const KINDS = [
    { kind: "a chat the lead leads", keep: ["lead"], dropped: ["architect", "ownChat"] },
    { kind: "an Architect round", keep: ["architect"], dropped: ["lead", "ownChat"] },
    { kind: "an agent's own conversation", keep: ["ownChat"], dropped: ["architect", "lead"] },
    { kind: "a Dev task, or any other agent's task, a subagent, a trial case", keep: [], dropped: ["architect", "lead", "ownChat"] },
  ];
  for (const { kind, keep, dropped } of KINDS) {
    test(kind, async () => {
      const e = ev("ses_x");
      await scoper(box({ body: { keep } })).onContext(e);
      assert.deepEqual(kept(e), sorted([...ALL, ...OPENCODE_OWN].filter((n) => !scopeNames(...dropped).includes(n))));
      // and each of the groups it keeps is whole
      for (const g of keep) for (const n of TOOL_SCOPES[g]) assert.ok(n in e.tools, `${kind} lost ${n}`);
    });
  }

  test("OpenCode's own tools and every other Manta tool are never touched, whichever kind it is", async () => {
    const e = ev("ses_x");
    await scoper(box({ body: { keep: [] } })).onContext(e);
    for (const n of OPENCODE_OWN) assert.ok(n in e.tools, n);
    const scoped = new Set(scopeNames("architect", "lead", "ownChat"));
    for (const n of ALL.filter((x) => !scoped.has(x))) assert.ok(n in e.tools, n);
  });

  test("the tool definitions that stay are the very same objects (nothing is rewritten)", async () => {
    const e = ev("ses_x");
    const before = e.tools.delegate;
    await scoper(box({ body: { keep: [] } })).onContext(e);
    assert.equal(e.tools.delegate, before);
  });
});

describe("anything that goes wrong keeps every tool", () => {
  const WRONG = {
    "a 503 (a fact couldn't be read)": { status: 503, body: { error: "couldn't work out this session's tools right now" } },
    "a 500": { status: 500, body: { error: "boom" } },
    "a 404 (an older box without the route)": { status: 404, body: {} },
    "a refused connection": "throw",
    "no keep list": { body: {} },
    "a keep list that is not a list": { body: { keep: "lead" } },
    "a keep list with something that is not a name": { body: { keep: ["lead", 7] } },
  };
  for (const [what, answer] of Object.entries(WRONG)) {
    test(what, async () => {
      const e = ev("ses_x");
      await scoper(box(answer)).onContext(e);
      assert.deepEqual(kept(e), sorted([...ALL, ...OPENCODE_OWN]));
    });
  }

  test("a box that does not answer in time", async () => {
    const e = ev("ses_x");
    const srv = box(() => new Promise(() => {})); // never answers; a real fetch gives up when its signal aborts
    const fetchFn = (url, init) => Promise.race([srv.fetchFn(url, init), new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason)))]);
    await createToolScope({ fetch: fetchFn, base: () => "http://manta.test", headers: () => ({}), timeoutMs: 20 }).onContext(e);
    assert.deepEqual(kept(e), sorted([...ALL, ...OPENCODE_OWN]));
  });

  test("a request with none of the scoped tools (a task whose rules removed them) never asks the box", async () => {
    const srv = box({ body: { keep: [] } });
    const scopedNames = Object.values(TOOL_SCOPES).flat();
    const e = ev("ses_task", Object.fromEntries([...ALL, ...OPENCODE_OWN].filter((n) => !scopedNames.includes(n)).map((n) => [n, { description: n, input: {} }])));
    const before = kept(e);
    await scoper(srv).onContext(e);
    assert.equal(srv.calls.length, 0, "no question to the box when there is nothing to remove");
    assert.deepEqual(kept(e), before);
  });

  test("a group name the plugin does not know changes nothing, and a known group is still honoured", async () => {
    const e = ev("ses_x");
    await scoper(box({ body: { keep: ["lead", "somethingNew"] } })).onContext(e);
    assert.deepEqual(kept(e), sorted([...ALL, ...OPENCODE_OWN].filter((n) => !scopeNames("architect", "ownChat").includes(n))));
  });

  test("an event that is not shaped as expected is left alone and never throws", async () => {
    const srv = box({ body: { keep: [] } });
    const s = scoper(srv);
    for (const bad of [null, undefined, {}, { sessionID: "ses_x" }, { sessionID: 5, tools: {} }, { sessionID: "ses_x", tools: [] }, { sessionID: "ses_x", tools: null }]) await s.onContext(bad);
    const arr = { sessionID: "ses_x", tools: [{ name: "agent_propose" }] };
    await s.onContext(arr);
    assert.deepEqual(arr.tools, [{ name: "agent_propose" }], "an array of tools (not the shape 2.0.30 gives) is not touched");
  });
});

describe("the answer is asked for once and cached like the lead brief", () => {
  test("one answer serves every later request of the session", async () => {
    const srv = box({ body: { keep: ["lead"] } });
    const s = scoper(srv);
    for (let i = 0; i < 4; i++) {
      const e = ev("ses_a");
      await s.onContext(e);
      assert.ok(!("agent_propose" in e.tools));
      assert.ok("agent_handoff" in e.tools);
    }
    assert.equal(srv.calls.length, 1);
    assert.equal(srv.calls[0].sessionID, "ses_a");
    assert.deepEqual(srv.calls[0].headers, { authorization: "Bearer t" });
    assert.equal(srv.calls[0].method, "GET");
  });

  test("another session asks for itself", async () => {
    const srv = box({ body: { keep: [] } });
    const s = scoper(srv);
    await s.onContext(ev("ses_a"));
    await s.onContext(ev("ses_b"));
    assert.deepEqual(srv.calls.map((c) => c.sessionID), ["ses_a", "ses_b"]);
  });

  test("concurrent requests of one session share one question", async () => {
    const srv = box(async () => {
      await sleep(15);
      return { body: { keep: [] } };
    });
    const s = scoper(srv);
    const events = [ev("ses_a"), ev("ses_a"), ev("ses_a")];
    await Promise.all(events.map((e) => s.onContext(e)));
    assert.equal(srv.calls.length, 1);
    for (const e of events) assert.ok(!("agent_handoff" in e.tools));
  });

  test("an answer that can change (`cache: false`) is asked again at every request, and the new answer applies at once", async () => {
    let keep = [];
    const srv = box(() => ({ body: { keep, cache: false } }));
    const s = scoper(srv);
    const first = ev("ses_a");
    await s.onContext(first);
    assert.ok(!("agent_handoff" in first.tools));
    keep = ["lead"]; // the task ended and the lead now leads the session
    const second = ev("ses_a");
    await s.onContext(second);
    assert.ok("agent_handoff" in second.tools, "the lead's tools are back the moment the box says so");
    assert.equal(srv.calls.length, 2);
  });

  test("a failed question is not repeated at every request, only after a short wait; the session keeps every tool meanwhile", async () => {
    let now = 1_000;
    let healthy = false;
    const srv = box(() => (healthy ? { body: { keep: ["lead"] } } : { status: 503, body: {} }));
    const s = scoper(srv, { now: () => now });
    const e1 = ev("ses_a");
    await s.onContext(e1);
    const e2 = ev("ses_a");
    await s.onContext(e2);
    assert.equal(srv.calls.length, 1, "no second question inside the wait");
    assert.equal(Object.keys(e2.tools).length, ALL.length + OPENCODE_OWN.length);
    healthy = true;
    now += TOOL_SCOPE_FAIL_TTL_MS + 1;
    const e3 = ev("ses_a");
    await s.onContext(e3);
    assert.equal(srv.calls.length, 2);
    assert.ok(!("agent_propose" in e3.tools));
  });

  test("a compaction or a deletion of the session makes it ask again", async () => {
    const srv = box({ body: { keep: [] } });
    const s = scoper(srv);
    await s.onContext(ev("ses_a"));
    s.onEvent({ type: "session.compacted", data: { sessionID: "ses_other" } });
    await s.onContext(ev("ses_a"));
    assert.equal(srv.calls.length, 1, "another session's compaction changes nothing here");
    s.onEvent({ type: "session.compacted", data: { sessionID: "ses_a" } });
    await s.onContext(ev("ses_a"));
    assert.equal(srv.calls.length, 2);
    s.onEvent({ type: "session.deleted", data: { sessionID: "ses_a" } });
    await s.onContext(ev("ses_a"));
    assert.equal(srv.calls.length, 3);
  });
});

describe("plugin entry: the context hook scopes the tools", () => {
  function pluginCtx() {
    const hooks = {};
    return {
      hooks,
      location: { directory: "/work/proj" },
      tool: { transform: async (cb) => cb({ add() {}, update() {} }) },
      session: { hook: async (kind, fn, opts) => void (hooks[kind] = { fn, opts }) },
      event: { subscribe: () => (async function* () {})() },
    };
  }

  test("the same context hook that adds the lead brief removes the tools the session does not keep", async () => {
    const srv = box({ body: { keep: ["architect"] } });
    globalThis.fetch = srv.fetchFn;
    const ctx = pluginCtx();
    await pluginDef.setup(ctx);
    assert.deepEqual(Object.keys(ctx.hooks).sort(), ["compaction", "context"]);
    const e = ev("ses_arch");
    await ctx.hooks.context.fn(e);
    assert.deepEqual(kept(e), sorted([...ALL, ...OPENCODE_OWN].filter((n) => !scopeNames("lead", "ownChat").includes(n))));
  });

  test("a dead box leaves the tools alone (the whole hook fails open)", async () => {
    globalThis.fetch = box("throw").fetchFn;
    const ctx = pluginCtx();
    await pluginDef.setup(ctx);
    const e = ev("ses_x");
    await ctx.hooks.context.fn(e);
    assert.deepEqual(kept(e), sorted([...ALL, ...OPENCODE_OWN]));
  });
});
