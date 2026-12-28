// The lookup behind a question about a project (spec 2026-12-27-voice-project-questions.md §6): fakes only, made-up names.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createLookup, withoutNumbers } from "./lookup.mjs";
import { fakeClock } from "./testKit.mjs";

const DAY = 24 * 60 * 60_000;
const record = (id, text, at, who = "an agent") => ({ id, at, who, text });
/** The window reader answering with `records`. */
const windowOf = (...records) => async () => ({ newest: "ses_a", complete: true, records });

/** Readers over nothing; `over` replaces some. `reply(sources)` is the writer: it gets the sources of the prompt. */
function rig(over = {}, reply = (s) => ({ found: true, happened: "Nora replied.", sources: [s[0].id] }), options = {}) {
  const clock = fakeClock();
  const seen = { prompts: [], warnings: [] };
  const sourcesOf = (prompt) => JSON.parse(prompt.match(/^<data>(.*)<\/data>$/m)[1]).sources;
  const readers = {
    workProject: async () => ({ now: [], next: [] }),
    needsYou: async () => ({}),
    trackerItems: async () => ({ items: [] }),
    readItem: async () => ({}), taskResult: async () => null,
    summary: async () => null,
    searchConversations: async () => ({ hits: [], status: "ok" }),
    sessionProject: (sid) => (sid.startsWith("ses_a") ? "harbor" : "lantern"),
    internalSessions: async () => new Set(),
    hisWords: () => (_sid, rows) => rows.map((r) => ({ ...r, who: "the user" })),
    projectWindow: async () => ({ newest: "ses_a", complete: true, records: [record("m1", "Nora replied about the invoices.", clock.now() - 60_000)] }),
    trackerEvents: async () => [],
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
  return { clock, seen, ask, readers, lookup };
}

test("a reply one minute old that no index has yet is read from the newest conversation and answered", async () => {
  const r = rig();
  const out = await r.ask();
  assert.equal(out.say, "Nora replied.");
  assert.equal(out.found, true);
  assert.match(r.seen.prompts[0], /Nora replied about the invoices/);
  assert.deepEqual(out.stats.sources, { recent: 1 });
});

test("another project's conversation in a shared folder and an internal session never reach the prompt", async () => {
  const r = rig({
    sessionProject: (sid) => (sid === "ses_other" ? "lantern" : "harbor"),
    internalSessions: async () => new Set(["ses_hidden"]),
    projectWindow: windowOf(),
    searchConversations: async () => ({
      hits: ["ses_other", "ses_hidden", "ses_a"].map((sid) => ({ sessionID: sid, messageID: `x-${sid}`, partID: `p-${sid}`, role: "user", at: 1 - 3 * DAY, text: `found in ${sid}` })),
    }),
  });
  await r.ask();
  assert.match(r.seen.prompts[0], /found in ses_a/);
  assert.doesNotMatch(r.seen.prompts[0], /ses_other|ses_hidden/);
});

test("a secret, an address and a path are gone before the model reads, and again before anything is said or shown", async () => {
  const r = rig(
    {},
    (s) => ({ found: true, happened: "Nora replied with openSesameValue.", detail: "Write to nora@example.com or call 06 12 34 56 78, account 1234567890.", sources: [s[0].id] }),
  );
  r.readers.redactor = () => ({ redact: async (text) => ({ text: text.replaceAll("openSesameValue", "[removed]"), unavailable: false }) });
  // the numbers must be in the source, or the facts check rejects the answer before anything is cleaned
  r.readers.projectWindow = windowOf(record("m1", "Nora replied: openSesameValue nora@example.com /home/x/y 06 12 34 56 78 1234567890", 1));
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

test("the writer finding nothing is \"not found\"", async () => {
  const out = await rig({}, () => ({ found: false, happened: "", sources: [] })).ask();
  assert.equal(out.say, "I didn't find that in Harbor's conversations, tasks or tracker.");
  assert.equal(out.found, false);
  assert.equal(out.stats.failed, null);
});

test("no model, or a writer that fails, is said as such and logged by its code", async () => {
  assert.equal((await rig({ writer: async () => null }).ask()).say, "I couldn't look that up.");
  const r = rig({ generate: async () => { throw Object.assign(new Error("secret text"), { status: 529 }); } });
  assert.equal((await r.ask()).say, "I couldn't look that up.");
  assert.deepEqual(r.seen.warnings, ["[voice] the writer of an answer failed: status 529"]);
});

test("an answer from three days ago is said with its date; a live one and a fresh one are not", async () => {
  const at = new Date(2026, 11, 9, 12).getTime();
  const old = rig({ projectWindow: windowOf(record("m1", "Nora replied.", at)) });
  await old.clock.advance(at + 3 * DAY - old.clock.now());
  assert.equal((await old.ask()).say, "As of 9 December: Nora replied.");
  assert.equal((await old.ask({ language: "fr" })).say, "Au 9 décembre : Nora replied.");
  const live = rig({ workProject: async () => ({ now: [{ title: "Invoices for Nora replied" }] }), projectWindow: windowOf() });
  assert.equal((await live.ask()).say, "Nora replied.");
  assert.equal((await rig().ask()).say, "Nora replied.");
});

test("a source that can't be read, with nothing found, says it couldn't read everything", async () => {
  const r = rig({ summary: async () => { throw new Error("boom"); }, projectWindow: windowOf() });
  const out = await r.ask();
  assert.equal(out.say, "I couldn't read everything in Harbor, and I didn't find it in the rest.");
  assert.deepEqual(out.stats.unread, ["summary"]);
});

test("gathering stops at 7 s with what it has", async () => {
  const r = rig({ summary: () => new Promise(() => {}) });
  const asked = r.ask();
  await r.clock.advance(6999);
  assert.equal(r.seen.prompts.length, 0);
  await r.clock.advance(1);
  const out = await asked;
  assert.equal(out.say, "Nora replied.");
  assert.equal(out.stats.gatherMs, 7000);
  assert.deepEqual(out.stats.unread, ["summary"]);
});

test("a source that answers after 5 s is used, and gathering ends as soon as it has", async () => {
  const r = rig({ summary: () => new Promise((resolve) => r.clock.setTimeout(() => resolve({ short: "Invoices are late." }), 5000)) });
  const asked = r.ask();
  await r.clock.advance(5000);
  assert.equal(r.seen.prompts.length, 1);
  assert.match(r.seen.prompts[0], /Invoices are late/);
  const out = await asked;
  assert.equal(out.stats.gatherMs, 5000);
  assert.deepEqual(out.stats.unread, []);
});

test("an abort while the writer runs drops the answer", async () => {
  const controller = new AbortController();
  const r = rig({}, (s) => {
    controller.abort();
    return { found: true, happened: "Nora replied.", sources: [s[0].id] };
  });
  assert.equal((await r.ask({ signal: controller.signal })).aborted, true);
});

test("open questions, work and tracker items of this project only are sources; five items are opened", async () => {
  const opened = [];
  const r = rig({
    projectWindow: windowOf(),
    needsYou: async () => ({
      questions: [{ project: "harbor", state: "open", questions: [{ question: "Ship the harbor invoices?" }] }, { project: "lantern", state: "open", questions: [{ question: "Lantern question" }] }],
      chatQuestions: [{ sessionId: "ses_other", question: "Another lantern question" }],
      itemWaits: [{ project: "lantern", title: "Lantern wait" }],
    }),
    workProject: async () => ({ now: [{ title: "Harbor run" }], next: [{ kind: "queued", title: "Harbor next" }] }),
    trackerItems: async () => ({ items: Array.from({ length: 7 }, (_, i) => ({ id: `itm_${i}`, number: i, title: i === 6 ? "Invoices for Nora" : `item ${i}`, updatedAt: i })) }),
    readItem: async (_slug, id) => (opened.push(id), { item: { events: [{ kind: "handler-report", at: 1, data: { note: `report of ${id}` } }] } }),
  });
  await r.ask();
  for (const text of ["Ship the harbor invoices?", "Harbor run", "Harbor next", "report of itm_6"]) assert.ok(r.seen.prompts[0].includes(text), text);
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

test("a list of task or pull request numbers after a word that names them is said", () => {
  const spoken = [
    "PRs 2448, 2450 and 2451 are merged", "Les pull requests 2448, 2450 et 2451 sont fusionnées", "PR 2448, 2450, and 2451",
    "Pull-requests 2448 and 2450", "issues 1042, 1043, 1044", "Tasks 101, 102 and 103 are done", "tickets 12, 14, 15 and 18",
    "Les tâches 2448, 2450 et 2451.", "issue 2448, 2450 and 2451, then lunch", "Is it pull request 2448 and 2450?",
  ];
  for (const text of spoken) assert.equal(withoutNumbers(text), text, text);
  // [text, what stays when it is removed]: all of these were removed before lists were kept, and still are
  const removed = [
    ["Numbers 2448, 2450 and more: 2451, 2452.", "Numbers … and more: …."],
    ["Call 2448, 2450, 2451", "Call …"],
    ["task 06, 12, 34, 56, 78", "task …"],
    ["ticket 415, 555, 2671", "ticket …"],
    ["ticket 415 555 2671", "ticket …"],
    ["ticket 415-555-2671", "ticket …"],
    ["PR 61,234,5678", "PR …"],
    ["PR 612, 345, 678 901", "PR …"],
    ["PR 2448, 2450 0611", "PR …"],
    ["ticket 33, 61, 23, 45, 6789", "ticket …"],
    ["ticket 6123, 4567 and 06 12 34 56 78", "ticket 6123, 4567 and …"],
    ["ticket 61234567", "ticket …"],
    ["PR 612, 345) - 678", "PR …"],
    ["PR: 2448, 2450, 2451", "PR: …"],
    ["spr 2448, 2450", "spr …"],
  ];
  for (const [text, out] of removed) assert.equal(withoutNumbers(text), out, text);
});

test('French "compte" as the verb keeps the number; the account still loses it', () => {
  const spoken = [
    "Le projet compte 1200 utilisateurs", "Harbor compte 1 200 clients.", "L'équipe compte 4500 abonnés", "La base compte 12500 lignes",
  ];
  for (const text of spoken) assert.equal(withoutNumbers(text), text, text);
  const removed = [
    ["le compte 1234567", "le compte …"],
    ["compte n° 1234567", "compte n° …"],
    ["account number 1234567", "account number …"],
    ["Compte 1234567 clients", "Compte … clients"],
    ["Le compte 1234 clients", "Le compte … clients"],
    ["son ancien compte 1234 clients", "son ancien compte … clients"],
    ["numéro de compte 1234 clients", "numéro de compte … clients"],
    ["Nora compte : 1234567 clients", "Nora compte : … clients"],
    ["Nora compte 123456", "Nora compte …"],
    ["Nora compte 123456 fermé", "Nora compte … fermé"],
    ["Nora compte 12-34-56 clients", "Nora compte … clients"],
    ["les comptes 1234 clients", "les comptes … clients"],
    ["Le projet compte 12345678 utilisateurs", "Le projet compte … utilisateurs"],
    ["The account 1234 users share", "The account … users share"],
  ];
  for (const [text, out] of removed) assert.equal(withoutNumbers(text), out, text);
});

test("a window read ahead serves the next question of that project once, while it is fresh; a failed one is read again", async () => {
  const reads = [];
  let fail = false;
  const projectWindow = async (slug) => {
    reads.push(slug);
    if (fail) { fail = false; throw new Error("busy"); }
    return { newest: "ses_a", complete: true, records: [record("m1", "Nora replied about the invoices.", 900_000)] };
  };
  const r = rig({ projectWindow });
  r.lookup.ahead("harbor");
  r.lookup.ahead("harbor");
  assert.equal((await r.ask()).say, "Nora replied.");
  assert.deepEqual(reads, ["harbor"]);
  await r.ask();
  assert.equal(reads.length, 2, "the next question reads what was said since");
  r.lookup.ahead("lantern");
  await r.ask();
  assert.deepEqual(reads.slice(2), ["lantern", "harbor"]);
  r.lookup.ahead("harbor");
  await r.clock.advance(15_000);
  await r.ask();
  assert.deepEqual(reads.slice(4), ["harbor", "harbor"]);
  fail = true;
  r.lookup.ahead("harbor");
  const out = await r.ask();
  assert.equal(out.say, "Nora replied.");
  assert.deepEqual(out.stats.unread, []);
});

test("a slow search of older conversations is waited for 3.5 s once all else is read; a slow window longer", async () => {
  const never = () => new Promise(() => {});
  const search = rig({ searchConversations: never });
  const one = search.ask();
  await search.clock.advance(3400);
  assert.equal(search.seen.prompts.length, 0);
  await search.clock.advance(200);
  assert.deepEqual((await one).stats.unread, ["conversations"]);
  const both = rig({ searchConversations: never, projectWindow: never, summary: async () => ({ short: "Nora replied.", writtenAt: 1 }) });
  const two = both.ask();
  await both.clock.advance(6900);
  assert.equal(both.seen.prompts.length, 0);
  await both.clock.advance(200);
  assert.deepEqual((await two).stats.unread.sort(), ["conversations", "window"]);
});

test("the writer is told his other projects, whose news is not this one's", async () => {
  const r = rig();
  await r.ask({ others: ["Lantern", "Bluebird"] });
  assert.match(r.seen.prompts[0], /His other projects are Lantern, Bluebird\..* is not about Harbor/);
  await r.ask();
  assert.doesNotMatch(r.seen.prompts[1], /other projects/);
});
