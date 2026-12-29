// The replay of spec 2026-12-27-voice-project-questions.md §6: whole calls, the real desk, commands, checks and lookup, with a fake chooser,
// fake readers and a fake writer. Nothing reaches Meta or a model. Made-up names only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLookup } from "./lookup.mjs";
import { fakeCall } from "./testKit.mjs";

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

test("the bar shows up to 1,200 characters, what is spoken stays within the 400 of an answer", async () => {
  const lookup = async () => ({ say: "a ".repeat(250), detail: "b ".repeat(600), found: true, stats: {} });
  const c = fakeCall({ choices: { q: question }, lookup, projects: PROJECTS });
  await start(c, screenOf(null));
  await say(c, "q");
  assert.ok(spoken(c)[0].length > 380 && spoken(c)[0].length <= 400);
  const shown = c.sent.find((m) => m.t === "said").text;
  assert.ok(shown.length > 1100 && shown.length <= 1200, String(shown.length));
});

/** A lookup that answers only when told to; `signals` keeps what each was given. */
function slow() {
  const signals = [];
  const answers = [];
  const lookup = (a) => new Promise((resolve) => {
    signals.push(a.signal);
    a.stats.gatherMs = 900;
    answers.push(() => resolve({ say: `answer ${answers.length}`, detail: "", found: true, stats: {} }));
  });
  return { lookup, signals, answers };
}

test("after 400 ms it says it is checking; after 15 s it gives up, and a late answer is never said", async () => {
  const s = slow();
  const c = fakeCall({ choices: { q: question }, lookup: s.lookup, projects: PROJECTS });
  await start(c, screenOf(null));
  await say(c, "q");
  await c.clock.advance(400);
  assert.deepEqual(spoken(c), ["Let me check."]);
  await c.clock.advance(15_000);
  const fillers = ["Still looking.", "It's slow, I'm still on it."];
  const lines = () => spoken(c).filter((x) => !fillers.includes(x));
  assert.deepEqual(lines(), ["Let me check.", "That's taking too long. Ask me again in a moment."]);
  assert.equal(s.signals[0].aborted, true);
  s.answers[0]();
  await c.clock.advance(100);
  assert.equal(lines().length, 2);
  assert.deepEqual(c.calls.log.filter((e) => e.event === "lookup").map((e) => [e.result, e.gatherMs]), [["too_slow", 900]]); // how far it got
});

test("a newer question drops the one before it", async () => {
  const s = slow();
  const c = fakeCall({ choices: { q: question, r: question }, lookup: s.lookup, projects: PROJECTS });
  await start(c, screenOf(null));
  await say(c, "q");
  await c.clock.advance(400);
  await say(c, "r");
  await c.clock.advance(400);
  assert.equal(s.signals[0].aborted, true);
  s.answers[1]();
  s.answers[0]();
  await c.clock.advance(100);
  assert.deepEqual(spoken(c).filter((x) => x.startsWith("answer") || x.includes("answer ")), ["answer 2"]);
});

test("the end of the call aborts the lookup", async () => {
  const s = slow();
  const c = fakeCall({ choices: { q: question }, lookup: s.lookup, projects: PROJECTS });
  await start(c, screenOf(null));
  await say(c, "q");
  c.call.text(JSON.stringify({ t: "end" }));
  await c.clock.flush();
  assert.equal(s.signals[0].aborted, true);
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
