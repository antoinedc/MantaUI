// The lookup behind a question about a project (spec 2026-12-27-voice-project-questions.md §6): fakes only, made-up names.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createLookup, withoutNumbers } from "./lookup.mjs";
import { fakeClock } from "./testKit.mjs";

const DAY = 24 * 60 * 60_000;
const msg = (id, text, at, role = "assistant", extra = []) => ({ info: { id, role, time: { created: at } }, parts: [{ type: "text", text }, ...extra] });
const part = (text) => [{ kind: "text", text }];

/** Readers over nothing; `over` replaces some. `reply(sources)` is the writer: it gets the sources of the prompt. */
function rig(over = {}, reply = (s) => ({ found: true, say: "Nora replied.", sources: [s[0].id] }), options = {}) {
  const clock = fakeClock();
  const seen = { prompts: [], warnings: [] };
  const sourcesOf = (prompt) => JSON.parse(prompt.match(/^<data>(.*)<\/data>$/m)[1]).sources;
  const readers = {
    workProject: async () => ({ now: [], next: [] }),
    workActivity: async () => ({ rows: [] }),
    needsYou: async () => ({}),
    trackerItems: async () => ({ items: [] }),
    workItem: async () => ({}),
    summary: async () => null,
    searchConversations: async () => ({ hits: [], status: "ok" }),
    around: async () => ({ status: "ok", messages: [] }),
    recentSessions: () => ["ses_a"],
    sessionProject: (sid) => (sid.startsWith("ses_a") ? "harbor" : "lantern"),
    internalSessions: async () => new Set(),
    messages: async () => [msg("m1", "Nora replied about the invoices.", clock.now() - 60_000)],
    redactor: () => ({ redact: async (text) => ({ text: text.replaceAll("openSesameValue", "[removed]"), unavailable: false }) }),
    writer: async () => ({ providerID: "p", modelID: "m" }),
    generate: async ({ instruction }) => {
      seen.prompts.push(instruction);
      const answer = await reply(sourcesOf(instruction));
      return typeof answer === "string" ? answer : JSON.stringify(answer);
    },
    ...over,
  };
  const lookup = createLookup(readers, { clock, warn: (w) => seen.warnings.push(w), ...options });
  const ask = (more = {}) => lookup({ slug: "harbor", name: "Harbor", question: "Has Nora replied?", words: "has Nora replied", lookFor: "Nora replied invoices", ...more });
  return { clock, seen, ask, readers };
}

test("a reply one minute old that no index has yet is read from the newest conversation and answered", async () => {
  const r = rig();
  const out = await r.ask();
  assert.equal(out.say, "Nora replied.");
  assert.equal(out.found, true);
  assert.match(r.seen.prompts[0], /Nora replied about the invoices/);
  assert.deepEqual(out.stats.sources, { recent: 1 });
});

test("another project's conversation in a shared folder, an internal session and tool output never reach the prompt", async () => {
  const r = rig({
    recentSessions: () => ["ses_other", "ses_hidden", "ses_a"],
    sessionProject: (sid) => (sid === "ses_other" ? "lantern" : "harbor"),
    internalSessions: async () => new Set(["ses_hidden"]),
    messages: async (sid) => [msg(`m-${sid}`, `words of ${sid}`, 1, "assistant", [{ type: "tool", text: "tool output here" }])],
    searchConversations: async () => ({ hits: [{ sessionID: "ses_other", messageID: "x" }, { sessionID: "ses_a", messageID: "y" }] }),
    around: async (sid, id) => ({ status: "ok", messages: [{ id, role: "user", timeCreated: 1, parts: [...part(`around ${sid}`), { kind: "tool", text: "indexed tool output" }] }] }),
  });
  await r.ask();
  assert.match(r.seen.prompts[0], /words of ses_a/);
  assert.match(r.seen.prompts[0], /around ses_a/);
  assert.doesNotMatch(r.seen.prompts[0], /ses_other|ses_hidden|tool output/);
});

test("a secret, an address and a path are gone before the model reads, and again before anything is said or shown", async () => {
  const r = rig(
    { messages: async () => [msg("m1", "Nora replied: openSesameValue nora@example.com /home/x/y", 1)] },
    (s) => ({ found: true, say: "Nora replied with openSesameValue.", detail: "Write to nora@example.com or call 06 12 34 56 78, account 1234567890.", sources: [s[0].id] }),
  );
  r.readers.redactor = () => ({ redact: async (text) => ({ text: text.replaceAll("openSesameValue", "[removed]"), unavailable: false }) });
  // the numbers must be in the source, or the facts check rejects the answer before anything is cleaned
  r.readers.messages = async () => [msg("m1", "Nora replied: openSesameValue nora@example.com /home/x/y 06 12 34 56 78 1234567890", 1)];
  const out = await r.ask();
  assert.doesNotMatch(r.seen.prompts[0], /openSesameValue|nora@example|\/home\/x/);
  assert.doesNotMatch(`${out.say} ${out.detail}`, /openSesameValue|nora@example|12 34|1234567890/);
  assert.match(out.say, /Nora replied with \[removed\]/);
});

test("when secrets can't be checked nothing goes to the model", async () => {
  const r = rig({ redactor: () => ({ redact: async (text) => ({ text, unavailable: true }) }) });
  const out = await r.ask();
  assert.equal(out.say, "I couldn't look that up.");
  assert.equal(r.seen.prompts.length, 0);
  assert.equal(out.stats.failed, "secret_check");
});

for (const [name, reply, failed] of [
  ["a source id that doesn't exist", { found: true, say: "Yes.", sources: ["s9"] }, "sources"],
  ["no source", { found: true, say: "Yes.", sources: [] }, "sources"],
  ["a number that isn't in the cited sources", { found: true, say: "She paid 450.", sources: ["s1"] }, "facts"],
  ["a reply that isn't JSON", "Nora replied, I think.", "json"],
  ["the writer finding nothing", { found: false, say: "", sources: [] }, null],
]) {
  test(`${name} is "not found"`, async () => {
    const out = await rig({}, () => reply).ask();
    assert.equal(out.say, "I didn't find that in Harbor's conversations, tasks or tracker.");
    assert.equal(out.found, false);
    assert.equal(out.stats.failed, failed);
  });
}

test("no model, or a writer that fails, is said as such and logged by its code", async () => {
  assert.equal((await rig({ writer: async () => null }).ask()).say, "I couldn't look that up.");
  const r = rig({ generate: async () => { throw Object.assign(new Error("secret text"), { status: 529 }); } });
  assert.equal((await r.ask()).say, "I couldn't look that up.");
  assert.deepEqual(r.seen.warnings, ["[voice] the writer of an answer failed: status 529"]);
});

test("an answer from three days ago is said with its date; a live one and a fresh one are not", async () => {
  const at = new Date(2026, 11, 9, 12).getTime();
  const old = rig({ messages: async () => [msg("m1", "Nora replied.", at)] });
  await old.clock.advance(at + 3 * DAY - old.clock.now());
  assert.equal((await old.ask()).say, "As of 9 December: Nora replied.");
  assert.equal((await old.ask({ language: "fr" })).say, "Au 9 décembre : Nora replied.");
  const live = rig({ workProject: async () => ({ now: [{ title: "Invoices for Nora replied" }] }), messages: async () => [] });
  assert.equal((await live.ask()).say, "Nora replied.");
  assert.equal((await rig().ask()).say, "Nora replied.");
});

test("a source that can't be read, with nothing found, says it couldn't read everything", async () => {
  const r = rig({ summary: async () => { throw new Error("boom"); }, messages: async () => [] });
  const out = await r.ask();
  assert.equal(out.say, "I couldn't read everything in Harbor, and I didn't find it in the rest.");
  assert.deepEqual(out.stats.unread, ["summary"]);
});

test("gathering stops at 4 s with what it has", async () => {
  const r = rig({ summary: () => new Promise(() => {}) });
  const asked = r.ask();
  await r.clock.advance(3999);
  assert.equal(r.seen.prompts.length, 0);
  await r.clock.advance(1);
  const out = await asked;
  assert.equal(out.say, "Nora replied.");
  assert.equal(out.stats.gatherMs, 4000);
  assert.deepEqual(out.stats.unread, ["summary"]);
});

test("an abort while the writer runs drops the answer", async () => {
  const controller = new AbortController();
  const r = rig({}, (s) => {
    controller.abort();
    return { found: true, say: "Nora replied.", sources: [s[0].id] };
  });
  assert.equal((await r.ask({ signal: controller.signal })).aborted, true);
});

test("the prompt holds at most 24,000 characters of sources, the closest matches first, newest first among equals", async () => {
  const r = rig({
    messages: async () => [
      ...Array.from({ length: 12 }, (_, i) => msg(`m${i}`, `filler ${i} ${"x".repeat(2900)}`, i + 1)),
      msg("hit", "Nora replied about invoices", 0),
    ],
  });
  await r.ask();
  const { sources } = JSON.parse(r.seen.prompts[0].match(/^<data>(.*)<\/data>$/m)[1]);
  assert.equal(sources[0].text, "Nora replied about invoices");
  assert.match(sources[1].text, /^filler 11 /);
  assert.ok(sources.reduce((n, s) => n + s.text.length, 0) <= 24_000);
});

test("open questions, work, activity and tracker items of this project only are sources; five items are opened", async () => {
  const opened = [];
  const r = rig({
    messages: async () => [],
    needsYou: async () => ({
      questions: [{ project: "harbor", state: "open", questions: [{ question: "Ship the harbor invoices?" }] }, { project: "lantern", state: "open", questions: [{ question: "Lantern question" }] }],
      chatQuestions: [{ sessionId: "ses_other", question: "Another lantern question" }],
      itemWaits: [{ project: "lantern", title: "Lantern wait" }],
    }),
    workProject: async () => ({ now: [{ title: "Harbor run" }], next: [{ kind: "queued", title: "Harbor next" }] }),
    workActivity: async () => ({ rows: [{ at: 5, kind: "shipped", title: "Harbor shipped" }] }),
    trackerItems: async () => ({ items: Array.from({ length: 7 }, (_, i) => ({ id: `itm_${i}`, number: i, title: i === 6 ? "Invoices for Nora" : `item ${i}`, updatedAt: i })) }),
    workItem: async (_slug, id) => (opened.push(id), { history: [{ kind: "report", text: `report of ${id}` }] }),
  });
  await r.ask();
  for (const text of ["Ship the harbor invoices?", "Harbor run", "Harbor next", "Harbor shipped", "report of itm_6"]) assert.ok(r.seen.prompts[0].includes(text), text);
  assert.doesNotMatch(r.seen.prompts[0], /[Ll]antern/);
  assert.equal(opened.length, 5);
  assert.equal(opened[0], "itm_6");
});

test("the lookup can't send: it imports neither rpc nor any sender", async () => {
  const source = await readFile(new URL("./lookup.mjs", import.meta.url), "utf8");
  const imports = [...source.matchAll(/from\s+"([^"]+)"|import\(\s*"([^"]+)"/g)].map((m) => m[1] ?? m[2]);
  assert.deepEqual(imports.sort(), ["../projectTimeline.mjs", "../work/contextFacts.mjs", "./text.mjs"]);
});

test("phone and account numbers are never said; dates, ranges, amounts and task numbers still are", () => {
  // [text, what stays when it is removed]
  const removed = [
    ["Call 06 12 34 56 78.", "Call …."],
    ["Call 06\u201112\u201134\u201156\u201178 now", "Call … now"],
    ["Call 415\u2013555\u20132671 now", "Call … now"],
    ["Call 415\u2014555\u22122671 now", "Call … now"],
    ["Call 06,12,34,56,78 now", "Call … now"],
    ["Call 06, 12, 34, 56, 78 now", "Call … now"],
    ["Call 06  12  34  56  78 now", "Call … now"],
    ["Call (415)  555 - 2671 now", "Call … now"],
    ["Call +33 6 12 00 00 00 now", "Call … now"],
    ["Call 0 800 000 000 now", "Call … now"],
    ["Reference 12345678.", "Reference …."],
    ["Reference 10000000.", "Reference …."],
    ["Number 5555-1234.", "Number …."],
    ["Number 123 456 789.", "Number …."],
    ["The account number 123456 is closed", "The account number … is closed"],
    ["Account: 4567", "Account: …"],
    ["account #123456", "account #…"],
    ["their account is 123456", "their account is …"],
    ["Le compte n° 123456 est fermé", "Le compte n° … est fermé"],
    ["numéro de compte 123 456", "numéro de compte …"],
    ["compte numéro 123456", "compte numéro …"],
    ["IBAN FR7630004000", "IBAN …"],
  ];
  const spoken = [
    "Due 28/12/2026.", "Due 28.12.2026 and 12/28/2026.", "From 28/12/2026 - 30/12/2026", "Due 2026-12-28.", "On 28 December 2026 at 14:02.",
    "December 12\u201314, 2026", "Plan for 2025-2026", "Plan for 2025\u20132026", "Between 1000-1500 users", "It costs 10 000 000 euros",
    "It costs 12,000,000.", "It costs 12,345,678.50", "Coûte 12.500.000 €", "In 2026, 12,000,000 were paid", "See #2448 and #2450", "3 accounts and 1234 users",
  ];
  for (const [text, out] of removed) assert.equal(withoutNumbers(text), out, text);
  for (const text of spoken) assert.equal(withoutNumbers(text), text, text);
});
