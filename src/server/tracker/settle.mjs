// The settle check (spec 2026-12-15-non-blocking-questions §5): before a question reaches the user, Manta settles it when the user's own settings
// already allow the action that goes with the answer. A deterministic table first, a model only where the spec says. Pure apart from the injected
// model call: no storage here, no tracker vocabulary beyond the action kinds, and nothing in it knows a project, an agent or a label by name.
//
// The nine lines of §5.3, and where each is decided:
//   1 settings allow it     table: the kind's level is "auto" or "tell" (read strictly; unreadable → ask). Tracker-only kinds (close, wait) have no setting.
//   2 reversible / its own  table: "Delete or overwrite data that cannot be recovered" follows its own level, never the model's view.
//   3 not user-only         table (`kind: "user-only"`)           4 not a product or scope call   table (`kind: "product"`)
//   5 no regression         table (`act.regression`)             6 the project allows it          the model reads the project's written rules (outside actions only)
//   7 a clear answer exists table (recommended / unique / wait)  8 not a routing choice           table (`reason`)
//   9 not answered recently the caller's check (the tracker's re-ask guard), passed in as `answeredBefore`
// Anything unclear is the user's: every refusal, failure or invalid model answer returns `settle: false`.

import { ACTION_KINDS, SERVER_KINDS, decide } from "../autonomy.mjs";
import { ACT_KINDS, MANTA_HOLD_REASONS, parseBatchReply, renderLimits } from "./batch.mjs";

/** Tracker bookkeeping: no setting covers it, it changes nothing outside the tracker and can be undone, so it is allowed at every level. */
export const TRACKER_KINDS = Object.freeze(["close-item", "wait"]);
/** Splitting an item into new ones isn't built (the box can't perform it), so a question whose answer is a split is never settled: it stays the user's until splitting is supported. */
const SPLIT_UNSUPPORTED = "splitting an item isn't something Manta can do for you yet";
/** The kinds the settings govern (everything an agent can be asked about but `learn_preference`, which the server decides itself). */
export const SETTING_KINDS = Object.freeze(ACTION_KINDS.filter((k) => !SERVER_KINDS.includes(k)));
/** Routing choices: already one-press answers on their own screen (#1926), never settled. */
const ROUTING = Object.freeze(["no-project", "duty-conflict"]);
export const SETTLE_BATCH_MAX = 8;
export const RULES_MAX = 4096;
/** The most they are raised to, so that the project's standing rules and Manta's brief both fit. */
export const RULES_CEILING = 8192;

const oneLine = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
// `kind` and `option`: the action the check found and the one answer it describes, kept although the question stays the user's
const user = (why, kind, option) => ({ settle: false, why, ...(kind ? { kind, ...(option ? { option } : {}) } : {}) });

/**
 * What answering a question would do, and whether a spoken answer needs a tap (iPhone app spec C2), read from the settings as they are now. `option` is the
 * one answer `kind` describes. No tap only for tracker bookkeeping (close, wait) and for a kind at Auto or Tell me: Ask, Never, a kind nobody knows and
 * settings that can't be read all need one.
 * @returns {{kind: string|null, confirm: boolean, option?: string}}
 */
export function actOf(kind, policy, option) {
  const known = ACT_KINDS.includes(kind);
  const free = known && !!policy && (TRACKER_KINDS.includes(kind) || ["auto", "tell"].includes(decide(kind, policy)));
  return { kind: known ? kind : null, confirm: !free, ...(option ? { option } : {}) };
}
/** May this spoken, unconfirmed answer go through? Only the answer `act` describes, and only when that needs no tap: any other choice or free text does. */
export const voiceCovers = (act, answer) => act?.confirm === false && typeof act.option === "string" && answer === act.option;
/** The refusal of a spoken answer that needs a tap. */
export const CONFIRM_REQUIRED = Object.freeze({ code: "CONFIRM_REQUIRED", error: "This one needs a tap to confirm. Nothing was sent." });
/** Is this answer a spoken one the person has not confirmed? */
export const unconfirmedVoice = ({ via, confirmed } = {}) => via === "voice" && confirmed !== true;

// ---------------------------------------------------------------------------------------------------------------------------
// Voice mode §6 (docs/superpowers/specs/2026-12-27-voice-mode-v1.md): the lock on an answer given in a call. It also reads the chosen option's own
// words, and lets a choice no setting covers go. The phone's `via: "voice"` above is a separate rule and stays as it is.
// ---------------------------------------------------------------------------------------------------------------------------
/** `via` of an answer heard in a call. The box's own word: the RPC layer refuses it from any client. */
export const VOICE_CALL = "voice-call";
/** Did a client send the box's own word? */
export const clientSentVoiceCall = (input) => input?.via === VOICE_CALL;
/** A reply to a chat's own question or permission that says it was spoken (any `via`) and wasn't confirmed by a tap. */
export const unconfirmedSpoken = ({ via, confirmed } = {}) => via != null && confirmed !== true;

/** The words that name an action, per kind (the kinds of KIND_WORDS a spoken choice could name). */
const ACTION_NAMES = Object.freeze({
  merge: /\b(merge[sdr]?|merging)\b/i,
  deploy: /\b(deploy(s|ed|ing|ment)?|releas(e|es|ed|ing)|ship(s|ped|ping)?|(go|goes|going|gone|went) live|roll(s|ed|ing)?([ -]\w+)?[ -]?out|push(es|ed|ing)?( \w+){0,3}? to prod(uction)?)\b/i,
  publish: /\b(publish(es|ed|ing)?|post(s|ed|ing)?)\b/i,
  send_external: /\b(send(s|ing)?|sent|post(s|ed|ing)?|e-?mail(s|ed|ing)?)\b/i,
  delete_data: /\b(delet(e|es|ed|ing|ion)|remov(e|es|ed|ing|al)|eras(e|es|ed|ing)|wip(e|es|ed|ing))\b/i,
  spend: /\b(buy(s|ing)?|bought|pay(s|ing|ment|ments)?|paid|spend(s|ing)?|spent|purchas(e|es|ed|ing))\b/i,
});
// The same actions in French. A call mixes both languages, so both are always tested, on words whose accents are taken off (`\b` doesn't see them);
// the French one reads "mets-le" as two words.
const FRENCH_ACTION_NAMES = Object.freeze({
  merge: /\b(fusionn(er|e|es|ez|ons|ent|ant|ee|ees)|fusions?)\b/i,
  deploy: /\b((re)?deplo(y(er|e|es|ez|ons|ant|ee|ees)|ie|ies|ient|iements?)|livre[rz]|en prod(uction)?|(re)?(mettre|mets|met|mettez|mettons|mettent|mise?s?|passer|passe|passez)( \S+){0,5}? en ligne)\b/i,
  publish: /\b((re)?publi(er|e|es|ez|ons|ent|ant|ee|ees|cations?)|poster|diffuser|rend(re|s|ez|ons)( \S+){0,5}? publi(c|cs|que|ques))\b/i,
  send_external: /\b(envo(y(er|e|es|ez|ons|ant|ee|ees)|is?|ie|ies|ient)|renvoye[rz]|transm(ettre|ets|et|ettez|ettons|ettent|is|ise|ises)|mails?|courriels?)\b/i,
  delete_data: /\b(supprim(er|e|es|ez|ons|ent|ant|ee|ees)|suppressions?|effac(er|e|es|ez|ons|ent|ant|ee|ees)|efface(ons|ant|ments?)|retir(er|e|es|ez|ons|ent|ant|ee|ees)|enlev(er|e|es|ez|ons|ent|ant|ee|ees)|detrui(re|s|t|te|ts|tes|sez|sons|sent)|ecras(er|e|es|ez|ons|ent|ant|ee|ees)|vide[rz])\b/i,
  spend: /\b(pay(er|e|es|ez|ons|ent|ant|ants|ante|antes|ee|ees)|pai(e|es|ent|ements?)|achet(er|e|es|ez|ons|ent|ant|ee|ees)|achats?|depens(er|e|es|ez|ons|ent|ant|ee|ees))\b/i,
});
const asksFirst = (kind, settings) => !["auto", "tell"].includes(decide(kind, settings));

/**
 * May this answer, given in a call, go without a tap? `act`: what answering does, as the box knows it (`{kind, option}`, `option` the one answer the
 * check judged). `question`: the card (`{questions: [{question, options: [{label, description}], multiple}]}`). `picked`: the answers, one list per question.
 * `settings`: the autonomy policy read just now, null when it can't be read.
 * @returns {{tap: boolean, why: string}}
 */
export function spokenPick({ act, question, picked, settings }) {
  const tap = (why) => ({ tap: true, why });
  const questions = question?.questions ?? [];
  if (questions.length !== 1 || questions[0].multiple === true) return tap("the card has more than one answer to give");
  if (!settings) return tap("your settings couldn't be read");
  const said = picked?.length === 1 && picked[0].length === 1 ? picked[0][0] : null;
  const option = (questions[0].options ?? []).find((o) => o.label === said);
  if (!option) return tap("it isn't one of the offered answers");
  const kind = act?.kind;
  if (!ACT_KINDS.includes(kind)) return tap("it isn't known what answering does");
  if (SETTING_KINDS.includes(kind) && asksFirst(kind, settings)) return tap(`your settings ask first for: ${kind}`);
  const words = [questions[0].question, option.label, option.description].filter(Boolean).join("\n") // (a "Yes" names nothing: the question does)
    .normalize("NFD").replace(/\p{M}/gu, "");
  const named = Object.keys(ACTION_NAMES).find((k) => (ACTION_NAMES[k].test(words) || FRENCH_ACTION_NAMES[k].test(words.replaceAll("-", " "))) && asksFirst(k, settings));
  if (named) return tap(`the answer names an action your settings ask first for: ${named}`);
  if (TRACKER_KINDS.includes(kind) && said !== act.option) return tap("it isn't the answer that was checked");
  return { tap: false, why: "" };
}

/** The words of a level in a message to the user (a note, an event). */
export const LEVEL_WORDS = Object.freeze({ auto: "done without asking", tell: "done, and you're told afterwards", tracker: "tracker bookkeeping, always allowed" });

// What the words of a recommendation say on their own (decided from data, no model): a recommendation that is only to wait is a wait; one that accepts a failure,
// a known-red test or a defect is a regression, whatever else is said of it (line 5 and the "wait" case of line 7).
const WAITS = /^\s*(wait|keep waiting|hold off|hold on)\b/i;
// A pure wait is ONE short clause that only says to wait (and for what): no second clause, no "then", no "and", no action of any kind. "Wait, then deploy", "Wait for CI and merge",
// "Hold off and ship tomorrow" start like a wait and do more, so they are never taken for one from their words.
const NOT_A_PURE_WAIT = /[,;:()\n\u2014\u2013&+]|\.\s+\S|\b(then|and|but|so|or|if|otherwise|else|once|after|afterwards|before|while|when|until then|merge|deploy|publish|release|ship|send|delete|remove|spend|pay|close|drop|push|tag|build|implement|change|add|revert|roll\s?back|split|approve|go ahead|proceed)\b/i;
/** Is this recommendation only to wait, in its own words (the one case a wait is recognised without the asker or a model saying so)? */
export const isPureWait = (text) => {
  const t = String(text ?? "").trim().replace(/[.!]+$/, "");
  return t.length > 0 && t.length <= 80 && WAITS.test(t) && !NOT_A_PURE_WAIT.test(t);
};
const ACCEPTS_FAILURE = /\baccept(s|ing)?\b[^.;]*\b(fail\w*|red|broken|regress\w*|defects?|bugs?)\b/i;

/** The option a question's `act` goes with: its recommendation; for a wait, the option that says so; else none (no clear answer). */
function optionOf(q) {
  if (typeof q.recommended === "string" && q.recommended) return q.recommended;
  if (q.act?.kind === "wait") return (q.options ?? []).find((o) => /\b(wait|hold|later|keep)\b/i.test(o)) ?? "Wait";
  return null;
}

/**
 * The table, applied to one reading of a question: `act` (`{kind, regression}`), the option it goes with, the settings. `outside`: the action reaches
 * outside the tracker, so the project's own rules still have to allow it (line 6).
 * @returns {{settle: true, kind: string, level: "auto"|"tell"|"tracker", option: string, outside: boolean} | {settle: false, why: string}}
 */
export function judge({ act, option, policy }) {
  const kind = act?.kind;
  if (!ACT_KINDS.includes(kind)) return user("it isn't clear what the answer would do");
  const no = (why) => user(why, kind, option);
  if (kind === "product") return no("it adds or changes something users see, or what the item promises");
  if (kind === "user-only") return no("only you can do or know it");
  if (kind === "split") return no(SPLIT_UNSUPPORTED);
  if (kind === "wait" && option && WAITS.test(option) && !isPureWait(option)) return user("it starts as a wait but does more than wait"); // (whoever called it a wait)
  if (act.regression === true || (option && ACCEPTS_FAILURE.test(option))) return no("going with it would make something that works today stop working"); // (the answer's own words veto it too)
  if (!option) return no("there is no single clear answer");
  if (TRACKER_KINDS.includes(kind)) return { settle: true, kind, level: "tracker", option, outside: false };
  if (!policy) return no("your autonomy settings couldn't be read");
  const level = decide(kind, policy);
  if (level !== "auto" && level !== "tell") return no(`your settings ask first for: ${kind}`);
  return { settle: true, kind, level, option, outside: true };
}

/**
 * Step 2, the part that needs no model: lines 8 and 9, then the table on the ask's own `act`. `{ outcome: "user", why }` (never settled),
 * `{ outcome: "model" }` (no `act`: the model reads the question), `{ outcome: "settle", ...judged }`.
 * @param {{reason?: string, options?: string[], recommended?: string, act?: object}} q
 */
export function screen(q, { policy = null, answeredBefore = false } = {}) {
  if (!q || ROUTING.includes(q.reason)) return { outcome: "user", why: "a routing choice stays yours" };
  if (answeredBefore) return { outcome: "user", why: "you answered this question in the last 7 days" };
  if (!q.act && isPureWait(q.recommended) && !ACCEPTS_FAILURE.test(q.recommended)) q = { ...q, act: { kind: "wait" } }; // the asker's own words say it, and say nothing more
  if (!q.act) return { outcome: "model" };
  const j = judge({ act: q.act, option: optionOf(q), policy });
  return j.settle ? { outcome: "settle", ...j } : { outcome: "user", why: j.why, ...(j.kind ? { kind: j.kind, ...(j.option ? { option: j.option } : {}) } : {}) };
}

/**
 * The model's fields → the same table. The model never decides: `product`, `userOnly` and `regression` are vetoes, `option` must be one of the
 * question's own options (and its recommendation when it has one), and an outside action the project's rules forbid stays the user's.
 */
export function judgeModelAnswer(q, out, { policy = null } = {}) {
  if (!out) return user("the model step gave no usable answer");
  const kind = out.userOnly ? "user-only" : out.product ? "product" : out.kind;
  let option = typeof out.option === "string" && out.option.trim() ? out.option.trim() : null;
  const options = Array.isArray(q.options) ? q.options : [];
  if (option && options.length > 0) {
    if (!options.includes(option)) return user("the model's answer is not one of the options");
    if (q.recommended && option !== q.recommended) return user("the model's answer is not the recommended one");
  }
  if (!option && kind === "wait") option = optionOf({ ...q, act: { kind: "wait" } });
  // A hold the box wrote about its own bookkeeping (stuck, a step that came back, no next step) has no answer of its own: waiting or closing the item on a model's
  // reading would only hide it. It is settled only by an action the item's own facts name and the settings allow (a delete, a merge, …), never by bookkeeping.
  if (MANTA_HOLD_REASONS.includes(q.reason) && TRACKER_KINDS.includes(kind)) return user("a bookkeeping hold has no answer of its own", kind, option);
  const j = judge({ act: { kind, regression: out.regression === true }, option, policy });
  if (!j.settle) return j;
  if (j.outside && out.projectForbids) return user("the project's own rules forbid agents from doing it", j.kind, j.option);
  return j;
}

/** The project's written rules for agents, as the model reads them: their first `max` characters (projectRules.mjs orders them and picks `max`). */
export const cutRules = (text, max = RULES_MAX) => String(text ?? "").slice(0, Math.min(max, RULES_CEILING));

const eventLine = (e) => `${e.on ? `${e.on} ` : ""}${e.what}${e.note ? `: ${oneLine(e.note, 200)}` : ""}`;

/**
 * The settle prompt: the questions the table couldn't place (and, for those the asker placed, only whether the project forbids the action),
 * the user's settings as `renderLimits` prints them, and the project's written rules. Tool-less, one call, JSON out.
 * @param {{questions: Array<{id: number, project?: string, reason?: string, text: string, options?: string[], recommended?: string, act?: object, item?: {title?: string, why?: string, events?: object[]}}>, policy: object|null, rules?: Record<string, string>}} a
 */
export function buildSettlePrompt({ questions, policy, rules = {} }) {
  const projects = [...new Set(questions.map((q) => q.project ?? ""))];
  return [
    "You decide whether the user's OWN settings already let Manta answer a question that an agent put to the user, so the user is not asked. You answer from facts only: the question, the item it is about, the settings and the project's written rules below. When anything is unclear, say so (option null, userOnly true): a question you can't place goes to the user.",
    "",
    renderLimits(policy) || "(the user's settings couldn't be read)",
    "",
    ...projects.flatMap((p) => (rules[p] ? [`The written rules for agents of ${p || "this project"} (their start):`, cutRules(rules[p], RULES_CEILING), ""] : [])),
    "Work through each question in this order:",
    '1. What single action would be done if the user simply said yes (or went with the recommendation)? Name its "kind", exactly one of:',
    '   - merge, deploy, publish, send_external, delete_data, spend, settings, agent_change, edit_code, handoff: the settings\' actions. settings is only a switch in the user\'s own Manta settings. A go-ahead to ship, release or deploy something that is already built is deploy; to merge a pull request is merge; to spend or pay is spend; to write, update or delete data (a database row, a VM) is delete_data; to send or post something outside is send_external. Approving such an action is NOT user-only: the user\'s settings above already decide it, and so does the box.',
    '   - close-item: the answer only closes the item because its work is finished, shipped or no longer needed (not "ship it": that is deploy).',
    '   - wait: the answer is to wait, or to keep things as they are. Waiting is never product, user-only or a regression.',
    '   - split: it splits the item into new items (the user always decides this: Manta can\'t split yet).',
    '   - product: it adds or changes something users see (a control, notice, screen or flow), changes what the item promises (its scope, or its bar for done: accepting known failures, dropping or splitting off requirements), or approves building or changing the product itself (a new capability or server change, how its agents are set up or which models they use, a design or routing decision), or is a business or product call. A question that mixes an approval to build or change the product with anything else is product.',
    '   - user-only: only the user can do or know it: a secret, a key or token to create, their own device, their accounts or mail, a fact about their business or customers, a personal preference.',
    '2. "regression": true when going with the answer makes something that works today stop working, or accepts a failing test, a test that no longer passes, or a known defect in what ships ("accept that X fails or stops being stored" is a regression). Otherwise false.',
    '3. "option": the answer to give. When the question has options it MUST be one of them exactly, and the recommended one when there is a recommendation. When it has no options it asks for a go-ahead: give a short answer such as "Merge it" or "Approve". Give null only when the question asks you to choose between different things and nothing in it says which.',
    '4. "projectForbids": true only when the project\'s written rules above forbid agents from taking exactly THIS action (for example: the rules say an agent never releases, deploys or pushes a tag, and the action is a release or deploy). A rule about one action does not forbid another: merging a pull request is not a release. false when no rules were given or none covers this action.',
    '5. "userOnly": true when kind is user-only.  "product": true when kind is product.  "why": one short line.',
    'A question the asker already placed has an "askersReading": for it, still answer every field; the box uses "projectForbids" and your reading of the facts.',
    'A question whose askedAs is stuck, label-repeat, no-next-label or no-handler is the box\'s own bookkeeping (an item that stopped moving), not a question: answer it only when the item\'s recent events name a concrete action (for example a delete or a merge) the user would be asked to approve; otherwise give option null.',
    "",
    "Questions:",
    JSON.stringify(
      questions.map((q) => ({
        id: q.id,
        ...(q.project ? { project: q.project } : {}),
        ...(q.reason ? { askedAs: q.reason } : {}),
        question: oneLine(q.text, 600),
        ...(q.options?.length ? { options: q.options } : {}),
        ...(q.recommended ? { recommended: q.recommended } : {}),
        ...(q.act ? { askersReading: q.act } : {}),
        ...(q.item ? { item: { title: oneLine(q.item.title, 120), why: oneLine(q.item.why, 300), ...(q.item.events?.length ? { recently: q.item.events.slice(-6).map(eventLine) } : {}) } } : {}),
      })),
    ),
    "",
    'Reply with ONLY a JSON array, no other text, one entry per question: [{"id": 1, "option": "Close it", "kind": "close-item", "regression": false, "userOnly": false, "product": false, "projectForbids": false, "why": "one short line"}].',
  ].join("\n");
}

/**
 * The check, for a list of questions: the table first, then (only for what needs it) ONE model call per `SETTLE_BATCH_MAX` questions. Never throws;
 * a refused, failed or unreadable model step leaves its questions with the user.
 * `rules` has an entry (a string, "" when the project has none) ONLY for a project whose written rules were read; a failed read or an unknown project has none, and an
 * action outside the tracker is then the user's: no rules read is not "no rule forbids it".
 * @param {{questions: Array<object>, policy: object|null, askModel: (prompt: string) => Promise<{ok: boolean, text?: string, code?: string}>, rules?: Record<string, string>}} a
 * @returns {Promise<Array<{settle: true, kind: string, level: string, option: string, outside: boolean, why: string} | {settle: false, why: string, budget?: boolean}>>} one per question, in order
 */
export async function checkQuestions({ questions, policy, askModel, rules = {} }) {
  const out = questions.map((q) => screen(q, { policy, answeredBefore: q.answeredBefore === true }));
  const needModel = [];
  out.forEach((s, i) => { if (s.outcome === "model" || (s.outcome === "settle" && s.outside)) needModel.push(i); });
  const decided = new Map();
  for (let n = 0; n < needModel.length; n += SETTLE_BATCH_MAX) {
    const idxs = needModel.slice(n, n + SETTLE_BATCH_MAX);
    const asked = idxs.map((i, k) => ({ ...questions[i], id: k + 1 }));
    let answer = null;
    try { answer = await askModel(buildSettlePrompt({ questions: asked, policy, rules })); } catch { answer = null; }
    if (!answer?.ok && answer?.code === "budget") { for (const i of idxs) decided.set(i, { settle: false, why: "the background budget said wait", budget: true }); continue; }
    const parsed = typeof answer?.text === "string" && (answer.ok || answer.code === "schema-invalid") ? parseBatchReply("settle", answer.text) : { ok: false };
    const byId = new Map(parsed.ok ? parsed.choices.map((c) => [c.id, c]) : []);
    idxs.forEach((i, k) => decided.set(i, { out: byId.get(k + 1) ?? null }));
  }
  const rulesKnown = (q) => typeof q.project === "string" && q.project !== "" && typeof rules[q.project] === "string";
  const withRules = (q, r) => (r.settle && r.outside && !rulesKnown(q) ? user("the project's written rules couldn't be established, so an action outside the tracker stays yours", r.kind, r.option) : r);
  return questions.map((q, i) => withRules(q, resultOf(q, i)));
  function resultOf(q, i) {
    const s = out[i];
    if (s.outcome === "user") return user(s.why, s.kind, s.option);
    const d = decided.get(i);
    if (d?.settle === false) return d;
    const m = d?.out ?? null;
    if (s.outcome === "settle") {
      if (!s.outside) return { ...s, why: "" }; // tracker bookkeeping the asker described: the table alone
      // the asker placed it: only the project's rules (line 6) come from the model
      if (!m) return user("the model step gave no usable answer", s.kind, s.option);
      return m.projectForbids ? user("the project's own rules forbid agents from doing it", s.kind, s.option) : { ...s, why: oneLine(m.why, 200) };
    }
    const j = judgeModelAnswer(q, m, { policy });
    return j.settle ? { ...j, why: oneLine(m?.why, 200) } : j;
  }
}
