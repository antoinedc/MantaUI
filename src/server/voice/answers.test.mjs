// Questions answered by voice (spec §3, §4.5, §6, §10 promises 4, 6 and 7), through the desk. Made-up names and questions only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { command, fakeCall } from "./testKit.mjs";

const Q = { text: "Which layout for the header?", options: ["Centered (Recommended)", "Left aligned", "Split"] };
const question = ({ id = "q1", project = "harbor", askedAt = 10, text = Q.text, options = Q.options, multiple = false, state = "open" } = {}) =>
  ({ id, project, askedAt, state, questions: [{ question: text, options: options.map((label) => ({ label })), multiple }] });

const SHOW = "Show me Harbor's question.";
const choose = (option) => command("answer_question", { option });
const CHOICES = {
  [SHOW]: command("show_question", { project: "Harbor" }),
  "The second one.": choose("2"),
  "The first one.": choose("1"),
  "La deuxième.": choose("2"),
  "La première option.": choose("1"),
  "Go with your recommendation.": choose("recommended"),
  "Prends celle que tu recommandes.": choose("recommended"),
  "Vas-y avec ta recommandation.": choose("recommended"),
  "The third one.": choose("2"),
  "The one about the logo.": choose("2"),
  "No, the second one.": choose("2"),
  "Bye": command("end_call"),
  "Pizza tonight.": { kind: "not_for_manta" },
  "Hmm.": { kind: "unclear", question: "What should I do?" },
  "What's new?": command("whats_new"),
};

const lookupWith = (scrub) => Object.assign(async () => ({}), { scrub, ahead() {} });

/** A call where Harbor's question has just been shown. `world` is what the box holds; `sent` the answers that reached an engine. */
async function call({ questions = [question()], needs = {}, show = true, result, classify, choices = {}, ...over } = {}) {
  const world = { questions, needs, sent: [], read: null };
  const c = fakeCall({
    choices: { ...CHOICES, ...choices },
    rpcs: {
      "agents:needs-you": () => ({ questions: world.questions.filter((q) => q.state === "open"), ...world.needs }),
      "agents:question-get": async ({ id }) => {
        await world.read?.();
        return { question: world.questions.find((q) => q.id === id), closed: null };
      },
      "artifacts:ready": { counts: { byProject: {}, total: 0 } },
    },
    answers: {
      question: async (input) => {
        world.sent.push(input);
        return result?.(input) ?? { id: input.id };
      },
      itemWait: async (input) => {
        world.sent.push(input);
        return result?.(input) ?? { ok: true };
      },
    },
    classify,
    lookup: lookupWith(async (texts) => texts),
    ...over,
  });
  await c.hello();
  if (show) await c.say(SHOW);
  const of = (t) => c.sent.filter((m) => m.t === t);
  return { ...c, world, pending: () => of("pending"), done: () => of("pending_done") };
}

const answersOf = (c) => c.world.sent.map((s) => s.answers?.[0][0] ?? s.choice);

test("show_question shows the newest question of the named project in the window and says it", async () => {
  const c = await call({ questions: [question({ id: "q0", askedAt: 1, text: "Older?" }), question(), question({ id: "q2", project: "lantern", askedAt: 99 })] });
  assert.deepEqual(c.dos(), [{ name: "show_question", args: { id: "question:q1", project: "harbor" } }]);
  assert.deepEqual(c.spoken(), [Q.text]);
});

test("with no project named, the current one's question, else the box's newest; a named project with none says so", async () => {
  const choices = { "Show me the question.": command("show_question"), "And Bluebird's?": command("show_question", { project: "Bluebird" }) };
  const c = await call({ show: false, choices, questions: [question(), question({ id: "q2", project: "lantern", askedAt: 99 })] });
  await c.say("Show me the question.");
  assert.equal(c.dos()[0].args.id, "question:q2");
  const other = await call({ show: false, choices, questions: [question()] });
  other.window({ t: "screen", screen: { view: "project", project: "lantern", page: null } });
  await other.say("Show me the question.");
  assert.equal(other.dos()[0].args.id, "question:q1");
  await other.say("And Bluebird's?");
  assert.deepEqual(other.spoken().at(-1), "Bluebird has no question waiting.");
  assert.equal(other.dos().length, 1);
});

test("a question over 160 characters is said to be on screen", async () => {
  const c = await call({ questions: [question({ text: `${"Which way ".repeat(16)}?` })] });
  assert.deepEqual(c.spoken(), ["Harbor's question is on screen."]);
});

test("a permission and a chat's own question are shown, need a tap, and are never answered", async () => {
  for (const needs of [
    { chatPermissions: [{ id: "p1", project: "harbor", askedAt: 50 }] },
    { chatQuestions: [{ id: "c1", sessionId: "ses_9", question: "Send it?", askedAt: 50 }] },
  ]) {
    const c = await call({ questions: [], needs, show: false, choices: { "Show me the question.": command("show_question") } });
    await c.say("Show me the question.");
    assert.deepEqual(c.spoken(), ["This one needs a tap."]);
    assert.equal(c.dos()[0].name, "show_question");
    await c.say("The first one.");
    await c.clock.advance(10_000);
    assert.equal(c.pending().length, 0);
    assert.deepEqual(c.world.sent, []);
  }
});

test("a card with several answers to give needs a tap: no card of 4 s", async () => {
  const c = await call({ questions: [question({ multiple: true })] });
  await c.say("The first one.");
  assert.equal(c.spoken().at(-1), "This one needs a tap.");
  assert.equal(c.pending().length, 0);
});

test("the answer is shown for 4 s, then sent once with the box's own word, and said", async () => {
  const c = await call();
  await c.say("The second one.");
  assert.deepEqual(c.pending(), [{ t: "pending", id: "p1", title: "Harbor", text: "Left aligned", ms: 4000 }]);
  await c.clock.advance(3999);
  assert.deepEqual(c.world.sent, []);
  await c.clock.advance(1);
  assert.deepEqual(c.world.sent, [{ id: "q1", answers: [["Left aligned"]], via: "voice-call" }]);
  assert.equal(c.done().at(-1).outcome, "sent");
  assert.equal(c.spoken().at(-1), "Answered.");
  await c.clock.advance(20_000);
  assert.equal(c.world.sent.length, 1);
});

test("Don't send at 3.9 s sends nothing", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.clock.advance(3900);
  c.window({ t: "dont_send", id: "p1" });
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
  assert.deepEqual(c.done(), [{ t: "pending_done", id: "p1", outcome: "not_sent" }]);
});

for (const words of ["No.", "Non.", "Stop.", "Don't send.", "N'envoie pas."]) {
  test(`"${words}" during the hold sends nothing and says the question is still open`, async () => {
    const c = await call();
    await c.say("The second one.");
    await c.say(words);
    await c.clock.advance(10_000);
    assert.deepEqual(c.world.sent, []);
    assert.equal(c.done().at(-1).outcome, "not_sent");
    assert.equal(c.spoken().at(-1), "Not sent. The question is still open.");
  });
}

test("the call ending during the hold sends nothing: bye, the window closed, the box stopping", async () => {
  // [how it ends, whether the window is still there to be told]
  for (const [end, told] of [[(c) => c.say("Bye"), true], [(c) => c.call.gone(), false], [(c) => c.call.end("box_stopping"), true], [(c) => c.window({ t: "end" }), true]]) {
    const c = await call({ autoSay: true });
    await c.say("The second one.");
    await end(c);
    await c.clock.advance(20_000);
    assert.deepEqual(c.world.sent, []);
    assert.equal(c.done().at(-1)?.outcome, told ? "not_sent" : undefined);
  }
});

test("another answer during the hold replaces the first: one send, the second answer", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.clock.advance(3000);
  await c.say("The first one.");
  await c.clock.advance(3999);
  assert.deepEqual(c.world.sent, []);
  await c.clock.advance(1);
  assert.deepEqual(answersOf(c), ["Centered (Recommended)"]);
});

test("an answer that is asked back stops the held one", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.say("The one about the logo.");
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.done().at(-1).outcome, "not_sent");
});

test("he starts speaking at 3.9 s: nothing goes until his words are understood, and talk with someone else drops the answer", async () => {
  let understood;
  const c = await call({ choices: { "Pizza tonight.": () => new Promise((r) => (understood = r)) } });
  await c.say("The second one.");
  await c.clock.advance(3900);
  c.on().speechStart();
  await c.clock.advance(2000);
  assert.deepEqual(c.world.sent, []);
  c.on().words({ turn: 90, text: "Pizza tonight." });
  c.on().turnEnd({ turn: 90 });
  await c.clock.advance(2000);
  assert.deepEqual(c.world.sent, []);
  understood({ kind: "not_for_manta" });
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
  assert.deepEqual(c.done(), [{ t: "pending_done", id: "p1", outcome: "not_sent" }]);
});

test("noise at 3.9 s delays the send only until it ends; words not understood stop it", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.clock.advance(3900);
  c.on().speechStart();
  await c.clock.advance(500);
  assert.deepEqual(c.world.sent, []);
  c.on().turnEnd({ turn: 91 });
  await c.clock.advance(1);
  assert.equal(c.world.sent.length, 1);
  const unclear = await call();
  await unclear.say("The second one.");
  await unclear.say("Hmm.");
  await unclear.clock.advance(10_000);
  assert.deepEqual(unclear.world.sent, []);
});

test("answered elsewhere during the hold: it says so and sends nothing", async () => {
  const c = await call();
  await c.say("The second one.");
  c.world.questions[0].state = "answered";
  await c.clock.advance(4000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.spoken().at(-1), "That one is already answered.");
  assert.equal(c.done().at(-1).outcome, "failed");
});

test("the same answer never goes twice", async () => {
  const c = await call();
  await c.say("The second one.");
  await c.say("The second one.");
  await c.clock.advance(10_000);
  await c.say("The second one.");
  await c.clock.advance(10_000);
  assert.equal(c.world.sent.length, 1);
  assert.equal(c.spoken().at(-1), "That one is already answered.");
});

test("promise 7: an answer the engine locks is not sent; it says it needs a tap and shows its card", async () => {
  const c = await call({ result: () => ({ ok: false, code: "CONFIRM_REQUIRED" }) });
  await c.say("The first one.");
  await c.clock.advance(4000);
  assert.equal(c.done().at(-1).outcome, "needs_tap");
  assert.equal(c.spoken().at(-1), "This one needs a tap.");
  assert.equal(c.dos().filter((d) => d.name === "show_question").length, 2);
});

test("the classification runs in the background, and unfinished it means a tap with nothing sent", async () => {
  const asked = [];
  const c = await call({ classify: (id) => (asked.push(id), new Promise(() => {})) });
  assert.deepEqual(asked, ["q1"]);
  await c.say("The second one.");
  await c.clock.advance(4000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.done().at(-1).outcome, "needs_tap");
});

test("a tracker's question is answered with the option's value; one the box says moved on is already answered", async () => {
  const wait = { waitId: "itm_1", holdSeq: 3, project: "harbor", since: 5, question: "Keep it or drop it?", options: ["Keep", "Drop"], optionValues: ["keep", "drop"], recommended: "Keep" };
  const c = await call({ questions: [], needs: { itemWaits: [wait] } });
  await c.say("Go with your recommendation.");
  await c.clock.advance(4000);
  assert.deepEqual(c.world.sent, [{ waitId: "itm_1", holdSeq: 3, choice: "keep", via: "voice-call" }]);
  const stale = await call({ questions: [], needs: { itemWaits: [wait] }, result: () => ({ ok: false, code: "STALE", error: "Already settled" }) });
  await stale.say("The second one.");
  await stale.clock.advance(4000);
  assert.equal(stale.spoken().at(-1), "That one is already answered.");
});

test("promise 4: the recommendation goes when there is one, in English and French, and is asked for when there is none", async () => {
  for (const words of ["Go with your recommendation.", "Prends celle que tu recommandes.", "Vas-y avec ta recommandation."]) {
    const c = await call({ language: words.startsWith("Go") ? "en" : "fr" });
    await c.say(words);
    await c.clock.advance(4000);
    assert.deepEqual(answersOf(c), ["Centered (Recommended)"], words);
    const none = await call({ questions: [question({ options: ["Centered", "Left aligned", "Split"] })], language: words.startsWith("Go") ? "en" : "fr" });
    await none.say(words);
    await none.clock.advance(10_000);
    assert.deepEqual(none.world.sent, [], words);
    assert.equal(
      none.spoken().at(-1),
      words.startsWith("Go") ? "That question has no recommended option. Which one: Centered, Left aligned or Split?" : "Cette question n'a pas d'option recommandée. Laquelle : Centered, Left aligned ou Split ?",
    );
  }
});

test("French places are heard: la deuxième, la première option", async () => {
  for (const [words, sent] of [["La deuxième.", "Left aligned"], ["La première option.", "Centered (Recommended)"]]) {
    const c = await call({ language: "fr" });
    await c.say(words);
    await c.clock.advance(4000);
    assert.deepEqual(answersOf(c), [sent], words);
  }
});

test("a number that isn't the model's, a description and a no with an answer are asked back", async () => {
  for (const words of ["The third one.", "The one about the logo.", "No, the second one."]) {
    const c = await call();
    await c.say(words);
    await c.clock.advance(10_000);
    assert.deepEqual(c.world.sent, [], words);
    assert.equal(c.pending().length, 0, words);
    assert.equal(c.spoken().at(-1), "Which one?", words);
  }
});

test("a description the model takes for the recommendation is asked back", async () => {
  const c = await call({ choices: { "The one about the logo.": choose("recommended") } });
  await c.say("The one about the logo.");
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.spoken().at(-1), "Which one?");
});

test("an answer before any question was shown shows it first and asks which one", async () => {
  const c = await call({ show: false });
  await c.say("The second one.");
  assert.equal(c.dos()[0].name, "show_question");
  assert.equal(c.spoken().at(-1), `${Q.text} Which one?`);
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
});

test("news waits while an answer is held", async () => {
  const c = await call();
  await c.say("The second one.");
  const heard = c.call.offer({ title: "Notification", body: "The copy finished." }, { signal: new AbortController().signal, project: async () => null, madeUpTitle: true });
  await c.clock.advance(3999);
  assert.equal(c.spoken().includes("The copy finished."), false);
  await c.clock.advance(1);
  assert.equal(await heard, true);
  assert.deepEqual(c.spoken().slice(-2), ["Answered.", "The copy finished."]);
});

test("a private detail in a question reaches neither the voice nor the chooser; the card shows the real text", async () => {
  const scrub = async (texts) => texts.map((t) => t.replaceAll("zoe@example.test", "[e-mail]"));
  const lookup = lookupWith(scrub);
  const c = await call({ lookup, questions: [question({ text: "Write to zoe@example.test?", options: ["Ask zoe@example.test", "Wait"] })] });
  await c.say("The first one.");
  assert.equal(c.spoken()[0], "Write to [e-mail]?");
  assert.equal(JSON.stringify([c.spoken(), c.calls.choose.at(-1).shown, c.calls.choose.at(-1).history]).includes("zoe@"), false);
  assert.equal(c.pending()[0].text, "Ask zoe@example.test");
});

test("a window that doesn't show the card: nothing is kept to answer", async () => {
  const c = await call({ autoDid: false });
  await c.clock.advance(5000);
  assert.equal(c.spoken().at(-1), "I couldn't open it.");
});

// ---------- a question or a remark about an option is not choosing it ----------

const ABOUT_AN_OPTION = [
  ["What do you recommend?", "recommended"],
  ["Tu recommandes laquelle ?", "recommended"],
  ["Que recommandes-tu", "recommended"],
  ["Tu recommandes", "recommended"],
  ["Alors tu recommandes celle-là", "recommended"],
  ["Vous conseillez", "recommended"],
  ["You recommend that", "recommended"],
  ["So you recommend that one", "recommended"],
  ["Qu'est-ce que tu me conseilles ?", "recommended"],
  ["Qu'est-ce que tu me conseilles", "recommended"],
  ["Pourquoi tu recommandes celle-là ?", "recommended"],
  ["The first one is wrong", "1"],
  ["La première est nulle", "1"],
  ["C'est quoi la deuxième ?", "2"],
  ["Explique-moi la deuxième option", "2"],
  ["La deuxième question", "2"],
  ["Celle avec deux colonnes", "2"],
  ["Dans deux semaines", "2"],
  ["La deuxième, attends", "2"],
  ["The second one, wait", "2"],
  ["The second one?", "2"],
  ["Une seconde", "2"],
  ["One second.", "2"],
];
const CHOOSING = [
  ["La deuxième", "2", "Left aligned"],
  ["La seconde", "2", "Left aligned"],
  ["La première option", "1", "Centered (Recommended)"],
  ["Je prends la deuxième", "2", "Left aligned"],
  ["Option deux", "2", "Left aligned"],
  ["On part sur la troisième", "3", "Split"],
  ["C'est la dernière", "3", "Split"],
  ["Go with your recommendation", "recommended", "Centered (Recommended)"],
  ["Go with your recommended option.", "recommended", "Centered (Recommended)"],
  ["Prends celle que tu recommandes", "recommended", "Centered (Recommended)"],
  ["The one you recommend", "recommended", "Centered (Recommended)"],
  ["Prends ta recommandation.", "recommended", "Centered (Recommended)"],
  ["Vas-y avec ta recommandation", "recommended", "Centered (Recommended)"],
  ["Answer the question with the second option.", "2", "Left aligned"],
  ["Réponds avec la deuxième option.", "2", "Left aligned"],
  ["Oui, la deuxième s'il te plaît", "2", "Left aligned"],
];

test("a question or a remark about an option sends nothing and asks which one, whatever the model chose", async () => {
  for (const [words, option] of ABOUT_AN_OPTION) {
    const c = await call({ choices: { [words]: choose(option) } });
    await c.say(words);
    await c.clock.advance(10_000);
    assert.deepEqual(c.world.sent, [], words);
    assert.equal(c.pending().length, 0, words);
  }
});

test("plain choosing words still send the option they name", async () => {
  for (const [words, option, sent] of CHOOSING) {
    const c = await call({ choices: { [words]: choose(option) } });
    await c.say(words);
    await c.clock.advance(4000);
    assert.deepEqual(answersOf(c), [sent], words);
  }
});

// ---------- taking it back during the 4 s ----------

const TAKEN_BACK = [
  ["Hold on", { kind: "not_for_manta" }],
  ["Attend", { kind: "not_for_manta" }],
  ["Une seconde", { kind: "not_for_manta" }],
  ["Oups", { kind: "not_for_manta" }],
  ["Je me suis trompé", { kind: "not_for_manta" }],
  ["Wrong one", { kind: "not_for_manta" }],
  ["Je veux changer ma réponse", { kind: "no_such_command", wanted: "changer ta réponse" }],
  ["Reviens en arrière", command("go_back")],
  ["Tais-toi", command("stop_talking")],
  ["C'est bon ?", { kind: "not_for_manta" }],
  ["C'est bon, merci", { kind: "not_for_manta" }],
];

test("words that are neither a clear yes nor another command drop the held answer, and the card says so", async () => {
  for (const [words, choice] of TAKEN_BACK) {
    const c = await call({ choices: { [words]: choice } });
    await c.say("The second one.");
    await c.say(words);
    await c.clock.advance(10_000);
    assert.deepEqual(c.world.sent, [], words);
    assert.deepEqual(c.done()[0], { t: "pending_done", id: "p1", outcome: "not_sent" }, words);
    // what no command does gets a card of its own, for a message, which takes the answer's place
    const cards = choice.kind === "no_such_command" ? ["answer", "message"] : ["answer"];
    assert.deepEqual(c.pending().map((m) => m.kind ?? "answer"), cards, words);
  }
});

test("a clear yes or another command lets the held answer go, once", async () => {
  for (const [words, choice, language] of [
    ["Oui", { kind: "not_for_manta" }, "fr"],
    ["Oui", choose("2"), "fr"],
    ["Vas-y", { kind: "unclear", question: "Quoi ?" }, "fr"],
    ["C'est bon", { kind: "not_for_manta" }, "fr"],
    ["What's new?", command("whats_new"), "en"],
  ]) {
    const c = await call({ choices: { [words]: choice }, language });
    await c.say("The second one.");
    await c.say(words);
    await c.clock.advance(20_000);
    assert.deepEqual(answersOf(c), ["Left aligned"], `${words} ${choice.name ?? choice.kind}`);
    assert.equal(c.done().at(-1).outcome, "sent", words);
    assert.equal(c.spoken().includes("Which one?") || c.spoken().includes("Quoi ?"), false, words);
  }
});

test("an answer put on hold while his words were being chosen is dropped by them too", async () => {
  let understood;
  let read;
  const c = await call({ choices: { "Oups": () => new Promise((r) => (understood = r)) } });
  c.world.read = () => new Promise((r) => (read = r));
  await c.say("The second one."); // its command is still reading the question
  await c.say("Oups");
  c.world.read = null;
  read();
  await c.clock.flush();
  assert.equal(c.pending().length, 1);
  understood({ kind: "not_for_manta" });
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.done().at(-1).outcome, "not_sent");
});

// ---------- the question shown, and moving elsewhere ----------

const NOTES = [1, 2, 3].map((n) => ({ n, text: `Note ${n}`, sent: false }));
const pageOf = (project, id, current = null) => ({ view: "page", project, page: { id, title: "Login", current, notes: NOTES } });

test("a move to another view, project or page forgets the question shown: it is shown again and asked about", async () => {
  for (const [from, to] of [
    [{ view: "home", project: null, page: null }, pageOf("lantern", "a2")],
    [{ view: "home", project: null, page: null }, { view: "conversation", project: "harbor", page: null }],
    [{ view: "project", project: "harbor", page: null }, { view: "project", project: "lantern", page: null }],
    [pageOf("harbor", "a1"), pageOf("harbor", "a2")],
  ]) {
    const c = await call({ show: false });
    c.window({ t: "screen", screen: from });
    await c.say(SHOW);
    c.window({ t: "screen", screen: to });
    await c.say("La deuxième.");
    await c.clock.advance(10_000);
    const where = JSON.stringify([from, to]);
    assert.deepEqual(c.world.sent, [], where);
    assert.equal(c.calls.choose.at(-1).shown, null, where);
    assert.equal(c.spoken().at(-1), `${Q.text} Which one?`, where);
  }
});

test("opening a note is not a move, and an answer already on hold is not affected by one", async () => {
  const c = await call({ show: false });
  c.window({ t: "screen", screen: pageOf("harbor", "a1") });
  await c.say(SHOW);
  c.window({ t: "screen", screen: pageOf("harbor", "a1", 2) });
  await c.say("La deuxième.");
  assert.equal(c.pending().length, 1);
  c.window({ t: "screen", screen: pageOf("lantern", "a9") });
  await c.clock.advance(4000);
  assert.deepEqual(answersOf(c), ["Left aligned"]);
});

// ---------- the answer stays stoppable while the box reads whether the question is open ----------

/** A call whose answer's 4 s are over and whose read of the question hasn't come back. */
async function reading(over) {
  const c = await call(over);
  await c.say("The second one.");
  let release;
  c.world.read = () => new Promise((r) => (release = r));
  await c.clock.advance(4100);
  assert.deepEqual(c.world.sent, []);
  return {
    ...c,
    async answered() {
      c.world.read = null;
      release();
      await c.clock.advance(1);
    },
  };
}

test("Don't send or \"non\" during a slow read sends nothing, and the card says Not sent", async () => {
  for (const stop of [(c) => c.window({ t: "dont_send", id: "p1" }), (c) => c.say("Non.")]) {
    const c = await reading();
    await stop(c);
    await c.answered();
    await c.clock.advance(10_000);
    assert.deepEqual(c.world.sent, []);
    assert.deepEqual(c.done(), [{ t: "pending_done", id: "p1", outcome: "not_sent" }]);
    assert.equal(c.spoken().includes("Answered."), false);
  }
});

test("speech that starts during the read is understood first: words drop the answer, noise only delays it", async () => {
  const c = await reading({ choices: { "Oups": { kind: "not_for_manta" } } });
  c.on().speechStart();
  await c.answered();
  assert.deepEqual(c.world.sent, []);
  c.on().words({ turn: 70, text: "Oups" });
  c.on().turnEnd({ turn: 70 });
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
  assert.equal(c.done().at(-1).outcome, "not_sent");

  const noise = await reading();
  noise.on().speechStart();
  await noise.answered();
  assert.deepEqual(noise.world.sent, []);
  noise.on().turnEnd({ turn: 71 });
  await noise.clock.advance(1);
  assert.deepEqual(answersOf(noise), ["Left aligned"]);
  assert.deepEqual(noise.done(), [{ t: "pending_done", id: "p1", outcome: "sent", message: "Answered." }]);
});

test("the call ending during the read sends nothing", async () => {
  const c = await reading();
  c.window({ t: "end" });
  await c.answered();
  await c.clock.advance(10_000);
  assert.deepEqual(c.world.sent, []);
});

// ---------- a recorded action needs no second classification ----------

test("a question whose action is already recorded answers without waiting for the classification; with none it needs a tap", async () => {
  const asked = [];
  const never = (id) => (asked.push(id), new Promise(() => {}));
  const c = await call({ classify: never, questions: [{ ...question(), act: { kind: "product", confirm: false } }] });
  await c.say("The second one.");
  await c.clock.advance(4000);
  assert.deepEqual(answersOf(c), ["Left aligned"]);
  assert.deepEqual(asked, []);
  const none = await call({ classify: never, questions: [{ ...question(), act: { kind: null, confirm: true } }] });
  await none.say("The second one.");
  await none.clock.advance(4000);
  assert.deepEqual(none.world.sent, []);
  assert.equal(none.done().at(-1).outcome, "needs_tap");
});
