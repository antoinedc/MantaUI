// The desk of one voice call (spec 2026-12-27-voice-mode-v1.md §4, §9): turns, the speech queue, the window's commands and every way a call
// ends. It decides every word and action; the voice service only hears and speaks. Everything it touches is injected.
//
// A request is `open` (words are still coming) → `choosing` → done. Speech before the choice is used drops the choice and chooses the words
// again together; speech that added no words keeps it. A command runs once, with an id made of the call and the request.
import { DID_MS, FRAME_BYTES, FRAME_MS, HELLO_MS, PENDING_MS, SEND_NOTES_DID_MS, parseToBox } from "../../shared/voiceWire.mjs";
import { checkChoice, isClearYes, stopsHold } from "./chooser.mjs";
import { SAY_MAX } from "./lookup.mjs";
import { labelOf, projectIn } from "./names.mjs";
import { followOpenNote, leftNoteOf, screenForChooser } from "./commands.mjs";
import { createTimings } from "./log.mjs";
import { createNews } from "./news.mjs";
import { textsFor } from "./text.mjs";

export const SILENCE_MS = 60_000;
export const LIMIT_MS = 55 * 60_000;
export const PING_MS = 5000;
const MISSED_PINGS = 2;
const TICK_MS = 1000;
const ACK_WAIT_MS = 400;
const CARRY_HOLD_MS = 8000; // how long an unanswered question of Manta's holds back fillers and late answers
const BYE_PLAYED_MS = 4000;
const NEWS_REACT_MS = 15_000; // news doesn't restart the minute of silence: it only leaves him this long to react
const SHOWN_MAX = 1200; // the bar scrolls; what is spoken stays short
export const LIST_MS = 1000; // then the last project list read in this call is used
export const CHOICE_WAIT_MS = 3000; // from the end of his words: a filler while the command is still being chosen
export const FILL_MS = 3000; // after `played`: a filler while he still waits for a first answer
export const MESSAGE_LATEST_MS = 15_000; // a message's card, when Manta's sentence about it is never heard out
export const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
};

// Where he is, for the question shown: opening a note is not a move.
const placeOf = (screen) => JSON.stringify([screen.view, screen.project, screen.page?.id ?? null]);

// Only an error written for a person goes on the bar; anything else is logged by its code and the bar says no more than "That didn't work.".
const reasonOf = (e) => (e && (e.name === "AgentError" || e.name === "ArtifactError") && typeof e.message === "string" ? e.message : undefined);

/** `shown`: for the bar, which keeps line breaks and numbers such as "#12". */
const clip = (text, max = SAY_MAX, { shown = false } = {}) => {
  const plain = String(text ?? "").replace(/https?:\/\/\S+/g, "").replace(shown ? /[*_`]+|#+(?!\d)/g : /[*_`#]+/g, "");
  const s = (shown ? plain.replace(/[^\S\n]+/g, " ").replace(/ ?\n\s*/g, "\n") : plain.replace(/\s+/g, " ")).trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, cut.lastIndexOf(" "), cut.lastIndexOf("\n"))).trim();
};

/** A line as the bar shows it: what is spoken, then what is only shown. */
const barText = (text, detail) => {
  const said = clip(text, SAY_MAX, { shown: true });
  return clip(detail ? `${said} ${detail}` : said, SHOWN_MAX, { shown: true });
};

/**
 * One call.
 * @param {object} deps
 * @param {string} deps.callId
 * @param {{ send(msg: object): void, sendAudio(pcm: Buffer): void, ping(): void, close(): void, terminate(): void }} deps.socket  the window
 * @param {(a: { names: string[], on: object }) => Promise<object>} deps.openService  the voice service adapter
 * @param {(a: object) => Promise<object>} deps.choose  the small model: → a choice (chooser.mjs), or throws
 * @param {object[]} deps.commands
 * @param {(channel: string, arg?: unknown) => Promise<any>} deps.rpc
 * @param {(slug: string) => Promise<string|null>} deps.summaryOf
 * @param {(question: object) => Promise<object>} deps.lookup  the answer to a question about a project (lookup.mjs)
 * @param {(a: { words: string, options: object[] }) => Promise<object>} [deps.pick]  the second choice about the open mockup (mockup.mjs)
 * @param {() => Promise<{slug: string, name: string}[]>} deps.projects
 * @param {(entry: object) => void} deps.log
 * @param {"en"|"fr"} [deps.language]  what Manta says (text.mjs)
 * @param {(text: string, names: string[]) => Promise<string>} [deps.translate]  English → French; throws when it can't
 * @param {object} [deps.clock]
 * @param {() => Promise<object>} [deps.redactor]  checks news for secrets; without it no news is said
 * @param {() => void} [deps.onEnd]
 * @param {{ question(input: object): Promise<object>, itemWait(input: object): Promise<object> }} [deps.answers]  the engines' answer calls
 * @param {(questionId: string) => Promise<void>} [deps.classify]  the settle check's classification of a stored question
 * @param {object} [deps.records]  what the box's own records say moved (records.mjs), for the commands
 */
export function createCall({ callId, socket, openService, choose, pick, commands, rpc, summaryOf, lookup, projects, log, clock = realClock, onEnd = () => {}, language = "en", translate = null, redactor = null, answers = null, classify = async () => {}, records = null }) {
  const t = textsFor(language);
  const endMessage = (code) => (code === "service_refused" || code === "service_lost" ? t.serviceStopped : t.ends[code] ?? t.ends.user);
  let screen = { view: "other", project: null, page: null };
  let service = null;
  let started = false;
  let helloSeen = false;
  let ended = false;
  let muteTimer = null;
  let helloTimer = null;
  let ticker = null;
  let startedAt = 0;
  let lastAddressed = 0;
  let missedPings = 0;
  let lastPing = 0;

  let state = null;
  let userSpeaking = false;
  let running = 0;

  // speech out
  const queue = []; // { id, barId, text, shown, kind, turn, end, owed?, news? }
  let lastLine = null; // the id of the line on the bar
  let speaking = null; // the sentence at the service
  let playing = false; // the window may still be playing
  let flushNo = 0;
  let saidNo = 0;
  let ackNo = 0;
  let stops = 0; // times he told Manta to stop talking
  let ending = null; // { code, timer } : end once the goodbye has played
  let reading = null; // the news sentence, until it was played or given up: { done, sounded, said }
  let uncounted = false; // the latest audio sent to the window doesn't restart the counts from `lastAddressed` (`counts`)

  // requests
  let request = null; // { id, segments: Map(turn → text), typed: [], state, seq, stash }
  let requestNo = 0;
  const seenTurns = new Set();
  const seenTexts = new Set();
  const history = [];
  // what the commands remember of this call: the last project talked about (a command's, or where the screen moved, whichever is later),
  // the last question asked about one, and how to stop the lookup under way
  const talk = { project: null, last: null, lookup: null };
  let carry = null; // { words, question } after an `unclear`

  // answers that come after their turn: `owed` until heard or on the bar, `lates` once there and waiting for a quiet moment
  const owed = new Set(); // { turn, command, answer }
  const lates = [];
  const waits = new Set(); // turns of `check` commands still waiting for a first answer
  let fill = null;
  const callAbort = new AbortController();

  let lastList = null; // the last project list read in this call

  // the answer or message shown before it goes: { id, kind, title, send, timer, due, turn, command, line?, counting? }
  // `line`, of a message: Manta's sentence about it
  let held = null;
  let holdNo = 0;

  // window commands
  const pending = new Map(); // id → resolve
  let doNo = 0;

  const send = (msg) => {
    if (!ended) socket.send(msg);
  };

  const timings = createTimings({ clock, log, billed: () => service?.seconds() ?? 0 });

  const show = (id, text) => {
    lastLine = id;
    send({ t: "said", id, text });
  };

  /** A turn's line is written once it is over and no answer of it is still to be heard. */
  const settle = () => {
    for (const turn of timings.open()) {
      const coming = [speaking, ...queue].some((l) => l?.turn === turn && !l.logged && (l.kind === "answer" || l.kind === "partial"));
      if (turn.over && !coming) timings.write(turn);
    }
  };

  function updateState() {
    if (!started || ended) return;
    const next = speaking || queue.length ? "speaking" : request?.state === "choosing" || running > 0 ? "thinking" : "listening";
    if (next !== state) send({ t: "state", state: (state = next) });
    if (news || lates.length) queueMicrotask(wake); // later: nothing must start in the middle of what changed the state
  }

  function wake() {
    deliverLate();
    news?.wake();
  }

  // ---------- news (news.mjs) ----------

  const free = () => started && !ended && !ending && !userSpeaking && !speaking && !queue.length && !playing && !reading && !held && running === 0 && request?.state !== "choosing";
  const quiet = () => free() && !carry; // news waits for his answer to a question of Manta's, however long

  /** Manta asked him something and he still has time to answer: fillers and late answers wait. */
  const awaitingReply = () => !!carry && clock.now() - lastAddressed < CARRY_HOLD_MS;

  /** A line that restarts the counts once heard. News never does, nor a filler behind an open question. */
  const counts = (line) => !line.news && !(carry && line.kind === "wait");

  const leaveTimeToReact = () => {
    lastAddressed = Math.max(lastAddressed, clock.now() - (SILENCE_MS - NEWS_REACT_MS));
  };

  function heardNews(heard) {
    const item = reading;
    reading = null;
    if (item) leaveTimeToReact();
    item?.done(heard);
  }

  /** Says a line of news now (only asked when quiet). `done(true)`: said uncut and played. Returns how to take it back. */
  function read(text, done) {
    const item = (reading = { done, sounded: false, said: false });
    const id = `s${++saidNo}`;
    const line = { id, barId: id, text, shown: text, kind: "news", turn: null, end: null, news: item };
    queue.push(line);
    try {
      pump();
    } catch (e) {
      speaking = null;
      reading = null;
      throw e;
    }
    return () => {
      if (reading !== item) return;
      reading = null;
      leaveTimeToReact();
      if (speaking?.news === item) service.hush();
      // what the window still holds is dropped, unless another sentence is in it
      if (playing && (!speaking || speaking.news === item)) {
        send({ t: "flush", n: ++flushNo });
        playing = false;
        timings.interrupt("stop");
      }
      timings.drop(line, "stop");
      updateState();
    };
  }

  const news = redactor ? createNews({ quiet, read, t, translate, redactor, clock, log }) : null;

  // ---------- speech ----------

  function pump() {
    if (ended || speaking || userSpeaking || !queue.length) return updateState();
    speaking = queue.shift();
    show(speaking.barId, speaking.shown);
    updateState();
    service.say(speaking.id, speaking.text);
  }

  /** `kind`: the log's. `turn`: whose line it is. `barId`: the line on the bar it replaces. */
  function speak(text, { detail = "", end = null, kind = "other", turn = null, barId = null, shown = null, owed: debt = null } = {}) {
    if (ended) return;
    const id = `s${++saidNo}`;
    if (turn && (kind === "answer" || kind === "partial")) waits.delete(turn); // answered: no more fillers
    if (turn && kind !== "ack" && kind !== "wait") {
      // a filler not yet started gives way to what else this turn has to say
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].turn === turn && queue[i].kind === "wait") timings.drop(queue.splice(i, 1)[0], null);
      }
    }
    const line = { id, barId: barId ?? id, text: clip(text), shown: shown ?? barText(text, detail), kind, turn, end, owed: debt };
    if (held?.kind === "message" && held.turn === turn) held.line ??= line;
    queue.push(line);
    pump();
  }

  /** `ctx.speak`: a sentence of this turn's answer, said now. The sentences of one answer share one line on the bar. */
  function speakAnswer(turn, text, { kind = "answer", detail = "" } = {}) {
    if (ended) return;
    const same = turn.barId && (lastLine === turn.barId || [speaking, ...queue].some((l) => l?.barId === turn.barId));
    const part = barText(text, detail);
    turn.shown = turn.full ?? (same ? clip(`${turn.shown} ${part}`, SHOWN_MAX, { shown: true }) : part);
    if (!same) turn.barId = `s${++saidNo}`;
    turn.lines.push(clip(text));
    waits.delete(turn); // also when this sentence only goes on the bar
    // told to stop, or spoken over: the rest of this answer goes on the bar only
    if (stops !== turn.stops || turn.muted) return show(turn.barId, turn.shown);
    speak(text, { kind, turn, barId: turn.barId, shown: turn.shown });
  }

  /** `ctx.show`: the bar's text of this turn's answer, while it is still the line on the bar. */
  function showAnswer(turn, text) {
    if (ended) return;
    turn.full = turn.shown = clip(text, SHOWN_MAX, { shown: true });
    if (!turn.barId) return;
    for (const line of [speaking, ...queue]) if (line?.barId === turn.barId) line.shown = turn.full;
    if (lastLine === turn.barId) show(turn.barId, turn.full);
  }

  /** Stops what is being said at once. What was still to be said stays on the bar. `cut`: why, for the log. */
  function hush(cut) {
    heardNews(false);
    if (speaking) service.hush();
    let cutOff = [];
    if (speaking || playing) {
      send({ t: "flush", n: ++flushNo });
      playing = false;
      cutOff = timings.interrupt(cut);
    }
    const waiting = queue.splice(0);
    for (const line of [...cutOff, speaking, ...waiting]) {
      if (!line) continue;
      messageSaid(line); // spoken over: it won't be heard any further
      if (line.turn && (line.kind === "answer" || line.kind === "partial")) line.turn.muted = true;
      if (line.owed) owed.delete(line.owed); // it is on the bar
      timings.drop(line, cut);
    }
    for (const item of waiting) {
      if (item.kind !== "wait") show(item.barId, item.shown);
      if (item.end) end(item.end);
    }
    settle();
    updateState();
  }

  function sayDone({ id, cut }) {
    if (speaking?.id !== id) return;
    const item = speaking;
    speaking = null;
    timings.done(item);
    item.over = true; // all of its audio is out
    if (!cut && !playing) messageSaid(item);
    settle();
    if (item.owed) owed.delete(item.owed); // the service is done with it: it is on the bar, sounded or not
    if (counts(item)) lastAddressed = clock.now();
    if (item.news && item.news === reading) {
      reading.said = true;
      if (cut || !reading.sounded) heardNews(false);
      else if (!playing) heardNews(true);
    }
    if (item.end) return endAfterPlayback(item.end);
    pump();
    armFill(FILL_MS);
  }

  // ---------- fillers: no long silence while he waits for a first answer ----------

  /** The turn he waits on: the one being chosen, else the newest `check` command he hasn't told Manta to stop about. */
  const awaited = () => (request?.state === "choosing" ? request.record : [...waits].reverse().find((turn) => turn.stops === stops) ?? null);

  const silent = () => !ended && !ending && !userSpeaking && !speaking && !queue.length && !playing;

  function armFill(ms) {
    if (!silent() || !awaited()) return;
    clock.clearTimeout(fill);
    // behind an open question, not before his time to answer it is over
    fill = clock.setTimeout(() => {
      const turn = awaited();
      if (!turn || !silent() || awaitingReply()) return;
      speak((turn.fills = (turn.fills ?? 0) + 1) % 2 ? t.stillLooking : t.stillSlow, { kind: "wait", turn });
    }, carry ? Math.max(ms, lastAddressed + CARRY_HOLD_MS - clock.now()) : ms);
  }

  // ---------- answers that come after their turn ----------

  function follow(later, turn, command) {
    const debt = { turn, command, answer: null };
    owed.add(debt);
    const arrived = (answer) => {
      if (ended) return;
      waits.delete(turn);
      if (!answer?.say) return void owed.delete(debt);
      debt.answer = answer;
      lates.push(debt);
      wake();
    };
    Promise.resolve(later)
      .then(arrived, (e) => {
        log({ event: "command_failed", turn: turn.id, command, error: String(e?.code ?? e?.name ?? "error") });
        arrived({ say: t.couldntFinish });
      })
      .catch(failed);
  }

  /** Says the oldest late answer, at a quiet moment only. After "stop" it goes on the bar. Either way, a question Manta left open is over. */
  function deliverLate() {
    while (lates.length && free() && !awaitingReply()) {
      const debt = lates.shift();
      carry = null;
      const { say, detail, remember } = debt.answer;
      debt.turn.exchange.said = remember ?? say;
      if (stops === debt.turn.stops) return speak(say, { detail, kind: "late", turn: debt.turn, owed: debt });
      owed.delete(debt);
      const id = `s${++saidNo}`;
      show(id, barText(say, detail));
      timings.drop({ id, kind: "late", turn: debt.turn }, "stop");
      leaveTimeToReact();
    }
  }

  function endAfterPlayback(code) {
    if (!playing) return end(code);
    ending = { code, timer: clock.setTimeout(() => end(code), BYE_PLAYED_MS) };
  }

  // ---------- the held answer (spec §6): timed here, so that nothing but this box decides that it goes ----------

  const wordsPending = () => userSpeaking || (!!request && request.state !== "done" && !!wordsOf(request));

  function hold({ kind: asked, title, text, send: go }, turn, command) {
    if (ended || ending) return;
    const kind = asked === "message" ? "message" : "answer"; // the app rejects a message with any other
    dropHeld("replaced");
    const item = (held = { id: `p${++holdNo}`, kind, title, send: go, due: false, timer: null, turn, command });
    // he can still say no after hearing what Manta says about a message: its 4 s start then (`messageSaid`)
    countDown(item, kind === "message" ? MESSAGE_LATEST_MS : PENDING_MS);
    send({ t: "pending", id: item.id, title, text, ms: PENDING_MS, ...(kind === "answer" ? {} : { kind }) });
  }

  function countDown(item, ms) {
    clock.clearTimeout(item.timer);
    item.timer = clock.setTimeout(() => {
      item.due = true;
      sendHeld();
    }, ms);
  }

  /** `line` has been heard out, or cut off: when it is the sentence about the held message, the 4 s start now, once. */
  function messageSaid(line) {
    if (!held || held.line !== line || held.counting || held.due) return;
    held.counting = true;
    countDown(held, PENDING_MS);
  }

  /** What is held doesn't go: an answer's question stays open. */
  function dropHeld(why) {
    if (!held) return;
    const { id, kind, timer } = held;
    clock.clearTimeout(timer);
    held = null;
    send({ t: "pending_done", id, outcome: "not_sent" });
    log({ event: kind, outcome: "not_sent", why });
    updateState();
  }

  /**
   * Sends the held answer once its 4 s are over and everything he said has been understood. The send reads the question first, and the
   * answer stays held, and so stoppable, until `commit` says the engine may be called.
   */
  function sendHeld() {
    const item = held;
    if (ended || ending || !item?.due || item.reading || wordsPending()) return;
    item.reading = true;
    running++;
    updateState();
    (async () => {
      let result;
      let committed = false;
      const commit = () => {
        if (ended || ending || held !== item || !item.due || wordsPending()) return false;
        held = null;
        return (committed = true);
      };
      try {
        result = await item.send(commit);
      } catch (e) {
        log({ event: "command_failed", command: item.command, error: String(e?.code ?? e?.name ?? "error") });
        // a message that failed after it could go may have gone
        const say = item.kind === "message" && committed ? t.unknownIfSent(item.title) : t.didntWork;
        result = { outcome: "failed", say, detail: await reasonInLanguage(reasonOf(e)) };
      }
      running--;
      item.reading = false;
      if (!committed) {
        if (held !== item) return updateState(); // taken back or replaced during the read: its card says so already
        if (result.outcome === "waiting") {
          updateState();
          return sendHeld(); // he is speaking, or another answer is being looked at
        }
        held = null; // settled by the read alone: the engine isn't asked
      }
      log({ event: item.kind, outcome: result.outcome });
      if (ended) return;
      send({ t: "pending_done", id: item.id, outcome: result.outcome, ...(result.say ? { message: result.say } : {}) });
      if (result.say) speak(result.say, { detail: result.detail, turn: item.turn });
      else updateState();
    })().catch(failed);
  }

  // ---------- the window's commands ----------

  function inWindow(name, args) {
    if (ended) return Promise.resolve({ timedOut: true });
    const id = `d${++doNo}`;
    return new Promise((resolve) => {
      const timer = clock.setTimeout(() => {
        pending.delete(id);
        resolve({ timedOut: true });
      }, name === "send_notes" ? SEND_NOTES_DID_MS : DID_MS);
      pending.set(id, (answer) => {
        clock.clearTimeout(timer);
        pending.delete(id);
        resolve(answer);
      });
      send({ t: "do", id, name, args });
    });
  }

  // ---------- requests ----------

  const wordsOf = (r) => [...r.segments.values(), ...r.typed].map((s) => s.trim()).filter(Boolean).join(" ");

  function openRequest() {
    if (request && request.state !== "done") return request;
    request = { id: ++requestNo, segments: new Map(), typed: [], state: "open", seq: 0, stash: null, record: null };
    return request;
  }

  const heard = (r, final) => {
    lastLine = `h${r.id}`;
    send({ t: "heard", id: lastLine, text: wordsOf(r), final });
  };

  // Nothing here is expected to throw. If it does, he is told: a request never just disappears.
  function failed(e) {
    log({ event: "desk_failed", error: String(e?.name ?? "error"), message: String(e?.message ?? e) });
    speak(t.didntWork);
  }

  // A box error is written in English. In a French call it is translated for the bar; if that fails, the English reason beats none.
  async function reasonInLanguage(reason) {
    if (!reason || !translate) return reason;
    try {
      return await translate(reason, []);
    } catch (e) {
      log({ event: "translation_failed", error: String(e?.name ?? "error") });
      return reason;
    }
  }

  /** The project list; after `LIST_MS`, or when the read fails, the last one read in this call. With none read yet, the read is waited for. */
  async function projectList() {
    const read = projects().then((list) => (lastList = list));
    if (!lastList) return read;
    let timer;
    const late = new Promise((resolve) => (timer = clock.setTimeout(() => resolve(null), LIST_MS)));
    try {
      const list = await Promise.race([read, late]);
      if (list) return list;
      log({ event: "projects_slow" });
      return lastList;
    } catch (e) {
      log({ event: "projects_failed", error: String(e?.name ?? "error") });
      return lastList;
    } finally {
      clock.clearTimeout(timer);
    }
  }

  async function chooseFor(r) {
    const words = wordsOf(r);
    const stop = held ? stopsHold(words) : null;
    const notSent = held?.kind === "message" ? t.notSentMessage : t.notSentAnswer;
    r.record ??= timings.turn(r.id, playing);
    r.record.stops = stops;
    if (stop) dropHeld("said");
    if (stop === "only") {
      r.state = "done";
      lastAddressed = clock.now();
      carry = null;
      heard(r, true);
      history.push({ words, said: notSent });
      while (history.length > 3) history.shift();
      Object.assign(r.record, { over: true, entry: { event: "turn", turn: r.id, words, result: "not_sent", said: notSent } });
      speak(notSent, { turn: r.record });
      return settle();
    }
    const seq = ++r.seq;
    r.state = "choosing";
    r.stash = null;
    updateState();
    heard(r, true);
    armFill(CHOICE_WAIT_MS);
    let result;
    const list = { projects: [] };
    try {
      list.projects = await projectList();
      // the slowest read of an answer starts while the command is being chosen
      const about = projectIn(list.projects, words)?.slug ?? talk.project ?? screen.project;
      if (about) lookup?.ahead?.(about);
      const choice = await choose({
        words, screen: await screenForChooser(screen, lookup), projects: list.projects, history: [...history], shown: talk.shown?.view ?? null, question: carry?.question ?? null, behind: carry?.words || null, lastProject: talk.project,
      });
      result = { choice };
    } catch (e) {
      log({ event: "chooser_failed", turn: r.id, error: e?.name === "TimeoutError" ? "timeout" : e?.status ? `status ${e.status}` : "error" });
      result = { failed: true };
    }
    if (ended || r.seq !== seq || r.state !== "choosing") return;
    const use = () => act(r, words, result, list.projects);
    // he went on talking: keep the choice until his turn ends (dropped if he added words)
    if (userSpeaking) r.stash = use;
    else await use();
  }

  async function act(r, words, result, list) {
    r.state = "done";
    clock.clearTimeout(fill);
    const at = clock.now();
    const turn = r.record;
    const entry = (turn.entry = { event: "turn", turn: r.id, words, choiceMs: at - turn.endAt });
    const exchange = (turn.exchange = { words, said: "" });
    history.push(exchange);
    while (history.length > 3) history.shift();

    // "Send it or not?" is answered by his very next words or never: whatever becomes of them, it and the words behind it are gone.
    const asked = carry;
    if (asked?.question === t.sendOrNot) carry = null;

    turn.stops = stops;
    /** The turn is over: its line is written now, or when its answer is first heard. */
    const over = () => {
      turn.over = true;
      settle();
      armFill(FILL_MS);
    };
    // `remember`: what later choices are told was said, when the sentence itself must not go back to the voice service's maker
    const finish = (text, { detail = "", end: code = null, remember = null, kind = "other" } = {}) => {
      exchange.said = remember ?? text;
      Object.assign(entry, { said: detail ? `${text} ${detail}` : text, resultMs: clock.now() - turn.endAt });
      // told to stop while this was on its way: it goes on the bar and isn't spoken
      if (stops !== turn.stops && !code) {
        show(`s${++saidNo}`, barText(text, detail));
        updateState();
      } else speak(text, { detail, end: code, kind, turn });
      over();
    };

    if (result.failed) {
      dropHeld("not_understood");
      lastAddressed = at;
      entry.result = "failed";
      return finish(t.didntGoThrough);
    }
    const prior = asked?.words ?? "";
    const chosen = result.choice;
    const choice = checkChoice(chosen, {
      words: prior ? `${prior} ${words}` : words, latest: words, question: asked?.question ?? null, projects: list, commands, screen, shown: talk.shown?.view ?? null, leftNote: leftNoteOf(talk, screen), language,
    });
    entry.result = choice.kind === "command" ? choice.name : choice.kind;
    if (choice.kind !== chosen.kind) entry.checkFailed = chosen.name;
    if (choice.why) entry.why = choice.why;

    // Words said while an answer is held let it go only when they are a clear yes or ask for something else. Decided here, when they are
    // used, so that an answer put on hold while they were being chosen is covered too.
    if (held) {
      const asksElse = choice.kind === "command" && choice.name !== "go_back" && choice.name !== "stop_talking";
      const yes = isClearYes(words, language);
      if (choice.name === "end_call" || (!asksElse && !yes)) dropHeld(choice.name ?? choice.kind);
      else if (!asksElse && !asked) {
        // the yes was for the card: whatever the model made of it isn't run or said
        lastAddressed = at;
        over();
        sendHeld();
        return updateState();
      }
    }

    if (choice.kind === "not_for_manta") {
      if (choice.declined) carry = null;
      over();
      sendHeld();
      return updateState();
    }
    lastAddressed = at;
    if (choice.kind === "unclear") {
      carry = { words: choice.drop ? "" : [carry?.words, words].filter(Boolean).join(" "), question: choice.question };
      return finish(choice.question);
    }
    carry = null;
    if (choice.kind === "declined") return finish(t.leftIt);
    const unmatched = choice.kind === "no_such_command";
    const fallback = unmatched ? commands.find((c) => c.fallback) : null;
    if (unmatched && !fallback) {
      finish(choice.wanted ? t.cant(choice.wanted) : t.cantThat);
      return sendHeld();
    }

    const command = fallback ?? commands.find((c) => c.name === choice.name);
    const args = unmatched ? { wanted: choice.wanted, ...(choice.project ? { project: choice.project } : {}) } : choice.args;
    const ack = command.ack === "check" ? t.letMeCheck : command.ack === "doing" ? t.acks[ackNo++ % t.acks.length] : null;
    const ctx = {
      screen, projects: list, callId, turn: r.id, at: turn.endAt, t, log, language, talk, clock, records, callSignal: callAbort.signal,
      words: prior ? `${prior} ${words}` : words,
      translate: translate ? (text) => translate(text, list.map((p) => p.name)) : null,
      rpc, summaryOf, lookup, pick, window: inWindow, answers, classify,
      hold: (card) => hold(card, turn, command.name),
      speak: (text, options) => speakAnswer(turn, text, options),
      show: (text) => showAnswer(turn, text),
      hush: () => {
        stops++;
        news?.giveUp();
        hush("stop");
      },
    };
    // another answer replaces the held one, which doesn't go while this one is looked at
    const replaced = command.name === "answer_question" ? held : null;
    if (replaced) {
      clock.clearTimeout(replaced.timer);
      replaced.due = false;
    }
    running++;
    if (command.ack === "check") {
      waits.add(turn);
      turn.command = command.name;
    }
    updateState();
    if (!replaced) sendHeld();
    let outcome = null;
    const run = (async () => {
      try {
        return await command.run(ctx, args);
      } catch (e) {
        log({ event: "command_failed", turn: r.id, command: command.name, error: String(e?.code ?? e?.name ?? "error") });
        return { say: t.didntWork, detail: await reasonInLanguage(reasonOf(e)), plain: true, kind: "other" };
      }
    })().then((o) => (outcome = o));

    let acked = false;
    if (ack) {
      await Promise.race([run, new Promise((resolve) => clock.setTimeout(resolve, ACK_WAIT_MS))]);
      if (!outcome && !ended && !turn.lines.length) {
        acked = true;
        speak(ack, { kind: "ack", turn });
      }
    }
    await run;
    running--;
    if (replaced && held === replaced) dropHeld("replaced");
    if (!outcome.later) waits.delete(turn);
    if (ended) {
      // the call's end wrote this turn and what it still owed; the promise is only kept from failing unheard
      outcome.later?.catch((e) => log({ event: "command_failed", turn: r.id, command: command.name, error: String(e?.code ?? e?.name ?? "error") }));
      return;
    }
    if (outcome.later) follow(outcome.later, turn, command.name);
    if (outcome.spoken || !outcome.say) {
      exchange.said = outcome.remember ?? turn.lines.join(" ");
      updateState();
      return over();
    }
    const prefix = ack && !acked && !outcome.plain && !turn.lines.length ? `${ack} ` : "";
    // the command asks him something back (which project?): the next words answer it, with these behind them
    if (outcome.ask && requestNo === r.id) carry = { words: [prior, words].filter(Boolean).join(" "), question: outcome.say };
    const kind = outcome.kind ?? (outcome.ask || outcome.end ? "other" : "answer");
    finish(`${prefix}${outcome.say}`, { detail: outcome.detail, end: outcome.end ?? null, remember: outcome.remember, kind });
  }

  // ---------- what the voice service hears ----------

  const on = {
    speechStart() {
      userSpeaking = true;
      clock.clearTimeout(fill);
      hush("speech");
    },
    speechEnd() {},
    words({ turn, text }) {
      if (ended || seenTurns.has(turn)) return;
      const r = openRequest();
      r.segments.set(turn, text);
      if (r.state === "choosing" && text.trim()) {
        r.stash = null;
        r.state = "open"; // the choice being made is for fewer words than he has said
      }
      heard(r, false);
    },
    turnEnd({ turn }) {
      userSpeaking = false;
      if (ended || seenTurns.has(turn)) return pump();
      seenTurns.add(turn);
      const r = request;
      if (r?.state === "open" && wordsOf(r)) {
        chooseFor(r).catch(failed);
      } else if (r?.state === "choosing" && r.stash) {
        const use = r.stash;
        r.stash = null;
        use().catch(failed);
      }
      sendHeld(); // speech that added no words
      pump();
      armFill(FILL_MS);
    },
    audio(pcm) {
      if (ended || !speaking) return;
      const wasSilent = !playing;
      playing = true;
      uncounted = !counts(speaking);
      if (speaking.news) speaking.news.sounded = true;
      timings.audio(speaking, pcm.length, wasSilent);
      if (speaking.owed) owed.delete(speaking.owed);
      socket.sendAudio(pcm);
    },
    sayDone,
    problem(message) {
      log({ event: "service_problem", message });
    },
    closed({ code }) {
      end(code === "lost" ? "service_lost" : "service_refused");
    },
  };

  // ---------- the window ----------

  function typed(msg) {
    if (seenTexts.has(msg.id)) return;
    seenTexts.add(msg.id);
    hush("typed");
    const r = openRequest();
    r.typed.push(msg.text);
    r.seq++;
    r.stash = null;
    r.state = "open";
    r.record = null; // the words end now
    chooseFor(r).catch(failed);
  }

  function mute(isOn) {
    if (isOn === !!muteTimer) return;
    if (isOn) muteTimer = clock.setInterval(() => service.audio(Buffer.alloc(FRAME_BYTES)), FRAME_MS);
    else {
      clock.clearInterval(muteTimer);
      muteTimer = null;
    }
  }

  async function start() {
    let list = [];
    try {
      list = lastList = await projects();
    } catch (e) {
      log({ event: "projects_failed", error: String(e?.name ?? "error") });
    }
    let opened;
    try {
      opened = await openService({ names: list.map(labelOf), on, language });
    } catch (e) {
      log({ event: "service_open_failed", code: e?.code ?? "error", message: e?.message });
      return end(e?.code === "lost" ? "service_lost" : "service_refused");
    }
    if (ended) return void opened.close();
    service = opened;
    started = true;
    startedAt = lastAddressed = lastPing = clock.now();
    send({ t: "ready", callId });
    updateState();
  }

  function tick() {
    const now = clock.now();
    if (now - lastPing >= PING_MS) {
      lastPing = now;
      if (missedPings >= MISSED_PINGS) {
        socket.terminate();
        return end("user", { silent: true });
      }
      missedPings++;
      socket.ping();
      // the window can't see pings: the state again tells it the box is still there
      if (state) send({ t: "state", state });
    }
    if (!started) return;
    if (now - startedAt >= LIMIT_MS) return end("limit");
    if (lates.length && !awaitingReply()) wake(); // his time to answer is over
    const busy = userSpeaking || speaking || queue.length || reading || held || running > 0 || request?.state === "choosing" || owed.size > 0;
    if (!busy && now - lastAddressed >= SILENCE_MS) end("silence");
  }

  /** Ends the call. `silent`: the window is already gone. */
  function end(code, { silent = false } = {}) {
    if (ended) return Promise.resolve();
    if (held) {
      // whatever ends the call, a held answer doesn't go
      clock.clearTimeout(held.timer);
      if (!silent) send({ t: "pending_done", id: held.id, outcome: "not_sent" });
      log({ event: held.kind, outcome: "not_sent", why: code });
      held = null;
    }
    timings.interrupt("ended");
    for (const line of [speaking, ...queue]) if (line) timings.drop(line, "ended");
    // answers he was still waiting for go with the call
    const pendingTurns = new Map([...waits].map((turn) => [turn, turn.command]));
    for (const debt of owed) pendingTurns.set(debt.turn, debt.command);
    for (const turn of timings.open()) timings.write(turn, { ended: true });
    for (const [turn, command] of pendingTurns) log({ event: "lookup", turn: turn.id, command, undelivered: true });
    if (!silent) send({ t: "ended", code, message: endMessage(code) });
    ended = true;
    news?.giveUp();
    talk.lookup?.abort();
    callAbort.abort();
    clock.clearTimeout(fill);
    clock.clearTimeout(helloTimer);
    clock.clearInterval(ticker);
    if (muteTimer) clock.clearInterval(muteTimer);
    if (ending) clock.clearTimeout(ending.timer);
    for (const resolve of [...pending.values()]) resolve({ timedOut: true });
    log({ event: "ended", code, billedSeconds: service?.seconds() ?? 0 });
    socket.close();
    onEnd();
    const closing = service?.close() ?? Promise.resolve();
    return closing.catch((e) => log({ event: "service_close_failed", error: String(e?.name ?? "error") }));
  }

  helloTimer = clock.setTimeout(() => end("bad_hello"), HELLO_MS);
  ticker = clock.setInterval(tick, TICK_MS);
  lastPing = clock.now();

  return {
    end,
    /** News for this call (news.mjs `offer`); null when it can't be said here. */
    offer: (payload, from) => (news && started && !ended && !ending ? news.offer(payload, from) : null),
    /** A text frame from the window. */
    text(raw) {
      if (ended) return;
      const msg = parseToBox(raw);
      if (!msg) return; // an unknown `t` is ignored (§5.2)
      if (msg.t === "hello") {
        if (helloSeen) return;
        helloSeen = true;
        clock.clearTimeout(helloTimer);
        screen = msg.screen;
        talk.project = screen.project;
        return void start().catch((e) => {
          failed(e);
          end("service_lost");
        });
      }
      if (!started) return;
      switch (msg.t) {
        case "screen":
          if (msg.screen.project && msg.screen.project !== screen.project) talk.project = msg.screen.project;
          // the question shown was on the screen he has left: the next answer shows one again (a held answer is not affected)
          if (placeOf(msg.screen) !== placeOf(screen)) talk.shown = null;
          screen = msg.screen;
          followOpenNote(talk, screen);
          return;
        case "text":
          return typed(msg);
        case "mute":
          return mute(msg.on);
        case "played":
        case "flushed":
          playing = msg.t === "flushed" ? msg.playing : false;
          if (msg.t === "played") timings.played();
          if (msg.t === "played" && held?.line?.over) messageSaid(held.line);
          if (msg.t === "played" && !uncounted) lastAddressed = clock.now(); // the minute of silence starts when Manta has been heard out
          if (ending) return void end(ending.code);
          if (!playing && reading?.said) heardNews(true);
          updateState();
          armFill(FILL_MS);
          return;
        case "did": {
          const resolve = pending.get(msg.id);
          if (resolve) resolve(msg.ok ? { ok: true, data: msg.data } : { ok: false, code: msg.code, message: msg.message });
          return;
        }
        case "dont_send":
          if (held?.id === msg.id) dropHeld("dont_send"); // a press after it went changes nothing: the card then says it went
          return;
        case "end":
          return end("user");
        default:
      }
    },
    /** A binary frame from the window. */
    audio(pcm) {
      if (ended || !started || muteTimer) return;
      service.audio(pcm);
    },
    pong() {
      missedPings = 0;
    },
    /** The window's socket closed. */
    gone() {
      return end("user", { silent: true });
    },
  };
}

/** One call at a time: a new window takes over, and the first says so (§9). */
export function createDesk() {
  let current = null;
  return {
    /** `make(onEnd)` builds the call. */
    start(make) {
      current?.end("taken_over");
      const call = make(() => {
        if (current === call) current = null;
      });
      current = call;
      return call;
    },
    /** The box is stopping. */
    close() {
      return current?.end("box_stopping") ?? Promise.resolve();
    },
    active: () => current !== null,
    /** A notification about to go out: null with no live call, else whether it was heard. */
    offer: (payload, from) => current?.offer(payload, from) ?? null,
  };
}
