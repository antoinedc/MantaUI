// The replay of spec 2026-12-27-voice-project-questions.md §6: whole calls, the real desk, commands, checks and lookup, with a fake chooser,
// fake readers and a fake writer. Nothing reaches Meta or a model. Made-up names only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMANDS } from "./commands.mjs";
import { createLookup } from "./lookup.mjs";
import { createRecords } from "./records.mjs";
import { fakeCall, timedVoice } from "./testKit.mjs";
import { textsFor } from "./text.mjs";

const AT = Date.now(); // the lookup here runs on the real clock
const ask = (question, look_for, extra = {}) => ({ kind: "command", name: "ask_project", args: { question, look_for, ...extra } });
const again = (extra = {}) => ask("again", "again", { again: true, ...extra });

/** One call over two projects; each has one message per topic, in its own conversation. */
function replay({ harbor, lantern, choices, language, ...more }) {
  const store = {
    [harbor]: ["The Seaport invoices go out on Friday.", "Refunds are paid by hand.", "Nora replied: she agrees."],
    [lantern]: ["The invoices of this one are paused."],
  };
  const prompts = [];
  // the writer: cites the first source holding a word of the question, and says it; a second look takes the next one
  const generate = async ({ instruction }) => {
    prompts.push(instruction);
    const { sources, earlier } = JSON.parse(instruction.match(/^<data>(.*)<\/data>$/m)[1]);
    const wrong = earlier?.heSaidItWasNotWhatHeAsked ? earlier.answer : undefined;
    const words = instruction.match(/HIS QUESTION: (.*)/)[1].toLowerCase().match(/invoices|refunds|nora|omar/g) ?? [];
    // sources come oldest first: the newest is looked at first
    const hits = sources.filter((s) => words.some((w) => s.text.toLowerCase().includes(w))).reverse();
    const hit = wrong ? hits.find((s) => !wrong.includes(s.text)) ?? hits[0] : hits[0];
    return JSON.stringify(hit ? { found: true, happened: `${wrong ? "Looked again: " : ""}${instruction.includes("in French") ? "En bref : " : ""}${hit.text}`, detail: "More on screen.", sources: [hit.id] } : { found: false, happened: "", sources: [] });
  };
  const slugs = { [`ses_${harbor}`]: harbor, [`ses_${lantern}`]: lantern };
  const lookup = createLookup({
    workProject: async () => ({}), needsYou: async () => ({}), trackerItems: async () => ({}), readItem: async () => ({}), taskResult: async () => null,
    summary: async () => null, searchConversations: async () => ({}),
    sessionProject: (sid) => slugs[sid], internalSessions: async () => new Set(), trackerEvents: async () => [],
    projectWindow: async (slug) => ({ newest: `ses_${slug}`, complete: true, records: store[slug].map((text, i) => ({ id: `${slug}-${i}`, at: AT - i, who: "an agent", text })) }),
    redactor: () => ({ redact: async (text) => ({ text, unavailable: false }) }),
    writer: async () => ({ providerID: "p", modelID: "m" }),
    generate,
  });
  const c = fakeCall({ choices, lookup, language, ...more });
  return { ...c, prompts };
}

async function start(c, screen) {
  c.call.text(JSON.stringify({ t: "hello", v: 1, screen }));
  await c.clock.flush();
}
let n = 0;
async function say(c, words) {
  c.call.text(JSON.stringify({ t: "text", id: `u${++n}`, text: words }));
  await c.clock.advance(100);
}
const screenOf = (project) => ({ view: project ? "conversation" : "home", project, page: null });
const spoken = (c) => c.calls.service.filter((x) => x.startsWith("say:")).map((x) => x.slice(4));
const PAIRS = [
  { harbor: "harbor", lantern: "lantern", Harbor: "Harbor", Lantern: "Lantern" },
  { harbor: "bluebird", lantern: "cedar-notes", Harbor: "Bluebird", Lantern: "Cedar Notes" },
];

for (const { harbor, lantern, Harbor, Lantern } of PAIRS) {
  const projects = [{ slug: harbor, name: Harbor, aka: ["Seaport"] }, { slug: lantern, name: Lantern }];
  const notFound = `I didn't find that in ${Harbor}'s conversations, tasks or tracker.`;

  test(`${Harbor}: one call of questions gives each its own answer, or "not found"`, async () => {
    const choices = {
      "Where are we on invoices in the Seaport project?": ask("Where are we on invoices?", "invoices", { project: "Seaport" }),
      "Where are we on refunds?": ask("Where are we on refunds?", "refunds"),
      "Has Nora replied?": ask("Has Nora replied?", "Nora replied"),
      "Did Omar sign?": ask("Did Omar sign?", "Omar sign"),
    };
    const c = replay({ harbor, lantern, choices, projects });
    await start(c, screenOf(null));
    for (const words of Object.keys(choices)) await say(c, words);
    assert.deepEqual(spoken(c), [
      "The Seaport invoices go out on Friday.", // another name of the project; named, so no name in front
      `${Harbor}: Refunds are paid by hand.`,
      `${Harbor}: Nora replied: she agrees.`,
      notFound,
    ]);
  });

  test(`${Harbor}: "which project?" keeps the question, and the bare name runs it`, async () => {
    const choices = {
      "Where are we on refunds?": ask("Where are we on refunds?", "refunds"),
      [Harbor]: ask("Where are we on refunds?", "refunds", { project: Harbor }),
    };
    const c = replay({ harbor, lantern, choices, projects });
    await start(c, screenOf(null));
    await say(c, "Where are we on refunds?");
    await say(c, Harbor);
    assert.deepEqual(spoken(c), ["Which project?", "Refunds are paid by hand."]);
    assert.equal(c.calls.choose[1].behind, "Where are we on refunds?");
    assert.match(c.prompts[0], new RegExp(`HIS WORDS: Where are we on refunds\\? ${Harbor}`));
  });

  test(`${Harbor}: "the same one" is the project last talked about, "the one on screen" the one shown`, async () => {
    const choices = {
      "Where are we on refunds?": ask("Where are we on refunds?", "refunds", { project: Harbor }),
      "Still the same one, the invoices?": ask("Where are the invoices?", "invoices"),
      "And the one on screen?": ask("Where are the invoices?", "invoices", { project: Lantern }),
    };
    const c = replay({ harbor, lantern, choices, projects });
    await start(c, screenOf(lantern));
    for (const words of Object.keys(choices)) await say(c, words);
    assert.deepEqual(spoken(c).slice(1), [`${Harbor}: The Seaport invoices go out on Friday.`, "The invoices of this one are paused."]);
    assert.equal(c.calls.choose[1].lastProject, harbor);
  });

  test(`${Harbor}: moving the screen later than the last question moves "the same one" with it`, async () => {
    const choices = { a: ask("Refunds?", "refunds", { project: Harbor }), b: ask("Invoices?", "invoices") };
    const c = replay({ harbor, lantern, choices, projects });
    await start(c, screenOf(null));
    await say(c, "a");
    c.call.text(JSON.stringify({ t: "screen", screen: screenOf(lantern) }));
    await say(c, "b");
    assert.equal(spoken(c)[1], `${Lantern}: The invoices of this one are paused.`);
  });

  for (const words of ["No, that's not what I asked.", "Can you look at the conversations?"]) {
    test(`${Harbor}: "${words}" looks the last question up again and says which answer was wrong`, async () => {
      const choices = { "How are the invoices and refunds?": ask("How are the invoices and refunds?", "invoices refunds", { project: Harbor }), [words]: again() };
      const c = replay({ harbor, lantern, choices, projects });
      await start(c, screenOf(null));
      await say(c, "How are the invoices and refunds?");
      await say(c, words);
      assert.deepEqual(spoken(c), ["The Seaport invoices go out on Friday.", `${Harbor}: Looked again: Refunds are paid by hand.`]);
      assert.match(c.prompts[1], /HIS QUESTION: How are the invoices and refunds\?/);
    });
  }

  test(`${Harbor}: "again" with no question before asks what to look up`, async () => {
    const c = replay({ harbor, lantern, choices: { again: again() }, projects });
    await start(c, screenOf(harbor));
    await say(c, "again");
    assert.deepEqual(spoken(c), ["What should I look up?"]);
    assert.equal(c.prompts.length, 0);
  });

  test(`${Harbor}: a French call gets a French answer from English sources`, async () => {
    const c = replay({ harbor, lantern, projects, language: "fr", choices: { "Nora a répondu ?": ask("Est-ce que Nora a répondu ?", "Nora répondu replied", { project: Harbor }) } });
    await start(c, screenOf(null));
    await say(c, "Nora a répondu ?");
    assert.match(spoken(c)[0], /^En bref : Nora replied/);
    assert.match(c.prompts[0], /in French/);
  });
}

const PROJECTS = [{ slug: "harbor", name: "Harbor" }, { slug: "lantern", name: "Lantern" }];
const question = ask("Has Nora replied?", "Nora", { project: "Harbor" });

test("only the sentence said reaches the voice service; later choices are told 'answered about', and nothing is sent", async () => {
  const c = replay({ harbor: "harbor", lantern: "lantern", projects: PROJECTS, choices: { q: question, hm: { kind: "not_for_manta" } } });
  await start(c, screenOf(null));
  await say(c, "q");
  await say(c, "hm");
  assert.deepEqual(c.calls.service.filter((x) => x.includes("Nora") || x.includes("screen")), ["say:Nora replied: she agrees."]);
  assert.equal(c.sent.find((m) => m.t === "said").text, "Nora replied: she agrees. More on screen.");
  assert.deepEqual(c.calls.choose[1].history[0], { words: "q", said: "(answered about Harbor)" });
  assert.deepEqual(c.calls.rpc, []);
  const lookups = c.calls.log.filter((e) => e.event === "lookup");
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].found, true);
  assert.deepEqual(lookups[0].sources, { recent: 3 }); // Harbor's three messages, not the other project's
  assert.doesNotMatch(JSON.stringify(lookups), /Nora|invoices/);
});

test("at most 180 characters of an answer are spoken, whole sentences, the project included; the bar has it all", async () => {
  const sentence = "The calendar fix is merged and the reminders are being checked again."; // 69
  const lookup = async () => ({ say: `${sentence} ${sentence} ${sentence}`, detail: "Fix #12 is on screen.", found: true, stats: {} });
  const c = fakeCall({ choices: { q: ask("How is it?", "calendar") }, lookup, projects: PROJECTS });
  await start(c, screenOf("harbor"));
  await say(c, "q");
  assert.deepEqual(spoken(c), [`Harbor: ${sentence} ${sentence}`]);
  assert.equal(c.said().at(-1), `Harbor: ${sentence} ${sentence} ${sentence} Fix #12 is on screen.`);
});

test("the lookup is given the room left after the project's opening, no number is spoken, the bar keeps it and shows `full`", async () => {
  const rooms = [];
  const lookup = async ({ room }) => (rooms.push(room), { say: "Harbor merged PR 12 (#12).", detail: "unused", full: "Harbor merged PR 12 (#12). Task #7 waits.", found: true, stats: {} });
  const c = fakeCall({ choices: { q: question }, lookup, projects: PROJECTS });
  await start(c, screenOf(null));
  await say(c, "q");
  assert.deepEqual(spoken(c), ["Harbor merged."]);
  assert.equal(c.said().at(-1), "Harbor merged PR 12 (#12). Task #7 waits.");
  assert.deepEqual(rooms, [180 - "About Harbor: ".length]);
});

/** A lookup that answers only when told to; `signals` keeps what each was given. */
function slow() {
  const signals = [];
  const answers = [];
  const lookup = (a) => new Promise((resolve, reject) => {
    signals.push(a.signal);
    a.stats.gatherMs = 900;
    answers.push({
      done: (say = `The ${a.name} export is fixed.`, more = {}) => resolve({ say, detail: "", found: true, stats: {}, ...more }),
      fail: () => reject(new Error("down")),
    });
  });
  return { lookup, signals, answers };
}

const FILLERS = ["Still looking.", "It's slow, I'm still on it."];
const lines = (c) => c.heard.map((x) => x.text).filter((x) => !FILLERS.includes(x));
const lookupLines = (c) => c.calls.log.filter((e) => e.event === "lookup");
const DAY = 24 * 60 * 60_000;

/** The box's own records over fake readers, on the call's clock. `shipped`: slug → titles; `merged`: slug → commit titles. */
function recordsOver(clockOf, { shipped = {}, merged = {}, hang = [] } = {}) {
  const now = () => clockOf().now();
  return createRecords({
    trackerEvents: (slug) => (hang.includes(slug) ? new Promise(() => {}) : (shipped[slug] ?? []).map((title, i) => ({ kind: "shipped", itemId: `${slug}-${i}`, title, at: now() - 1000 }))),
    mergedCommits: async (slug) => (merged[slug] ?? []).map((title, i) => ({ sha: `${slug}${i}`, title, at: now() - 2000 })),
    workProject: async () => ({ now: [] }),
    needsYou: async () => ({}),
  }, {
    scrub: async (texts) => texts,
    warn: () => {},
    clock: { now, setTimeout: (fn, ms) => clockOf().setTimeout(fn, ms), clearTimeout: (t) => clockOf().clearTimeout(t) },
  });
}

/** A call with the real commands and records, a voice that takes time (0.9 s to the first sound) and a lookup told when to answer. */
async function slowCall({ choices = { q: question }, records, hang, shipped, merged = { harbor: ["the calendar fix"] }, lookup, language, ...more } = {}) {
  const s = slow();
  let c = null;
  c = fakeCall({ choices, projects: PROJECTS, lookup: lookup ?? s.lookup, language, records: records === undefined ? recordsOver(() => c.clock, { shipped, merged, hang }) : records, ...more });
  const heard = timedVoice(c);
  await start(c, screenOf(null));
  return Object.assign(c, { heard, lookups: s });
}

const PARTIAL = "I can't read everything yet. From the task records: Harbor merged the calendar fix. I'll tell you the rest.";
const CLOSING = "I couldn't get the rest for Harbor. What I told you comes from the task records.";

test("a lookup that never answers: the partial answer 8 s after the choice, the closing sentence by 120 s, the call ends a minute later", async () => {
  const c = await slowCall();
  const at = c.clock.now();
  await say(c, "q");
  await c.clock.advance(7800);
  assert.deepEqual(lines(c), ["Let me check."]);
  await c.clock.advance(1200);
  const partial = c.heard.find((x) => x.text === PARTIAL);
  assert.ok(partial && partial.from - at >= 8000 && partial.from - at <= 9500, JSON.stringify(c.heard));
  await c.clock.advance(120_000 - 9100 + 1000); // and the voice's first 0.9 s
  const closing = c.heard.find((x) => x.text === CLOSING);
  assert.ok(closing && closing.from - at <= 120_000 + 1000, JSON.stringify(lines(c)));
  assert.equal(c.lookups.signals[0].aborted, true);
  assert.deepEqual(lookupLines(c).map((e) => [e.result, e.late, e.gatherMs]), [["too_slow", true, 900]]);
  await c.clock.advance(55_000);
  assert.deepEqual(c.ends(), []);
  await c.clock.advance(10_000);
  assert.equal(c.ends()[0].code, "silence");
});

test("neither the lookup nor the records ever answer: it still says so, and closes by 120 s", async () => {
  const never = () => new Promise(() => {});
  const c = await slowCall({ records: { one: never, moved: never } });
  await say(c, "q");
  await c.clock.advance(122_000);
  assert.deepEqual(lines(c), ["Let me check.", "I can't read everything yet, and I couldn't read the task records for Harbor. I'll keep looking.", CLOSING]);
  await c.clock.advance(65_000);
  assert.equal(c.ends()[0].code, "silence");
});

test("records that show nothing: the partial answer says so", async () => {
  const c = await slowCall({ merged: {} });
  await say(c, "q");
  await c.clock.advance(10_000);
  assert.equal(lines(c)[1], "I can't read everything yet, and the task records show nothing new for Harbor. I'll keep looking.");
  assert.equal(c.said().at(-1), lines(c)[1]);
});

test("an answer after 30 s: the partial one, then the late one once, at a quiet moment, with its number on screen only", async () => {
  const c = await slowCall();
  await say(c, "q");
  await c.clock.advance(30_000);
  c.lookups.answers[0].done("The export is fixed (#12).", { detail: "Nora checked it." });
  await c.clock.advance(20_000);
  assert.deepEqual(lines(c), ["Let me check.", PARTIAL, "About Harbor: The export is fixed."]);
  assert.equal(c.said().at(-1), "About Harbor: The export is fixed. Nora checked it.");
  assert.ok(c.heard.every((x, i) => i === 0 || x.from >= c.heard[i - 1].to), "nothing talks over anything");
  assert.deepEqual(lookupLines(c).map((e) => [e.late, e.found]), [[true, true]]);
});

test("a late answer is at most 180 characters", async () => {
  const c = await slowCall();
  await say(c, "q");
  await c.clock.advance(20_000);
  c.lookups.answers[0].done("The reminders are being checked again. ".repeat(9));
  await c.clock.advance(20_000);
  const late = lines(c).at(-1);
  assert.ok(late.startsWith("About Harbor: ") && late.endsWith("again.") && late.length <= 180, late);
});

test("from the end of his words to the first answer no gap without sound exceeds 5 s, with the choice at its 4 s limit", async () => {
  let c = null;
  c = await slowCall({ choices: { q: () => new Promise((resolve) => c.clock.setTimeout(() => resolve(question), 4000)) } });
  const at = c.clock.now();
  await say(c, "q");
  await c.clock.advance(20_000);
  const answer = c.heard.findIndex((x) => x.text === PARTIAL);
  assert.ok(answer >= 0, JSON.stringify(c.heard));
  let end = at;
  for (const sound of c.heard.slice(0, answer + 1)) {
    assert.ok(sound.from - end <= 5000, `${sound.from - end} ms before "${sound.text}"`);
    end = sound.to;
  }
});

test("two slow questions 3 s apart: both are answered, each naming its project", async () => {
  const c = await slowCall({
    choices: { q: question, r: ask("Lantern?", "export", { project: "Lantern" }) },
    merged: { harbor: ["the calendar fix"], lantern: ["the export task"] },
  });
  await say(c, "q");
  await c.clock.advance(3000);
  await say(c, "r");
  await c.clock.advance(30_000);
  assert.equal(c.lookups.signals[0].aborted, false);
  c.lookups.answers[1].done();
  c.lookups.answers[0].done();
  await c.clock.advance(30_000);
  const said = lines(c);
  assert.equal(said.filter((x) => x === PARTIAL).length, 1);
  assert.equal(said.filter((x) => x.includes("Lantern merged the export task.")).length, 1);
  assert.equal(said.filter((x) => x === "About Harbor: The Harbor export is fixed.").length, 1);
  assert.equal(said.filter((x) => x === "About Lantern: The Lantern export is fixed.").length, 1);
});

test("an objection replaces the lookup it objects to, before its partial answer or after it", async () => {
  for (const wait of [3000, 20_000]) {
    const c = await slowCall({ choices: { q: question, "no, that's not what I asked": again() } });
    await say(c, "q");
    await c.clock.advance(wait);
    await say(c, "no, that's not what I asked");
    await c.clock.advance(100);
    assert.equal(c.lookups.signals[0].aborted, true);
    assert.equal(c.lookups.signals[1].aborted, false);
    c.lookups.answers[0].done("The old answer.");
    c.lookups.answers[1].done("The new answer.");
    await c.clock.advance(30_000);
    assert.ok(!lines(c).some((x) => x.includes("old answer") || x === CLOSING), JSON.stringify(lines(c)));
    assert.equal(lines(c).filter((x) => x.includes("The new answer.")).length, 1);
    assert.equal(lines(c).filter((x) => x === PARTIAL).length, wait > 8000 ? 1 : 0);
  }
});

test("the end of the call aborts the lookup, and nothing is said afterwards", async () => {
  for (const wait of [1000, 20_000]) {
    const c = await slowCall();
    await say(c, "q");
    await c.clock.advance(wait);
    c.call.text(JSON.stringify({ t: "end" }));
    await c.clock.advance(100);
    assert.equal(c.lookups.signals[0].aborted, true);
    const count = c.calls.service.length;
    await c.clock.advance(200_000);
    assert.equal(c.calls.service.length, count);
    assert.equal(c.calls.log.filter((e) => e.undelivered).length, 1);
  }
});

test("a lookup that fails after the partial answer says it couldn't finish", async () => {
  const c = await slowCall();
  await say(c, "q");
  await c.clock.advance(20_000);
  c.lookups.answers[0].fail();
  await c.clock.advance(20_000);
  assert.equal(lines(c).at(-1), "I couldn't finish looking that up.");
});

test("a French partial answer is translated, and names the project without titles when that hangs", async () => {
  const french = "Je ne peux pas encore tout lire. Harbor a fusionné le correctif du calendrier. Je te dis la suite.";
  for (const [translate, want] of [[async () => french, french], [() => new Promise(() => {}), "Je ne peux pas encore tout lire. D'après les tâches : Harbor a fusionné 1 élément. Je te dis la suite."]]) {
    const c = await slowCall({ language: "fr", translate });
    await say(c, "q");
    await c.clock.advance(15_000);
    assert.equal(c.heard.map((x) => x.text).filter((x) => x.includes("pas encore"))[0], want);
    assert.match(c.said().at(-1), /the calendar fix/); // the bar keeps titles as written
  }
});

// ---------- all projects (step 2) ----------

const SIX = ["Harbor", "Lantern", "Bluebird", "Cedar Notes", "Dune", "Meadow"].map((name) => ({ slug: name.toLowerCase().replace(" ", "-"), name }));
const everywhere = (period) => ({ kind: "command", name: "ask_all_projects", args: period ? { period } : {} });
const WORK = {
  merged: { harbor: ["the calendar fix"], lantern: ["the export task"], bluebird: ["the invoice page"] },
  shipped: { "cedar-notes": ["the search box"] },
};

async function allCall({ period, hang, language, translate } = {}) {
  let c = null;
  c = fakeCall({ choices: { q: everywhere(period) }, projects: SIX, language, translate, records: recordsOver(() => c.clock, { ...WORK, hang }) });
  const heard = timedVoice(c);
  await start(c, screenOf(null));
  const at = c.clock.now();
  await say(c, "q");
  await c.clock.advance(8000);
  return Object.assign(c, { heard, first: heard[0].from - at, answer: heard.find((x) => x.text !== "Let me check.") });
}

test("all projects: the four with merges are all named, from git or the tracker, within 6 s and with no lookup at all", async () => {
  const c = await allCall();
  for (const name of ["Harbor", "Lantern", "Bluebird", "Cedar Notes"]) {
    assert.ok(c.answer.text.includes(name), c.answer.text);
    assert.match(c.said().at(-1), new RegExp(`^${name}: merged`, "m"));
  }
  assert.ok(c.answer.text.length <= 180);
  assert.ok(c.first <= 6000, String(c.first));
  assert.deepEqual(c.calls.rpc, []);
});

test("all projects: one project's reader hangs, the others are said within 6 s and it is named as not read", async () => {
  const c = await allCall({ hang: ["dune"] });
  assert.ok(c.first <= 6000);
  assert.ok(c.answer.text.includes("I couldn't read Dune."), c.answer.text);
  assert.ok(c.answer.text.includes("Harbor"));
});

test("all projects: the period is the one asked, and nothing moved says so", async () => {
  let c = null;
  c = fakeCall({ choices: { q: everywhere("week") }, projects: SIX, records: recordsOver(() => c.clock) });
  await start(c, screenOf(null));
  await say(c, "q");
  assert.deepEqual(spoken(c), ["Nothing was merged or finished in the last 7 days."]);
});

test("all projects in French: the sentence is translated, the bar keeps the titles", async () => {
  const c = await allCall({ language: "fr", translate: async () => "Harbor a fusionné le correctif. Aussi fusionné : Lantern, Bluebird et Cedar Notes." });
  assert.ok(c.heard.some((x) => x.text.startsWith("Harbor a fusionné le correctif.")));
  assert.match(c.said().at(-1), /the calendar fix/);
});

test("all projects: an objection afterwards asks what to look up", async () => {
  let c = null;
  c = fakeCall({ choices: { q: question, all: everywhere(), no: again() }, projects: SIX, lookup: async () => ({ say: "Yes.", detail: "", found: true, stats: {} }), records: recordsOver(() => c.clock) });
  await start(c, screenOf(null));
  for (const words of ["q", "all", "no"]) await say(c, words);
  assert.equal(spoken(c).at(-1), "What should I look up?");
});

// ---------- how a project is doing ----------

test("a long summary: at most 180 spoken, the whole of it on the bar", async () => {
  const sentence = "The reminders of task #12 are being tested on the staging box this week.";
  const summary = `${sentence} ${sentence} ${sentence}`;
  const c = fakeCall({ choices: { s: { kind: "command", name: "project_status", args: { project: "Harbor" } } }, projects: PROJECTS, summaries: { harbor: summary } });
  await start(c, screenOf(null));
  await say(c, "s");
  assert.ok(spoken(c)[0].length <= 180 && !spoken(c)[0].includes("#12"), spoken(c)[0]);
  assert.equal(c.said().at(-1), summary);
});

// ---------- a long sentence, through the desk, the commands and the lookup (owner review of voice T6, second look) ----------

/** The reply is what the writer gives; it arrives at once, or after 30 s when `late`. Returns what was said of it and what the bar shows. */
async function answered(happened, open, { language, late }) {
  let c = null;
  const clock = { now: () => c.clock.now(), setTimeout: (fn, ms) => c.clock.setTimeout(fn, ms), clearTimeout: (t) => c.clock.clearTimeout(t) };
  const reply = JSON.stringify({ found: true, happened, open, sources: ["s1"] });
  const lookup = createLookup({
    workProject: async () => ({}), needsYou: async () => ({}), trackerItems: async () => ({}), readItem: async () => ({}), taskResult: async () => null,
    summary: async () => null, searchConversations: async () => ({}), sessionProject: () => "harbor", internalSessions: async () => new Set(), trackerEvents: async () => [],
    projectWindow: async () => ({ newest: "ses_a", complete: true, records: [{ id: "m1", at: clock.now() - 1000, who: "an agent", text: `${happened} ${open}` }] }),
    redactor: () => ({ redact: async (text) => ({ text, unavailable: false }) }),
    writer: async () => ({ providerID: "p", modelID: "m" }),
    generate: () => (late ? new Promise((resolve) => clock.setTimeout(() => resolve(reply), 30_000)) : Promise.resolve(reply)),
  }, { clock });
  c = await slowCall({ lookup, language });
  await say(c, "q");
  await c.clock.advance(late ? 60_000 : 20_000);
  const line = lines(c).at(-1);
  const opening = language === "fr" ? /^(?:À propos de Harbor|Harbor) ?: / : /^(?:About Harbor|Harbor): /;
  assert.equal(/^(?:About|À propos)/.test(line), late, line);
  return { said: line.replace(opening, ""), bar: c.said().at(-1) };
}

const LONG_SENTENCES = {
  en: [
    "The new invoice export was merged on Monday and installed for every customer after all of the checks, but it was then switched off for all of them because of a fault.",
    "The signed copy of the contract for the new berths went by post to M. Martin at the harbor office and to Dr. Omar at the bank, but neither of them has sent it back.",
    "Nora replied at 5 p.m. and agreed to all of the points about the berths, the invoices, the new export, the calendar page and the search over the old archives of the harbor.",
  ],
  fr: [
    "Le nouvel export des factures a été fusionné lundi puis installé chez tous les clients après les vérifications, mais il a ensuite été coupé pour tous à cause d'une panne.",
    "La copie signée du contrat des nouvelles places est partie par la poste chez M. Martin au bureau du port et chez le Dr. Omar à la banque, mais aucun ne l'a renvoyée.",
    "Nora a répondu à 5 p.m. et elle est d'accord avec tous les points sur les places, les factures, le nouvel export, la page du calendrier et la recherche des archives.",
  ],
};
const WITH_A_COLON = {
  en: {
    lead: "Nora checked the whole export with the team on Monday and wrote down every step of it for Omar.",
    sentences: [
      "Where it stands: it is merged, but not installed on your box, and nobody has asked for it.",
      "One point is left: the page is ready, but nothing goes between the app and the box.",
      "Both were seen: the export is merged, it isn't installed, and the search waits.",
    ],
  },
  fr: {
    lead: "Nora a vérifié tout l'export avec l'équipe lundi et elle a noté chaque étape pour Omar.",
    sentences: [
      "Où ça en est : c'est fusionné, mais pas installé sur ta box, et personne ne l'a demandé.",
      "Il reste un point : la page est prête, mais rien ne passe entre l'app et la box.",
      "Deux choses : l'export est fusionné, sans être installé, et la recherche attend.",
    ],
  },
};

for (const late of [false, true]) {
  for (const language of ["en", "fr"]) {
    const when = `${language}, ${late ? "late" : "in time"}`;
    test(`a first sentence longer than the room is said whole (${when})`, async () => {
      for (const sentence of LONG_SENTENCES[language]) {
        assert.ok(sentence.length > 160, sentence);
        const { said, bar } = await answered(sentence, "", { language, late });
        assert.equal(said, sentence);
        assert.ok(bar.includes(sentence), bar);
      }
    });

    test(`a sentence with a colon that says "but" or "not" is said whole or left to the bar (${when})`, async () => {
      const { lead, sentences } = WITH_A_COLON[language];
      for (const sentence of sentences) {
        assert.equal((await answered(sentence, "", { language, late })).said, sentence);
        for (const [happened, open] of [[`${lead} ${sentence}`, ""], [lead, sentence]]) {
          const { said, bar } = await answered(happened, open, { language, late });
          assert.equal(said, lead);
          assert.ok(bar.includes(sentence), bar);
        }
      }
    });
  }

  test(`a list of 12 plain items still ends in "and more on screen" (${late ? "late" : "in time"})`, async () => {
    const list = "Done: the anchor page, the berth map, the crane list, the dock plan, the engine log, the ferry times, the gate codes, the harbor fees, the ice report, the jetty repairs, the keel check, the light survey.";
    const { said, bar } = await answered(list, "", { language: "en", late });
    assert.match(said, /^Done: the anchor page, .*, and more on screen\.$/);
    assert.ok(said.length <= 166 && bar.includes("the light survey."), said);
  });

  test(`"and" counts as a separator of a list but is never where it is cut (${late ? "late" : "in time"})`, async () => {
    // the "and" is well within the room, the whole sentence is not
    const list = `Still to pick: the colour of the old tiles, a date between Monday and Friday for the ${"very ".repeat(30)}long visit of the supplier.`;
    const { said } = await answered(list, "", { language: "en", late });
    // one comma and one "and" make it a list; "between Monday" alone would say something else
    assert.equal(said, "Still to pick: the colour of the old tiles, and more on screen.");
  });
}

for (const language of ["en", "fr"]) {
  test(`a summary read out follows the same rule (${language})`, async () => {
    const { lead, sentences } = WITH_A_COLON[language];
    for (const [summary, expected] of [
      ...LONG_SENTENCES[language].map((sentence) => [`${sentence} ${lead}`, sentence]),
      // both when they fit 180, else the first only: never a part of the second
      ...sentences.map((sentence) => [`${lead} ${sentence}`, `${lead} ${sentence}`.length <= 180 ? `${lead} ${sentence}` : lead]),
    ]) {
      const c = fakeCall({
        choices: { s: { kind: "command", name: "project_status", args: { project: "Harbor" } } }, projects: PROJECTS, language,
        summaries: { harbor: summary }, translate: language === "fr" ? async () => summary : null,
      });
      await start(c, screenOf(null));
      await say(c, "s");
      // a short one goes in one breath with "Let me check."
      const alone = (line) => line.replace(/^(?:Let me check|Je regarde)\. /, "");
      assert.equal(alone(spoken(c).at(-1)), expected);
      assert.equal(alone(c.said().at(-1)), summary);
    }
  });
}

// ---------- what no command does (step 4) ----------

const ARCHIVE = "Archive the old invoices in Harbor";
const nothingDoes = (project) => ({ kind: "no_such_command", wanted: "archive invoices", ...(project ? { project } : {}) });
const chat = (over = {}) => ({ "agents:open-project-chat": { sessionId: "ses_1" }, "opencode:prompt": {}, ...over });
async function passing({ rpcs = chat(), choices = {}, screen = null, language } = {}) {
  const c = fakeCall({ rpcs, language, projects: PROJECTS, choices: { [ARCHIVE]: nothingDoes("harbor"), No: { kind: "not_for_manta" }, ...choices } });
  await start(c, screenOf(screen));
  const prompts = () => c.calls.rpc.filter(([channel]) => channel === "opencode:prompt").map(([, arg]) => arg);
  return Object.assign(c, { prompts, cards: () => c.sent.filter((m) => m.t === "pending"), done: () => c.sent.filter((m) => m.t === "pending_done") });
}

test("what no command does: a card, then exactly one message holding his words", async () => {
  const c = await passing();
  await say(c, ARCHIVE);
  assert.deepEqual(spoken(c), ["I can't do that myself. I'm passing it to Harbor's chat."]);
  assert.deepEqual(c.cards(), [{ t: "pending", id: "p1", title: "Harbor", text: ARCHIVE, ms: 4000, kind: "message" }]);
  assert.deepEqual(c.calls.rpc, []); // nothing is touched while he can still say no
  await c.clock.advance(20_000);
  assert.deepEqual(c.prompts().map((p) => [p.sessionId, p.text, p.delivery]), [["ses_1", ARCHIVE, "steer"]]);
  assert.match(c.prompts()[0].spoken.noteId, /^voice-c1-1$/);
  assert.equal(spoken(c).at(-1), "Sent to Harbor.");
});

test("Don't send, no, or End within 4 s: nothing is sent", async () => {
  for (const stop of [(c) => c.window({ t: "dont_send", id: "p1" }), (c) => say(c, "No"), (c) => c.window({ t: "end" })]) {
    const c = await passing();
    await say(c, ARCHIVE);
    await c.clock.advance(3000);
    await stop(c);
    await c.clock.advance(20_000);
    assert.deepEqual(c.calls.rpc, []);
    assert.equal(c.done()[0].outcome, "not_sent");
  }
});

test("the project is the one named, else the last talked about, else the one on screen", async () => {
  const c = await passing({ choices: { a: nothingDoes(), b: nothingDoes("harbor") }, screen: "lantern" });
  await say(c, "a");
  c.window({ t: "dont_send", id: "p1" });
  await say(c, "b");
  c.window({ t: "dont_send", id: "p2" });
  await say(c, "a");
  assert.deepEqual(c.cards().map((m) => m.title), ["Lantern", "Harbor", "Harbor"]);
});

test("with no project known it asks which, then shows the card with the first words only", async () => {
  const c = await passing({ choices: { "Archive the old invoices": nothingDoes(), "Harbour.": nothingDoes("harbur"), Harbor: nothingDoes("Harbor") } });
  await say(c, "Archive the old invoices");
  assert.deepEqual(spoken(c), ["Which project?"]);
  assert.equal(c.cards().length, 0);
  await say(c, "Harbour."); // no project's name: asked again, never sent to another one
  assert.equal(c.cards().length, 0);
  await say(c, "Harbor");
  // the reply before was no project's name: what may have been more than a name goes along
  const words = "Archive the old invoices Harbour.";
  assert.deepEqual(c.cards().map((m) => [m.title, m.text]), [["Harbor", words]]);
  await c.clock.advance(10_000);
  assert.equal(c.prompts()[0].text, words);
});

const FIRST = "Archive the old invoices";
/** "Which project?" asked, then `reply`, which the chooser takes for what no command does in `project`. */
async function replied(reply, project, { language } = {}) {
  const c = await passing({ language, choices: { [FIRST]: nothingDoes(), [reply]: nothingDoes(project) } });
  await say(c, FIRST);
  await say(c, reply);
  return c;
}

test("a reply to \"Which project?\" that only names a project sends the first words alone", async () => {
  for (const reply of ["Harbor", "in Harbor.", "The Harbor project, please", "pour Harbor"]) {
    const c = await replied(reply, "Harbor");
    assert.deepEqual(c.cards().map((m) => [m.title, m.text]), [["Harbor", FIRST]], reply);
  }
});

test("a reply that says more sends all his words", async () => {
  for (const [reply, project] of [["Actually rename Lantern to Dune", "Lantern"], ["In Harbor, but only the paid ones", "Harbor"]]) {
    const c = await replied(reply, project);
    assert.deepEqual(c.cards().map((m) => [m.title, m.text]), [[project, `${FIRST} ${reply}`]]);
  }
});

test("a reply that refuses opens no card, whatever the chooser made of it", async () => {
  for (const [reply, language, said] of [["No, I don't want to archive anything in Harbor", "en", "Okay, I'll leave it."], ["Non, je ne veux rien archiver dans Harbor", "fr", "D'accord, je laisse tomber."]]) {
    const c = await replied(reply, "Harbor", { language });
    assert.deepEqual(c.cards(), [], reply);
    assert.equal(spoken(c).at(-1), said);
    await c.clock.advance(20_000);
    assert.deepEqual(c.calls.rpc, []);
  }
});

// ---------- the message's 4 s count from the end of Manta's sentence ----------

/** A card for a message, with a voice that says Manta's sentence for `playMs` from 0.9 s on. */
async function heardCard({ language = "en", playMs = 3700 } = {}) {
  const c = await passing({ language });
  const heard = timedVoice(c, { playMs });
  c.window({ t: "text", id: "t1", text: ARCHIVE });
  await c.clock.flush();
  /** Past the sentence's end and the window's `played`, half a second later. */
  return Object.assign(c, { heard, toEnd: () => c.clock.advance(900 + playMs + 600) });
}

for (const [language, playMs, no] of [["en", 3700, "No"], ["fr", 4800, "Non"]]) {
  test(`[${language}] "${no}" just after the sentence ends sends nothing`, async () => {
    const c = await heardCard({ language, playMs });
    await c.toEnd();
    assert.equal(c.heard.length, 1);
    await c.clock.advance(2000);
    c.on().speechStart();
    c.on().words({ turn: 7, text: no });
    c.on().turnEnd({ turn: 7 });
    await c.clock.advance(30_000);
    assert.deepEqual(c.calls.rpc, []);
    assert.equal(c.done()[0].outcome, "not_sent");
  });
}

test("silence after the sentence sends the message once, 4 s after it was heard out", async () => {
  const c = await heardCard();
  assert.equal(c.cards().length, 1); // shown at once
  await c.toEnd(); // `played` 100 ms ago
  await c.clock.advance(3800);
  assert.equal(c.prompts().length, 0);
  await c.clock.advance(200);
  assert.equal(c.prompts().length, 1);
  await c.clock.advance(60_000);
  assert.equal(c.prompts().length, 1);
});

test("Don't send or End while the sentence is said or after it stop the message", async () => {
  for (const at of [2000, 7000]) {
    for (const stop of [(c) => c.window({ t: "dont_send", id: "p1" }), (c) => c.window({ t: "end" })]) {
      const c = await heardCard();
      await c.clock.advance(at);
      stop(c);
      await c.clock.advance(30_000);
      assert.deepEqual(c.calls.rpc, []);
      assert.equal(c.done()[0].outcome, "not_sent");
    }
  }
});

test("a sentence cut off by noise: the 4 s start at the cut", async () => {
  const c = await heardCard();
  await c.clock.advance(2000);
  c.on().speechStart();
  c.on().turnEnd({ turn: 7 });
  await c.clock.advance(3900);
  assert.equal(c.prompts().length, 0);
  await c.clock.advance(200);
  assert.equal(c.prompts().length, 1);
});

test("a sentence never played: the message goes once, 15 s after the card opened", async () => {
  const c = await passing();
  c.service.say = () => {};
  c.window({ t: "text", id: "t1", text: ARCHIVE });
  await c.clock.flush();
  await c.clock.advance(14_900);
  assert.equal(c.prompts().length, 0);
  await c.clock.advance(200);
  assert.equal(c.prompts().length, 1);
  await c.clock.advance(60_000);
  assert.equal(c.prompts().length, 1);
});

test("a request left at \"Which project?\" doesn't shorten a later one that starts the same way", async () => {
  const later = "Delete the drafts older than a week";
  const c = await passing({ choices: { "Delete the drafts": nothingDoes(), "never mind": { kind: "not_for_manta" }, [later]: nothingDoes("harbor") } });
  for (const words of ["Delete the drafts", "never mind", later]) await say(c, words);
  assert.equal(c.cards()[0].text, later);
});

test("a chat that can't be opened or isn't ready: not sent, and nothing went", async () => {
  for (const open of [{}, () => Promise.reject(new Error("down"))]) {
    const c = await passing({ rpcs: chat({ "agents:open-project-chat": open }) });
    await say(c, ARCHIVE);
    await c.clock.advance(20_000);
    assert.equal(c.done()[0].outcome, "failed");
    assert.equal(c.done()[0].message, "Not sent.");
    assert.equal(c.prompts().length, 0);
  }
});

test("a send not known to have gone after 10 s, or that failed: check the chat, never sent again", async () => {
  for (const prompt of [() => new Promise(() => {}), () => Promise.reject(new Error("down"))]) {
    const c = await passing({ rpcs: chat({ "opencode:prompt": prompt }) });
    await say(c, ARCHIVE);
    await c.clock.advance(15_000);
    assert.equal(c.done()[0].outcome, "failed");
    assert.equal(c.done()[0].message, "I don't know if it went. Check Harbor's chat.");
    await c.clock.advance(60_000);
    assert.equal(c.prompts().length, 1);
  }
});

test("a chat that opens only after the 10 s gets nothing", async () => {
  let open;
  const c = await passing({ rpcs: chat({ "agents:open-project-chat": () => new Promise((resolve) => (open = resolve)) }) });
  await say(c, ARCHIVE);
  await c.clock.advance(15_000);
  open({ sessionId: "ses_1" });
  await c.clock.advance(1000);
  assert.equal(c.prompts().length, 0);
});

test("a second request that needs a card replaces the first, which doesn't go", async () => {
  const c = await passing({ choices: { "Rename it": nothingDoes() } });
  await say(c, ARCHIVE);
  await say(c, "Rename it");
  await c.clock.advance(20_000);
  assert.deepEqual(c.done().map((m) => [m.id, m.outcome]), [["p1", "not_sent"], ["p2", "sent"]]);
  assert.deepEqual(c.prompts().map((p) => p.text), ["Rename it"]);
});

test("an unclear turn is logged with why, and no other turn", async () => {
  const c = replay({ harbor: "harbor", lantern: "lantern", projects: PROJECTS, choices: { q: question, hm: { kind: "unclear", question: "What should I do?", why: "no_call" } } });
  await start(c, screenOf(null));
  await say(c, "q");
  await say(c, "hm");
  const turns = c.calls.log.filter((e) => e.event === "turn");
  assert.deepEqual(turns.map((e) => e.why), [undefined, "no_call"]);
});

test("the window is read ahead while the command is chosen: of the project named, else the last talked about, else the one on screen", async () => {
  const ahead = [];
  const lookup = Object.assign(async () => ({ say: "Yes.", detail: "", found: true, stats: {} }), { ahead: (slug) => ahead.push(slug) });
  const c = fakeCall({ choices: { q: question, "has Nora replied in lantern": question }, lookup, projects: PROJECTS });
  await start(c, screenOf(null));
  await say(c, "has Nora replied in lantern");
  await say(c, "q");
  assert.deepEqual(ahead, ["lantern", "harbor"]);
});

test("a card that may not go yet touches nothing", async () => {
  let card;
  const rpc = [];
  const ctx = { talk: {}, words: ARCHIVE, turn: 1, projects: PROJECTS, screen: screenOf(null), t: textsFor("en"), rpc: async (channel) => rpc.push(channel), hold: (c) => (card = c) };
  await COMMANDS.find((c) => c.fallback).run(ctx, { project: "Harbor" });
  assert.deepEqual(await card.send(() => false), { outcome: "waiting" });
  assert.deepEqual(rpc, []);
});
