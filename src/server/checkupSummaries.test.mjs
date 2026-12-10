// The weekly check-up's conversation summaries (docs/superpowers/specs/2026-12-06-checkup-conversation-summaries.md): which conversations are read,
// that each state of one is summarised once, what the summary may carry, and that a secret never gets past the scanner into the store or the prompt.
// Secret-shaped strings are BUILT HERE at run time (CI runs a secret scan over the repository).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { createSecretScanner } from "./knowledge/secretScan.mjs";
import { renderFactSheet } from "./agentCheckup.mjs";
import { KINDS, CORRECTIONS, kindOf, correctionOf } from "./checkupVocabulary.mjs";
import { _setOcTransport, _resetSessionDirectoryCache, listSessionsSince } from "./opencode.mjs";
import { makeWithV2 } from "./fixtures/opencodeV2Router.mjs";
import { createCheckupSummaries, storeValueRanges, CALLS_MAX, ITEMS_LISTED_MAX, DAY, LOOKBACK_MAX_DAYS, checkLookbackDays } from "./checkupSummaries.mjs";

const NOW = Date.parse("2026-12-06T09:00:00");
const H = 3_600_000;
const withV2 = makeWithV2({ setTransport: _setOcTransport, resetSessionDirectoryCache: _resetSessionDirectoryCache });

// built at run time: a token the (fake) library flags, and a passphrase the secrets store holds with padding
const TOKEN = ["AK", "IA"].join("") + "ABCDEFGHIJKLMNOP";
const PASSPHRASE = ["correct", "horse", "battery", "staple"].join(" ");
const STORED_PADDED = `  ${PASSPHRASE}\t`;
// the same words, with other spacing: what a person types
const TYPED_SPREAD = "correct\n   horse\tbattery   staple";

const fakeLint = async () => ({
  preset: { meta: { id: "fake-preset" } },
  lintSource: async ({ source }) => {
    const messages = [];
    for (const m of source.content.matchAll(/AKIA[A-Z0-9]{16}/g)) messages.push({ type: "message", ruleId: "aws", range: [m.index, m.index + m[0].length] });
    return { messages };
  },
});

const msg = (id, role, text) => ({ info: { id, role }, parts: [{ type: "text", text }] });
const session = (id, over = {}) => ({ id, directory: "/work/site", title: "", time: { created: NOW - 2 * DAY, updated: NOW - 2 * DAY }, ...over });

/** A world of sessions and their messages; `ask` answers the summary call. */
function world({ sessions = [], messages = {}, jobs = [], homes = {}, successors = {}, chains = {}, ask, secretValues = [STORED_PADDED], typed = (id) => !id.startsWith("sys"), scanner, userSessions } = {}) {
  const w = {
    sessions,
    messages,
    jobs,
    stored: null,
    saved: [],
    asked: [],
    read: [],
    scanner: scanner ?? createSecretScanner({ loadLint: fakeLint, secretValues: () => secretValues }),
  };
  w.ask = ask ?? (async () => ({ ok: true, text: JSON.stringify({ kind: "review-code", corrections: ["smaller-steps"] }) }));
  w.store = {
    load: async () => {
      if (w.storeError) throw new Error("unreadable");
      return w.stored;
    },
    save: async (doc) => {
      w.stored = JSON.parse(JSON.stringify(doc));
      w.saved.push(w.stored);
    },
  };
  w.make = (over = {}) =>
    createCheckupSummaries({
      listSessions: async () => w.sessions,
      listMessages: async (id) => {
        w.read.push(id);
        if (!(id in w.messages)) throw new Error("gone");
        return w.messages[id];
      },
      isUserAuthored: (id) => typed(id),
      // the per-conversation record: by default every session of the world has a prompt the user typed (a test names the exceptions)
      typedSessions: async () => ({ sessions: new Set(userSessions ?? w.sessions.map((s) => s.id)), since: null }),
      listJobs: async () => w.jobs,
      successorOf: (id) => successors[id] ?? null,
      chainOf: (id) => chains[id] ?? [id],
      homeOf: async (dir) => homes[dir] ?? null,
      // the protocol of the production `ask`: the dispatch gate is taken once per model call, right before it, and a refusal ends the call
      ask: async (prompt, gate) => {
        const g = gate.take();
        if (!g.ok) return { ok: false, code: "allowance", reason: g.reason };
        w.asked.push(prompt);
        return w.ask(prompt);
      },
      scanner: w.scanner,
      secretValues: () => secretValues,
      store: w.store,
      now: () => NOW,
      log: { warn: () => {} },
      ...over,
    });
  return w;
}

const chat = (id, texts, over = {}) => ({
  session: session(id, over),
  messages: [msg(`m-${id}-0`, "user", texts[0]), msg(`a-${id}-0`, "assistant", "Sure, on it."), ...texts.slice(1).flatMap((t, i) => [msg(`m-${id}-${i + 1}`, "user", t), msg(`a-${id}-${i + 1}`, "assistant", "Done.")])],
});
const add = (w, c) => {
  w.sessions.push(c.session);
  w.messages[c.session.id] = c.messages;
};
/** The conversation block of a summary prompt (the instructions around it say "corrected", "blog post"... too). */
const conversationOf = (prompt) => prompt.slice(prompt.indexOf("<conversation>"), prompt.indexOf("</conversation>"));
const NONE = { privacy: 0, unusable: 0, unreadable: 0, budget: 0, limit: 0 };

test("a conversation of the last week is summarised once: the summary is the pinned shape and a second check-up makes no call", async () => {
  const w = world();
  add(w, chat("s1", ["please review the open pull request", "make the steps smaller"]));
  const first = await w.make().section();
  assert.equal(w.asked.length, 1);
  assert.deepEqual(first.items, [{ day: "2026-12-04", kind: "review code", by: "chat", agents: [], teammateOwned: false, corrections: ["wants smaller steps"], turns: 2 }]);
  assert.equal(first.conversations, 1);
  assert.equal(first.summarised, 1);
  assert.deepEqual(first.omitted, NONE);

  const again = await w.make().section();
  assert.equal(w.asked.length, 1, "unchanged: no second model call");
  assert.deepEqual(again.items, first.items);

  w.sessions[0] = session("s1", { time: { created: NOW - 2 * DAY, updated: NOW - H } });
  await w.make().section();
  assert.equal(w.asked.length, 2, "a conversation that moved on is summarised again, once");
});

test("never read: Architect conversations, trials and helper sessions, routine runs, subagent children, job children, earlier handoff parts, anything older than 7 days", async () => {
  const w = world({ homes: { "/agents/architect/home": { slug: "architect", architect: true } }, successors: { early: "s-live" }, jobs: [{ id: "j1", childSessionID: "s-job", parentSessionID: "s-live", agent: "agent-dev" }] });
  add(w, chat("s-live", ["review the pull request"]));
  add(w, chat("early", ["review the pull request"]));
  add(w, chat("s-arch", ["change the team"], { directory: "/agents/architect/home" }));
  add(w, chat("s-trial", ["x"], { metadata: { manta: { internal: true } } }));
  add(w, chat("s-title", ["x"], { agent: "title" }));
  add(w, chat("s-routine", ["x"], { metadata: { manta: { routineId: "r1", runId: "run1" } } }));
  add(w, chat("s-curator", ["x"], { metadata: { manta: { knowledgeCurator: true } } }));
  add(w, chat("s-child", ["x"], { parentID: "s-live" }));
  add(w, chat("s-job", ["x"]));
  add(w, chat("s-old", ["x"], { time: { created: NOW - 9 * DAY, updated: NOW - 8 * DAY } }));
  const out = await w.make().section();
  assert.deepEqual(w.read, ["s-live"], "only the live conversation was read");
  assert.equal(out.conversations, 1);
  assert.equal(w.asked.length, 1);
});

test("who had it: an agent's own folder, the agents that took tasks from it (not the Architect), or nobody but Manta", async () => {
  const w = world({
    homes: { "/agents/seo/home": { slug: "seo" }, "/agents/manta/home": { slug: "manta", lead: true } },
    jobs: [
      { id: "j1", parentSessionID: "s-hand", agent: "agent-dev" },
      { id: "j2", parentSessionID: "s-hand", agent: "agent-architect" },
      { id: "j3", parentSessionID: "s-hand", agent: "agent-dev" },
    ],
  });
  add(w, chat("s-own", ["write the page"], { directory: "/agents/seo/home" }));
  add(w, chat("s-hand", ["build the thing"]));
  add(w, chat("s-lead", ["what is going on"], { directory: "/agents/manta/home" }));
  const out = await w.make().section();
  const shape = out.items.map((i) => [i.by, i.agents, i.teammateOwned]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  assert.deepEqual(shape, [
    ["agent", ["seo"], true],
    ["chat", [], false],
    ["handoff", ["dev"], true],
  ]);
});

// ---- who had it, when the task records of that time are gone ----

const job = (id, parent, finishedAt, over = {}) => ({ id, parentSessionID: parent, agent: "agent-dev", status: "done", finishedAt, ...over });
const old = (id, daysAgo, over = {}) => chat(id, ["review the pull request"], { time: { created: NOW - daysAgo * DAY, updated: NOW - daysAgo * DAY }, ...over });

test("a conversation older than the task records can vouch for is 'unknown', not 'chat': it counts as neither owned nor unowned", async () => {
  // a handoff 20 days ago: its task record was pruned after 7 days, so nothing says it was handled
  const w = world();
  add(w, old("s-expired", 20));
  add(w, old("s-recent", 2));
  const out = await w.make().section({ windowDays: 28 });
  const expired = out.items.find((i) => i.day === "2026-11-16");
  const recent = out.items.find((i) => i.day === "2026-12-04");
  assert.deepEqual([expired.by, expired.agents, expired.teammateOwned], ["unknown", [], null]);
  assert.deepEqual([recent.by, recent.agents, recent.teammateOwned], ["chat", [], false], "inside the records' reach, no task means no teammate");
  const kind = out.kinds.find((k) => k.kind === "review code");
  assert.deepEqual([kind.conversations, kind.teammateOwned, kind.notOwned, kind.unknownOwner], [2, 0, 1, 1], "the unknown one is kept out of the unowned total");
});

test("a task record that survives still proves the handoff, however old the conversation; an agent's own folder needs no task record at all", async () => {
  const w = world({ homes: { "/agents/seo/home": { slug: "seo" } }, jobs: [job("j1", "s-old-handed", NOW - DAY)] });
  add(w, old("s-old-handed", 20));
  add(w, old("s-old-own", 20, { directory: "/agents/seo/home" }));
  const out = await w.make().section({ windowDays: 28 });
  assert.deepEqual(out.items.map((i) => [i.by, i.agents]).sort((a, b) => (a[0] < b[0] ? -1 : 1)), [["agent", ["seo"]], ["handoff", ["dev"]]]);
});

test("the records' reach also ends where the cap on kept records cut them: with 50 finished tasks kept, a conversation older than the oldest one is unknown", async () => {
  const jobs = Array.from({ length: 50 }, (_, i) => job(`j${i}`, `other${i}`, NOW - 3 * DAY + i * H));
  const w = world({ jobs });
  add(w, old("s-before", 4)); // older than the oldest kept record: a record for it may have been cut
  add(w, old("s-after", 2));
  const out = await w.make().section();
  const day = (d) => out.items.find((i) => i.day === d);
  assert.equal(day("2026-12-02").by, "unknown");
  assert.equal(day("2026-12-04").by, "chat");
});

test("ownership is looked for along the whole conversation chain: a task of an earlier part makes the live end a handoff", async () => {
  const w = world({ chains: { live: ["live", "early"], early: ["live", "early"] }, successors: { early: "live" }, jobs: [job("j1", "early", NOW - DAY)] });
  add(w, chat("early", ["review the pull request"], { time: { created: NOW - 3 * DAY, updated: NOW - 3 * DAY } }));
  add(w, chat("live", ["review the pull request"], { time: { created: NOW - 2 * DAY, updated: NOW - H } }));
  const out = await w.make().section();
  assert.equal(out.conversations, 1);
  assert.deepEqual([out.items[0].by, out.items[0].agents], ["handoff", ["dev"]]);
});

test("a chain whose earlier part is older than the records' reach, or isn't listed, can't be called unowned", async () => {
  const w = world({ chains: { live: ["live", "early"], early: ["live", "early"] }, successors: { early: "live" } });
  add(w, chat("early", ["review the pull request"], { time: { created: NOW - 30 * DAY, updated: NOW - 3 * DAY } }));
  add(w, chat("live", ["review the pull request"], { time: { created: NOW - 2 * DAY, updated: NOW - H } }));
  assert.equal((await w.make().section()).items[0].by, "unknown");

  const gone = world({ chains: { live: ["live", "deleted"] } });
  add(gone, chat("live", ["review the pull request"], { time: { created: NOW - 2 * DAY, updated: NOW - H } }));
  assert.equal((await gone.make().section()).items[0].by, "unknown", "a part that can't be looked up can't vouch for anything");
});

test("the Architect's fact sheet tells 'unknown' apart from 'chat' and says it is no evidence of unowned work", async () => {
  const w = world();
  add(w, old("s-expired", 20));
  const out = await w.make().section({ windowDays: 28 });
  const sheet = renderFactSheet({ agents: [], unmergedBranches: [], team: { conversations: out, repeatedSentences: [] } });
  assert.match(sheet, /unknown = [^.]*(can't|could not|couldn't) be checked/);
  assert.match(sheet, /unknownOwner/);
});

test("the folder lookup is asked once per folder for the whole step, however many conversations there are", async () => {
  const asked = [];
  const w = world({ homes: {} });
  for (let i = 0; i < 6; i++) add(w, chat(`s${i}`, ["review the pull request"], { directory: i < 4 ? "/work/site" : "/work/other" }));
  await w.make({ homeOf: async (dir) => (asked.push(dir), null) }).section();
  assert.deepEqual(asked.sort(), ["/work/other", "/work/site"]);
});

test("only what the user typed is read: a message the box wrote, a pasted log and a conversation without typed text are not", async () => {
  const w = world();
  add(w, { session: session("s1"), messages: [msg("sys-1", "user", "Result of a background task: all done"), msg("m1", "user", "tidy the changelog please"), msg("a1", "assistant", "ok"), msg("m2", "user", "2026-12-01 12:00:00 ERROR something\n".repeat(6))] });
  add(w, { session: session("s2"), messages: [msg("sys-2", "user", "scheduled prompt text")] });
  const out = await w.make().section();
  assert.equal(w.asked.length, 1, "the second conversation has nothing the user typed: no call");
  assert.equal(w.asked[0].includes("background task"), false);
  assert.equal(w.asked[0].includes("ERROR something"), false);
  assert.equal(w.asked[0].includes("tidy the changelog"), true);
  assert.equal(out.items[0].turns, 1);
  assert.deepEqual(out.omitted, NONE, "nothing typed is not a drop");
});

// ---- privacy ----

test("the tolerant check finds a store value typed with other spacing, which the scanner's exact match misses", () => {
  const text = `before ${TYPED_SPREAD} after`;
  assert.equal(text.includes(PASSPHRASE), false);
  assert.equal(storeValueRanges(text, [STORED_PADDED]).length, 1);
  assert.equal(storeValueRanges("nothing to see", [STORED_PADDED]).length, 0);
  assert.equal(storeValueRanges("short pw here", ["pw"]).length, 0, "values under the scanner's minimum are ignored");
});

/** What the scanner was given, exactly. */
function spyScanner(inner) {
  const seen = [];
  return { seen, scan: async (t) => (seen.push(t), inner.scan(t)), redact: (t) => inner.redact(t) };
}
const noTraceOf = (w, out, needles) => {
  const kept = JSON.stringify([w.saved, w.stored, out]);
  for (const n of needles) assert.equal(kept.includes(n), false, `the store or the section carries ${n}`);
};

test("both privacy checks see each message exactly as the user typed it: padding is not trimmed away first", async () => {
  const spy = spyScanner(createSecretScanner({ loadLint: fakeLint, secretValues: () => [STORED_PADDED] }));
  const w = world({ scanner: spy });
  add(w, chat("s1", ["   review the pull request carefully   "]));
  await w.make().section();
  assert.ok(spy.seen.includes("   review the pull request carefully   "), "the scanner got the untouched message");
  assert.equal(w.asked.length, 1);
});

test("a token anywhere in a message drops the whole conversation: no model call, only the reason and the counts are kept", async () => {
  const w = world();
  // the token sits past the 600-character clip and after padding: the old order trimmed and clipped first
  const long = `   ${"please review this pull request carefully. ".repeat(20)} key ${TOKEN} ok`;
  add(w, chat("s1", ["review the pull request", long]));
  const out = await w.make().section();
  assert.equal(w.asked.length, 0, "nothing was sent to the model");
  assert.equal(out.summarised, 0);
  assert.equal(out.omitted.privacy, 1);
  assert.deepEqual(out.items, []);
  assert.deepEqual(w.stored.entries.s1, { key: String(NOW - 2 * DAY), at: NOW, summary: null, dropped: "privacy" });
  noTraceOf(w, out, [TOKEN, "carefully"]);
});

test("a store value typed with other spacing, or only in the assistant's reply, drops the conversation too", async () => {
  const typed = world();
  add(typed, chat("s1", [`review the pull request, the login is ${TYPED_SPREAD}`]));
  const a = await typed.make().section();
  assert.equal(typed.asked.length, 0);
  assert.equal(a.omitted.privacy, 1);
  noTraceOf(typed, a, ["horse", "battery"]);

  const reply = world();
  add(reply, { session: session("s2"), messages: [msg("m1", "user", "review the pull request"), msg("a1", "assistant", `your passphrase ${PASSPHRASE}`)] });
  const b = await reply.make().section();
  assert.equal(reply.asked.length, 0);
  assert.equal(b.omitted.privacy, 1);
});

test("a secrets store that can't be read is not an empty store: the conversation is dropped, with any scanner wiring", async () => {
  const broken = () => {
    throw new Error("store unreadable");
  };
  const direct = world();
  add(direct, chat("s1", ["review the pull request"]));
  const a = await direct.make({ secretValues: broken }).section();
  assert.equal(direct.asked.length, 0);
  assert.equal(a.omitted.privacy, 1);
  assert.equal(a.summarised, 0);

  // the scanner reads the store itself: its failure is the same refusal
  const viaScanner = world({ scanner: createSecretScanner({ loadLint: fakeLint, secretValues: broken }) });
  add(viaScanner, chat("s2", ["review the pull request"]));
  const b = await viaScanner.make().section();
  assert.equal(viaScanner.asked.length, 0);
  assert.equal(b.omitted.privacy, 1);
});

test("the box's own secrets store is read strictly by default: an unreadable file drops the conversation, a readable one is matched", async () => {
  const file = statePath("secrets.json"); // inside the test sandbox (MANTA_STATE_HOME)
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, "{ this is not json");
    const broken = world();
    add(broken, chat("s1", ["review the pull request"]));
    const a = await broken.make({ secretValues: undefined }).section();
    assert.equal(broken.asked.length, 0, "an unreadable store is not an empty one");
    assert.equal(a.omitted.privacy, 1);

    writeFileSync(file, JSON.stringify({ secrets: [{ key: "k", value: STORED_PADDED }] }));
    const readable = world();
    add(readable, chat("s2", [`review the pull request, the login is ${TYPED_SPREAD}`]));
    add(readable, chat("s3", ["review the pull request"]));
    const b = await readable.make({ secretValues: undefined }).section();
    assert.equal(readable.asked.length, 1, "only the clean conversation was sent");
    assert.equal(b.omitted.privacy, 1);
    assert.equal(b.summarised, 1);
  } finally {
    rmSync(file, { force: true });
  }
});

test("a secret in anything the model sent back drops the summary, also in a field that would have been discarded", async () => {
  const answers = {
    "an extra field": { kind: "review-code", corrections: [], note: TOKEN },
    "a correction past the third": { kind: "review-code", corrections: ["smaller-steps", "shorter-answers", "fewer-questions", "less-noise", PASSPHRASE] },
    "a padded copy of a store value": { kind: "review-code", corrections: [`wants ${TYPED_SPREAD}`] },
  };
  for (const [label, answer] of Object.entries(answers)) {
    const w = world({ ask: async () => ({ ok: true, text: JSON.stringify(answer) }) });
    add(w, chat("s1", ["review the pull request"]));
    const out = await w.make().section();
    assert.equal(w.asked.length, 1, label);
    assert.equal(out.summarised, 0, `${label}: no summary kept`);
    assert.equal(out.omitted.privacy, 1, label);
    assert.deepEqual(w.stored.entries.s1, { key: String(NOW - 2 * DAY), at: NOW, summary: null, dropped: "privacy" }, label);
    noTraceOf(w, out, [TOKEN, "horse", "battery"]);
    const again = await w.make().section();
    assert.equal(w.asked.length, 1, `${label}: the drop is remembered, no second spend on the same state`);
    assert.equal(again.omitted.privacy, 1);
  }
  // the secret outside the JSON, in the reply's own words
  const prose = world({ ask: async () => ({ ok: true, text: `Sure. ${PASSPHRASE}\n${JSON.stringify({ kind: "review-code", corrections: [] })}` }) });
  add(prose, chat("s2", ["review the pull request"]));
  assert.equal((await prose.make().section()).omitted.privacy, 1);
});

// ---- the closed vocabulary: no text of the model's reaches the store ----

test("the model picks ids from a closed list; the store and the section hold only the fixed wording of those ids", async () => {
  const w = world({ ask: async () => ({ ok: true, text: JSON.stringify({ kind: "fix-bug", corrections: ["shorter-answers", "ask-first", "shorter-answers", "less-noise", "show-evidence"] }) }) });
  add(w, chat("s1", ["please look at the failing login"]));
  const out = await w.make().section();
  assert.equal(out.items[0].kind, "fix bug");
  assert.deepEqual(out.items[0].corrections, ["wants shorter answers", "wants questions asked first", "wants less noise overall"], "each id once, three at most, in the model's order");
  assert.ok(w.asked[0].includes("fix-bug") && w.asked[0].includes("smaller-steps"), "the prompt lists the ids it may use");
});

test("a kind or correction that is not exactly a listed id is discarded, even when it is a short exact echo of the conversation", async () => {
  // the user's own words, three words long: the old rule let an exact echo through as the kind
  const echoes = world({ ask: async () => ({ ok: true, text: JSON.stringify({ kind: "review the pull request", corrections: ["make the commits smaller", "wants smaller steps", "SMALLER-STEPS", " smaller-steps"] }) }) });
  add(echoes, chat("s1", ["please review the pull request and make the commits smaller"]));
  const a = await echoes.make().section();
  assert.equal(a.summarised, 0, "a free-text kind makes the answer unusable");
  assert.equal(a.omitted.unusable, 1);
  assert.deepEqual(a.items, []);
  assert.equal(echoes.stored.entries.s1.summary, null);
  noTraceOf(echoes, a, ["review the pull request", "commits smaller", "pull request"]);

  // a good kind with free-text corrections: the kind stays, the corrections are gone
  const mixed = world({ ask: async () => ({ ok: true, text: JSON.stringify({ kind: "review-code", corrections: ["make the commits smaller", "wants smaller steps", "__proto__", "constructor", 7, null, ["smaller-steps"]] }) }) });
  add(mixed, chat("s2", ["please review the pull request and make the commits smaller"]));
  const b = await mixed.make().section();
  assert.deepEqual(b.items[0].corrections, []);
  assert.equal(b.items[0].kind, "review code");
  noTraceOf(mixed, b, ["commits smaller", "wants smaller steps"]);
});

test("a name the model invents never reaches the store or the Architect's fact sheet", async () => {
  const w = world({ ask: async () => ({ ok: true, text: JSON.stringify({ kind: "review-code", corrections: ["wants zephyrcove examples", "zephyrcove", "smaller-steps"], also: "zephyrcove" }) }) });
  add(w, chat("s1", ["please review the pull request"]));
  const out = await w.make().section();
  assert.deepEqual(out.items[0].corrections, ["wants smaller steps"]);
  const sheet = renderFactSheet({ agents: [], unmergedBranches: [], team: { conversations: out, repeatedSentences: [] } });
  assert.equal(JSON.stringify([w.saved, w.stored, out, sheet]).includes("zephyrcove"), false);

  const kind = world({ ask: async () => ({ ok: true, text: JSON.stringify({ kind: "review zephyrcove billing", corrections: [] }) }) });
  add(kind, chat("s2", ["please review the billing module"]));
  const dropped = await kind.make().section();
  assert.equal(dropped.summarised, 0);
  assert.equal(JSON.stringify([kind.saved, kind.stored, dropped]).includes("zephyrcove"), false);
});

test("a cached summary written before the closed vocabulary (free-text kind, older version) is neither used nor kept: the conversation is summarised again", async () => {
  const w = world();
  add(w, chat("s1", ["please review the pull request"]));
  add(w, chat("s2", ["please review the pull request"], { time: { created: NOW - 40 * DAY, updated: NOW - 40 * DAY } })); // out of the window: nothing re-writes it
  w.stored = {
    version: 1,
    entries: {
      s1: { key: String(NOW - 2 * DAY), at: NOW - H, summary: { v: 1, day: "2026-12-04", kind: "review zephyrcove billing", by: "chat", agents: [], teammateOwned: false, corrections: ["wants zephyrcove"], turns: 1 } },
      s2: { key: String(NOW - 40 * DAY), at: NOW - H, summary: { v: 1, day: "2026-10-27", kind: "review zephyrcove billing", by: "chat", agents: [], teammateOwned: false, corrections: [], turns: 1 } },
    },
  };
  const out = await w.make().section();
  assert.equal(w.asked.length, 1, "the old entry was not trusted");
  assert.equal(out.items[0].kind, "review code");
  assert.equal(JSON.stringify([w.stored, out]).includes("zephyrcove"), false, "and the old text is gone from the file");
});

test("the vocabulary is closed and plain: ids are distinct slugs, wording is 2-4 plain lowercase words (kinds) or 3-12 (corrections), nothing inherits from Object", () => {
  for (const [table, min, max] of [[KINDS, 2, 4], [CORRECTIONS, 3, 12]]) {
    const words = Object.values(table);
    assert.equal(new Set(words).size, words.length, "no two ids share a wording");
    for (const [id, text] of Object.entries(table)) {
      assert.match(id, /^[a-z]+(?:-[a-z]+)*$/);
      assert.match(text, /^[a-z]+(?: [a-z]+)*$/);
      const n = text.split(" ").length;
      assert.ok(n >= min && n <= max, `${id}: ${n} words`);
    }
  }
  for (const bad of ["__proto__", "constructor", "toString", "hasOwnProperty", "", " review-code", "Review-Code", 5, null, undefined, {}]) {
    assert.equal(kindOf(bad), null, String(bad));
    assert.equal(correctionOf(bad), null, String(bad));
  }
  assert.equal(kindOf("review-code"), "review code");
  assert.equal(correctionOf("smaller-steps"), "wants smaller steps");
});

test("a scanner that can't run drops the conversation without any model call (fail closed)", async () => {
  const dead = createSecretScanner({
    loadLint: async () => {
      throw new Error("missing");
    },
    secretValues: () => [],
  });
  const w = world({ scanner: dead });
  add(w, chat("s1", ["review the pull request"]));
  const out = await w.make().section();
  assert.equal(w.asked.length, 0);
  assert.equal(out.omitted.privacy, 1);
});

test("a cached summary that a later secret now matches withholds the whole section: counts only", async () => {
  const w = world({ secretValues: [] });
  add(w, chat("s1", ["review the pull request"]));
  await w.make().section();
  // the user adds a secret that happens to be the kind's words
  const out = await w.make({ secretValues: () => ["review code"] }).section();
  assert.equal(out.withheld, "it failed the final privacy check");
  assert.equal(out.items, undefined);
  assert.equal(out.summarised, 0);
  assert.equal(JSON.stringify(out).includes("review code"), false);
});

test("the finished summary is scanned too: a store value made of ordinary words that the model's kind spells out drops the summary (not only the final section check)", async () => {
  const w = world({ secretValues: ["review code"] }); // the conversation says "review the pull request": the input scan finds nothing
  add(w, chat("s1", ["review the pull request"]));
  const out = await w.make().section();
  assert.equal(out.withheld, undefined);
  assert.equal(out.omitted.privacy, 1);
  assert.deepEqual(out.items, []);
  assert.equal(w.stored.entries.s1.summary, null);
});

// ---- cost and failure ----

test("a model that fails or answers with something unusable is counted, remembered for that state, and the others go on", async () => {
  let n = 0;
  const w = world({
    ask: async () => (++n === 1 ? { ok: false, code: "run-failed" } : n === 2 ? { ok: true, text: "I cannot help" } : { ok: true, text: JSON.stringify({ kind: "review-code", corrections: [] }) }),
  });
  for (const id of ["s1", "s2", "s3"]) add(w, chat(id, ["review the pull request"]));
  const out = await w.make().section();
  assert.equal(out.omitted.unusable, 2);
  assert.equal(out.summarised, 1);
});

test("a refusal by the budget stops the calls: the rest are counted as budget and asked again when the budget allows", async () => {
  let refuse = true;
  const w = world({ ask: async () => (refuse ? { ok: false, code: "budget" } : { ok: true, text: JSON.stringify({ kind: "review-code", corrections: [] }) }) });
  for (let i = 0; i < 8; i++) add(w, chat(`s${i}`, ["review the pull request"], { time: { created: NOW - DAY, updated: NOW - i * H - H } }));
  const out = await w.make().section();
  assert.equal(out.omitted.budget, 8);
  assert.ok(w.asked.length <= 3, `no new call after the refusal (${w.asked.length} made while 3 were in flight)`);
  refuse = false;
  w.asked.length = 0;
  const later = await w.make().section();
  assert.equal(later.summarised, 8, "a budget refusal is not remembered");
  assert.equal(w.asked.length, 8);
});

test(`at most ${CALLS_MAX} calls per check-up, newest first; the rest are counted as limit`, async () => {
  const w = world();
  for (let i = 0; i < CALLS_MAX + 5; i++) add(w, chat(`s${String(i).padStart(2, "0")}`, ["review the pull request"], { time: { created: NOW - DAY, updated: NOW - DAY + i * 60_000 } }));
  const out = await w.make().section();
  assert.equal(w.asked.length, CALLS_MAX);
  assert.equal(out.omitted.limit, 5);
  assert.equal(out.summarised, CALLS_MAX);
  assert.equal(w.read.includes("s00"), false, "the oldest were the ones left out");
  const next = await w.make().section();
  assert.equal(w.asked.length, CALLS_MAX + 5, "the next check-up takes the rest");
  assert.equal(next.summarised, CALLS_MAX + 5);
});

test("the sessions are listed since the start of the window: a week for a plain run, the lookback for a longer one", async () => {
  const w = world();
  const asked = [];
  const listSessions = async (arg) => (asked.push(arg), w.sessions);
  await w.make({ listSessions }).section();
  await w.make({ listSessions }).section({ windowDays: 28 });
  assert.deepEqual(asked, [{ since: NOW - 7 * DAY }, { since: NOW - 28 * DAY }]);
});

test("with more conversations than calls, the ones summarised are spread over the window (the newest of each day first) and the rest are counted as limit", async () => {
  const w = world();
  for (let d = 1; d <= 6; d++) for (let k = 0; k < 12; k++) add(w, chat(`d${d}-${k}`, [`review the pull request d${d}-${k}`], { time: { created: NOW - d * DAY, updated: NOW - d * DAY + k * 60_000 } }));
  const out = await w.make().section();
  const picked = w.asked.map((p) => conversationOf(p).match(/d(\d)-(\d+)/).slice(1).map(Number));
  assert.equal(picked.length, CALLS_MAX);
  for (let d = 1; d <= 6; d++) {
    const ofDay = picked.filter(([day]) => day === d);
    assert.ok(ofDay.length >= 6 && ofDay.length <= 7, `day ${d} got ${ofDay.length} of ${CALLS_MAX} calls`);
    assert.ok(ofDay.some(([, k]) => k === 11), `day ${d}: its newest conversation is among them`);
    assert.ok(!ofDay.some(([, k]) => k === 0), `day ${d}: its oldest is not`);
  }
  assert.deepEqual([out.conversations, out.summarised, out.omitted.limit], [72, CALLS_MAX, 72 - CALLS_MAX]);
});

test("end to end over opencode's paged list: 650 conversations in the week are all seen, past the 500 newest, and the older lookback is reached only when asked for", async () => {
  const w = world();
  const step = (6.9 * DAY) / 650;
  const item = (i) => chat(`item-${i}`, [`review the pull request item-${i}`], { time: { created: NOW - i * step - H, updated: NOW - i * step } });
  for (let i = 0; i < 650; i++) add(w, item(i)); // newest first
  for (let i = 0; i < 60; i++) add(w, chat(`mid-${i}`, ["review the pull request"], { time: { created: NOW - 15 * DAY, updated: NOW - 15 * DAY - i * 60_000 } }));
  for (let i = 0; i < 40; i++) add(w, chat(`far-${i}`, ["review the pull request"], { time: { created: NOW - 50 * DAY, updated: NOW - 50 * DAY - i * 60_000 } }));
  const v2 = (s) => ({ id: s.id, location: { directory: s.directory }, time: s.time });
  const route = {
    "GET /api/session": ({ query }) => {
      const start = query.cursor ? Number(query.cursor) : 0;
      const page = w.sessions.slice(start, start + Number(query.limit)).map(v2);
      return { data: page, cursor: { next: page.length ? String(start + page.length) : null } };
    },
  };
  const listSessions = ({ since }) => listSessionsSince(since);

  let plain;
  await withV2(route, async () => {
    plain = await w.make({ listSessions }).section();
  });
  assert.equal(plain.conversations, 650, "every conversation of the week, not the 500 newest");
  assert.deepEqual([plain.summarised, plain.omitted.limit], [CALLS_MAX, 650 - CALLS_MAX]);
  const ranks = w.asked.map((p) => Number(conversationOf(p).match(/item-(\d+)/)[1]));
  assert.ok(ranks.some((r) => r >= 500), "a conversation older than the 500th newest was summarised");

  let wide;
  await withV2(route, async () => {
    wide = await w.make({ listSessions }).section({ windowDays: LOOKBACK_MAX_DAYS });
  });
  assert.equal(wide.conversations, 710, "35 days reach the 15-day-old ones, not the 50-day-old ones");
  assert.deepEqual([wide.summarised, wide.omitted.limit], [CALLS_MAX + CALLS_MAX * 5, 710 - CALLS_MAX - CALLS_MAX * 5]);
});

test("a wider lookback reads conversations older than a week, for that run only: the default section still stops at 7 days", async () => {
  const w = world();
  add(w, chat("s-new", ["review the pull request"]));
  add(w, chat("s-3w", ["review the pull request"], { time: { created: NOW - 21 * DAY, updated: NOW - 20 * DAY } }));
  add(w, chat("s-6w", ["review the pull request"], { time: { created: NOW - 43 * DAY, updated: NOW - 40 * DAY } }));
  const plain = await w.make().section();
  assert.equal(plain.windowDays, 7);
  assert.equal(plain.conversations, 1);
  assert.deepEqual(w.read, ["s-new"]);

  w.read.length = 0;
  const wide = await w.make().section({ windowDays: 28 });
  assert.equal(wide.windowDays, 28);
  assert.equal(wide.conversations, 2, "the one from 40 days ago is still out");
  assert.deepEqual(w.read, ["s-3w"], "the recent one was cached by the plain run");

  const again = await w.make().section();
  assert.equal(again.windowDays, 7, "the next plain run is a week again");
  assert.equal(again.conversations, 1);
  assert.equal(again.summarised, 1);
});

test(`the call cap grows with the lookback (${CALLS_MAX} per started week, 35 days = ${CALLS_MAX * 5}) and is not exceeded; a plain run keeps ${CALLS_MAX}`, async () => {
  const w = world();
  for (let i = 0; i < CALLS_MAX * 5 + 7; i++) add(w, chat(`s${String(i).padStart(3, "0")}`, ["review the pull request"], { time: { created: NOW - 30 * DAY, updated: NOW - 30 * DAY + i * 60_000 } }));
  const wide = await w.make().section({ windowDays: LOOKBACK_MAX_DAYS });
  assert.equal(w.asked.length, CALLS_MAX * 5);
  assert.equal(wide.omitted.limit, 7);
  assert.equal(wide.summarised, CALLS_MAX * 5);

  const w2 = world();
  for (let i = 0; i < CALLS_MAX + 3; i++) add(w2, chat(`s${i}`, ["review the pull request"], { time: { created: NOW - DAY, updated: NOW - DAY + i * 60_000 } }));
  await w2.make().section();
  assert.equal(w2.asked.length, CALLS_MAX);
  w2.asked.length = 0;
  await w2.make().section({ windowDays: 14 });
  assert.equal(w2.asked.length, 3, "14 days = two weeks = twice the cap, minus what the plain run already did");
});

test("the time allowance grows with the lookback (5 minutes per started week), and the budget refusal still stops a wide run", async () => {
  let t = NOW;
  const slowAsk = async () => (t += 60_000, { ok: true, text: JSON.stringify({ kind: "review-code", corrections: [] }) });
  const fill = (w, ageDays) => {
    for (let i = 0; i < 60; i++) add(w, chat(`s${String(i).padStart(2, "0")}`, ["review the pull request"], { time: { created: NOW - ageDays * DAY, updated: NOW - ageDays * DAY + i * 1000 } }));
  };
  const plain = world({ ask: slowAsk });
  fill(plain, 1);
  await plain.make({ now: () => t }).section();
  const plainCalls = plain.asked.length;
  assert.ok(plainCalls >= 5 && plainCalls < 12, `a plain run stops at about 5 minutes (${plainCalls} calls at a minute each, 3 at a time)`);

  t = NOW;
  const wide = world({ ask: slowAsk });
  fill(wide, 20);
  const out = await wide.make({ now: () => t }).section({ windowDays: LOOKBACK_MAX_DAYS });
  assert.ok(wide.asked.length >= plainCalls * 4, `a 35-day run has five times the time (${wide.asked.length} calls)`);
  assert.ok(wide.asked.length < 60, "but it is still bounded in time");
  assert.equal(out.omitted.limit, 60 - wide.asked.length);

  const refused = world({ ask: async () => ({ ok: false, code: "budget" }) });
  fill(refused, 20);
  const stopped = await refused.make().section({ windowDays: LOOKBACK_MAX_DAYS });
  assert.equal(stopped.omitted.budget, 60);
  assert.ok(refused.asked.length <= 3, "no new call after the refusal");
});

test("the lookback is a whole number of days from 7 to 35: anything else is refused with a sentence, nothing is clamped", () => {
  assert.equal(checkLookbackDays(undefined), null);
  assert.equal(checkLookbackDays(7), 7);
  assert.equal(checkLookbackDays(35), 35);
  for (const bad of [6, 36, 0, -7, 10.5, "28", NaN, Infinity, null, {}]) assert.throws(() => checkLookbackDays(bad), /whole number of days from 7 to 35/, String(bad));
});

test("the 5 minutes are enforced where the call is made: a slow read that ends after the deadline makes no call, and a call that never returns doesn't hold the step", async () => {
  // a read that takes longer than the whole allowance
  let t = NOW;
  const slow = world();
  for (let i = 0; i < 5; i++) add(slow, chat(`s${i}`, ["review the pull request"], { time: { created: NOW - DAY, updated: NOW - DAY + i * 1000 } }));
  const read = slow.make({
    now: () => t,
    listMessages: async (id) => {
      t += 6 * 60_000;
      return slow.messages[id];
    },
  });
  const out = await read.section();
  assert.equal(slow.asked.length, 0, "the deadline had passed by the time any read finished: no call");
  assert.equal(out.omitted.limit, 5);
  assert.equal(out.summarised, 0);
  assert.equal(slow.stored, null, "a conversation that wasn't reached is not remembered as dropped");

  // a model call that never returns: the step ends at its own deadline and counts that conversation as not reached
  const hang = world({ ask: () => new Promise(() => {}) });
  add(hang, chat("s-hang", ["review the pull request"]));
  const started = Date.now();
  const hung = await hang.make({ limits: { msPerWeek: 50 } }).section();
  assert.ok(Date.now() - started < 2000, "returned without waiting for the call");
  assert.equal(hung.omitted.limit, 1);
  assert.equal(hang.stored, null);

  // a read that never returns, likewise
  const stuck = world();
  add(stuck, chat("s-stuck", ["review the pull request"]));
  const res = await stuck.make({ limits: { msPerWeek: 50 }, listMessages: () => new Promise(() => {}) }).section();
  assert.equal(res.omitted.limit, 1);
});

test("a conversation that can't be read is counted and tried again next time; a store that can't be read refuses the whole section", async () => {
  const w = world();
  w.sessions.push(session("s-gone"));
  const out = await w.make().section();
  assert.equal(out.omitted.unreadable, 1);
  assert.equal(w.stored, null, "nothing worth keeping was written");
  w.storeError = true;
  await assert.rejects(() => w.make().section(), /unreadable/);
  assert.equal(w.asked.length, 0);
});

test("the section is bounded: kinds roll up with who had them, repeated corrections are counted, entries are capped and the count says so", async () => {
  const w = world({
    jobs: [{ id: "j", parentSessionID: "s00", agent: "agent-dev" }],
    ask: async (prompt) => ({ ok: true, text: JSON.stringify({ kind: conversationOf(prompt).includes("blog") ? "draft-content" : "review-code", corrections: ["smaller-steps"] }) }),
  });
  for (let i = 0; i < ITEMS_LISTED_MAX + 4; i++) {
    add(w, chat(`s${String(i).padStart(2, "0")}`, [i % 5 === 0 ? "draft the blog" : "review the pull request"], { time: { created: NOW - DAY, updated: NOW - DAY + i * 60_000 } }));
  }
  const out = await w.make().section();
  assert.equal(out.summarised, ITEMS_LISTED_MAX + 4);
  assert.equal(out.listed, ITEMS_LISTED_MAX);
  assert.equal(out.items.length, ITEMS_LISTED_MAX);
  const review = out.kinds.find((k) => k.kind === "review code");
  const blog = out.kinds.find((k) => k.kind === "draft written content");
  assert.equal(review.conversations + blog.conversations, ITEMS_LISTED_MAX + 4);
  assert.deepEqual(blog.agents, ["dev"], "s00 is a written draft handed to dev");
  assert.equal(blog.teammateOwned, 1);
  assert.equal(blog.notOwned, blog.conversations - 1);
  assert.deepEqual(out.corrections, [{ text: "wants smaller steps", conversations: ITEMS_LISTED_MAX + 4 }]);
});

test("the real secretlint preset catches a token in the transcript too (skipped when the package isn't installed)", async (t) => {
  try {
    await import("@secretlint/core");
  } catch {
    return t.skip("@secretlint/core is not installed in this checkout");
  }
  const token = ["gh", "p_"].join("") + "aB3dE5gH7jK9mN1pQ3rS5tU7vW9xY1zA3bC5".slice(0, 36);
  const w = world({ scanner: createSecretScanner({ secretValues: () => [STORED_PADDED] }) });
  add(w, chat("s1", [`review the pull request, token ${token}`]));
  const out = await w.make().section();
  assert.equal(w.asked.length, 0, "a conversation with a token in it is dropped, not redacted and sent");
  assert.equal(out.omitted.privacy, 1);
});

// ---- the project a conversation ran in ----

test("each conversation and each kind of work names the project of its folder; a folder with no project, or one whose lookup fails, names none; a cached summary still names its project", async () => {
  const w = world();
  add(w, chat("s-a", ["review the pull request"], { directory: "/work/audit" }));
  add(w, chat("s-b", ["review the pull request again"], { directory: "/work/audit", time: { created: NOW - 3 * DAY, updated: NOW - 3 * DAY } }));
  add(w, chat("s-c", ["review the pull request too"], { directory: "/work/site", time: { created: NOW - 4 * DAY, updated: NOW - 4 * DAY } }));
  add(w, chat("s-d", ["review the pull request once more"], { directory: "/work/loose", time: { created: NOW - 5 * DAY, updated: NOW - 5 * DAY } }));
  add(w, chat("s-e", ["review the pull request last time"], { directory: "/work/broken", time: { created: NOW - 6 * DAY, updated: NOW - 6 * DAY } }));
  const looked = [];
  const projectOf = async (dir) => {
    looked.push(dir);
    if (dir === "/work/broken") throw new Error("the registry is unreadable");
    return { "/work/audit": "Audit platform", "/work/site": "  Marketing   site " }[dir] ?? null;
  };
  const first = await w.make().section({ projectOf });
  assert.deepEqual(first.items.map((i) => [i.project, i.turns]).sort((a, b) => String(a[0]) < String(b[0]) ? -1 : 1), [["Audit platform", 1], ["Audit platform", 1], ["Marketing site", 1], [undefined, 1], [undefined, 1]]);
  assert.equal(looked.filter((d) => d === "/work/audit").length, 1, "one lookup per folder");
  assert.deepEqual(first.kinds[0].projects, [{ project: "Audit platform", conversations: 2 }, { project: "Marketing site", conversations: 1 }]);

  const again = await w.make().section({ projectOf });
  assert.equal(w.asked.length, 5, "nothing summarised twice");
  assert.deepEqual(again.kinds[0].projects, first.kinds[0].projects, "a cached summary is placed in its project too");
  assert.equal(again.items.filter((i) => i.project === "Audit platform").length, 2);
});

test("without a way to name projects the section carries no project at all, and only three projects are named under one kind", async () => {
  const w = world();
  for (const n of ["a", "b", "c", "d"]) add(w, chat(`s-${n}`, ["review the pull request"], { directory: `/work/${n}` }));
  const plain = await w.make().section();
  assert.ok(plain.items.every((i) => !("project" in i)));
  assert.ok(plain.kinds.every((k) => !("projects" in k)));
  const named = await w.make().section({ projectOf: async (dir) => `Project ${dir.slice(-1)}` });
  assert.equal(named.kinds[0].projects.length, 3);
});

test("screen: text is clean only when neither the scanner nor the tolerant secrets-store check finds anything and both could run", async () => {
  const w = world();
  const { screen } = w.make();
  assert.equal(await screen("A platform that runs smart contract audits."), true);
  assert.equal(await screen(`key ${TOKEN}`), false);
  assert.equal(await screen(`phrase ${TYPED_SPREAD}`), false, "a stored passphrase typed with other spacing");
  const broken = world({ scanner: { scan: async () => ({ clean: false, unavailable: true, hits: [] }) } });
  assert.equal(await broken.make().screen("fine text"), false, "a check that can't run is not a pass");
});

// ---- only conversations the user typed in through Manta are the user's ----

test("a box full of script-driven sessions and a few the user typed in: only the typed ones are candidates; the rest are counted apart", async () => {
  const w = world({ userSessions: ["mine-1", "mine-2", "mine-3"] });
  for (let i = 0; i < 40; i++) add(w, chat(`script-${i}`, ["review the pull request"], { directory: "/work/benchmark" }));
  for (const id of ["mine-1", "mine-2", "mine-3"]) add(w, chat(id, ["review the pull request"]));
  const out = await w.make().section();
  assert.equal(out.conversations, 3, "the window holds the user's conversations only");
  assert.equal(out.summarised, 3);
  assert.equal(out.automated, 40, "the others are counted apart");
  assert.deepEqual(w.read.sort(), ["mine-1", "mine-2", "mine-3"], "no automated session was even read");
  assert.equal(w.asked.length, 3, "no model call went to an automated session");
  assert.deepEqual(out.omitted, NONE);
});

test("a conversation continued after a handoff is the user's when ANY part of it was typed in", async () => {
  const w = world({ userSessions: ["part-1"], successors: { "part-1": "part-2" }, chains: { "part-2": ["part-1", "part-2"] } });
  add(w, chat("part-1", ["review the pull request"]));
  add(w, chat("part-2", ["review the pull request"]));
  const out = await w.make().section();
  assert.deepEqual([out.conversations, out.automated], [1, 0]);
  assert.deepEqual(w.read, ["part-2"], "the live end stands for the conversation");
});

test("a session the user typed in but that is excluded anyway (subagent child, routine run) is not counted as automated", async () => {
  const w = world({ userSessions: ["child"] });
  add(w, chat("child", ["x"], { parentID: "mine" }));
  add(w, chat("run", ["x"], { metadata: { manta: { routineId: "r1", runId: "run1" } } }));
  const out = await w.make().section();
  assert.deepEqual([out.conversations, out.automated], [0, 0], "neither is a candidate, and neither is an automated session");
});

test("when the record of what the user typed starts inside the window, the section says from when", async () => {
  const since = NOW - 3 * DAY;
  const w = world();
  add(w, chat("s1", ["review the pull request"]));
  const inside = await w.make({ typedSessions: async () => ({ sessions: new Set(["s1"]), since }) }).section();
  assert.equal(inside.typedRecordSince, "2026-12-03");
  const before = await w.make({ typedSessions: async () => ({ sessions: new Set(["s1"]), since: NOW - 30 * DAY }) }).section();
  assert.equal("typedRecordSince" in before, false, "a record that covers the whole window needs no note");
});

test("a record of what the user typed that can't be read fails the section: it is never read as 'nobody typed'", async () => {
  const w = world();
  add(w, chat("s1", ["review the pull request"]));
  await assert.rejects(() => w.make({ typedSessions: async () => { throw new Error("the record of what the user typed isn't available on this box"); } }).section(), /isn't available/);
  assert.equal(w.asked.length, 0);
  assert.throws(() => w.make({ typedSessions: undefined }), /typedSessions is required/);
});
