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
    assert.deepEqual(sorted(TOOL_SCOPES.lead), ["agent_change", "agent_handoff", "topic_done", "topic_start", "topic_suggest", "topic_title"]);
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

// Tracker #151 (docs/audits/2026-12-20-fix-design-tool-set-cache-switches.md): the box being slow or down must not change the prompt. The tool list is the
// FIRST block of the cached prompt, so any change of it re-writes the whole conversation.
describe("a failed question never changes the tool list of a session that has had an answer", () => {
  /** A request of reply number `turn` (the n-th user message with text), with tool results in between (they are not a new reply). */
  const reply = (sid, turn, extra = 0) => {
    const messages = [];
    for (let i = 1; i <= turn; i++) messages.push({ role: "user", content: [{ type: "text", text: `message ${i}` }] });
    for (let i = 0; i < extra; i++) messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}` }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}` }] });
    return { ...ev(sid), messages };
  };
  const FAIL = { status: 503, body: {} };
  /** A box that gives the scripted answers one after the other (the last one repeats). */
  const scripted = (...answers) => box((n) => answers[Math.min(n, answers.length) - 1]);
  const ARCHITECT_TOOLS = sorted([...ALL, ...OPENCODE_OWN].filter((n) => !scopeNames("lead", "ownChat").includes(n)));
  const EVERY_TOOL = sorted([...ALL, ...OPENCODE_OWN]);
  /** A fetch that gives up when its signal aborts (as a real one does), with a timer that keeps the test process alive until it does. */
  const timeoutFetch = (srv) => (url, init) => {
    const gaveUp = new Promise((_, rej) => {
      const keepAlive = setInterval(() => {}, 1000);
      init.signal.addEventListener("abort", () => (clearInterval(keepAlive), rej(init.signal.reason)));
    });
    return srv ? Promise.race([srv.fetchFn(url, init), gaveUp]) : gaveUp;
  };

  test("an answer marked `cache: false` whose next question fails: the request carries the tool list of the one before, and says it was answered", async () => {
    const srv = scripted({ body: { keep: ["architect"], cache: false } }, FAIL);
    const s = scoper(srv);
    const first = reply("ses_a", 1);
    assert.equal(await s.onContext(first), true);
    assert.deepEqual(kept(first), ARCHITECT_TOOLS);
    const second = reply("ses_a", 2); // the next reply asks again, and the box can't answer
    assert.equal(await s.onContext(second), true, "the request still carries the box's decision");
    assert.deepEqual(kept(second), ARCHITECT_TOOLS);
    assert.equal(srv.calls.length, 2);
  });

  test("a compaction, then a failed question: the last list again; a deletion, then a failed question: every tool", async () => {
    const srv = scripted({ body: { keep: ["lead"] } }, FAIL);
    const s = scoper(srv);
    const LEAD_TOOLS = sorted([...ALL, ...OPENCODE_OWN].filter((n) => !scopeNames("architect", "ownChat").includes(n)));
    await s.onContext(reply("ses_a", 1));
    s.onEvent({ type: "session.compacted", data: { sessionID: "ses_a" } });
    const afterCompaction = reply("ses_a", 1);
    assert.equal(await s.onContext(afterCompaction), true);
    assert.deepEqual(kept(afterCompaction), LEAD_TOOLS);
    assert.equal(srv.calls.length, 2, "the compaction made it ask again");
    s.onEvent({ type: "session.deleted", data: { sessionID: "ses_a" } });
    const afterDeletion = reply("ses_a", 1);
    assert.equal(await s.onContext(afterDeletion), false);
    assert.deepEqual(kept(afterDeletion), EVERY_TOOL);
  });

  test("an answer that can change is asked once per reply: 200 requests of one reply ask once, the next message asks again", async () => {
    let keep = [];
    const srv = box(() => ({ body: { keep, cache: false } }));
    const s = scoper(srv);
    for (let i = 0; i < 200; i++) {
      const e = reply("ses_run", 1, i);
      await s.onContext(e);
      assert.ok(!("agent_handoff" in e.tools));
    }
    assert.equal(srv.calls.length, 1);
    keep = ["lead"]; // the run ended; the person writes in the chat
    const next = reply("ses_run", 2);
    await s.onContext(next);
    assert.equal(srv.calls.length, 2);
    assert.ok("agent_handoff" in next.tools, "the new reply carries the new answer");
  });

  test("a reply that decided on the last list keeps it for every request of the reply, even if the box comes back mid-reply", async () => {
    let now = 1_000;
    const srv = scripted({ body: { keep: ["architect"], cache: false } }, FAIL, { body: { keep: [], cache: false } });
    const s = scoper(srv, { now: () => now });
    await s.onContext(reply("ses_a", 1));
    const failing = reply("ses_a", 2);
    await s.onContext(failing);
    assert.deepEqual(kept(failing), ARCHITECT_TOOLS);
    now += TOOL_SCOPE_FAIL_TTL_MS + 1; // the box is back, and the reply goes on
    for (let i = 1; i <= 5; i++) {
      const e = reply("ses_a", 2, i);
      await s.onContext(e);
      assert.deepEqual(kept(e), ARCHITECT_TOOLS, `request ${i} of the reply`);
    }
    assert.equal(srv.calls.length, 2, "no question in the middle of the reply");
  });

  test("a brand-new session whose first question fails gets every tool, then the first answer when it comes (today's behaviour)", async () => {
    let now = 1_000;
    const srv = scripted(FAIL, { body: { keep: ["lead"] } });
    const s = scoper(srv, { now: () => now });
    const first = reply("ses_new", 1);
    assert.equal(await s.onContext(first), false);
    assert.deepEqual(kept(first), EVERY_TOOL);
    const within = reply("ses_new", 1, 1);
    await s.onContext(within);
    assert.equal(srv.calls.length, 1, "not asked again inside the wait");
    now += TOOL_SCOPE_FAIL_TTL_MS + 1;
    const later = reply("ses_new", 1, 2);
    assert.equal(await s.onContext(later), true);
    assert.ok(!("agent_propose" in later.tools));
  });

  test("an Architect round (`keep: [architect]`, `cache: false`) whose question times out mid-reply keeps the Architect tools and drops the lead and own-chat groups", async () => {
    let n = 0;
    const srv = box(async () => {
      n++;
      if (n === 1) return { body: { keep: ["architect"], cache: false } };
      return new Promise(() => {}); // never answers
    });
    const s = createToolScope({ fetch: timeoutFetch(srv), base: () => "http://manta.test", headers: () => ({}), timeoutMs: 20, log: () => {} });
    await s.onContext(reply("ses_arch", 1));
    const e = reply("ses_arch", 2);
    assert.equal(await s.onContext(e), true);
    assert.deepEqual(kept(e), ARCHITECT_TOOLS);
    for (const g of ["lead", "ownChat"]) for (const name of TOOL_SCOPES[g]) assert.ok(!(name in e.tools), name);
    for (const name of TOOL_SCOPES.architect) assert.ok(name in e.tools, name);
  });

  describe("the reason log", () => {
    const logged = () => {
      const lines = [];
      return { lines, log: (m) => lines.push(m) };
    };

    test("one content-free line per failed question, naming the reason and what the request kept", async () => {
      const cases = [
        ["status 503", FAIL, "status 503"],
        ["a bad body", { body: { nope: 1 } }, "bad body"],
        ["a refused connection", "throw", "transport"],
      ];
      for (const [, answer, reason] of cases) {
        const { lines, log } = logged();
        const s = scoper(box(answer), { log });
        await s.onContext(reply("ses_x", 1));
        assert.deepEqual(lines, [`[manta] tool-set ask failed: ${reason} (kept: all)`]);
      }
      const { lines, log } = logged();
      await createToolScope({ fetch: timeoutFetch(), base: () => "http://manta.test", headers: () => ({}), timeoutMs: 20, log }).onContext(reply("ses_x", 1));
      assert.deepEqual(lines, ["[manta] tool-set ask failed: timeout (kept: all)"]);
    });

    test("(kept: last) when the session's last list was reused; at most one line per session per reply", async () => {
      const { lines, log } = logged();
      let now = 1_000;
      const srv = scripted({ body: { keep: ["lead"], cache: false } }, FAIL);
      const s = scoper(srv, { log, now: () => now });
      await s.onContext(reply("ses_a", 1));
      await s.onContext(reply("ses_a", 2));
      await s.onContext(reply("ses_a", 2, 1));
      assert.deepEqual(lines, ["[manta] tool-set ask failed: status 503 (kept: last)"]);
    });

    test("a session with no answer that keeps failing logs once per reply, not once per retry", async () => {
      const { lines, log } = logged();
      let now = 1_000;
      const s = scoper(box(FAIL), { log, now: () => now });
      for (let i = 0; i < 4; i++) {
        now += TOOL_SCOPE_FAIL_TTL_MS + 1;
        await s.onContext(reply("ses_a", 1, i));
      }
      assert.equal(lines.length, 1);
      now += TOOL_SCOPE_FAIL_TTL_MS + 1;
      await s.onContext(reply("ses_a", 2));
      assert.equal(lines.length, 2);
    });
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
