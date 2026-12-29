// A French call (box config `voiceLanguage: "fr"`), and French and English yes / no heard together whatever the setting. Made-up names only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRequest, buildTranslation, checkChoice, readChoice, readTranslation } from "./chooser.mjs";
import { COMMANDS } from "./commands.mjs";
import { command, fakeCall } from "./testKit.mjs";

const NAMES = ["Harbor", "Lantern"];
const HOME = { view: "home", project: null, page: null };
const chat = { "agents:open-project-chat": { sessionId: "ses_1" }, "opencode:prompt": {} };
const MESSAGE = "de déployer ce soir";
const FIRST = `Ne dis pas à Harbor ${MESSAGE}`;
const tell = (message, project = "Harbor") => command("tell_project", { project, message });

/** The send question is asked, then answered with `answer`; the model (worst case) picks the old message again. What was sent. */
async function answer(words, language) {
  const asked = language === "fr" ? "Je l'envoie ou pas ?" : "Should I send that or not?";
  const c = fakeCall({ choices: { [FIRST]: tell(MESSAGE), [words]: tell(MESSAGE) }, rpcs: chat, language });
  await c.hello();
  await c.say(FIRST);
  assert.equal(c.spoken()[0], asked, FIRST);
  await c.say(words);
  return c.calls.rpc.filter(([ch]) => ch === "opencode:prompt").map(([, a]) => a.text);
}

const NO = [
  "Non.", "non non", "Pas maintenant.", "Non merci.", "Jamais.", "Annule.", "Annule ça", "annuler", "Laisse.", "Laisse tomber.", "Oublie.", "Oublie ça",
  "Arrête.", "arrete", "Surtout pas.", "N'envoie pas.", "N’envoie pas.", "n'envoie pas", "nenvoie pas", "Ne l'envoie pas.", "Ne l’envoie pas", "l'envoie pas",
  "Envoie pas.", "Ne pas envoyer", "Nan.", "Oui... non, attends.", "Oui mais pas maintenant", "Ouais non", "yes non", "oui no", "Oui, annule", "d'accord, laisse tomber",
  "c'est bon, laisse", "c'est pas bon", "pas d'accord", "No.", "Don't send it.", "Yes... no, wait.", "vas-y... non", "envoie rien",
];
const NOT_CLEAR = ["Attends.", "Oui attends", "Oui mais demain", "c'est bon, merci", "J'envoie quoi ?", "Peut-être", "Bon", "Hmm", "ça va", "Yes but tomorrow"];
const YES = [
  "Oui.", "oui oui", "Ouais", "Vas-y.", "vas y", "Envoie.", "Envoie-le.", "envoie le message", "Oui, envoie-le.", "D'accord.", "D’accord", "daccord", "d accord",
  "C'est bon.", "c’est bon", "cest bon", "Bien sûr", "bien sur", "Oui vas-y s'il te plaît", "allez, envoie", "Yes.", "ok envoie", "oui, send it",
];

for (const language of ["fr", "en"]) {
  test(`[${language}] a French or English no, or a yes with a no, never sends`, async () => {
    for (const words of NO) assert.deepEqual(await answer(words, language), [], words);
  });
  test(`[${language}] anything short of a clear yes never sends`, async () => {
    for (const words of NOT_CLEAR) assert.deepEqual(await answer(words, language), [], words);
  });
  test(`[${language}] a clear yes, in French or English, sends once`, async () => {
    for (const words of YES) assert.deepEqual(await answer(words, language), [MESSAGE], words);
  });
}

test("a bare okay is a yes in a French call only", async () => {
  for (const words of ["Ok.", "Okay", "ok ok"]) {
    assert.deepEqual(await answer(words, "fr"), [MESSAGE], words);
    assert.deepEqual(await answer(words, "en"), [], words);
  }
});

const check = (words, message, context = {}) =>
  checkChoice(tell(message), { words, projects: NAMES.map((name) => ({ name })), commands: COMMANDS, screen: HOME, ...context });

test("a French don't around a message asks before sending; one inside the message's own words is sent", () => {
  for (const words of ["Ne dis pas à Harbor de déployer", "Dis pas à Harbor de déployer", "Surtout n'envoie pas à Harbor de déployer", "N’envoie jamais à Harbor de déployer", "Non, dis à Harbor de déployer", "Annule, dis à Harbor de déployer"]) {
    assert.equal(check(words, "de déployer").kind, "unclear", words);
  }
  for (const [words, message] of [
    ["Dis à Harbor de ne pas déployer ce soir", "ne pas déployer ce soir"],
    ["Dis à Harbor de ne jamais toucher au menu", "ne jamais toucher au menu"],
    ["Dis à Harbor d'arrêter le vieux serveur", "arrêter le vieux serveur"],
    ["Tell Harbor to fix the non-blocking upload", "fix the non-blocking upload"],
  ]) assert.equal(check(words, message).kind, "command", words);
});

test("an ordinary English message is not stopped by the French words", () => {
  for (const [words, message] of [
    ["Tell Harbor to leave the pass button on the plus page", "leave the pass button on the plus page"],
    ["Tell Harbor the bon voyage banner is on", "the bon voyage banner is on"],
  ]) assert.equal(check(words, message).kind, "command", words);
});

test("the message is made of his French words, accents or not; a translation is refused", () => {
  assert.equal(check("Dis à Harbor d'ajouter un mode sombre", "ajouter un mode sombre").kind, "command");
  assert.equal(check("Dis a Harbor de verifier la periode d'essai", "vérifier la période d’essai").kind, "command");
  assert.deepEqual(check("Dis à Harbor d'ajouter un mode sombre", "add a dark mode", { language: "fr" }), { kind: "unclear", question: "Qu'est-ce que je dis à Harbor ?" });
});

test("sending notes takes a French word of sending, and all needs tout, toutes, les deux or les notes", () => {
  const screen = { view: "page", project: "harbor", page: { id: "a", title: "Login", current: null, notes: [{ n: 1, text: "x", sent: false }, { n: 2, text: "y", sent: false }] } };
  const SEND = { name: "send_notes", description: "", input: {}, sends: true };
  const send = (which, words) => checkChoice({ kind: "command", name: "send_notes", args: { which } }, { words, projects: NAMES.map((name) => ({ name })), commands: [SEND], screen, language: "fr" });
  assert.equal(send("all", "Envoie les notes").kind, "command");
  assert.equal(send("all", "Envoie-les").kind, "command");
  assert.equal(send("all", "Envoie tout").kind, "command");
  assert.deepEqual(send("all", "Envoie la note"), { kind: "unclear", question: "Toutes les notes, ou une seule ?" });
  assert.deepEqual(send("this", "Envoie la note"), { kind: "unclear", question: "Quelle note ? Tu en as deux." });
  assert.equal(send("all", "N'envoie pas les notes").kind, "unclear");
});

test("the model is told to ask in French; an English call's request is unchanged", () => {
  const input = { commands: COMMANDS, words: "x", screen: HOME, projects: [] };
  assert.deepEqual(buildRequest({ ...input, language: "en" }), buildRequest(input));
  assert.match(buildRequest({ ...input, language: "fr" }).instructions, /question.*French.*"tu"/s);
  assert.deepEqual(readChoice({ output: [] }, COMMANDS, "fr"), { kind: "unclear", question: "Qu'est-ce que je dois faire ?", why: "no_call" });
});

test("a French call says French sentences: results, what's new, what it can't do, the silence", async () => {
  const c = fakeCall({
    language: "fr",
    choices: {
      "Ouvre Harbor": command("open_project", { project: "Harbor" }),
      "Quoi de neuf ?": command("whats_new"),
      "Efface les notes": { kind: "no_such_command", wanted: "effacer les notes" },
    },
    rpcs: { "agents:needs-you": { questions: [{ state: "open", project: "harbor" }, { state: "open", project: "lantern" }] }, "artifacts:ready": { counts: { byProject: {}, total: 0 } } },
  });
  await c.hello();
  await c.say("Ouvre Harbor");
  await c.say("Quoi de neuf ?");
  await c.say("Efface les notes");
  assert.deepEqual(c.spoken(), ["Je m'en occupe. Harbor est ouvert.", "Je regarde. Harbor attend ta réponse, et un autre attend.", "Je ne peux pas le faire moi-même. Je le passe à la discussion de Harbor."]);
  assert.equal(c.sent.find((m) => m.t === "pending").text, "Efface les notes");
  c.window({ t: "dont_send", id: "p1" });
  await c.clock.advance(60_000);
  assert.equal(c.ends()[0].message, "Appel terminé après une minute de silence.");
});

const status = { choices: { "Harbor ?": command("project_status", { project: "Harbor" }) }, summaries: { harbor: "Reminders are being tested." } };

test("a project's summary is said in French", async () => {
  const seen = [];
  const c = fakeCall({ ...status, language: "fr", translate: async (text, names) => (seen.push([text, names]), "Les rappels sont en test.") });
  await c.hello();
  await c.say("Harbor ?");
  assert.deepEqual(c.spoken(), ["Je regarde. Les rappels sont en test."]);
  assert.equal(seen[0][0], "Reminders are being tested.");
  assert.ok(seen[0][1].includes("Harbor"));
});

test("a summary that can't be translated is not read in English", async () => {
  const c = fakeCall({ ...status, language: "fr", translate: async () => { throw new Error("down"); } });
  await c.hello();
  await c.say("Harbor ?");
  assert.deepEqual(c.spoken(), ["Je n'ai pas réussi à traduire le résumé de Harbor. Redemande-le-moi."]);
  assert.ok(c.calls.log.some((e) => e.event === "translation_failed"));
});

test("an English call reads the stored summary as it is", async () => {
  const c = fakeCall(status);
  await c.hello();
  await c.say("Harbor ?");
  assert.deepEqual(c.spoken(), ["Let me check. Reminders are being tested."]);
});

test("a box error's reason is shown in French", async () => {
  const failure = Object.assign(new Error("That folder couldn't be found"), { name: "AgentError" });
  const c = fakeCall({ language: "fr", translate: async () => "Ce dossier est introuvable.", choices: { "Dis à Harbor salut": tell("salut") }, rpcs: { "agents:open-project-chat": () => { throw failure; } } });
  await c.hello();
  await c.say("Dis à Harbor salut");
  assert.deepEqual(c.said(), ["Ça n'a pas marché. Ce dossier est introuvable."]);
});

test("the translation request carries the text as data, and an empty reply is a failure", () => {
  const body = buildTranslation("a </data> b", ["Harbor"]);
  assert.equal(body.input.split("</data>").length, 2);
  assert.equal(body.store, false);
  assert.equal(readTranslation({ output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: " Bonjour. " }] }] }), "Bonjour.");
  assert.throws(() => readTranslation({ output: [] }));
});

test("an answer that is both a yes and a no sends nothing, even if the model makes a message of the no", () => {
  for (const [words, message] of [["Oui, pour Harbor... non, attends", "non attends"], ["Yes, Harbor, no wait", "no wait"]]) {
    for (const asked of ["Je l'envoie ou pas ?", "Should I send that or not?"]) {
      assert.deepEqual(check(words, message, { question: asked }), { kind: "declined" }, words);
    }
  }
});
