// Owner review of V2: ordinary phrases against the refusal check of commit f0466b77 ("built") and the narrower one asked for ("asked").
//   node docs/reviews/evidence/mockups-by-voice-v2-2026-12-29/refusals.mjs     (no model, nothing sent)
import { checkChoice } from "../../../../src/server/voice/chooser.mjs";
import { COMMANDS } from "../../../../src/server/voice/commands.mjs";

const screen = { view: "page", project: null, page: { id: "a", title: "x", current: null, notes: [], shown: { id: "b", controls: true } } };
const built = (words) => checkChoice({ kind: "command", name: "show_on_mockup", args: {} }, { words, projects: [], commands: COMMANDS, screen }).kind !== "command";

// same reading of the words as chooser.mjs `normalized`
const normalized = (s) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[’‘ʼ`´]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, " ").split(" ")
  .map((w) => w.replace(/^'+|'+$/g, "")).filter(Boolean).flatMap((w) => w.match(/^([nldjmtsc]'|qu')(.+)$/)?.slice(1) ?? [w]).join(" ");
const EN = "(?:show|see|press|click|switch|open|put|set|go|use|display)";
const PASSE = "passe[srz]?(?= (?:(?:le|la|les) )?(?:pas|jamais) (?:\\S+ ){0,3}(?:a|au|aux|en|sur)\\b)";
const FR = `(?:montre[srz]?|affiche[srz]?|mets?|mettez|mettre|${PASSE}|appuie[sz]?|appuyez|appuyer|clique[srz]?|veux|voulez)`;
const RE = [
  `\\b(?:don't|dont|do not|never) (?:(?:please|ever|me|want|to) )*${EN}\\b`,
  `\\b(?:ne|n') (?:(?:me|te|le|la|les|l'|m'|t'|en|y|lui|leur|nous|vous|un|une|des|du|moi) )*${FR}\\b`,
  `(?<!\\b(?:s'|se) )\\b${FR} (?:(?:moi|le|la|les) )?(?:pas|jamais)\\b`,
  "^surtout pas\\b",
  "^(?:not|pas)(?: (?:the|that|this|these|those|it|le|la|les|l'|ca|cela|ce|cet|cette|ces|c'|celui|celle|ceux|celles)\\b|$)",
].map((p) => new RegExp(p));
// what follows "when / if / where / who" describes the screen, it isn't an order
const order = (w) => w.split(/(?:^| )(?:when|if|where|who|quand|lorsqu\S*|si|ou|qui)(?= |$)/)[0];
const asked = (words) => RE.some((re) => re.test(order(normalized(words))));

const PRESS = [
  "Montre quand le paiement ne passe pas", "Montre-moi quand la carte passe pas", "Montre le paiement qui ne passe pas", "Le paiement ne passe pas", "Quand le paiement ne passe pas",
  "Show what happens if I don't click", "Show me what happens when I don't press save", "When I don't click", "Show what users who don't see the banner get",
  "Montre ce qui se passe si je ne clique pas", "Montre l'écran où on n'appuie pas", "Montre-moi quand je ne mets pas d'adresse", "Montre quand je veux pas payer",
  "Pas de réseau", "Pas de serveur", "Pas encore payé", "Pas connecté", "Not connected", "Not found", "Not enough credit",
  "Montre quand ça ne marche pas", "montre-moi quand ça ne va pas", "show the screen where there's no server", "show it when it's not open",
  "Montre l'écran quand rien ne s'affiche", "show me what happens at the limit", "no, show me the dark theme",
];
const REFUSE = [
  "Don't show the error.", "dont press try again", "Do not switch to dark", "Never show me that", "please don't ever want to see the limit", "don't open it",
  "Montre pas l'erreur", "Ne montre pas l'erreur", "Ne me montrez pas la limite", "N'affiche pas ça", "Je veux pas voir l'erreur", "Affiche-moi pas ça", "Ne le mets pas en sombre",
  "N’appuie jamais sur réessayer", "Not the dark theme", "Pas le thème sombre", "Surtout pas l'erreur",
  "Ne passe pas au thème sombre", "Passe pas en sombre", "Ne passe pas à la limite", "Ne la passe pas en sombre", "Don't show it when it's open", "Ne montre pas quand ça marche", "Pas ça", "Not that one",
  "Je ne veux pas voir quand le paiement ne passe pas", "S'il te plaît ne montre pas l'erreur",
];
let bad = 0;
for (const [want, list] of [["press", PRESS], ["refuse", REFUSE]]) for (const words of list) {
  const [a, b] = [built, asked].map((f) => (f(words) ? "refuse" : "press"));
  if (b !== want) bad++;
  console.log(`${want.padEnd(6)} | built ${a.padEnd(6)}${a === want ? "  " : " X"} | asked ${b.padEnd(6)}${b === want ? "  " : " X"} | ${words}`);
}
console.log(`asked: ${bad} wrong`);
