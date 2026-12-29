// Every sentence the box says or shows on the call bar, in each language a call can be in (box config `voiceLanguage`). The window has its own
// table for its own words (src/renderer/voiceCall/text.ts). What counts as a yes or a no is NOT here: both languages are heard at once
// (chooser.mjs).

export const languageOf = (value) => (value === "fr" ? "fr" : "en");

const EN_COUNTS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const FR_COUNTS = ["zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix", "onze", "douze"];
const capital = (word) => word.charAt(0).toUpperCase() + word.slice(1);
const listed = (labels, or) => (labels.length < 2 ? labels.join("") : `${labels.slice(0, -1).join(", ")} ${or} ${labels.at(-1)}`);
const title = (t) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 80);

const en = {
  didntWork: "That didn't work.",
  didntGoThrough: "That didn't go through. Say it again.",
  leftIt: "Okay, I'll leave it.",
  serviceStopped: "The voice service stopped. Your work goes on.",
  ends: {
    user: "Call ended.",
    bye: "Bye.",
    silence: "Call ended after a minute of silence.",
    limit: "The call reached 55 minutes. Press Talk to start a new one.",
    taken_over: "A call started in another window.",
    box_stopping: "Your box is restarting. The call ended.",
    bad_hello: "The call couldn't start. Update the app and press Talk again.",
  },
  off: "Voice mode is off on this box.",
  noKey: "Voice mode has no key on this box.",
  acks: ["On it.", "Sure.", "Will do."],
  letMeCheck: "Let me check.",
  cantThat: "I can't do that yet.",
  cant: (wanted) => `I can't ${wanted} yet.`,
  unclear: "What should I do?",
  sendOrNot: "Should I send that or not?",
  whichProject: "Which project?",
  orProject: (a, b) => `${a} or ${b}?`,
  whatTell: (name) => `What should I tell ${name}?`,
  whatNote: "What should the note say?",
  sendNote: "Should I send the note?",
  allOrOne: "All of the notes, or one of them?",
  whichNote: (n) => `Which note? You have ${EN_COUNTS[n] ?? n}.`,
  noRecommended: (labels) => `That question has no recommended option. ${labels.length > 3 || !labels.every(Boolean) ? "The options are on screen." : `Which one: ${listed(labels, "or")}?`}`,
  whichOne: "Which one?",
  needsTap: "This one needs a tap.",
  questionOnScreen: (name) => (name ? `${name}'s question is on screen.` : "The question is on screen."),
  noQuestion: (name) => (name ? `${name} has no question waiting.` : "No question is waiting."),
  answered: "Answered.",
  alreadyAnswered: "That one is already answered.",
  noLongerOpen: "That one is no longer open.",
  notSentAnswer: "Not sent. The question is still open.",
  couldntOpen: "I couldn't open it.",
  isOpen: (name) => `${name} is open.`,
  homeOpen: "Home is open.",
  pageOpen: (raw) => {
    const t = title(raw);
    if (!t) return "The page is open.";
    return /\bpage$/i.test(t) ? `The ${t} is open.` : `The ${t} page is open.`;
  },
  noPage: (name) => `${name} has no page yet.`,
  back: "Back.",
  nothingBack: "There's nothing to go back to.",
  nothingNeeds: "Nothing needs you.",
  /** `name`: the first project waiting, or null; `answer`: it waits for an answer (else it has something ready); `more`: how many others wait. */
  whatsNew: ({ name, answer, more }) => {
    const first = name ? `${name} ${answer ? "needs an answer" : "has something ready"}` : answer ? "Something needs an answer" : "Something is ready";
    return more === 0 ? `${first}.` : `${first}, and ${EN_COUNTS[more] ?? more} more ${more === 1 ? "is" : "are"} waiting.`;
  },
  noSummary: (name) => `There's no summary for ${name} yet.`,
  chatNotReady: (name) => `${name}'s chat isn't ready yet. Say it again.`,
  lookupNotFound: (name) => `I didn't find that in ${name}'s conversations, tasks or tracker.`,
  lookupPartial: (name) => `I couldn't read everything in ${name}, and I didn't find it in the rest.`,
  lookupFailed: "I couldn't look that up.",
  andMore: ", and more on screen.",
  lookupSlow: "That's taking too long. Ask me again in a moment.",
  stillLooking: "Still looking.",
  stillSlow: "It's slow, I'm still on it.",
  aboutLate: (name, say) => `About ${name}: ${say}`,
  restMissing: (name) => `I couldn't get the rest for ${name}. What I told you comes from the task records.`,
  couldntFinish: "I couldn't finish looking that up.",
  passingOn: (name) => `I can't do that myself. I'm passing it to ${name}'s chat.`,
  notSentMessage: "Not sent.",
  unknownIfSent: (name) => `I don't know if it went. Check ${name}'s chat.`,
  whatToLookUp: "What should I look up?",
  aboutProject: (name, say) => `${name}: ${say}`,
  asOf: (date) => `As of ${date.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}:`,
  sentTo: (name) => `Sent to ${name}.`,
  noPageOpen: "There's no page open.",
  noNotes: "There are no notes on this page.",
  noNote: (which) => (which === "next" || which === "previous" ? `There's no ${which} note.` : `There's no note ${which}.`),
  noteHasNoWords: (n) => `Note ${n} has no words.`,
  cantReadNote: "I can't read that note out. It's on screen.",
  noteAdded: "Note added.",
  noteUnknown: "I don't know if the note was added. Check the page.",
  noteUnsaved: "The note you're writing isn't added yet.",
  noDraft: "There's no note to send.",
  notesSent: (n) => (n === 1 ? "Note sent." : `${capital(EN_COUNTS[n] ?? String(n))} notes sent.`),
  notSent: "It didn't go. Nothing was marked as sent.",
  sendUnknown: "I don't know if it went. Check the page.",
  bye: "Bye.",
};

const fr = {
  didntWork: "Ça n'a pas marché.",
  didntGoThrough: "Ce n'est pas passé. Répète, s'il te plaît.",
  leftIt: "D'accord, je laisse tomber.",
  serviceStopped: "Le service vocal s'est arrêté. Ton travail continue.",
  ends: {
    user: "Appel terminé.",
    bye: "Salut.",
    silence: "Appel terminé après une minute de silence.",
    limit: "L'appel a atteint 55 minutes. Appuie sur Parler pour en lancer un autre.",
    taken_over: "Un appel a démarré dans une autre fenêtre.",
    box_stopping: "Ton serveur redémarre. L'appel est terminé.",
    bad_hello: "L'appel n'a pas pu démarrer. Mets l'application à jour et appuie de nouveau sur Parler.",
  },
  off: "Le mode vocal est désactivé sur ce serveur.",
  noKey: "Le mode vocal n'a pas de clé sur ce serveur.",
  acks: ["Je m'en occupe.", "D'accord.", "Ça marche."],
  letMeCheck: "Je regarde.",
  cantThat: "Je ne peux pas encore faire ça.",
  cant: (wanted) => `Je ne peux pas encore ${wanted}.`,
  unclear: "Qu'est-ce que je dois faire ?",
  sendOrNot: "Je l'envoie ou pas ?",
  whichProject: "Quel projet ?",
  orProject: (a, b) => `${a} ou ${b} ?`,
  whatTell: (name) => `Qu'est-ce que je dis à ${name} ?`,
  whatNote: "Qu'est-ce que je mets dans la note ?",
  sendNote: "J'envoie la note ?",
  allOrOne: "Toutes les notes, ou une seule ?",
  whichNote: (n) => `Quelle note ? Tu en as ${n === 1 ? "une" : FR_COUNTS[n] ?? n}.`,
  noRecommended: (labels) => `Cette question n'a pas d'option recommandée. ${labels.length > 3 || !labels.every(Boolean) ? "Les options sont à l'écran." : `Laquelle : ${listed(labels, "ou")} ?`}`,
  whichOne: "Laquelle ?",
  needsTap: "Pour celle-là, il faut appuyer à l'écran.",
  questionOnScreen: (name) => (name ? `La question de ${name} est à l'écran.` : "La question est à l'écran."),
  noQuestion: (name) => (name ? `${name} n'a pas de question en attente.` : "Aucune question n'attend."),
  answered: "Répondu.",
  alreadyAnswered: "Il y a déjà une réponse à celle-là.",
  noLongerOpen: "Cette question n'est plus ouverte.",
  notSentAnswer: "Pas envoyé. La question reste ouverte.",
  couldntOpen: "Je n'ai pas pu l'ouvrir.",
  isOpen: (name) => `${name} est ouvert.`,
  homeOpen: "Tu es sur l'accueil.",
  pageOpen: (raw) => {
    const t = title(raw);
    return t ? `La page « ${t} » est ouverte.` : "La page est ouverte.";
  },
  noPage: (name) => `${name} n'a pas encore de page.`,
  back: "Retour.",
  nothingBack: "Il n'y a rien avant.",
  nothingNeeds: "Rien ne t'attend.",
  whatsNew: ({ name, answer, more }) => {
    const first = name ? `${name} ${answer ? "attend ta réponse" : "a quelque chose de prêt"}` : answer ? "Quelque chose attend ta réponse" : "Quelque chose est prêt";
    return more === 0 ? `${first}.` : `${first}, et ${more === 1 ? "un autre attend" : `${FR_COUNTS[more] ?? more} autres attendent`}.`;
  },
  noSummary: (name) => `Il n'y a pas encore de résumé pour ${name}.`,
  summaryNotTranslated: (name) => `Je n'ai pas réussi à traduire le résumé de ${name}. Redemande-le-moi.`,
  chatNotReady: (name) => `La discussion de ${name} n'est pas encore prête. Répète.`,
  sentTo: (name) => `Envoyé à ${name}.`,
  lookupNotFound: (name) => `Je n'ai pas trouvé ça dans les discussions, les tâches ni le tracker de ${name}.`,
  lookupPartial: (name) => `Je n'ai pas pu tout lire dans ${name}, et je ne l'ai pas trouvé dans le reste.`,
  lookupFailed: "Je n'ai pas pu chercher ça.",
  andMore: ", et d'autres à l'écran.",
  lookupSlow: "C'est trop long. Redemande-le-moi dans un instant.",
  stillLooking: "Je cherche encore.",
  stillSlow: "C'est lent, je suis toujours dessus.",
  aboutLate: (name, say) => `À propos de ${name} : ${say}`,
  restMissing: (name) => `Je n'ai pas pu avoir la suite pour ${name}. Ce que je t'ai dit vient du suivi des tâches.`,
  couldntFinish: "Je n'ai pas pu finir de chercher ça.",
  passingOn: (name) => `Je ne peux pas le faire moi-même. Je le passe à la discussion de ${name}.`,
  notSentMessage: "Pas envoyé.",
  unknownIfSent: (name) => `Je ne sais pas si c'est parti. Regarde la discussion de ${name}.`,
  whatToLookUp: "Qu'est-ce que je dois chercher ?",
  aboutProject: (name, say) => `${name} : ${say}`,
  asOf: (date) => `Au ${date.toLocaleDateString("fr-FR", { day: "numeric", month: "long" })} :`,
  noPageOpen: "Aucune page n'est ouverte.",
  noNotes: "Il n'y a pas de note sur cette page.",
  noNote: (which) => (which === "next" ? "Il n'y a pas de note suivante." : which === "previous" ? "Il n'y a pas de note précédente." : `Il n'y a pas de note ${which}.`),
  noteHasNoWords: (n) => `La note ${n} n'a pas de texte.`,
  cantReadNote: "Je ne peux pas lire cette note à voix haute. Elle est à l'écran.",
  noteAdded: "Note ajoutée.",
  noteUnknown: "Je ne sais pas si la note a été ajoutée. Regarde la page.",
  noteUnsaved: "La note que tu écris n'est pas encore ajoutée.",
  noDraft: "Il n'y a aucune note à envoyer.",
  notesSent: (n) => (n === 1 ? "Note envoyée." : `${capital(FR_COUNTS[n] ?? String(n))} notes envoyées.`),
  notSent: "Ce n'est pas parti. Rien n'est marqué comme envoyé.",
  sendUnknown: "Je ne sais pas si c'est parti. Regarde la page.",
  bye: "Salut.",
};

/** "Harbor or Lantern?" when a name was nearly one of them, else "Which project?". */
export const whichOf = (t, closest) => (closest?.length === 2 ? t.orProject(...closest) : t.whichProject);

export const TEXTS = { en, fr };
export const textsFor = (language) => TEXTS[languageOf(language)];
