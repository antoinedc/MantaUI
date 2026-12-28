// Auto-handoff, plugin half (docs/superpowers/specs/2026-10-26-auto-handoff.md §3, §4.4, §11, §15):
//   - the `handoff` tool in the manta V2 plugin (payload, output format, error path);
//   - the optimizer's budget note (gating matrix, thresholds, placement, fail-open,
//     and the wiring through the plugin's `context` hook).
// Pure — no network, no opencode binary.

import { after, afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS = join(HERE, "..", "..", "docs", "opencode-plugins-v2");
const stub = (code) =>
  code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`);

const TOKEN = "cd34".repeat(8);
process.env.MANTA_SERVER_URL = "http://manta.test";
process.env.MANTA_BOX_TOKEN = TOKEN;
const savedHome = process.env.MANTA_STATE_HOME;

const mantaTree = await transpileTree(join(DOCS, "manta"), { rewrite: stub });
const optTree = await transpileTree(join(DOCS, "manta-optimizer"), { rewrite: stub });
after(async () => {
  await mantaTree.cleanup();
  await optTree.cleanup();
});
const imp = (tree, rel) => import(pathToFileURL(join(tree.dir, rel)).href);
const { allTools } = await imp(mantaTree, "tools/index.mjs");
const handoffTool = allTools.find((t) => t.name === "handoff");
const note = await imp(optTree, "lib/handoff-note.mjs");
const steps = await imp(optTree, "lib/step-context.mjs");
const optimizerDef = (await imp(optTree, "index.mjs")).default;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// ------------------------------------------------------------------ the tool

const CTX = { sessionID: "ses_abc", messageID: "msg_1", directory: "/work/proj" };
const BODY = "## Goal\nx\n## Current state\ny\n## Decisions (and why)\nz\n## Dead ends tried\n-\n## Next step\nn\n## Open questions\n-";

function fakeServer(status, body) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: { ...init.headers }, body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  return calls;
}

describe("handoff tool", () => {
  test("is registered, V2-only, with the contract's input shape", () => {
    assert.ok(handoffTool, "handoff is in allTools");
    assert.deepEqual([...handoffTool.input.required].sort(), ["action", "body"]);
    assert.deepEqual(handoffTool.input.properties.action.enum, ["suggest", "handoff"]);
    assert.ok(handoffTool.input.properties.goal);
    assert.equal(handoffTool.input.additionalProperties, false);
    for (const h of ["## Goal", "## Current state", "## Decisions (and why)", "## Dead ends tried", "## Next step", "## Open questions"]) {
      assert.ok(handoffTool.description.includes(h), `description names ${h}`);
    }
  });

  test("suggest: POSTs the §11 payload with bearer auth, returns status line + marker", async () => {
    const calls = fakeServer(200, { handoff: { id: "hof_0123456789abcdefghij", state: "ready", kind: "suggest" } });
    const out = await handoffTool.execute({ action: "suggest", body: BODY, goal: "ship it" }, CTX);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "http://manta.test/api/handoff");
    assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(calls[0].body, { sessionId: "ses_abc", trigger: "agent", action: "suggest", goal: "ship it", body: BODY });
    assert.equal(out, "Handoff prompt ready below.\n<!-- manta-handoff:hof_0123456789abcdefghij -->");
    assert.match(out, /<!-- manta-handoff:([A-Za-z0-9_-]+) -->$/);
  });

  test("handoff: queued status line + marker; goal omitted from the payload when not given", async () => {
    const calls = fakeServer(200, { handoff: { id: "hof_zzzzzzzzzzzzzzzzzzzz", kind: "auto" } });
    const out = await handoffTool.execute({ action: "handoff", body: BODY }, CTX);
    assert.equal(calls[0].body.action, "handoff");
    assert.equal("goal" in calls[0].body, false);
    assert.equal(out, "Handoff queued — it happens when this turn ends. End your turn now.\n<!-- manta-handoff:hof_zzzzzzzzzzzzzzzzzzzz -->");
  });

  test("the status line follows the record's kind, not the requested action", async () => {
    const queued = "Handoff queued — it happens when this turn ends. End your turn now.\n<!-- manta-handoff:hof_kkkkkkkkkkkkkkkkkkkk -->";
    const ready = "Handoff prompt ready below.\n<!-- manta-handoff:hof_kkkkkkkkkkkkkkkkkkkk -->";
    for (const [action, kind, want] of [
      ["suggest", "auto", queued], // a background job: the agent's suggest starts the handoff
      ["handoff", "auto", queued],
      ["handoff", "suggest", ready], // a suggest/off session: only a card was made
      ["suggest", "suggest", ready],
      ["handoff", undefined, ready], // an unknown kind is the safe default
    ]) {
      fakeServer(200, { handoff: { id: "hof_kkkkkkkkkkkkkkkkkkkk", ...(kind ? { kind } : {}) } });
      assert.equal(await handoffTool.execute({ action, body: BODY }, CTX), want, `${action}/${kind}`);
    }
  });

  test("the description tells the agent a background job's handoff starts on both actions and to end its turn", () => {
    assert.match(handoffTool.description, /In a background job the mode defaults to auto: both actions start the handoff/);
    assert.match(handoffTool.description, /if the turn fails there, the handoff is dropped \(not made a card\) and the job finishes/);
  });

  test("server error: returns (not throws) an actionable string with the code and message", async () => {
    fakeServer(409, { error: "busy", message: "Another handoff is running for this session." });
    const out = await handoffTool.execute({ action: "handoff", body: BODY }, CTX);
    assert.equal(typeof out, "string");
    assert.match(out, /^Handoff failed:/);
    assert.match(out, /busy/);
    assert.match(out, /Another handoff is running for this session\./);
    assert.match(out, /no handoff will happen/);
    assert.doesNotMatch(out, /manta-handoff:/, "no marker on failure");
  });

  test("non-JSON error body and bare status are still reported", async () => {
    fakeServer(502, "bad gateway");
    assert.match(await handoffTool.execute({ action: "suggest", body: BODY }, CTX), /http_502.*bad gateway/);
    fakeServer(500, "");
    assert.match(await handoffTool.execute({ action: "suggest", body: BODY }, CTX), /http_500/);
  });

  test("network failure and a response without a usable id become error strings", async () => {
    globalThis.fetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    assert.match(await handoffTool.execute({ action: "suggest", body: BODY }, CTX), /could not reach manta-server \(ECONNREFUSED\)/);
    fakeServer(200, { handoff: {} });
    assert.match(await handoffTool.execute({ action: "suggest", body: BODY }, CTX), /returned no handoff id/);
    fakeServer(200, { handoff: { id: "bad id -->" } });
    assert.match(await handoffTool.execute({ action: "suggest", body: BODY }, CTX), /returned no handoff id/);
  });
});

// ------------------------------------------------------------ the budget note

const T0 = 1_000_000_000_000;
const MARKER = note.HANDOFF_GENERATE_MARKER;

/** A policy source whose answer the test controls. */
function harness({ authoritative = true, handoff, nowRef = { t: T0 } } = {}) {
  const state = { authoritative, handoff };
  const policies = {
    resolvePolicy: () => ({ authoritative: state.authoritative, policy: { enabled: false, handoff: state.handoff } }),
  };
  const run = createRun(note.createHandoffNote({ policies, now: () => nowRef.t }));
  return { state, nowRef, run };
}
const createRun = (fn) => (over = {}) => {
  const ev = {
    sessionID: "ses_n",
    messages: [
      { id: "msg_u", role: "user", content: [{ type: "text", text: "do the thing" }] },
      { id: "msg_a", role: "assistant", content: [{ type: "text", text: "ok" }] },
    ],
    ...over,
  };
  const before = ev.messages.length;
  const added = fn(ev);
  return { ev, added, appended: ev.messages.length - before };
};
/** As the server answers: from 70% of the budget it says whether the session may hand off. */
const hp = (used, extra = {}) => ({ contextTokens: used, budget: 200_000, measuredAt: T0 - 1_000, mode: "auto", ...(used >= 140_000 ? { canHandoff: true } : {}), ...extra });

describe("handoff budget note — gating", () => {
  test("below 70% → no note", () => {
    const h = harness({ handoff: hp(139_999) });
    assert.equal(h.run().appended, 0);
  });

  test("a note is appended AFTER the last message, as a user text message, with the spec wording", () => {
    const h = harness({ handoff: hp(142_000) });
    const { ev, added, appended } = h.run();
    assert.equal(added, true);
    assert.equal(appended, 1);
    const last = ev.messages.at(-1);
    assert.equal(ev.messages.length, 3);
    assert.equal(last.role, "user");
    assert.equal(last.content.length, 1);
    assert.equal(last.content[0].type, "text");
    assert.equal(
      last.content[0].text,
      "Context: 142k of a 200k working budget. When you reach a natural stopping point and intend to keep working, call `handoff` with action `handoff`; if you're done, just finish.",
    );
    assert.equal(ev.messages[0].content[0].text, "do the thing", "earlier messages untouched");
  });

  test("a tool-result tail still gets the note after it (placement is positional, not role-based)", () => {
    const h = harness({ handoff: hp(150_000) });
    const messages = [
      { id: "msg_u", role: "user", content: [{ type: "text", text: "go" }] },
      { id: "msg_a", role: "assistant", content: [{ type: "tool-call", id: "t1", name: "shell", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", id: "t1", name: "shell", result: { type: "text", value: "x" } }] },
    ];
    const { ev, appended } = h.run({ messages });
    assert.equal(appended, 1);
    assert.equal(ev.messages.length, 4);
    assert.equal(ev.messages[2].role, "tool");
    assert.match(ev.messages[3].content[0].text, /^Context: 150k of a 200k/);
  });

  test("non-authoritative policy (cold / lastAny fallback) → none, even with a perfect handoff block", () => {
    const h = harness({ authoritative: false, handoff: hp(190_000) });
    assert.equal(h.run().appended, 0);
  });

  test("stale measuredAt (≥ 10 min) → none; just under → note", () => {
    const h = harness({ handoff: hp(150_000, { measuredAt: T0 - 600_000 }) });
    assert.equal(h.run().appended, 0);
    h.state.handoff = hp(150_000, { measuredAt: T0 - 599_999 });
    assert.equal(h.run().appended, 1);
  });

  test("mode off → none; suggest and auto → note", () => {
    const h = harness({ handoff: hp(150_000, { mode: "off" }) });
    assert.equal(h.run().appended, 0);
    h.state.handoff = hp(150_000, { mode: "suggest" });
    assert.equal(h.run().appended, 1);
    const h2 = harness({ handoff: hp(150_000, { mode: "auto" }) });
    assert.equal(h2.run().appended, 1);
  });

  test("null / missing / malformed handoff field → none", () => {
    for (const handoff of [null, undefined, "x", {}, hp(150_000, { budget: 0 }), hp(150_000, { budget: "200000" }), hp(150_000, { contextTokens: NaN }), hp(150_000, { mode: "bogus" })]) {
      assert.equal(harness({ handoff }).run().appended, 0, JSON.stringify(handoff));
    }
  });

  test("a generate request (marker in the last user content) → none, and consumes no threshold", () => {
    const h = harness({ handoff: hp(150_000) });
    const gen = [{ id: "msg_g", role: "user", content: [{ type: "text", text: `${MARKER}\nWrite the handoff` }] }];
    assert.equal(h.run({ messages: gen }).appended, 0);
    // string content is recognised too
    assert.equal(h.run({ messages: [{ role: "user", content: `${MARKER} x` }] }).appended, 0);
    assert.equal(h.run().appended, 1, "the 70% note is still owed to the next normal request");
  });

  test("the marker only counts in the LAST user message", () => {
    const h = harness({ handoff: hp(150_000) });
    const messages = [
      { id: "msg_g", role: "user", content: [{ type: "text", text: MARKER }] },
      { id: "msg_a", role: "assistant", content: [{ type: "text", text: "done" }] },
      { id: "msg_u", role: "user", content: [{ type: "text", text: "continue" }] },
    ];
    assert.equal(h.run({ messages }).appended, 1);
  });

  test("missing sessionID / non-array messages → none, no throw", () => {
    const h = harness({ handoff: hp(150_000) });
    assert.equal(h.run({ sessionID: "" }).appended, 0);
    const fn = note.createHandoffNote({ policies: { resolvePolicy: () => ({ authoritative: true, policy: { handoff: hp(150_000) } }) } });
    assert.equal(fn({ sessionID: "ses_x", messages: null }), false);
    assert.equal(fn(undefined), false);
  });
});

describe("handoff budget note — thresholds per (sessionID, budget)", () => {
  test("70% once, no repeat while above, 90% once, no repeat after", () => {
    const h = harness({ handoff: hp(139_000) });
    assert.equal(h.run().appended, 0);
    h.state.handoff = hp(140_000);
    assert.equal(h.run().appended, 1, "first crossing of 70%");
    h.state.handoff = hp(160_000);
    assert.equal(h.run().appended, 0, "stays above 70% → silent");
    assert.equal(h.run().appended, 0);
    h.state.handoff = hp(180_000);
    assert.equal(h.run().appended, 1, "crossing 90%");
    h.state.handoff = hp(195_000);
    assert.equal(h.run().appended, 0, "stays above 90% → silent");
  });

  test("a first sighting at ≥ 90% fires once, then neither threshold repeats", () => {
    const h = harness({ handoff: hp(190_000) });
    assert.equal(h.run().appended, 1);
    h.state.handoff = hp(150_000);
    assert.equal(h.run().appended, 0, "the 70% note is not owed after a 90% sighting");
    h.state.handoff = hp(195_000);
    assert.equal(h.run().appended, 0);
  });

  test("dropping below 50% resets: climbing back past 70% notes again (and 90% again)", () => {
    const h = harness({ handoff: hp(150_000) });
    assert.equal(h.run().appended, 1);
    h.state.handoff = hp(110_000); // 55% — between 50 and 70: not a reset
    assert.equal(h.run().appended, 0);
    h.state.handoff = hp(150_000);
    assert.equal(h.run().appended, 0, "no reset happened at 55%");
    h.state.handoff = hp(99_000); // < 50% — compaction happened
    assert.equal(h.run().appended, 0);
    h.state.handoff = hp(150_000);
    assert.equal(h.run().appended, 1, "70% again after a reset");
    h.state.handoff = hp(185_000);
    assert.equal(h.run().appended, 1, "90% again after a reset");
  });

  test("state is keyed by session AND budget", () => {
    const h = harness({ handoff: hp(150_000) });
    assert.equal(h.run().appended, 1);
    assert.equal(h.run({ sessionID: "ses_other" }).appended, 1, "another session has its own state");
    assert.equal(h.run().appended, 0);
    h.state.handoff = hp(75_000, { budget: 100_000, canHandoff: true });
    assert.equal(h.run().appended, 1, "a different budget (model switch) is a fresh key");
  });

  test("gated-out requests neither fire nor reset state", () => {
    const h = harness({ handoff: hp(150_000) });
    assert.equal(h.run().appended, 1);
    h.state.handoff = hp(10_000, { mode: "off" }); // would reset, but off is skipped entirely
    assert.equal(h.run().appended, 0);
    h.state.handoff = hp(10_000, { measuredAt: T0 - 3_600_000 }); // stale: same
    assert.equal(h.run().appended, 0);
    h.state.authoritative = false;
    assert.equal(h.run().appended, 0);
    h.state.authoritative = true;
    h.state.handoff = hp(150_000);
    assert.equal(h.run().appended, 0, "state survived: no repeat");
  });
});

describe("handoff budget note — fail open", () => {
  test("a throwing policy source → no note, no throw, state unchanged", () => {
    let boom = true;
    const policies = {
      resolvePolicy: () => {
        if (boom) throw new Error("policy exploded");
        return { authoritative: true, policy: { handoff: hp(150_000) } };
      },
    };
    const fn = note.createHandoffNote({ policies, now: () => T0 });
    const ev = { sessionID: "ses_f", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };
    assert.doesNotThrow(() => assert.equal(fn(ev), false));
    assert.equal(ev.messages.length, 1);
    boom = false;
    assert.equal(fn(ev), true, "the throw did not consume the threshold");
  });

  test("a frozen messages array (push throws) → no note, no throw, threshold not consumed", () => {
    const h = harness({ handoff: hp(150_000) });
    const frozen = Object.freeze([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
    const { added } = h.run({ messages: frozen });
    assert.equal(added, false);
    assert.equal(h.run().appended, 1);
  });
});

describe("handoff budget note — the working budget is used up", () => {
  const FIRM = "The working budget is used up: finish the step in hand, call `handoff` with action `handoff` now and end the turn; the work continues in the new session. Otherwise this conversation will be compacted and detail lost.";
  const said = (h) => {
    const { ev, appended } = h.run();
    return appended ? ev.messages.at(-1).content[0].text : null;
  };

  test("auto: firm from 100%, again at every further 10%, once each", () => {
    const h = harness({ handoff: hp(180_000) });
    assert.doesNotMatch(said(h), /used up/);
    h.state.handoff = hp(200_000, { canHandoff: true });
    assert.equal(said(h), `Context: 200k of a 200k working budget. ${FIRM}`);
    h.state.handoff = hp(219_999, { canHandoff: true });
    assert.equal(said(h), null);
    for (const used of [220_000, 240_000, 270_000]) {
      h.state.handoff = hp(used, { canHandoff: true });
      assert.match(said(h), /used up/, String(used));
      assert.equal(said(h), null, String(used));
    }
    h.state.handoff = hp(90_000); // compacted
    said(h);
    h.state.handoff = hp(210_000, { canHandoff: true });
    assert.match(said(h), /used up/);
  });

  test("suggest mode and a session that can't hand off keep the gentle note, once", () => {
    for (const extra of [{ mode: "suggest" }, { canHandoff: false }]) {
      const h = harness({ handoff: hp(230_000, extra) });
      assert.match(said(h), /natural stopping point/);
      h.state.handoff = hp(260_000, extra);
      assert.equal(said(h), null);
    }
  });
});

describe("handoff budget note — the size is the latest step's", () => {
  /** A note whose cached policy was computed at `cached` tokens, with the plugin's own readings beside it. */
  function fresh(cached) {
    const state = { handoff: hp(cached), step: null, asked: [] };
    const fn = note.createHandoffNote({
      policies: { resolvePolicy: () => ({ authoritative: true, policy: { handoff: state.handoff } }), refreshIfAskedBefore: (sid, at) => state.asked.push(at) },
      latestStep: () => state.step,
      now: () => T0,
    });
    const say = (tokens) => {
      if (tokens !== undefined) state.step = { tokens, at: T0 - 10 };
      const ev = { sessionID: "ses_s", messages: [{ role: "user", content: [{ type: "text", text: "go" }] }] };
      return fn(ev) ? ev.messages.at(-1).content[0].text : null;
    };
    return { state, say };
  }

  test("a reading cached from below the budget: nothing until the server says this session may hand off, then firm", () => {
    const n = fresh(80_000);
    assert.equal(n.say(210_000), null);
    assert.deepEqual(n.state.asked, [T0 - 10], "asked again, without waiting for it");
    n.state.handoff = hp(210_000, { canHandoff: true });
    assert.match(n.say(), /used up/);
  });

  test("the answer that came with the 70% reading serves the first request over budget; a held session is told nothing below it either", () => {
    const n = fresh(150_000);
    n.state.handoff = hp(150_000, { canHandoff: true });
    assert.match(n.say(150_000), /natural stopping point/);
    assert.match(n.say(205_000), /used up/);
    const held = fresh(100_000);
    assert.equal(held.say(185_000), null, "not known yet");
    held.state.handoff = hp(185_000, { canHandoff: false, hold: true });
    assert.equal(held.say(188_000), null);
  });

  test("a subagent is never told to insist on a stale reading", () => {
    const n = fresh(80_000);
    assert.equal(n.say(210_000), null);
    n.state.handoff = hp(210_000, { canHandoff: false });
    assert.match(n.say(), /natural stopping point/);
  });

  test("a held new session is told nothing that would have it hand off, until it has grown", () => {
    const n = fresh(80_000);
    n.state.handoff = hp(210_000, { canHandoff: false, hold: true });
    for (const used of [190_000, 210_000, 240_000]) assert.equal(n.say(used), null, String(used));
    assert.equal(n.state.asked.length, 3);
    n.state.handoff = hp(330_000, { canHandoff: true });
    assert.match(n.say(330_000), /used up/);
  });

  test("a first policy with no budget yet is asked for again after a step", () => {
    const n = fresh(0);
    n.state.handoff = null;
    assert.equal(n.say(210_000), null);
    assert.equal(n.state.asked.length, 1);
  });
});

describe("handoff: the plugin's own step readings", () => {
  test("keeps the latest step's size per session and forgets it on compaction", async () => {
    const events = [];
    let wake;
    const stream = (async function* () {
      for (;;) {
        while (events.length) yield events.shift();
        await new Promise((r) => (wake = r));
      }
    })();
    const latest = steps.watchSteps({ location: { directory: "/steps-test" }, event: { subscribe: () => stream } }, () => 7);
    const emit = async (type, data) => {
      events.push({ type, data });
      wake?.();
      await new Promise((r) => setTimeout(r, 5));
    };
    await new Promise((r) => setTimeout(r, 5));
    await emit("session.step.ended", { sessionID: "ses_r", tokens: { input: 1000, cache: { read: 200, write: 30 } } });
    assert.deepEqual(latest("ses_r"), { tokens: 1230, at: 7 });
    await emit("session.compaction.ended", { sessionID: "ses_r" });
    assert.equal(latest("ses_r"), null);
  });

  test("a closed folder leaves no reader behind and doesn't clear what another one keeps current", async () => {
    const readers = globalThis[Symbol.for("manta.optimizer.step-readers")];
    const before = readers.size;
    let close;
    const open = (directory, until) =>
      steps.watchSteps({ location: { directory }, event: { subscribe: () => (async function* () {
        yield { type: "session.step.ended", data: { sessionID: `ses_${directory}`, tokens: { input: 5 } } };
        await until;
      })() } }, () => 7);
    const latest = open("stays", new Promise(() => {}));
    open("closes", new Promise((r) => (close = r)));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(readers.size, before + 2);
    close();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(readers.size, before + 1);
    assert.equal(latest("ses_stays").tokens, 5);
  });
});

// ------------------------------------------------------- wiring in the plugin

describe("optimizer plugin `context` hook wiring", () => {
  let home;
  let policyBody;
  beforeEach(() => {
    home = mkdtempSync(join(savedHome ?? tmpdir(), "handoff-hook-"));
    process.env.MANTA_STATE_HOME = home;
    policyBody = null;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/api/optimizer/policy")) {
        return policyBody ? new Response(JSON.stringify(policyBody)) : new Response("{}", { status: 503 });
      }
      return new Response("{}", { status: 404 });
    };
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.MANTA_STATE_HOME;
    else process.env.MANTA_STATE_HOME = savedHome;
  });

  async function boot() {
    const hooks = {};
    await optimizerDef.setup({
      location: { directory: "/proj" },
      session: { hook: async (k, fn) => void (hooks[k] = fn), get: async () => ({}) },
    });
    return async (event) => {
      hooks.context(event);
      await new Promise((r) => setTimeout(r, 30));
    };
  }
  const event = () => ({
    sessionID: "ses_w",
    messages: [{ id: "msg_u", role: "user", content: [{ type: "text", text: "go" }] }],
  });

  test("cold session: no note; once the policy has landed (authoritative) the note rides after the last message, once", async () => {
    policyBody = { enabled: false, handoff: { contextTokens: 150_000, budget: 200_000, measuredAt: Date.now(), mode: "auto", canHandoff: true } };
    const run = await boot();
    const cold = event();
    await run(cold);
    assert.equal(cold.messages.length, 1, "cold → provisional policy → no note");
    const warm = event();
    await run(warm);
    assert.equal(warm.messages.length, 2);
    assert.match(warm.messages[1].content[0].text, /^Context: 150k of a 200k working budget\./);
    const again = event();
    await run(again);
    assert.equal(again.messages.length, 1, "no repeat at the same level");
  });

  test("policy without a handoff block (server not upgraded) → never a note", async () => {
    policyBody = { enabled: false };
    const run = await boot();
    await run(event());
    const ev = event();
    await run(ev);
    assert.equal(ev.messages.length, 1);
  });
});
