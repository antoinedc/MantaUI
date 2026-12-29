// The commands of a voice call (spec 2026-12-27-voice-mode-v1.md §3): one entry each, which the chooser is offered and the desk runs.
// A later delivery adds an entry here, not a branch elsewhere.
//
// An entry: `name`, `description` and `input` (what the small model is told), `runs` ("box": the same handler as the button; "window": the
// window acts and answers), `sends` (it sends something of the user's: section 4's negation check), `ack` (what Manta says first: "check"
// → "Let me check.", "doing" → "On it." and the like, null → nothing) and `run(ctx, args)`, which resolves to
// `{ say?, detail?, end? }`: the sentence, what the bar also shows, or the call's end code. A thrown error is "That didn't work.".
// `fallback: true` marks the one command the desk runs for what no other does; the chooser is never offered it.
//
// The desk also asks here for the note last left on the page on screen (`leftNoteOf`) and for the screen as the chooser may see it
// (`screenForChooser`).
//
// `ctx` (built by the desk): `pick` (the second choice about the open mockup, mockup.mjs), `t` (the sentences, text.mjs), `translate(text)` (only in a French call), `log(entry)`, `screen`, `projects` [{slug,name,aka?}], `callId`, `turn`, `at`, `rpc(channel, arg)`, `window(name, args)` →
// `{ ok: true, data } | { ok: false, code, message } | { timedOut: true }`, `summaryOf(slug)`, `lookup(question)` (lookup.mjs), `words`
// (his, with those behind the question they answer), `language`, `clock`, `records` (records.mjs), `callSignal` (aborts when the call
// ends), `speak` / `show` (a sentence said now, the bar's text of this answer), and `talk`: what the call remembers ({ project, last, passing }).
// An outcome may also hold `ask: true` (the sentence asks him something: his next words answer it), `remember` (what later choices are
// told was said instead of it), `spoken: true` (the command said it itself) and `later` (a promise of an answer said after the turn).
//
// For answers: `talk.shown` is the question shown last in this call, `answers.question` / `answers.itemWait` the engines' own answer calls,
// `classify(id)` the settle check's classification, and `hold({ title, text, send })` shows the answer for 4 s before `send` runs.

import { VIEW_VERDICTS } from "../../shared/voiceWire.mjs";
import { needsCountsOf } from "../work/needsCounts.mjs";
import { VOICE_CALL } from "../tracker/settle.mjs";
import { isJustName, parseWhich, thisNoteOf } from "./chooser.mjs";
import { FIRST_MAX, SENTENCE_END } from "./lookup.mjs";
import { optionsOf } from "./mockup.mjs";
import { namesOf, projectByName } from "./names.mjs";
import { sayMoved, sayPartial, withoutRefs } from "./records.mjs";
import { whichOf } from "./text.mjs";

/** An answer is at most this many characters spoken; the bar shows it whole. */
export const ANSWER_ROOM = 180;
/** From the choice: with no answer by then, a partial one is given from the box's records. */
export const PARTIAL_MS = 8000;
/** From the choice: the lookup ends. */
export const LATE_MS = 120_000;
/** A message passed to a chat that hasn't gone by then may or may not have. */
export const SEND_MS = 10_000;
const RECORDS_LEAD_MS = 3000; // the records are read this long before the partial answer is due
const TRANSLATE_MS = 1500;

const object = (properties = {}, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const project = { type: "string", description: "One of the project names, exactly" };

const nameOf = (ctx, slug) => ctx.projects.find((p) => p.slug === slug)?.name ?? null;

/**
 * The project a command is about: the one named, else the last one talked about or shown in this call, else the one on screen. It becomes
 * the last one talked about. Returns `{ slug, name }`, or `{ ask }` when none says.
 */
export function projectOf(ctx, name) {
  let found;
  if (name) {
    const { project: named, closest } = projectByName(ctx.projects, name);
    if (!named) return { ask: whichOf(ctx.t, closest) };
    found = { slug: named.slug, name: named.name };
  } else {
    const slug = ctx.talk?.project ?? ctx.screen.project;
    const current = slug ? nameOf(ctx, slug) : null;
    if (!current) return { ask: ctx.t.whichProject };
    found = { slug, name: current };
  }
  if (ctx.talk) ctx.talk.project = found.slug;
  return found;
}

/** `text` in whole sentences within `room`; a first sentence longer than that is kept whole up to `FIRST_MAX`, else cut at a word. */
function fit(text, room) {
  const whole = String(text ?? "").trim();
  if (whole.length <= room) return whole;
  let out = "";
  const sentences = whole.split(SENTENCE_END);
  for (const sentence of sentences) {
    const next = out ? `${out} ${sentence}` : sentence;
    if (next.length > room) break;
    out = next;
  }
  if (out) return out;
  return sentences[0].length <= FIRST_MAX ? sentences[0] : `${whole.slice(0, room - 1).replace(/\s+\S*$/, "")}…`;
}

/** `value` after `ms` on the call's clock; `cancel()` when it is no longer waited for. */
function after(clock, ms, value) {
  let timer;
  const promise = new Promise((resolve) => (timer = clock.setTimeout(() => resolve(value), ms)));
  return { promise, cancel: () => clock.clearTimeout(timer) };
}

/** Says `say` now, with `full` on the bar. */
function tellNow(ctx, say, full, { kind = "answer", remember } = {}) {
  ctx.show(full);
  ctx.speak(say, { kind });
  return { spoken: true, remember };
}

/**
 * A records sentence in the call's language. Its titles are stored in English: it is translated, and `names` (project names and counts,
 * already in French) is said when that fails, takes too long or doesn't fit.
 */
async function inCallLanguage(ctx, say, names) {
  if (!ctx.translate || say === names) return say;
  const limit = after(ctx.clock, TRANSLATE_MS, null);
  try {
    const french = await Promise.race([ctx.translate(say), limit.promise]);
    if (french !== null && french.length <= ANSWER_ROOM) return french;
    ctx.log({ event: "translation_failed", turn: ctx.turn, error: french === null ? "timeout" : "too_long" });
  } catch (e) {
    ctx.log({ event: "translation_failed", turn: ctx.turn, error: e?.name === "TimeoutError" ? "timeout" : e?.status ? `status ${e.status}` : "error" });
  } finally {
    limit.cancel();
  }
  return names;
}

/** The project's row of the records; one marked unread when they can't be read. */
async function recordsRow(ctx, project, signal) {
  try {
    if (!ctx.records) throw new Error("no records");
    return await ctx.records.one({ project: { slug: project.slug, name: project.name }, signal });
  } catch (e) {
    if (!signal.aborted) ctx.log({ event: "records_failed", turn: ctx.turn, error: String(e?.code ?? e?.name ?? "error") });
    return { unread: true };
  }
}

/**
 * Answers `asked` about `project`. An answer by `PARTIAL_MS` is said as it comes. Else the records give a partial one, and the lookup's
 * answer follows as `later`, which settles by `LATE_MS` whatever the lookup does. `stop` (an objection) and the end of the call drop it:
 * then nothing is said. `named`: he named the project. `answered(result)`: what the lookup found.
 */
async function lookUp(ctx, project, asked, { stop, named, answered }) {
  const { clock, t } = ctx;
  const startedAt = clock.now();
  const stats = {}; // filled as the lookup goes, so one that is cut off says how far it got
  const signal = AbortSignal.any([ctx.callSignal, stop.signal]);
  // room for the longest opening: the sentence may be said late
  const room = ANSWER_ROOM - t.aboutLate(project.name, "").length;
  const remember = `(answered about ${project.name})`;
  /** One line per lookup: times, how much was read of each kind and what failed. Never the text of a source or an answer. */
  const logIt = (result, more = {}) => ctx.log({ event: "lookup", turn: ctx.turn, ms: clock.now() - startedAt, ...stats, found: result?.found === true, ...more });
  const gone = new Promise((resolve) => signal.addEventListener("abort", () => resolve({ gone: true }), { once: true }));
  const looked = Promise.resolve()
    .then(() => ctx.lookup({ ...asked, room, stats, language: ctx.language, signal }))
    .then((result) => ({ result }), (error) => ({ error }));
  const work = Promise.race([looked, gone]);
  const tooLate = after(clock, LATE_MS, { tooLate: true });
  let row = { unread: true }; // until they are read
  const reading = clock.setTimeout(() => void recordsRow(ctx, project, signal).then((found) => (row = found)), PARTIAL_MS - RECORDS_LEAD_MS);
  const due = after(clock, PARTIAL_MS, { partial: true });
  const first = await Promise.race([work, due.promise]);
  clock.clearTimeout(reading);
  due.cancel();

  /** What the lookup found, as the sentence without its opening and what the bar shows besides it. */
  const heard = (result) => {
    answered(result);
    const cut = fit(result.say, room);
    const full = result.full ?? [result.say, result.detail].filter(Boolean).join(" ");
    return { say: withoutRefs(cut), full, rest: full.startsWith(cut) ? full.slice(cut.length).trim() : result.detail };
  };
  const dropped = () => logIt(null, { result: "dropped" });

  if (!first.partial) {
    tooLate.cancel();
    if (first.gone) return dropped(), {};
    if (first.error) throw first.error;
    const { result } = first;
    logIt(result);
    if (result.aborted) return {};
    const { say, full, rest } = heard(result);
    if (!result.found) return { say, detail: rest, plain: true, kind: "other" };
    const opened = (text) => (named ? text : t.aboutProject(project.name, text));
    return tellNow(ctx, opened(say), opened(full), { remember });
  }

  const partial = sayPartial(row, { name: project.name, language: ctx.language, room: ANSWER_ROOM });
  const sentence = await inCallLanguage(ctx, partial.say, partial.names);
  if (signal.aborted) {
    tooLate.cancel();
    return dropped(), {};
  }
  ctx.show(partial.full);
  ctx.speak(sentence, { kind: "partial" });
  const later = Promise.race([work, tooLate.promise]).then((end) => {
    tooLate.cancel();
    if (end.gone) return dropped(), null;
    if (end.error) throw end.error;
    if (end.tooLate || end.result.aborted) {
      stop.abort(); // the lookup is given up
      logIt(null, { result: "too_slow", late: true });
      return { say: t.restMissing(project.name), remember };
    }
    logIt(end.result, { late: true });
    const { say, rest } = heard(end.result);
    return { say: t.aboutLate(project.name, say), detail: rest, remember: end.result.found ? remember : undefined };
  });
  return { spoken: true, remember, later };
}

/** The chat of a project, opened if need be; null when it isn't ready. */
const chatOf = async (ctx, slug) => (await ctx.rpc("agents:open-project-chat", { project: slug }))?.sessionId || null;

/** His message in that chat, once per turn of a call. */
const promptChat = (ctx, sessionId, text) => ctx.rpc("opencode:prompt", {
  sessionId,
  text,
  delivery: "steer",
  spoken: { noteId: `voice-${ctx.callId}-${ctx.turn}`, recordedAt: ctx.at },
});

/** The message of a card whose 4 s are over: sent once, or said not to have gone, or not known. */
async function passOn(ctx, project, text, commit) {
  const { t } = ctx;
  if (!commit()) return { outcome: "waiting" };
  const notOpened = { outcome: "failed", say: t.notSentMessage, detail: t.chatNotReady(project.name) };
  const failed = (e) => ctx.log({ event: "command_failed", turn: ctx.turn, command: "pass_to_chat", error: String(e?.code ?? e?.name ?? "error") });
  let givenUp = false;
  const delivery = (async () => {
    let sessionId;
    try {
      sessionId = await chatOf(ctx, project.slug);
    } catch (e) {
      failed(e);
      return notOpened;
    }
    if (!sessionId) return notOpened;
    if (givenUp) return null; // he was told to check the chat: nothing goes there afterwards
    await promptChat(ctx, sessionId, text);
    return { outcome: "sent", say: t.sentTo(project.name) };
  })();
  const limit = after(ctx.clock, SEND_MS, "slow");
  try {
    const done = await Promise.race([delivery, limit.promise]);
    if (done !== "slow") return done;
    givenUp = true;
    delivery.catch(failed);
    return { outcome: "failed", say: t.unknownIfSent(project.name) };
  } finally {
    limit.cancel();
  }
}

/** A window's answer as a sentence: `done` when it says it did it, its own reason when it says it couldn't. Never a success without a `did`. */
export async function inWindow(ctx, name, args, done, { nothing = null, silent = ctx.t.couldntOpen } = {}) {
  const answer = await ctx.window(name, args);
  if (answer.timedOut) return { say: silent, plain: true };
  if (answer.ok) return { say: typeof done === "function" ? done(answer.data ?? {}) : done };
  if (answer.code === "nothing_there" && nothing) return { say: nothing, plain: true };
  return { say: ctx.t.didntWork, detail: answer.message, plain: true };
}

/** The sentence of `whats_new`: who is waiting, how many more, or that nothing is. `needs` / `ready`: { byProject: { slug: n }, total }. */
export function whatsNewSentence(ctx, needs, ready) {
  const total = needs.total + ready.total;
  if (total === 0) return ctx.t.nothingNeeds;
  const source = needs.total > 0 ? needs : ready;
  const slug = Object.keys(source.byProject).find((s) => source.byProject[s] > 0 && nameOf(ctx, s));
  return ctx.t.whatsNew({ name: slug ? nameOf(ctx, slug) : null, answer: needs.total > 0, more: total - 1 });
}

/** A page's note texts as they may leave the box. Null when they can't be checked: then they don't leave it. */
async function cleared(lookup, texts) {
  try {
    return (await lookup?.scrub?.(texts)) ?? null;
  } catch (e) {
    console.warn("[voice] couldn't check a page's notes for secrets:", e?.name ?? "error");
    return null;
  }
}

/** The screen the chooser is told of: the notes of the open page without e-mail addresses, numbers or secrets. */
export async function screenForChooser(screen, lookup) {
  const notes = screen.page?.notes;
  if (!notes?.length) return screen;
  const texts = await cleared(lookup, notes.map((n) => n.text));
  return { ...screen, page: { ...screen.page, notes: notes.map((n, i) => ({ ...n, text: texts?.[i] ?? "" })) } };
}

/**
 * The number of the note left last in this call on the page on screen, while it is what "this note" means: until he opens another note
 * than the one that was open when he left it, or with no note open.
 */
export function leftNoteOf(talk, screen) {
  const { left } = talk;
  if (!left || left.page !== screen.page?.id) return null;
  const { current } = screen.page;
  return current === null || (!left.movedOn && current === left.open) ? left.n : null;
}

/** The window told a new screen: an opened note takes the place of the one left. */
export function followOpenNote(talk, screen) {
  const { left } = talk;
  if (left && left.page === screen.page?.id && screen.page.current !== left.open) left.movedOn = true;
}

/** Which notes `send_notes` names: "all", their numbers, or `{ ask }` when the words don't single them out. */
function notesToSend(ctx, which) {
  const drafts = ctx.screen.page.notes.filter((n) => !n.sent);
  const said = parseWhich(which);
  if (said === "this") {
    const n = thisNoteOf(ctx.screen, leftNoteOf(ctx.talk, ctx.screen));
    if (n !== null) return { which: [n] };
  } else if (said) return { which: said };
  return drafts.length ? { ask: ctx.t.whichNote(drafts.length) } : { none: true };
}

// ---------- the question shown in a call (spec §3, §6) ----------

/** A question longer than this isn't read out: it is on screen. */
const QUESTION_SAID_MAX = 160;
const RECOMMENDED = /\s*\(\s*recommended\s*\)\s*$/i;
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** Everything that waits for him, as Needs you lists it, under the keys the window's cards have. `tap`: it can't be answered by voice. */
function openQuestions(needs) {
  const option = (label, value, recommended) => ({ label: oneLine(label), value, recommended });
  const questions = (needs.questions ?? []).filter((q) => q.state === "open").map((q) => {
    const one = q.questions[0];
    const options = (one?.options ?? []).map((o) => option(o.label.replace(RECOMMENDED, ""), o.label, RECOMMENDED.test(o.label)));
    return { key: `question:${q.id}`, kind: "question", id: q.id, project: q.project, at: q.askedAt, text: one?.question, options, recorded: !!q.act?.kind, tap: q.questions.length !== 1 || one.multiple === true || !options.length };
  });
  const waits = (needs.itemWaits ?? []).map((w) => {
    const options = (w.options ?? []).map((label, i) => option(label, w.optionValues?.[i] ?? label, label === w.recommended));
    return { key: `wait:${w.waitId}:${w.holdSeq}`, kind: "wait", waitId: w.waitId, holdSeq: w.holdSeq, project: w.project, at: w.since, text: w.question || (w.reason === "duty-conflict" ? w.title : w.text), options, tap: !options.length };
  });
  const chats = (needs.chatQuestions ?? []).map((c) => ({ key: `chat:${c.sessionId}:${c.id}`, kind: "chat", project: null, at: c.askedAt, text: c.question, options: [], tap: true }));
  const permissions = (needs.chatPermissions ?? []).map((c) => ({ key: `permission:${c.id}`, kind: "permission", project: c.project, at: c.askedAt, text: "", options: [], tap: true }));
  return [...questions, ...waits, ...chats, ...permissions].sort((a, b) => b.at - a.at);
}

const showInWindow = (ctx, shown) => ctx.window("show_question", { id: shown.key, project: shown.project });

/**
 * Shows the newest open question of the project named, else of the current one, else of the box, and keeps it as the one an answer is for.
 * Returns `{ say, shown }`, or `{ say }` when nothing was shown. What is kept for speech and for the chooser has been through `withoutPrivate`.
 */
async function showQuestion(ctx, name) {
  let scope = ctx.talk.project ?? ctx.screen.project;
  if (name) {
    const p = projectOf(ctx, name);
    if (p.ask) return { say: p.ask, plain: true, ask: true };
    scope = p.slug;
  }
  const all = openQuestions(await ctx.rpc("agents:needs-you"));
  const found = all.find((q) => q.project === scope) ?? (name ? null : all[0]);
  if (!found) return { say: ctx.t.noQuestion(name ? nameOf(ctx, scope) : null), plain: true };
  const texts = await cleared(ctx.lookup, [oneLine(found.text), ...found.options.map((o) => o.label)]);
  const shown = {
    ...found,
    name: nameOf(ctx, found.project),
    view: { tap: found.tap, text: texts?.[0] ?? "", options: found.options.map((o, i) => ({ label: texts?.[i + 1] ?? "", recommended: o.recommended })) },
    classified: found.kind !== "question" || found.recorded,
  };
  const answer = await showInWindow(ctx, shown);
  if (answer.timedOut) return { say: ctx.t.couldntOpen, plain: true };
  if (!answer.ok) return { say: ctx.t.didntWork, detail: answer.message, plain: true };
  ctx.talk.shown = shown;
  if (found.project) ctx.talk.project = found.project;
  if (!shown.classified) {
    // in the background; until it has finished, an answer needs a tap
    Promise.resolve()
      .then(() => ctx.classify(found.id))
      .then(() => (shown.classified = true))
      .catch((e) => ctx.log({ event: "classify_failed", error: String(e?.name ?? "error") }));
  }
  if (found.kind === "chat" || found.kind === "permission") return { say: ctx.t.needsTap, plain: true, shown };
  const short = oneLine(found.text).length <= QUESTION_SAID_MAX && shown.view.text;
  return { say: short || ctx.t.questionOnScreen(shown.name), plain: true, shown };
}

/** "open", "answered" (or its answer is on the way) or "closed", read now. */
async function stateOf(ctx, shown) {
  if (shown.sent) return "answered";
  if (shown.kind === "question") {
    const { question, closed } = await ctx.rpc("agents:question-get", { id: shown.id });
    if (question?.state === "answered" || question?.delivering) return "answered";
    return question?.state === "open" && !closed ? "open" : "closed";
  }
  return openQuestions(await ctx.rpc("agents:needs-you")).some((q) => q.key === shown.key) ? "open" : "answered";
}

/**
 * The answer's 4 s are over: the engine's own call, with the box's own word for it. Returns how the card ends and what is said. `commit`:
 * asked once the question has been read; false while the answer may not go (taken back, or he is speaking).
 */
async function sendAnswer(ctx, shown, option, commit) {
  const { t } = ctx;
  const closed = (state) => ({ outcome: "failed", say: state === "answered" ? t.alreadyAnswered : t.noLongerOpen });
  const tap = async () => {
    const answer = await showInWindow(ctx, shown);
    return { outcome: "needs_tap", say: t.needsTap, ...(answer.ok ? {} : { detail: answer.message ?? t.couldntOpen }) };
  };
  const state = await stateOf(ctx, shown);
  if (state !== "open") return closed(state);
  if (!commit()) return { outcome: "waiting" };
  if (!shown.classified) return tap();
  const result = shown.kind === "question"
    ? await ctx.answers.question({ id: shown.id, answers: [[option.value]], via: VOICE_CALL })
    : await ctx.answers.itemWait({ waitId: shown.waitId, holdSeq: shown.holdSeq, choice: option.value, via: VOICE_CALL });
  if (result?.code === "CONFIRM_REQUIRED") return tap();
  if (result?.code === "STALE") return closed("answered");
  if (result?.ok === false) return { outcome: "failed", say: t.didntWork, detail: result.error };
  shown.sent = true;
  return { outcome: "sent", say: t.answered };
}

// ---------- the open mockup (spec 2026-12-29-mockups-by-voice-technical.md) ----------

// What later choices are told was said about a mockup: never the sentence, which may hold a label written in the page (§2.2).
const ABOUT_MOCKUP = "(about the open mockup)";

/** The sentence for what was really seen after a press; null when the answer can't be read, so nothing is claimed. */
function mockupSentence(t, verdict, label, needed) {
  if (!VIEW_VERDICTS.includes(verdict)) return null;
  if (verdict === "needs") return needed ? t.mockupNeeds(label, needed) : null;
  const sentences = {
    done: () => t.mockupDone(label),
    changed: () => t.mockupChanged(label),
    "not-done": () => t.mockupNotDone(label),
    already: () => t.mockupAlready(label),
    selected: () => t.mockupSelected(label),
    gone: () => t.mockupGone(label),
    stale: () => t.mockupStale,
    typing: () => t.mockupTyping,
  };
  return sentences[verdict]();
}

/** The stored label of what an action needs first: the value its `when` names for that choice, else the choice's own. */
function neededLabel(views, action, name) {
  const value = views.actions.find((a) => a.name === action)?.when?.[name];
  const choice = views.choices.find((c) => c.name === name);
  if (value === undefined || !choice) return null;
  return choice.values.find((v) => v.value === value)?.label ?? choice.label;
}

/** Presses the control of the open mockup that his words name, and says what was seen. */
async function showOnMockup(ctx) {
  const { t, clock } = ctx;
  const { page } = ctx.screen;
  if (!page) return { say: t.noPageOpen };
  const { shown } = page;
  if (!shown) return { say: t.mockupNotReady, detail: t.mockupUpdateApp };
  if (!shown.controls) return { say: t.mockupNoControls };
  const views = (await ctx.rpc("artifacts:get", { id: shown.id })).page?.views;
  const options = optionsOf(views);
  if (!options.length) return { say: t.mockupNoControls };

  /** One line per second choice: times, a count and code words, never a label or a word of his. */
  const line = { event: "mockup", turn: ctx.turn, options: options.length, verdict: null };
  const picking = clock.now();
  let got;
  try {
    got = await ctx.pick({ words: ctx.words, options });
  } catch (e) {
    ctx.log({ event: "chooser_failed", turn: ctx.turn, error: e?.name === "TimeoutError" ? "timeout" : e?.status ? `status ${e.status}` : "error" });
    ctx.log({ ...line, pickMs: clock.now() - picking, picked: "failed" });
    return { say: t.didntGoThrough };
  }
  const pickMs = clock.now() - picking;
  if (got.kind !== "option") {
    ctx.log({ ...line, pickMs, picked: got.kind });
    return got.kind === "none" ? { say: t.mockupNone } : { say: t.mockupWhich, ask: true };
  }
  const { option } = got;
  const press = option.kind === "value" ? { kind: "value", choice: option.choice, value: option.value } : { kind: "action", action: option.action };
  const sent = clock.now();
  // `ageMs`: from the end of his words, so that the page refuses when it was loaded or used since
  const answer = await ctx.window("show_on_mockup", { id: shown.id, press, ageMs: sent - ctx.at });
  const verdict = answer.ok ? answer.data?.verdict : null;
  const known = VIEW_VERDICTS.includes(verdict) ? verdict : answer.ok ? "unknown" : null;
  ctx.log({ ...line, pickMs, windowMs: clock.now() - sent, picked: option.kind, verdict: known });
  if (!answer.ok) return { say: t.mockupUnknown, detail: answer.message };
  const say = mockupSentence(t, verdict, option.label, verdict === "needs" ? neededLabel(views, option.action, answer.data.choice) : null);
  return { say: say ?? t.didntWork };
}

export const COMMANDS = [
  {
    name: "open_project",
    description: "Open a project's page.",
    input: object({ project }),
    runs: "window",
    sends: false,
    ack: "doing",
    async run(ctx, args) {
      const p = projectOf(ctx, args.project);
      if (p.ask) return { say: p.ask, plain: true };
      return inWindow(ctx, "open_project", { project: p.slug }, ctx.t.isOpen(p.name));
    },
  },
  {
    name: "open_home",
    description: "Open Home, the overview of all projects.",
    input: object(),
    runs: "window",
    sends: false,
    ack: "doing",
    run: (ctx) => inWindow(ctx, "open_home", {}, ctx.t.homeOpen),
  },
  {
    name: "open_page",
    description: "Open the newest page (a mockup or document) of the named project, or of the current one.",
    input: object({ project }, []),
    runs: "window",
    sends: false,
    ack: "doing",
    async run(ctx, args) {
      const p = projectOf(ctx, args.project);
      if (p.ask) return { say: p.ask, plain: true, ask: true };
      const { rows } = await ctx.rpc("artifacts:all", { projects: [p.slug], kinds: ["page"], limit: 1 });
      const row = rows?.[0];
      if (!row) return { say: ctx.t.noPage(p.name) };
      return inWindow(ctx, "open_page", { row }, ctx.t.pageOpen(row.title));
    },
  },
  {
    name: "go_back",
    description: "Go back to the previous screen.",
    input: object(),
    runs: "window",
    sends: false,
    ack: "doing",
    run: (ctx) => inWindow(ctx, "go_back", {}, ctx.t.back, { nothing: ctx.t.nothingBack }),
  },
  {
    name: "whats_new",
    description: "Say whether anything new waits for the user, across all projects (\"what's new?\", \"is anything waiting for me?\"). Not what moved, was done, merged or put live: that is ask_all_projects across his projects, ask_project for one.",
    input: object(),
    runs: "box",
    sends: false,
    ack: "check",
    async run(ctx) {
      const [needs, ready] = await Promise.all([ctx.rpc("agents:needs-you"), ctx.rpc("artifacts:ready", {})]);
      const say = whatsNewSentence(ctx, needsCountsOf(needs), ready.counts);
      const opened = await ctx.window("open_home", {});
      return opened.ok ? { say } : { say, detail: opened.timedOut ? ctx.t.couldntOpen : opened.message };
    },
  },
  {
    name: "ask_all_projects",
    description: "Say what moved, was done or was merged across all his projects (\"what was done in my projects today?\", \"what got merged in all my projects this week?\"). Only when he says all or my projects, or when no project is on screen or was talked about: otherwise it is ask_project.",
    input: object({ period: { type: "string", enum: ["today", "yesterday", "week", "recent"], description: "The time he names: \"today\", \"yesterday\", \"week\" (the last 7 days), else \"recent\" (the last 24 hours)" } }, []),
    runs: "box",
    sends: false,
    ack: "check",
    async run(ctx, args) {
      // "that's not what I asked" is no longer about the question before this one
      if (ctx.talk) ctx.talk.last = null;
      if (!ctx.records) throw new Error("this box has no records to read");
      let found;
      try {
        found = await ctx.records.moved({ projects: ctx.projects.map(({ slug, name }) => ({ slug, name })), period: args.period, signal: ctx.callSignal });
      } catch (e) {
        if (ctx.callSignal.aborted) return {};
        throw e;
      }
      const { say, full, names } = sayMoved(found, { language: ctx.language, room: ANSWER_ROOM });
      return tellNow(ctx, await inCallLanguage(ctx, say, names), full, { remember: "(said what moved in all projects)" });
    },
  },
  {
    name: "ask_project",
    description: "Answer a question about a project (what happened, what was done or went live, where something stands, whether someone replied, what was decided), looked up in its conversations, tasks, open questions and tracker. Never to tell or ask the project's chat something.",
    input: object({
      question: { type: "string", description: "The question, complete, in his words" },
      look_for: { type: "string", description: "3 to 8 search words: names as heard, plus nouns in English and in his language" },
      project,
      again: { type: "boolean", description: "True when he says the answer was not what he asked, or to look again" },
    }, ["question", "look_for"]),
    runs: "box",
    sends: false,
    ack: "check",
    async run(ctx, args) {
      const { talk } = ctx;
      // "that's not what I asked": the box, not the model, says which question that was
      const again = args.again === true;
      const last = talk.last;
      if (again && !last) return { say: ctx.t.whatToLookUp, plain: true };
      const p = again && args.project === undefined ? { slug: last.slug, name: nameOf(ctx, last.slug) } : projectOf(ctx, args.project);
      if (p.ask) return { say: p.ask, plain: true, ask: true };
      const same = last?.slug === p.slug ? last : null;
      const asked = {
        slug: p.slug,
        name: p.name,
        names: namesOf(ctx.projects.find((one) => one.slug === p.slug) ?? p),
        question: again ? last.question : args.question,
        others: ctx.projects.filter((one) => one.slug !== p.slug).map((one) => one.name),
        words: ctx.words, // as he said them: an objection says what to look at
        lookFor: [...new Set(`${args.look_for} ${same?.lookFor ?? ""}`.split(/\s+/).filter(Boolean))].join(" "),
        previous: same?.answer ? { question: same.question, answer: same.answer } : null,
        again,
      };
      // an objection replaces the lookup it objects to; a newer question leaves the one before it running
      if (again) last.stop?.abort();
      const stop = new AbortController();
      const kept = { slug: p.slug, question: asked.question, lookFor: again ? last.lookFor || args.look_for : args.look_for, answer: same?.answer ?? null, stop };
      talk.last = kept;
      talk.project = p.slug;
      return lookUp(ctx, p, asked, {
        stop,
        named: args.project !== undefined,
        // a failed second look leaves him with the answer he heard before
        answered: (result) => {
          if (result.found || !again) kept.answer = result.say;
        },
      });
    },
  },
  {
    name: "project_status",
    description: "Say how a project is doing (\"how is X doing?\"): its short summary. Without a project, the current one.",
    input: object({ project }, []),
    runs: "box",
    sends: false,
    ack: "check",
    async run(ctx, args) {
      const p = projectOf(ctx, args.project);
      if (p.ask) return { say: p.ask, plain: true, ask: true };
      const summary = await ctx.summaryOf(p.slug);
      // so "that's not what I asked" looks his question up
      if (ctx.talk) ctx.talk.last = { slug: p.slug, question: ctx.words, lookFor: "", answer: summary };
      if (!summary) return { say: ctx.t.noSummary(p.name) };
      /** At most `ANSWER_ROOM` is said; the bar has it all. */
      const short = (whole) => {
        const say = withoutRefs(fit(whole, ANSWER_ROOM));
        if (say !== whole) return tellNow(ctx, say, whole);
        // too long to take "Let me check." in front of it
        return { say, plain: ctx.t.letMeCheck.length + 1 + say.length > ANSWER_ROOM };
      };
      if (!ctx.translate) return short(summary);
      // stored in English: it is said in French or not at all
      let french;
      try {
        french = await ctx.translate(summary);
      } catch (e) {
        ctx.log({ event: "translation_failed", turn: ctx.turn, error: e?.name === "TimeoutError" ? "timeout" : e?.status ? `status ${e.status}` : "error" });
        return { say: ctx.t.summaryNotTranslated(p.name), plain: true };
      }
      return short(french);
    },
  },
  {
    name: "tell_project",
    description: "Pass a message to a project's chat. ONLY when he says to tell, ask or send the project something; a bare order about a project (\"deploy X\", \"archive X\") is not a message. `message` is what he wants said, in his words.",
    input: object({ project, message: { type: "string", description: "The message, in the user's own words" } }),
    runs: "box",
    sends: true,
    ack: "doing",
    async run(ctx, args) {
      const p = projectOf(ctx, args.project);
      if (p.ask) return { say: p.ask, plain: true };
      const sessionId = await chatOf(ctx, p.slug);
      if (!sessionId) return { say: ctx.t.didntWork, detail: ctx.t.chatNotReady(p.name), plain: true };
      await promptChat(ctx, sessionId, args.message);
      return { say: ctx.t.sentTo(p.name) };
    },
  },
  {
    // what no command does: passed to a project's chat in his own words, on the 4 s card
    name: "pass_to_chat",
    fallback: true,
    input: object({ wanted: { type: "string" }, project }, []),
    runs: "box",
    sends: true,
    ack: null,
    async run(ctx, args) {
      const { talk } = ctx;
      const first = talk.passing;
      talk.passing = null;
      const p = projectOf(ctx, args.project);
      // after "Which project?" `ctx.words` also holds his reply. Only when the very next words just name the project do the words
      // before them go alone: any other reply may change what he asked, and then all of it goes.
      const reply = first?.turn === ctx.turn - 1 && ctx.words.startsWith(first.words) ? ctx.words.slice(first.words.length) : "";
      const words = !p.ask && reply && isJustName(reply, namesOf(ctx.projects.find((one) => one.slug === p.slug))) ? first.words : ctx.words;
      if (p.ask) {
        talk.passing = { words, turn: ctx.turn };
        return { say: p.ask, plain: true, ask: true };
      }
      ctx.hold({ kind: "message", title: p.name, text: words, send: (commit) => passOn(ctx, p, words, commit) });
      return { say: ctx.t.passingOn(p.name), plain: true, kind: "other" };
    },
  },
  {
    name: "show_note",
    description: "Open and read out one note pinned on the page on screen (\"show me the first note\", \"next note\", \"what's the last one?\").",
    input: object({ which: { type: "string", description: "\"first\", \"next\", \"previous\", \"last\", or the note's number in digits" } }),
    runs: "window",
    sends: false,
    ack: "doing",
    async run(ctx, args) {
      if (!ctx.screen.page) return { say: ctx.t.noPageOpen, plain: true };
      const which = args.which.trim().toLowerCase();
      const answer = await ctx.window("show_note", { which });
      if (answer.timedOut) return { say: ctx.t.couldntOpen, plain: true };
      if (!answer.ok) {
        if (answer.code === "nothing_there") return { say: ctx.t.noNotes, plain: true };
        if (answer.code === "not_found") return { say: ctx.t.noNote(which), plain: true };
        if (answer.code === "ambiguous") return { say: ctx.t.noteUnsaved, plain: true };
        return { say: ctx.t.didntWork, detail: answer.message, plain: true };
      }
      const { n, text } = answer.data ?? {};
      if (!String(text ?? "").trim()) return { say: ctx.t.noteHasNoWords(n), plain: true };
      const texts = await cleared(ctx.lookup, [String(text)]);
      return { say: texts ? texts[0] : ctx.t.cantReadNote, plain: true };
    },
  },
  {
    name: "leave_note",
    description: "Write a new note on the page on screen: only when he says to leave, add or write a note. `text` is the note, in his own words.",
    input: object({ text: { type: "string", description: "The note, in the user's own words" } }),
    runs: "window",
    sends: false,
    ack: "doing",
    async run(ctx, args) {
      const { page } = ctx.screen;
      if (!page) return { say: ctx.t.noPageOpen, plain: true };
      const answer = await ctx.window("leave_note", { text: args.text });
      if (answer.timedOut) return { say: ctx.t.noteUnknown, plain: true };
      if (!answer.ok) return { say: ctx.t.didntWork, detail: answer.message, plain: true };
      if (Number.isInteger(answer.data?.n)) ctx.talk.left = { page: page.id, n: answer.data.n, open: page.current };
      return { say: ctx.t.noteAdded };
    },
  },
  {
    name: "send_notes",
    description: "Send notes of the page on screen to whoever made it (\"send the note\", \"send them all\", \"send notes one and three\").",
    input: object({ which: { type: "string", description: "\"this\" for one note he doesn't number (\"send it\", \"send the note\"), \"all\" for every note, or the numbers in digits such as \"2\" or \"1, 3\"" } }),
    runs: "window",
    sends: true,
    ack: "doing",
    async run(ctx, args) {
      if (!ctx.screen.page) return { say: ctx.t.noPageOpen, plain: true };
      const picked = notesToSend(ctx, args.which);
      if (picked.ask) return { say: picked.ask, plain: true, ask: true };
      if (picked.none) return { say: ctx.t.noDraft, plain: true };
      const answer = await ctx.window("send_notes", { which: picked.which });
      if (answer.timedOut) return { say: ctx.t.sendUnknown, plain: true };
      if (!answer.ok) {
        if (answer.code === "nothing_there") return { say: ctx.t.noDraft, detail: answer.message, plain: true };
        if (answer.code === "ambiguous") return { say: ctx.t.noteUnsaved, plain: true };
        return { say: ctx.t.notSent, detail: answer.message, plain: true };
      }
      const { left } = ctx.talk;
      if (left?.page === ctx.screen.page.id && (picked.which === "all" || picked.which.includes(left.n))) ctx.talk.left = null;
      return { say: ctx.t.notesSent(answer.data?.count) };
    },
  },
  {
    name: "show_on_mockup",
    description: "Switch what the mockup on screen shows, with the mockup's own controls: a state, a theme, a size, one of its buttons (\"show me what happens at the limit\", \"dark theme\", \"press try again\"). Never to change, move, reword, add or delete something in it, and never to open a page or go back.",
    input: object(),
    runs: "window",
    sends: false,
    ack: "doing",
    run: async (ctx) => ({ ...(await showOnMockup(ctx)), plain: true, remember: ABOUT_MOCKUP }),
  },
  {
    name: "show_question",
    description: "Show the open question of a project (or the current one) that waits for the user's answer (\"what is Harbor asking me?\", \"show me the question\").",
    input: object({ project }, []),
    runs: "window",
    sends: false,
    ack: "check",
    async run(ctx, args) {
      const { shown, ...outcome } = await showQuestion(ctx, args.project);
      return outcome;
    },
  },
  {
    name: "answer_question",
    description: "Answer the question shown, with one of its options (\"the second one\", \"go with your recommendation\", \"prends celle que tu recommandes\").",
    input: object({ option: { type: "string", description: "The option's number in digits, or \"recommended\"" } }),
    runs: "box",
    sends: true,
    ack: null,
    async run(ctx, args) {
      const { shown } = ctx.talk;
      if (!shown) {
        const { shown: now, ...outcome } = await showQuestion(ctx);
        if (!now) return outcome;
        if (now.tap) return { say: now.kind === "chat" || now.kind === "permission" ? ctx.t.needsTap : `${outcome.say} ${ctx.t.needsTap}`, plain: true };
        return { say: `${outcome.say} ${ctx.t.whichOne}`, plain: true, ask: true };
      }
      const state = await stateOf(ctx, shown);
      if (state !== "open") return { say: state === "answered" ? ctx.t.alreadyAnswered : ctx.t.noLongerOpen, plain: true };
      if (shown.tap) {
        const answer = await showInWindow(ctx, shown);
        return { say: ctx.t.needsTap, plain: true, ...(answer.ok ? {} : { detail: answer.message ?? ctx.t.couldntOpen }) };
      }
      const wanted = String(args.option).trim().toLowerCase();
      const option = wanted === "recommended" ? shown.options.find((o) => o.recommended) : shown.options[Number(wanted) - 1];
      if (!option) return { say: ctx.t.whichOne, plain: true, ask: true };
      ctx.hold({ title: shown.name ?? "", text: option.label, send: (commit) => sendAnswer(ctx, shown, option, commit) });
      return {};
    },
  },
  {
    name: "stop_talking",
    description: "Stop talking. Work already asked for goes on.",
    input: object(),
    runs: "box",
    sends: false,
    ack: null,
    run: async (ctx) => {
      ctx.hush();
      return {};
    },
  },
  {
    name: "end_call",
    description: "End the call: the user says bye or is done talking.",
    input: object(),
    runs: "box",
    sends: false,
    ack: null,
    run: async (ctx) => ({ say: ctx.t.bye, end: "bye" }),
  },
];
