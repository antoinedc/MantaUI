// Notes on a page by voice (brief D): the three window commands, what the box says of them, and what of a note's text leaves the box.
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMANDS } from "./commands.mjs";
import { createLookup } from "./lookup.mjs";
import { command, fakeCall } from "./testKit.mjs";

// The real removal code, over a fake list of stored secrets.
const redactor = { redact: async (text) => ({ text: text.split("hunter2-made-up").join("[secret]"), unavailable: false }) };
const lookup = createLookup({ redactor: async () => redactor });

const note = (n, over = {}) => ({ n, text: `note ${n}`, sent: false, ...over });
const page = ({ notes = [note(1), note(2), note(3)], current = null, id = "art_1" } = {}) => ({ view: "page", project: "harbor", page: { id, title: "Login page", current, notes } });
const send = (which) => command("send_notes", { which });

/** A call on a page whose window answers each command with `did(name, args)`. */
async function onPage(choices, { screen = page(), did = () => ({ ok: true, data: {} }), ...options } = {}) {
  const c = fakeCall({ choices, autoDid: false, lookup, redactor: async () => redactor, ...options });
  const answered = new Set();
  const settle = async () => {
    for (const msg of c.sent) {
      if (msg.t !== "do" || answered.has(msg.id)) continue;
      const answer = did(msg.name, msg.args);
      answered.add(msg.id);
      if (answer) c.window({ t: "did", id: msg.id, ...answer });
    }
    await c.clock.flush();
    await c.clock.flush();
  };
  await c.hello(screen);
  const say = c.say;
  c.say = async (words) => {
    await say(words);
    await settle();
  };
  return c;
}

test("the three note commands are offered, and only send_notes is one that sends", () => {
  const mine = Object.fromEntries(COMMANDS.map((c) => [c.name, c]));
  for (const name of ["show_note", "leave_note", "send_notes"]) assert.equal(mine[name].runs, "window", name);
  assert.deepEqual(["show_note", "leave_note", "send_notes"].map((n) => mine[n].sends), [false, false, true]);
});

test("show_note says the note the window opened", async () => {
  const c = await onPage({ "What's the last one?": command("show_note", { which: "last" }) }, { screen: page({ current: 1 }), did: () => ({ ok: true, data: { n: 3, text: "Add more space under the header" } }) });
  await c.say("What's the last one?");
  assert.deepEqual(c.dos(), [{ name: "show_note", args: { which: "last" } }]);
  assert.deepEqual(c.spoken(), ["Add more space under the header"]);
});

test("show_note says there is no such note, no next one, or none at all", async () => {
  let code = "not_found";
  const c = await onPage(
    { five: command("show_note", { which: "5" }), next: command("show_note", { which: "next" }), first: command("show_note", { which: "first" }) },
    { did: () => ({ ok: false, code, message: "why" }) },
  );
  await c.say("five");
  await c.say("next");
  code = "nothing_there";
  await c.say("first");
  assert.deepEqual(c.spoken(), ["There's no note 5.", "There's no next note.", "There are no notes on this page."]);
});

test("a note command with no page open says so and asks the window nothing", async () => {
  const c = await onPage({ "leave a note hello": command("leave_note", { text: "hello" }), "send the notes": send("all"), "first": command("show_note", { which: "first" }) }, { screen: { view: "home", project: null, page: null } });
  await c.say("leave a note hello");
  await c.say("send the notes");
  await c.say("first");
  assert.deepEqual(c.dos(), []);
  assert.deepEqual(c.spoken(), ["There's no page open.", "There's no page open.", "There's no page open."]);
});

test("a note just left is the one 'send it' sends, on that page only", async () => {
  const choices = { "leave a note the logo is off": command("leave_note", { text: "the logo is off" }), "send the note": send("this") };
  const did = (name) => ({ ok: true, data: name === "leave_note" ? { n: 4 } : { count: 1 } });
  const c = await onPage(choices, { did });
  await c.say("leave a note the logo is off");
  await c.say("send the note");
  assert.deepEqual(c.dos(), [{ name: "leave_note", args: { text: "the logo is off" } }, { name: "send_notes", args: { which: [4] } }]);
  assert.deepEqual(c.spoken(), ["On it. Note added.", "Sure. Note sent."]);
  // once sent it is no longer "the one just left": with several drafts he is asked
  await c.say("send the note");
  assert.equal(c.dos().length, 2);
  assert.equal(c.spoken().at(-1), "Which note? You have three.");

  const other = await onPage(choices, { did });
  await other.say("leave a note the logo is off");
  other.window({ t: "screen", screen: page({ id: "art_2" }) });
  await other.say("send the note");
  assert.equal(other.dos().length, 1);
  assert.equal(other.spoken().at(-1), "Which note? You have three.");
});

test("'send the note' with three drafts asks which and sends nothing; the open note, or the only draft, is sent", async () => {
  const c = await onPage({ "send the note": send("this") });
  await c.say("send the note");
  assert.deepEqual(c.dos(), []);
  assert.deepEqual(c.spoken(), ["Which note? You have three."]);
  const open = await onPage({ "send this note": send("this") }, { screen: page({ current: 2 }) });
  await open.say("send this note");
  assert.deepEqual(open.dos(), [{ name: "send_notes", args: { which: [2] } }]);
  const only = await onPage({ "send it": send("this") }, { screen: page({ notes: [note(1, { sent: true }), note(2)] }) });
  await only.say("send it");
  assert.deepEqual(only.dos(), [{ name: "send_notes", args: { which: [2] } }]);
  const none = await onPage({ "send it": send("this") }, { screen: page({ notes: [] }) });
  await none.say("send it");
  assert.deepEqual(none.dos(), []);
  assert.deepEqual(none.spoken(), ["There's no note to send."]);
});

test("'clear all the notes' and 'don't send the notes' send and remove nothing", async () => {
  const c = await onPage({ "Clear all the notes": { kind: "no_such_command", wanted: "clear notes" }, "Don't send the notes": send("all") });
  await c.say("Clear all the notes");
  await c.say("Don't send the notes");
  assert.deepEqual(c.dos(), []);
  assert.deepEqual(c.spoken(), ["I can't do that myself. I'm passing it to Harbor's chat.", "Should I send that or not?"]);
  // the card for the first is taken back by the second
  assert.deepEqual(c.sent.filter((m) => m.t === "pending_done").map((m) => m.outcome), ["not_sent"]);
});

test("send_notes names exactly the notes asked for, and says how many went", async () => {
  const c = await onPage({ "send notes one and three": send("1, 3"), "send all of them": send("all") }, { did: (_name, { which }) => ({ ok: true, data: { count: which === "all" ? 3 : which.length } }) });
  await c.say("send notes one and three");
  await c.say("send all of them");
  assert.deepEqual(c.dos().map((d) => d.args.which), [[1, 3], "all"]);
  assert.deepEqual(c.spoken(), ["On it. Two notes sent.", "Sure. Three notes sent."]);
});

test("a failed send says so with the reason; no answer is never a success", async () => {
  let answer = { ok: false, code: "failed", message: "Couldn't send — the box is offline" };
  const c = await onPage({ "send all of them": send("all") }, { did: () => answer });
  await c.say("send all of them");
  assert.deepEqual(c.spoken(), ["It didn't go. Nothing was marked as sent."]);
  assert.deepEqual(c.said(), ["It didn't go. Nothing was marked as sent. Couldn't send — the box is offline"]);
  answer = null;
  await c.say("send all of them");
  await c.clock.advance(30_000);
  assert.equal(c.spoken().at(-1), "I don't know if it went. Check the page.");
});

test("an unfinished note in the editor is said, not overwritten or sent", async () => {
  const c = await onPage({ "send all of them": send("all"), next: command("show_note", { which: "next" }) }, { did: () => ({ ok: false, code: "ambiguous", message: "why" }) });
  await c.say("send all of them");
  await c.say("next");
  assert.deepEqual(c.spoken(), ["The note you're writing isn't added yet.", "The note you're writing isn't added yet."]);
});

test("e-mails, numbers and secrets never reach spoken text or the chooser; his words are passed unchanged", async () => {
  const private_ = "Mail jo@cedar.example or call 06 12 34 56 78, password hunter2-made-up";
  const c = await onPage(
    { "show me the first note": command("show_note", { which: "first" }), [`leave a note ${private_}`]: command("leave_note", { text: private_ }) },
    { screen: page({ notes: [note(1, { text: private_ })] }), did: (name) => ({ ok: true, data: name === "show_note" ? { n: 1, text: private_ } : { n: 2 } }) },
  );
  await c.say("show me the first note");
  const sentToChooser = c.calls.choose[0].screen.page.notes[0].text;
  for (const text of [sentToChooser, c.spoken().at(-1)]) assert.doesNotMatch(text, /cedar\.example|34 56|hunter2/);
  assert.match(c.spoken().at(-1), /^Mail /);
  await c.say(`leave a note ${private_}`);
  assert.equal(c.dos().at(-1).args.text, private_);
});

test("when secrets can't be checked, a note is neither read out nor put in the chooser's request", async () => {
  const blind = createLookup({ redactor: async () => ({ redact: async () => ({ unavailable: true }) }) });
  const c = await onPage({ "first": command("show_note", { which: "first" }) }, { lookup: blind, did: () => ({ ok: true, data: { n: 1, text: "note 1" } }) });
  await c.say("first");
  assert.equal(c.calls.choose[0].screen.page.notes[0].text, "");
  assert.deepEqual(c.spoken(), ["I can't read that note out. It's on screen."]);
});

test("a French call answers in French", async () => {
  const c = await onPage(
    { "montre la première": command("show_note", { which: "9" }), "ajoute une note le titre est petit": command("leave_note", { text: "le titre est petit" }), "envoie la note": send("this") },
    { language: "fr", did: (name) => (name === "show_note" ? { ok: false, code: "not_found", message: "non" } : { ok: true, data: name === "leave_note" ? { n: 4 } : { count: 1 } }) },
  );
  await c.say("montre la première");
  await c.say("ajoute une note le titre est petit");
  await c.say("envoie la note");
  assert.deepEqual(c.spoken(), ["Il n'y a pas de note 9.", "D'accord. Note ajoutée.", "Ça marche. Note envoyée."]);
});

// ---- a note is sent only when his words, the open note or the note just left single it out (owner review, 2026-12-28) ----

/** What one request does: the `which` the window is asked to send (null: nothing), and what was said. */
async function sends(words, which, { current = null, notes, language } = {}) {
  const c = await onPage({ [words]: send(which) }, { screen: page({ current, ...(notes ? { notes } : {}) }), language });
  await c.say(words);
  return { sent: c.dos()[0]?.args.which ?? null, said: c.spoken().at(-1) };
}

test("a note number he didn't say, or anything that isn't a plain list, is asked about and nothing is sent", async () => {
  const rows = [
    ["send the note", "2"],
    ["envoie la note", "3"],
    ["send this one", "1"],
    ["send the last one", "this", 1],
    ["send note three", "this", 1],
    ["send all except note two", "all except 2"],
    ["send all except note two", "2"],
    ["send all the notes except the second", "all"],
    ["envoie toutes les notes sauf la deux", "all"],
    ["send notes one to three", "1-3"],
    ["send notes one to three", "1, 3"],
    ["send notes 1-3", "1, 3"],
    ["send the first two notes", "this", 1],
    ["send both notes", "all"],
    ["send the next one", "this", 1],
    ["send one", "1"],
    ["send note two", "3"],
    ["send notes one and three", "1"],
    ["send them, note two", "all"],
  ];
  for (const [words, which, current = null] of rows) {
    assert.deepEqual(await sends(words, which, { current }), { sent: null, said: "Which note? You have three." }, `${words} → ${which}`);
  }
});

test("the notes his words name are sent, in English and French", async () => {
  const rows = [
    ["send note two", "2", [2]],
    ["send note 2", "2", [2]],
    ["send the second one", "2", [2]],
    ["envoie la deuxième", "2", [2]],
    ["envoie la deux", "2", [2]],
    ["envoie la une", "1", [1]],
    ["send the last one", "3", [3]],
    ["envoie la dernière", "3", [3]],
    ["send notes one and three", "1, 3", [1, 3]],
    ["envoie les notes un et trois", "1,3", [1, 3]],
    ["send all three", "all", "all"],
    ["envoie les trois", "all", "all"],
    ["send this note", "2", [2], 2],
    ["send the last one", "this", [3], 3],
    ["send the second one", "this", [2], 2],
  ];
  for (const [words, which, expected, current = null] of rows) {
    assert.deepEqual((await sends(words, which, { current })).sent, expected, `${words} → ${which}`);
  }
});

test("after 'Which note?' his answer sends that note, and another number from the model asks again", async () => {
  const rows = [
    ["two", "2", [2]], ["one", "1", [1]], ["the second one", "2", [2]], ["la deuxième", "2", [2]], ["la une", "1", [1]],
    ["the last one", "3", [3]], ["the last", "3", [3]], ["one and three", "1, 3", [1, 3]], ["two", "3", null],
  ];
  for (const [answer, which, expected] of rows) {
    const c = await onPage({ "send the note": send("this"), [answer]: send(which) });
    await c.say("send the note");
    await c.say(answer);
    assert.deepEqual(c.dos()[0]?.args.which ?? null, expected, `${answer} → ${which}`);
  }
});

test("the note just left is 'it' until he opens another one", async () => {
  const choices = { "leave a note the logo is off": command("leave_note", { text: "the logo is off" }), "send it": send("this"), "send this note": send("this") };
  const did = (name) => ({ ok: true, data: name === "leave_note" ? { n: 4 } : { count: 1 } });
  const notes = [note(1), note(2), note(3), note(4)];
  const c = await onPage(choices, { did, screen: page({ current: 1 }) });
  await c.say("leave a note the logo is off");
  c.window({ t: "screen", screen: page({ current: 1, notes }) });
  await c.say("send it");
  assert.deepEqual(c.dos().at(-1), { name: "send_notes", args: { which: [4] } });

  const opened = await onPage(choices, { did, screen: page({ current: 1 }) });
  await opened.say("leave a note the logo is off");
  opened.window({ t: "screen", screen: page({ current: 2, notes }) });
  await opened.say("send this note");
  assert.deepEqual(opened.dos().at(-1).args.which, [2]);
  // going back to the note that was open then is opening it too
  const back = await onPage(choices, { did, screen: page({ current: 1 }) });
  await back.say("leave a note the logo is off");
  back.window({ t: "screen", screen: page({ current: 2, notes }) });
  back.window({ t: "screen", screen: page({ current: 1, notes }) });
  await back.say("send this note");
  assert.deepEqual(back.dos().at(-1).args.which, [1]);
});

// ---- a note named by what it says (round 3) ----

test("a note described by what it says is asked about, never taken to be the open one", async () => {
  const rows = [
    ["send the note about the title", "this", "en"],
    ["send the note about the title", "1", "en"],
    ["send the title note", "this", "en"],
    ["send the one where I mention the colours", "this", "en"],
    ["envoie la note sur le titre", "this", "fr"],
    ["envoie la note sur le titre", "1", "fr"],
    ["envoie la note qui parle du bouton", "this", "fr"],
  ];
  for (const [words, which, language] of rows) {
    const asked = language === "fr" ? "Quelle note ? Tu en as trois." : "Which note? You have three.";
    assert.deepEqual(await sends(words, which, { current: 1, language }), { sent: null, said: asked }, `${words} → ${which}`);
  }
});

test("plain ways of saying 'send it' send the open note without a question", async () => {
  const rows = [
    "send it", "send this note", "send that one", "send the note", "okay, can you send it now please",
    "envoie-la", "envoie cette note", "envoie-le", "tu peux l'envoyer s'il te plaît",
  ];
  for (const words of rows) assert.deepEqual((await sends(words, "this", { current: 1 })).sent, [1], words);
});

test("after 'Which note?' for a described note, 'this one' sends the open note and another description asks again", async () => {
  for (const [answer, expected] of [["this one", [1]], ["the one about the button", null]]) {
    const c = await onPage({ "send the note about the title": send("this"), [answer]: send("this") }, { screen: page({ current: 1 }) });
    await c.say("send the note about the title");
    await c.say(answer);
    assert.deepEqual(c.dos()[0]?.args.which ?? null, expected, answer);
  }
});

// ---- with news during a call (brief F) ----

const offer = (c, body) => c.call.offer({ title: "Manta needs you", body }, { signal: new AbortController().signal, project: async () => null, madeUpTitle: true });

test("news waits while 'Which note?' is open, until he has answered and the send is reported", async () => {
  const c = await onPage({ "send the note": send("this"), "the second one": send("2") }, { did: () => ({ ok: true, data: { count: 1 } }) });
  await c.say("send the note");
  offer(c, "The sign-in page is ready.");
  await c.clock.advance(3000);
  assert.deepEqual(c.spoken(), ["Which note? You have three."]);
  await c.say("the second one");
  await c.clock.advance(1000);
  assert.deepEqual(c.spoken(), ["Which note? You have three.", "On it. Note sent.", "The sign-in page is ready."]);
});

test("he goes on talking while the notes are being cleared: one send, with all his words, and news waits", async () => {
  const waiting = [];
  let hold = true;
  const slow = createLookup({ redactor: async () => (hold ? new Promise((ok) => waiting.push(() => ok(redactor))) : redactor) });
  const c = await onPage({ "send note one": send("1"), "send note one and two": send("1, 2") }, { lookup: slow, did: () => ({ ok: true, data: { count: 2 } }) });
  await c.say("send note one");
  assert.equal(c.calls.choose.length, 0, "still being cleared");
  offer(c, "The sign-in page is ready.");
  await c.clock.flush();
  assert.deepEqual(c.spoken(), []);
  c.on().speechStart();
  c.on().words({ turn: 2, text: "and two" });
  hold = false;
  for (const release of waiting.splice(0)) release();
  await c.clock.flush();
  c.on().turnEnd({ turn: 2 });
  await c.clock.advance(1000);
  assert.deepEqual(c.dos(), [{ name: "send_notes", args: { which: [1, 2] } }]);
});

test("a note and news remove the same private text", async () => {
  const text = "Mail jo@cedar.example, call 06 12 34 56 78 or 07**98**76**54**32, account number 40817810, password hunter2-made-up";
  const news = await onPage({});
  offer(news, text);
  await news.clock.advance(1000);
  const c = await onPage({ "show me the first note": command("show_note", { which: "first" }) }, { did: () => ({ ok: true, data: { n: 1, text } }) });
  await c.say("show me the first note");
  assert.equal(c.spoken().at(-1), news.spoken().at(-1));
  assert.doesNotMatch(c.spoken().at(-1), /cedar\.example|\d{2} ?\d{2}|40817810|hunter2/);
});

test("'all the notes' described by what they say is asked about, and nothing is sent", async () => {
  const rows = [
    ["send all the notes about the title", "all", "en"],
    ["send everything about the colours", "all", "en"],
    ["send all the notes about the title", "1, 2, 3", "en"],
    ["envoie toutes les notes sur le titre", "all", "fr"],
    ["envoie tout ce qui parle du bouton", "all", "fr"],
  ];
  for (const [words, which, language] of rows) {
    const asked = language === "fr" ? "Quelle note ? Tu en as trois." : "Which note? You have three.";
    assert.deepEqual(await sends(words, which, { current: 1, language }), { sent: null, said: asked }, `${words} → ${which}`);
  }
});

test("plain ways of saying 'send all' send every draft without a question", async () => {
  const rows = [
    "send all", "send all my notes", "send them all", "send everything", "send all of them", "send all three", "send both", "send all 3",
    "envoie tout", "envoie toutes les notes", "envoie-les toutes", "envoie les trois", "envoie toutes mes notes",
  ];
  for (const words of rows) {
    const notes = words === "send both" ? [note(1), note(2)] : undefined;
    assert.deepEqual((await sends(words, "all", { current: 1, notes })).sent, "all", words);
  }
  // "all" said, but the model singled one note out: still asked
  assert.equal((await sends("send all", "this", { current: 1 })).sent, null);
});

// ---- owner review, round 2: a send goes only when every word he said is plain, or points to the note that goes ----

/** He leaves note 4 with `before` open, then has `after` on screen and says `words`: what the window is asked to send, else what he hears. */
async function afterLeaving(words, which, { before = 1, after = before, language } = {}) {
  const c = await onPage(
    { "leave a note the logo is off": command("leave_note", { text: "the logo is off" }), [words]: send(which) },
    { screen: page({ current: before }), language, did: (name) => ({ ok: true, data: name === "leave_note" ? { n: 4 } : { count: 1 } }) },
  );
  await c.say("leave a note the logo is off");
  c.window({ t: "screen", screen: page({ current: after, notes: [note(1), note(2), note(3), note(4)] }) });
  await c.say(words);
  return c.dos().find((d) => d.name === "send_notes")?.args.which ?? c.spoken().at(-1);
}

test("review 4: words that point to the note he left, or to the open one, never send another note", async () => {
  // he left note 4, then opened note 2
  for (const [words, language] of [["send the note I just left", "en"], ["envoie la note que je viens d'ajouter", "fr"], ["send the note I wrote", "en"]]) {
    assert.equal(await afterLeaving(words, "this", { after: 2, language }), language === "fr" ? "Quelle note ? Tu en as quatre." : "Which note? You have four.", words);
  }
  // the mirror: note 1 open, note 4 just left
  for (const [words, language] of [["send the open note", "en"], ["envoie la note ouverte", "fr"], ["envoie la note actuelle", "fr"]]) {
    assert.equal(await afterLeaving(words, "this", { language }), language === "fr" ? "Quelle note ? Tu en as quatre." : "Which note? You have four.", words);
  }
});

test("review 4: right after leaving a note, or with the open note and none just left, those words send it", async () => {
  for (const before of [1, null]) {
    for (const [words, language] of [["send the note I just left", "en"], ["envoie la note que je viens d'ajouter", "fr"], ["send it", "en"]]) {
      assert.deepEqual(await afterLeaving(words, "this", { before, language }), [4], `${words}, ${before} open`);
    }
  }
  assert.deepEqual((await sends("send the open note", "this", { current: 1 })).sent, [1]);
  assert.deepEqual((await sends("envoie la note ouverte", "this", { current: 1, language: "fr" })).sent, [1]);
  // the only draft is the one those words can mean
  assert.deepEqual((await sends("send the note I wrote", "this", { notes: [note(2)] })).sent, [2]);
});

test("review 5: a described note is asked about when the description holds a number", async () => {
  const rows = [
    ["envoie la note du deuxième bouton", "this", 2, "fr"],
    ["envoie celle sur la première image", "this", 1, "fr"],
    ["send the note about step two", "2", null, "en"],
    ["send the note on the last screen", "3", null, "en"],
    ["envoie l'avant-dernière", "this", 3, "fr"],
  ];
  for (const [words, which, current, language] of rows) {
    const asked = language === "fr" ? "Quelle note ? Tu en as trois." : "Which note? You have three.";
    assert.deepEqual(await sends(words, which, { current, language }), { sent: null, said: asked }, words);
  }
  const c = await onPage({ "envoie la note": send("this"), "celle sur la première image": send("1") }, { language: "fr" });
  await c.say("envoie la note");
  await c.say("celle sur la première image");
  assert.deepEqual(c.dos(), []);
});

test("review 5: a number with 'only' still names the note", async () => {
  assert.deepEqual((await sends("send only note two", "2")).sent, [2]);
  assert.deepEqual((await sends("envoie juste la deux", "2", { language: "fr" })).sent, [2]);
  assert.deepEqual((await sends("envoie seulement la deuxième", "2", { language: "fr" })).sent, [2]);
});

test("everyday filler goes without a question", async () => {
  const one = [
    "C'est bon, envoie-la", "parfait, envoie-la", "voilà, envoie", "est-ce que tu peux l'envoyer", "envoie ma note", "envoie-la tout de suite",
    "on envoie la note", "Great, send it", "looks good, send it", "all right, send it",
  ];
  for (const words of one) assert.deepEqual((await sends(words, "this", { current: 1 })).sent, [1], words);
  for (const words of ["Envoie toutes les notes de la page", "c'est bon, envoie tout", "send all the notes on this page"]) {
    assert.deepEqual((await sends(words, "all", { current: 1 })).sent, "all", words);
  }
});

test("'tout de suite' and 'all right' never send everything", async () => {
  for (const [words, language] of [["envoie tout de suite", "fr"], ["all right, send it", "en"]]) {
    assert.equal((await sends(words, "all", { current: 2, language })).sent, null, words);
    assert.deepEqual((await sends(words, "this", { current: 2, language })).sent, [2], words);
  }
});

test("one note is 'une' in French", async () => {
  assert.equal((await sends("envoie la note sur le titre", "this", { notes: [note(1)], language: "fr" })).said, "Quelle note ? Tu en as une.");
});
