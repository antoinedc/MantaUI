// What a question about a project is answered from since the second owner review (docs/reviews/2026-12-28-owner-review-voice-answers-2.md):
// the last 48 hours whole, older things by passages. Fakes and a synthetic database only, made-up names.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDbTask, _setOffloadMode } from "../dbOffload.mjs";
import { createFixtureDb, sqliteAvailable, withFixtureDb } from "../fixtures/opencodeV2DbFixture.mjs";
import { createSecretScanner } from "../knowledge/secretScan.mjs";
import { createRequestStore } from "../requests/store.mjs";
import { createTrackerEngine } from "../tracker/engine.mjs";
import { unsupportedFacts } from "../work/contextFacts.mjs";
import { createLookup } from "./lookup.mjs";
import { fakeCall, fakeClock } from "./testKit.mjs";
import { projectWindowOf, senderRule } from "./window.mjs";

const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(12, 9, 10);
const HOUR = 3_600_000;
const hasSqlite = await sqliteAvailable();
const NOT_FOUND = "I didn't find that in Harbor's conversations, tasks or tracker.";
const FAILED = "I couldn't look that up.";

const record = (id, when, text, who = "an agent") => ({ id, at: when, who, text });
const hit = (id, when, text) => ({ sessionID: "ses_a", messageID: id, partID: `prt_${id}`, role: "assistant", at: when, text, snippet: "" });
const dataOf = (prompt) => JSON.parse(prompt.match(/^<data>(.*)<\/data>$/m)[1]);

/** Readers over nothing; `records` is the window, `over` replaces readers, `reply(sources, prompt)` is the writer. */
function rig({ records = [], events = [], over = {}, reply } = {}) {
  const clock = fakeClock();
  const prompts = [];
  const models = [];
  const warnings = [];
  const readers = {
    workProject: async () => ({ now: [], next: [] }),
    needsYou: async () => ({}),
    trackerItems: async () => ({ items: [] }),
    readItem: async () => ({}),
    taskResult: async () => null,
    summary: async () => null,
    searchConversations: async () => ({ hits: [], status: "ok" }),
    projectWindow: async () => ({ newest: "ses_a", complete: true, records }),
    trackerEvents: async () => events,
    sessionProject: () => "harbor",
    internalSessions: async () => new Set(),
    hisWords: () => (_sid, rows) => rows.map((r) => ({ ...r, who: "the user" })),
    redactor: () => ({ redact: async (text) => ({ text, unavailable: false }) }),
    writer: async () => ({ providerID: "p", modelID: "m" }),
    generate: async ({ instruction, model }) => {
      prompts.push(instruction);
      models.push(model);
      const answer = reply ? await reply(dataOf(instruction).sources, instruction, model) : { found: false, happened: "", sources: [] };
      return typeof answer === "string" ? answer : JSON.stringify(answer);
    },
    ...over,
  };
  const lookup = createLookup(readers, { clock: Object.assign(clock, { now: () => NOW }), warn: (w) => warnings.push(w) });
  const ask = (question, lookFor, more = {}) => lookup({ slug: "harbor", name: "Harbor", names: ["Harbor"], question, words: question, lookFor, ...more });
  const sources = () => dataOf(prompts.at(-1)).sources;
  return { lookup, ask, prompts, sources, models, warnings, readers };
}
const inOrder = (texts, wanted) => {
  const where = wanted.map((w) => texts.findIndex((t) => t.includes(w)));
  assert.ok(where.every((n) => n >= 0), `missing: ${wanted.filter((_, i) => where[i] < 0)}`);
  assert.deepEqual(where, [...where].sort((a, b) => a - b), "in date order");
};
const event = (seq, when, number, title, kind, data) => ({ itemId: `itm_${number}`, seq, at: when, number, title, kind, data });

// 1
test("what was done overnight: the night's closed work and the morning report are in the prompt, with the current time", async () => {
  const r = rig({
    events: [
      event(1, at(12, 2, 7), 236, "Faster answers", "state-set", { state: "done", reason: "merged" }),
      event(2, at(12, 3, 30), 240, "Invoice export", "state-set", { state: "done", reason: "put live" }),
    ],
    records: [record("m1", at(12, 8, 16), "The speed fix is live.")],
  });
  await r.ask("What was done overnight?", "overnight done shipped");
  inOrder(r.sources().map((s) => s.text), ["Faster answers", "Invoice export", "The speed fix is live."]);
  assert.match(r.prompts[0], /It is now Saturday 2026-12-12 09:10/);
});

// 2
test("a report holding no search word is there, after forty older ones holding all of them", async () => {
  const old = Array.from({ length: 40 }, (_, i) => record(`o${i}`, at(11, 1) + i * 60_000, `The speed fix isn't live yet, check ${i}.`));
  const r = rig({ records: [...old, record("m", at(12, 8, 16), "It went out: Harbor now answers quickly.")] });
  await r.ask("Is the speed fix still not live?", "speed fix isn't live yet");
  const texts = r.sources().map((s) => s.text);
  assert.equal(texts.at(-1), "It went out: Harbor now answers quickly.");
  assert.equal(texts.length, 41);
});

// 3
test("a 200-character closing reason ending in the time it went live is whole", async () => {
  const reason = `${"Checked on the box and merged. ".repeat(10)}`.slice(0, 200 - " Live 08:12".length) + " Live 08:12";
  assert.equal(reason.length, 200);
  const r = rig({ events: [event(1, at(12, 8, 12), 236, "A rather long title about the speed of spoken answers in Harbor", "state-set", { state: "done", reason })] });
  await r.ask("What did task 236 end with?", "task closed live");
  assert.ok(r.sources()[0].text.includes(reason), r.sources()[0].text);
});

const NORA = [
  record("n1", at(11, 14, 56), "Nora replied, three of four settled."),
  record("n2", at(11, 15, 10), "Follow-up sent to Nora about the last transfer."),
  record("n3", at(11, 21, 25), "No reply from Nora as of 21:25."),
];

// 4
test("Nora's reply, the follow-up and the check are there in order inside the window", async () => {
  const r = rig({ records: NORA });
  await r.ask("Has Nora replied?", "Nora reply transfers");
  inOrder(r.sources().map((s) => s.text), NORA.map((n) => n.text));
});

test("and still when 250 newer turns push them out of it, older ones by their passages", async () => {
  const newer = Array.from({ length: 250 }, (_, i) => record(`w${i}`, at(11, 22) + i * 2 * 60_000, `Turn ${i} on the export. ${"Nothing else to say. ".repeat(30)}`));
  const r = rig({ records: [...NORA, ...newer] });
  await r.ask("Has Nora replied?", "Nora reply transfers");
  const sources = r.sources();
  inOrder(sources.map((s) => s.text), [...NORA.map((n) => n.text), "Turn 249 on the export."]);
  assert.ok(!sources.some((s) => s.text.startsWith("Turn 0 ")), "the window is full before the oldest of the newer turns");
  const window = sources.filter((s) => s.text.startsWith("Turn "));
  assert.ok(window.reduce((n, s) => n + s.text.length, 0) > 90_000 - 1000, "the window is filled");
  assert.ok(sources.reduce((n, s) => n + s.text.length, 0) <= 102_000, "90,000 of window and 12,000 of passages");
});

// 5
test("after a wrong answer, his words and that answer reach the writer, and it isn't said twice", async () => {
  const WRONG = "The speed fix isn't live yet.";
  const prompts = [];
  const r = rig({
    records: [record("m1", at(12, 8, 16), "The speed fix is live.")],
    reply: (sources, instruction) => (prompts.push(instruction), { found: true, happened: WRONG, sources: [sources[0].id] }),
  });
  const ask = (question, look_for, extra = {}) => ({ kind: "command", name: "ask_project", args: { question, look_for, project: "Harbor", ...extra } });
  const c = fakeCall({
    projects: [{ slug: "harbor", name: "Harbor" }],
    lookup: r.lookup,
    choices: { "Is the speed fix live?": ask("Is the speed fix live?", "speed fix live"), "no, look at the 8:16 message": ask("again", "message 8:16", { again: true }) },
  });
  c.call.text(JSON.stringify({ t: "hello", v: 1, screen: { view: "home", project: null, page: null } }));
  await c.clock.flush();
  for (const [i, words] of ["Is the speed fix live?", "no, look at the 8:16 message"].entries()) {
    c.call.text(JSON.stringify({ t: "text", id: `u${i}`, text: words }));
    await c.clock.advance(100);
  }
  const second = prompts[1];
  assert.match(second, /^HIS QUESTION: Is the speed fix live\?$/m);
  assert.match(second, /^HIS WORDS: no, look at the 8:16 message$/m);
  assert.deepEqual(dataOf(second).earlier, { question: "Is the speed fix live?", answer: WRONG, heSaidItWasNotWhatHeAsked: true });
  assert.deepEqual(c.calls.service.filter((s) => s.startsWith("say:")).map((s) => s.slice(4)), [WRONG, FAILED]);
});

test("a follow-up on the same project carries the last question and answer and both sets of search words; another project's doesn't", async () => {
  const searched = [];
  const r = rig({
    records: [record("m1", at(12, 8, 16), "Nora replied.")],
    over: { searchConversations: async (slug, query) => (searched.push(query), { hits: [], status: "ok" }) },
    reply: (sources) => ({ found: true, happened: "Nora replied.", sources: [sources[0].id] }),
  });
  const ask = (question, look_for, project) => ({ kind: "command", name: "ask_project", args: { question, look_for, project } });
  const c = fakeCall({
    projects: [{ slug: "harbor", name: "Harbor" }, { slug: "lantern", name: "Lantern" }],
    lookup: r.lookup,
    choices: {
      a: ask("Has Nora replied?", "Nora replied", "Harbor"),
      b: ask("And the invoices?", "invoices", "Harbor"),
      c: ask("And the refunds?", "refunds", "Lantern"),
    },
  });
  c.call.text(JSON.stringify({ t: "hello", v: 1, screen: { view: "home", project: null, page: null } }));
  await c.clock.flush();
  for (const [i, words] of ["a", "b", "c"].entries()) {
    c.call.text(JSON.stringify({ t: "text", id: `u${i}`, text: words }));
    await c.clock.advance(100);
  }
  assert.deepEqual(dataOf(r.prompts[1]).earlier, { question: "Has Nora replied?", answer: "Nora replied.", heSaidItWasNotWhatHeAsked: false });
  assert.equal(searched[1], "invoices nora replied");
  assert.equal(dataOf(r.prompts[2]).earlier, undefined);
  assert.equal(searched[2], "refunds");
});

test("the earlier answer is not a source for the facts check", async () => {
  const r = rig({
    records: [record("m1", at(12, 8, 16), "Nora replied.")],
    reply: (sources) => ({ found: true, happened: "She paid 450.", sources: [sources[0].id] }),
  });
  const out = await r.ask("And now?", "Nora", { previous: { question: "What did she pay?", answer: "She paid 450." } });
  assert.equal(out.say, FAILED);
  assert.equal(out.stats.failed, "facts");
});

// 6
for (const [name, reply, failed, say] of [
  ["a draft with an unsupported number", { found: true, happened: "She paid 450.", sources: ["s1"] }, "facts", FAILED],
  ["a draft citing nothing real", { found: true, happened: "Yes.", sources: ["s9"] }, "sources", FAILED],
  ["an empty draft", { found: true, happened: "", sources: ["s1"] }, "empty", FAILED],
  ["an unreadable draft", "Nora replied, I think.", "json", FAILED],
  ["a true nothing found", { found: false, happened: "", sources: [] }, null, NOT_FOUND],
]) {
  test(`${name} gives "${say}"`, async () => {
    const out = await rig({ records: [record("m1", at(12, 8, 16), "Nora replied.")], reply: () => reply }).ask("Has Nora replied?", "Nora replied");
    assert.equal(out.say, say);
    assert.equal(out.found, false);
    assert.equal(out.stats.failed, failed);
  });
}

// 7
test("a comma before one or two digits is a decimal point", () => {
  assert.deepEqual(unsupportedFacts("La réponse prend 4,2 s.", "Answers now take 4.2 s."), []);
  assert.deepEqual(unsupportedFacts("La réponse prend 4,3 s.", "Answers now take 4.2 s."), ["4,3"]);
  assert.deepEqual(unsupportedFacts("12,000 rows", "12000 rows"), [], "a thousands comma is still one");
});

// 8
test("a secret across the start or end cut of a long record never reaches the prompt", async () => {
  const STORED = "zorblat quuxen flimmery wobbet drindle";
  const scanner = createSecretScanner({ secretValues: () => [STORED] });
  const fill = (n) => "ok ".repeat(n).slice(0, n);
  const texts = [
    `Head. ${fill(2580)} ${STORED} ${fill(3000)} tail one.`,
    `Tail. ${fill(3000)} ${STORED} ${fill(1370)}`,
  ];
  const r = rig({ records: texts.map((t, i) => record(`m${i}`, at(12, 8, i), t)), over: { redactor: () => scanner.snapshot() } });
  await r.ask("Is it done?", "done");
  const sources = r.sources();
  assert.equal(sources.length, 2);
  for (const s of sources) {
    assert.ok(s.text.length <= 4000, `${s.text.length}`);
    assert.match(s.text, /\n…\n/);
    for (const word of STORED.split(" ")) assert.ok(!r.prompts[0].includes(word), `a part of the stored value: ${word}`);
  }
  assert.match(sources[0].text, /^Head\./);
  assert.match(sources[0].text, /tail one\.$/);
});

test("only what is sent is checked for secrets", async () => {
  const checked = [];
  const r = rig({
    records: Array.from({ length: 250 }, (_, i) => record(`m${i}`, at(11, 10) + i * 60_000, `Turn ${i}. ${"word ".repeat(200)}`)),
    over: { redactor: () => ({ redact: async (text) => (checked.push(text), { text, unavailable: false }) }) },
  });
  await r.ask("Anything?", "nothing");
  assert.ok(checked.length <= r.sources().length + 2, `${checked.length} checked for ${r.sources().length} sent`);
});

test("older hits and overflowed records are there, newer hits the window doesn't hold are not, and nothing twice", async () => {
  const r = rig({
    records: [record("m1", at(12, 8, 16), "The speed fix is live.")],
    over: {
      searchConversations: async () => ({
        status: "ok",
        hits: [
          hit("old", NOW - 72 * HOUR, "The speed fix was started."),
          hit("m1", at(12, 8, 16), "The speed fix is live."),
          hit("mid", at(12, 7), "Speed fix: an intermediate message of a turn."),
        ],
      }),
    },
  });
  await r.ask("Is the speed fix live?", "speed fix live");
  assert.deepEqual(r.sources().map((s) => s.text), ["The speed fix was started.", "The speed fix is live."]);
});

test("a window read that runs out of time is used as far as it got, and said as not read", async () => {
  const r = rig({ over: { projectWindow: async () => ({ newest: "ses_a", complete: false, records: [record("m1", at(12, 8), "Nora replied.")] }) } });
  const out = await r.ask("Has Nora replied?", "Nora replied");
  assert.equal(r.sources()[0].text, "Nora replied.");
  assert.deepEqual(out.stats.unread, ["window"]);
});

// 9
const withLow = { writer: async () => ({ providerID: "p", modelID: "m", variant: "low" }) };
const answered = (sources) => ({ found: true, happened: "Nora replied.", sources: [sources[0].id] });
const NORA_ONE = [record("m1", at(12, 8, 16), "Nora replied.")];

test("a call refused with low effort is asked once more without it, and logged", async () => {
  const r = rig({
    records: NORA_ONE,
    over: withLow,
    reply: (sources, _instruction, model) => {
      if (model.variant) throw Object.assign(new Error("secret text"), { status: 400 });
      return answered(sources);
    },
  });
  const out = await r.ask("Has Nora replied?", "Nora replied");
  assert.equal(out.say, "Nora replied.");
  assert.deepEqual(r.models.map((m) => m.variant), ["low", undefined]);
  assert.equal(out.stats.effort, "default");
  assert.deepEqual(r.warnings, ["[voice] the writer refused low effort (status 400), asking once without it"]);
});

test("it is asked without it only once, and not at all after an abort or a timeout", async () => {
  const refused = rig({ records: NORA_ONE, over: withLow, reply: () => { throw Object.assign(new Error("no"), { status: 400 }); } });
  assert.equal((await refused.ask("Has Nora replied?", "Nora replied")).say, FAILED);
  assert.equal(refused.models.length, 2);
  // an abort that isn't the question's ends it; a call that timed out is made again as it was
  for (const [name, levels] of [["AbortError", ["low"]], ["TimeoutError", ["low", "low", "low"]]]) {
    const r = rig({ records: NORA_ONE, over: withLow, reply: () => { throw Object.assign(new Error("stop"), { name }); } });
    assert.equal((await r.ask("Has Nora replied?", "Nora replied")).say, FAILED);
    assert.deepEqual(r.models.map((m) => m.variant), levels, name);
  }
  const controller = new AbortController();
  const stopped = rig({ records: NORA_ONE, over: withLow, reply: () => { controller.abort(); throw new Error("stopped"); } });
  assert.equal((await stopped.ask("Has Nora replied?", "Nora replied", { signal: controller.signal })).aborted, true);
  assert.equal(stopped.models.length, 1);
});

test("the tracker gives a period's events of one project, a closing reason whole", { skip: !hasSqlite }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-tracker-"));
  let now = at(12, 8, 12);
  const store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => now });
  try {
    const tracker = createTrackerEngine({ requestStore: store, autoKick: false, now: () => now });
    const you = (project) => ({ kind: "you", id: "user", project });
    const reason = `${"Checked on the box. ".repeat(12)}`.slice(0, 189) + " Live 08:12";
    const { item } = await tracker.file(you("harbor"), { title: "Faster answers", why: "because" });
    await tracker.set(you("harbor"), { item: item.id, state: "done", reason });
    await tracker.file(you("lantern"), { title: "Another project's", why: "because" });
    const read = (from) => tracker.eventsBetween(you("harbor"), { project: "harbor", from, to: now });
    const events = read(now - HOUR);
    assert.ok(events.every((e) => e.title === "Faster answers"));
    assert.equal(events.find((e) => e.kind === "state-set").data.reason, reason);
    now += 2 * HOUR;
    assert.deepEqual(read(now - HOUR), []);
  } finally {
    store.close?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the window reader, over a database like OpenCode's

const assistant = (id, sessionId, when, parts) => ({ id, sessionId, timeCreated: when, v2: { type: "assistant", data: { content: parts } } });
const text = (t) => ({ type: "text", text: t });
const tool = () => ({ type: "tool", name: "shell", state: { status: "completed", content: [text("tool output here")] } });
const user = (id, sessionId, when, t) => ({ id, sessionId, timeCreated: when, v2: { type: "user", data: { text: t } } });
const idle = (id, sessionId, when) => ({ id, sessionId, timeCreated: when, v2: { type: "idle", data: {} } });

/** The window reader over `messages`, run inline against a fixture database. */
async function withWindow({ sessions, messages }, deps, run) {
  const fixture = await createFixtureDb({ sessions, messages });
  _setOffloadMode("inline");
  try {
    await withFixtureDb(fixture, async () => {
      const hisWords = senderRule({
        originRecords: (ids) => new Map(ids.map((id) => [id, { origin: "user" }])),
        coverageStart: () => at(1, 0),
        commandOf: () => null,
        deliveredPreamble: () => null,
        warn: () => {},
        ...deps,
      });
      const read = projectWindowOf({ sessionsFor: () => sessions.map((s) => s.id), internalSessions: async () => new Set(["ses_hidden"]), runDbTask, hisWords });
      await run(read, hisWords);
    });
  } finally {
    _setOffloadMode("worker");
    fixture.close();
  }
}
const session = (id, more = {}) => ({ id, directory: "/h", timeUpdated: at(12, 9), ...more });
const range = { from: NOW - 48 * HOUR, to: NOW };

// 10
test("the window takes each ended turn's last text, looking at no more than four of its rows", { skip: !hasSqlite }, async () => {
  const messages = [
    assistant("a1", "ses_a", at(12, 1), [text("first words")]),
    assistant("a2", "ses_a", at(12, 1, 1), [text("end of turn one")]),
    assistant("a3", "ses_a", at(12, 1, 2), [tool()]),
    idle("i1", "ses_a", at(12, 1, 3)),
    assistant("b1", "ses_a", at(12, 2), [text("said before five tool rows")]),
    ...[1, 2, 3, 4, 5].map((i) => assistant(`b${i + 1}`, "ses_a", at(12, 2, i), [tool()])),
    idle("i2", "ses_a", at(12, 2, 10)),
    assistant("c1", "ses_a", at(12, 3), [text("running turn, first")]),
    assistant("c2", "ses_a", at(12, 3, 1), [tool()]),
    assistant("c3", "ses_a", at(12, 3, 2), [text("running turn, second")]),
  ];
  await withWindow({ sessions: [session("ses_a")], messages }, {}, async (read) => {
    const out = await read("harbor", range);
    assert.deepEqual(out.records.map((r) => r.text).sort(), ["end of turn one", "running turn, first", "running turn, second"]);
    assert.equal(out.complete, true);
  });
});

test("the window leaves out other conversations, internal ones, sub-conversations and what is older than it", { skip: !hasSqlite }, async () => {
  const sessions = [session("ses_a"), session("ses_hidden"), session("ses_child", { parentId: "ses_a" }), session("ses_old", { timeUpdated: at(1, 8) })];
  const messages = sessions.flatMap(({ id }) => [assistant(`m_${id}`, id, at(12, 8), [text(`words of ${id}`)]), idle(`i_${id}`, id, at(12, 8, 1))]);
  messages.push(assistant("z1", "ses_a", at(1, 8), [text("long ago")]), idle("z2", "ses_a", at(1, 8, 1)));
  await withWindow({ sessions, messages }, {}, async (read) => {
    const out = await read("harbor", range);
    assert.deepEqual(out.records.map((r) => r.text), ["words of ses_a"]);
    assert.equal(out.newest, "ses_a");
  });
});

test("of the user rows only what he wrote or answered is kept, his words without the box's notes", { skip: !hasSqlite }, async () => {
  const preamble = "## Goal\nCarry on with the export.";
  const messages = [
    user("u_typed", "ses_a", at(12, 1), "Deploy it tonight"),
    user("u_result", "ses_a", at(12, 2), "Background job finished: all green"),
    user("u_scheduled", "ses_a", at(12, 3), "Run the nightly check"),
    user("u_unrecorded", "ses_a", at(12, 4), "A note the box wrote"),
    user("u_command", "ses_a", at(12, 5), "The expanded template of a command"),
    user("u_mixed", "ses_a", at(12, 6), `${preamble}\n\n---\n\nAnd merge it`),
    user("u_files", "ses_a", at(12, 7), "See this\n\n<manta-attached-files>\nFiles attached to this message. They are saved on this computer and not included here: open them with your tools when you need them.\n- /tmp/a.pdf (application/pdf, 3 KB)\n</manta-attached-files>"),
  ];
  const origins = { u_typed: "user", u_result: "job", u_scheduled: "schedule", u_mixed: "user", u_files: "user" };
  await withWindow({ sessions: [session("ses_a")], messages }, {
    originRecords: (ids) => new Map(ids.filter((id) => origins[id]).map((id) => [id, { origin: origins[id] }])),
    commandOf: (id) => (id === "u_command" ? { name: "ship", arguments: "the export" } : null),
    deliveredPreamble: () => ({ text: preamble, disposition: "armed" }),
  }, async (read) => {
    const out = await read("harbor", range);
    assert.deepEqual(out.records.map((r) => r.text).sort(), ["/ship the export", "And merge it", "Deploy it tonight", "See this"]);
    assert.ok(out.records.every((r) => r.who === "the user"));
  });
});

test("when the record of who wrote what can't be read, no user row is kept and the window says it is not whole", { skip: !hasSqlite }, async () => {
  const messages = [user("u1", "ses_a", at(12, 1), "Deploy it"), assistant("a1", "ses_a", at(12, 2), [text("Deployed.")]), idle("i1", "ses_a", at(12, 2, 1))];
  await withWindow({ sessions: [session("ses_a")], messages }, { coverageStart: () => { throw new Error("boom"); } }, async (read) => {
    const out = await read("harbor", range);
    assert.deepEqual(out.records.map((r) => r.text), ["Deployed."]);
    assert.equal(out.complete, false);
  });
});

const finished = (id, sessionId, when, parts, finish = "stop") => ({ id, sessionId, timeCreated: when, v2: { type: "assistant", data: { content: parts, finish } } });
const note = (id, sessionId, when) => ({ id, sessionId, timeCreated: when, v2: { type: "synthetic", data: { text: "A background task finished." } } });

test("every reply a turn finished is kept, not the progress between its tool calls", { skip: !hasSqlite }, async () => {
  const messages = [
    finished("a1", "ses_a", at(12, 1), [text("Looking at the export.")], "tool-calls"),
    finished("a2", "ses_a", at(12, 1, 1), [text("The export is done.")]),
    note("n1", "ses_a", at(12, 1, 2)),
    finished("a3", "ses_a", at(12, 1, 3), [text("Checking the import.")], "tool-calls"),
    finished("a4", "ses_a", at(12, 1, 4), [text("The import is done too.")]),
    user("u1", "ses_a", at(12, 1, 5), "And the backup?"),
    finished("a5", "ses_a", at(12, 1, 6), [text("The backup is queued.")]),
    idle("i1", "ses_a", at(12, 1, 7)),
    // a turn still running: a finished reply further back than the rows a running turn is read from
    finished("b1", "ses_a", at(12, 2), [text("The report is sent.")]),
    note("n2", "ses_a", at(12, 2, 1)),
    ...Array.from({ length: 25 }, (_, i) => finished(`t${i}`, "ses_a", at(12, 2, 2 + i), [tool()], "tool-calls")),
  ];
  await withWindow({ sessions: [session("ses_a")], messages }, {}, async (read) => {
    const out = await read("harbor", range);
    assert.deepEqual(out.records.map((r) => r.text).sort(), ["And the backup?", "The backup is queued.", "The export is done.", "The import is done too.", "The report is sent."]);
  });
});

test("a search hit in a user row is his only when the sender rule says so, without the box's notes", { skip: !hasSqlite }, async () => {
  const preamble = "## Goal\nCarry on with the export.";
  const hits = [
    { ...hit("u_typed", at(9, 1), "Deploy the export tonight"), role: "user" },
    { ...hit("u_note", at(9, 2), "Background task: export all green"), role: "user" },
    { ...hit("u_mixed", at(9, 3), `${preamble}\n\n---\n\nAnd merge the export`), role: "user" },
  ];
  const origins = { u_typed: "user", u_note: "job", u_mixed: "user" };
  await withWindow({ sessions: [session("ses_a")], messages: [] }, {
    originRecords: (ids) => new Map(ids.filter((id) => origins[id]).map((id) => [id, { origin: origins[id] }])),
    deliveredPreamble: () => ({ text: preamble, disposition: "armed" }),
  }, async (_read, hisWords) => {
    const r = rig({ over: { hisWords, searchConversations: async () => ({ status: "ok", hits }) } });
    await r.ask("Is the export deployed?", "export deployed");
    assert.deepEqual(r.sources().map((s) => [s.who, s.text]), [["the user", "Deploy the export tonight"], ["the user", "And merge the export"]]);
  });
});

test("when the sender rule can't be read, a search hit in a user row is left out and said as not read", async () => {
  const hits = [{ ...hit("u1", at(9, 1), "Deploy the export"), role: "user" }, hit("a1", at(9, 2), "The export is built.")];
  const r = rig({ over: { hisWords: () => null, searchConversations: async () => ({ status: "ok", hits }) } });
  const out = await r.ask("Is the export deployed?", "export deployed");
  assert.deepEqual(r.sources().map((s) => s.text), ["The export is built."]);
  assert.deepEqual(out.stats.unread, ["conversations"]);
});

test("a tracker record of the window is cut to 300 characters between words, after the secret check", async () => {
  const checked = [];
  const reason = `${"closed after checks ".repeat(30)}end`;
  const r = rig({
    events: [event(1, at(12, 8), 236, "Faster answers", "state-set", { state: "done", reason })],
    over: { redactor: () => ({ redact: async (t) => (checked.push(t), { text: t, unavailable: false }) }) },
  });
  await r.ask("Is it done?", "done");
  const [source] = r.sources();
  assert.ok(source.text.length <= 300 && source.text.length > 280, `${source.text.length}`);
  assert.match(source.text, / (closed|after|checks)$/);
  assert.ok(checked.some((t) => t.endsWith("end")), "checked whole");
});

test("the writer is told from when the sources are whole, and nothing when the window wasn't all read", async () => {
  const whole = rig({ records: NORA_ONE });
  await whole.ask("Has Nora replied?", "Nora replied");
  assert.match(whole.prompts[0], /Before 2026-12-10 09:10 the sources are only extracts/);
  const full = rig({ records: Array.from({ length: 40 }, (_, i) => record(`m${i}`, at(12, 1, i), `Turn ${i}. ${"word ".repeat(700)}`)) });
  await full.ask("Has Nora replied?", "Nora replied");
  const oldest = full.sources().filter((s) => s.text.length > 1500).at(0).date;
  assert.ok(full.prompts[0].includes(`Before ${oldest} the sources are only extracts`), oldest);
  const part = rig({ over: { projectWindow: async () => ({ newest: "ses_a", complete: false, records: NORA_ONE }) } });
  await part.ask("Has Nora replied?", "Nora replied");
  assert.doesNotMatch(part.prompts[0], /only extracts/);
});

test("a long answer keeps what is still open within 180 spoken characters, and is not cut at a month's dot", async () => {
  const open = "The review by Nora is still awaited.";
  const happened = `${"The export went live and was checked. ".repeat(8)}It was confirmed on déc. 12 by the team, and then once more by everyone who looked at it.`;
  const r = rig({ records: [record("m1", at(12, 8), `${happened} ${open}`)], reply: (s) => ({ found: true, happened, open, sources: [s[0].id] }) });
  const out = await r.ask("What was done?", "done");
  assert.ok(out.say.length <= 180, `${out.say.length}`);
  assert.ok(out.say.endsWith(open), out.say);
  assert.ok(out.say.length > 130, out.say);
  // the last sentence that fits ends with the month's dot: the whole sentence goes, not its end
  assert.doesNotMatch(out.say, /confirmed/);
});

test("a long list of what was done is shortened at a comma, not left out", async () => {
  const happened = `Here is what I have. Live: ${Array.from({ length: 12 }, (_, i) => `the ${"abcdefghijkl"[i]} page of the shop`).join(", ")}.`;
  const r = rig({ records: [record("m1", at(12, 8), happened)], reply: (s) => ({ found: true, happened, open: "", sources: [s[0].id] }) });
  const { say } = await r.ask("What was done?", "done");
  assert.match(say, /^Here is what I have\. Live: the a page of the shop, .* page of the shop, and more on screen\.$/);
  assert.ok(say.length > 130 && say.length <= 180, say);
  // no list: a condition cut off at its comma would say something else
  const but = `Paid. The transfers were sent${" to the owner".repeat(8)}, but ${"not the last one ".repeat(5)}.`;
  const other = rig({ records: [record("m1", at(12, 8), but)], reply: (s) => ({ found: true, happened: but, open: "", sources: [s[0].id] }) });
  assert.equal((await other.ask("What was paid?", "paid")).say, "Paid.");
});

test("the time from which the sources are whole can be said in the answer; another invented time is still refused", async () => {
  const records = [record("m1", at(12, 8, 16), "The speed fix is live.")];
  const asked = (language, happened) =>
    rig({ records, reply: (sources) => ({ found: true, happened, open: "", detail: "", sources: [sources[0].id] }) }).ask("What was done this week?", "done week", { language });
  for (const [language, happened] of [
    ["en", "The speed fix is live. I only have everything since December 10 at 09:10."],
    ["en", "The speed fix is live. I only have everything since December 10."],
    ["fr", "Le correctif est en ligne. Je n'ai tout que depuis le 10 décembre à 09:10."],
    ["fr", "Le correctif est en ligne. Je n'ai tout que depuis le 10 décembre."],
  ]) {
    const out = await asked(language, happened);
    assert.equal(out.found, true, happened);
    assert.equal(out.say, happened);
  }
  for (const [language, happened] of [
    ["en", "The speed fix is live. I only have everything since December 9 at 07:35."],
    ["fr", "Le correctif est en ligne. Je n'ai tout que depuis le 9 décembre à 07:35."],
  ]) {
    assert.equal((await asked(language, happened)).stats.failed, "facts", happened);
  }
});
