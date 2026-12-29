// The window's own words of voice mode, in each language a call can be in. The box says which (`voice:status` `language`; none means English).
// The sentences Manta says and the end messages come from the box (src/server/voice/text.mjs). Nothing outside voice mode reads this.

export type VoiceLanguage = "en" | "fr";

const en = {
  talk: "Talk",
  connecting: "Connecting…",
  states: { listening: "Listening", thinking: "Thinking…", speaking: "Speaking" },
  muted: (state: string) => `Muted · ${state}`,
  mute: "Mute",
  type: "Type",
  end: "End",
  barLabel: "Voice call",
  inputLabel: "Type to Manta",
  lost: "The connection to your box dropped. The call ended.",
  micDenied: "Manta isn’t allowed to use the microphone. Allow it in macOS System Settings → Privacy & Security → Microphone, or in your browser’s site settings, then press Talk again.",
  micMissing: "No microphone was found. Connect one and press Talk again.",
  noMicApi: "This page can’t use a microphone. Open your box over https.",
  micFailed: (e: unknown) => `Couldn’t open the microphone: ${e instanceof Error ? e.message : String(e)}`,
  micStopped: "The microphone stopped. The call ended.",
  startFailed: (e: unknown) => `The call couldn’t start: ${e instanceof Error ? e.message : String(e)}`,
  notReady: "The app isn’t ready yet.",
  didNotOpen: "The screen didn’t open.",
  noProject: "No project was named.",
  noPage: "No page was named.",
  nothingBack: "There’s nothing to go back to.",
  previousDidNotOpen: "The previous screen didn’t open.",
  failed: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  cannot: "This version of the app can’t do that.",
  noPageOpen: "No page is open.",
  pageNotReady: "The page isn’t ready for notes yet.",
  noWords: "The note has no words.",
  noNotes: "There are no notes on this page.",
  noSuchNote: "There’s no such note.",
  alreadySent: "That note was already sent.",
  noteUnsaved: "The note being written isn’t added yet.",
  noteDidNotOpen: "The note didn’t open.",
  mockupNotReady: "The page isn’t ready yet.",
  mockupDidNotAnswer: "The page didn’t answer.",
  sendBusy: "A send is already going out.",
  sendFailed: (message: string) => message,
  answerLabel: "Your answer",
  goesIn: "Goes in 4 seconds",
  messageGoesIn: "Goes in a few seconds",
  dontSend: "Don’t send",
  answered: "Answered.",
  notSentAnswer: "Not sent. The question is still open.",
  needsTap: "This one needs a tap.",
  answerFailed: "That didn’t work.",
  noQuestion: "That question is no longer there.",
  messageLabel: "Your message",
  messageSent: "Sent.",
  messageNotSent: "Not sent.",
};

export type VoiceText = typeof en;

// A browser's own error text is English: in French only its name is shown (the whole error goes to the console).
const errorName = (e: unknown) => (e as { name?: string })?.name || "Error";

const fr: VoiceText = {
  talk: "Parler",
  connecting: "Connexion…",
  states: { listening: "J’écoute", thinking: "Je réfléchis…", speaking: "Je parle" },
  muted: (state) => `Micro coupé · ${state}`,
  mute: "Couper le micro",
  type: "Écrire",
  end: "Raccrocher",
  barLabel: "Appel vocal",
  inputLabel: "Écrire à Manta",
  lost: "La connexion avec ton serveur est coupée. L’appel est terminé.",
  micDenied: "Manta n’a pas le droit d’utiliser le micro. Autorise-le dans Réglages Système → Confidentialité et sécurité → Micro, ou dans les réglages du site de ton navigateur, puis appuie de nouveau sur Parler.",
  micMissing: "Aucun micro trouvé. Branches-en un et appuie de nouveau sur Parler.",
  noMicApi: "Cette page ne peut pas utiliser de micro. Ouvre ton serveur en https.",
  micFailed: (e) => {
    const own = e instanceof Error && e.message === fr.noMicApi;
    return own ? `Impossible d’ouvrir le micro. ${fr.noMicApi}` : `Impossible d’ouvrir le micro (${errorName(e)}).`;
  },
  micStopped: "Le micro s’est arrêté. L’appel est terminé.",
  startFailed: (e) => `L’appel n’a pas pu démarrer (${errorName(e)}).`,
  notReady: "L’application n’est pas encore prête.",
  didNotOpen: "L’écran ne s’est pas ouvert.",
  noProject: "Aucun projet n’a été nommé.",
  noPage: "Aucune page n’a été nommée.",
  nothingBack: "Il n’y a rien avant.",
  previousDidNotOpen: "L’écran précédent ne s’est pas ouvert.",
  failed: (e) => `Ça n’a pas marché (${errorName(e)}).`,
  cannot: "Cette version de l’application ne sait pas faire ça.",
  noPageOpen: "Aucune page n’est ouverte.",
  pageNotReady: "La page n’est pas encore prête pour les notes.",
  noWords: "La note est vide.",
  noNotes: "Il n’y a pas de note sur cette page.",
  noSuchNote: "Cette note n’existe pas.",
  alreadySent: "Cette note a déjà été envoyée.",
  noteUnsaved: "La note en cours d’écriture n’est pas encore ajoutée.",
  noteDidNotOpen: "La note ne s’est pas ouverte.",
  mockupNotReady: "La page n’est pas encore prête.",
  mockupDidNotAnswer: "La page n’a pas répondu.",
  sendBusy: "Un envoi est déjà en cours.",
  sendFailed: () => "L’envoi a échoué.",
  answerLabel: "Ta réponse",
  goesIn: "Envoi dans 4 secondes",
  messageGoesIn: "Envoi dans quelques secondes",
  dontSend: "Ne pas envoyer",
  answered: "Répondu.",
  notSentAnswer: "Pas envoyé. La question reste ouverte.",
  needsTap: "Pour celle-là, il faut appuyer à l’écran.",
  answerFailed: "Ça n’a pas marché.",
  noQuestion: "Cette question n’est plus là.",
  messageLabel: "Ton message",
  messageSent: "Envoyé.",
  messageNotSent: "Pas envoyé.",
};

export const VOICE_TEXT: Record<VoiceLanguage, VoiceText> = { en, fr };

/** `lang` for an element holding these words: set for French only, so that an English window stays as it was. */
export const langOf = (language: VoiceLanguage) => (language === "fr" ? "fr" : undefined);
