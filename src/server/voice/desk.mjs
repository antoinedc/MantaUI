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
import { createNews } from "./news.mjs";
import { textsFor } from "./text.mjs";

export const SILENCE_MS = 60_000;
export const LIMIT_MS = 55 * 60_000;
export const PING_MS = 5000;
const MISSED_PINGS = 2;
const TICK_MS = 1000;
const ACK_WAIT_MS = 400;
const BYE_PLAYED_MS = 4000;
const NEWS_REACT_MS = 15_000; // news doesn't restart the minute of silence: it only leaves him this long to react
const SHOWN_MAX = 700; // the bar scrolls; what is spoken stays short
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

const clip = (text, max = SAY_MAX) => {
  const s = String(text ?? "").replace(/https?:\/\/\S+/g, "").replace(/[*_`#]+/g, "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, cut.lastIndexOf(" "))).trim();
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
 * @param {() => Promise<{slug: string, name: string}[]>} deps.projects
 * @param {(entry: object) => void} deps.log
 * @param {"en"|"fr"} [deps.language]  what Manta says (text.mjs)
 * @param {(text: string, names: string[]) => Promise<string>} [deps.translate]  English → French; throws when it can't
 * @param {object} [deps.clock]
 * @param {() => Promise<object>} [deps.redactor]  checks news for secrets; without it no news is said
 * @param {() => void} [deps.onEnd]
 * @param {{ question(input: object): Promise<object>, itemWait(input: object): Promise<object> }} [deps.answers]  the engines' answer calls
 * @param {(questionId: string) => Promise<void>} [deps.classify]  the settle check's classification of a stored question
 */
export function createCall({ callId, socket, openService, choose, commands, rpc, summaryOf, lookup, projects, log, clock = realClock, onEnd = () => {}, language = "en", translate = null, redactor = null, answers = null, classify = async () => {} }) {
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
  const queue = []; // { id, text, shown, end }
  let speaking = null; // the sentence at the service
  let playing = false; // the window may still be playing
  let flushNo = 0;
  let saidNo = 0;
  let ackNo = 0;
  let stops = 0; // times he told Manta to stop talking
  let ending = null; // { code, timer } : end once the goodbye has played
  let reading = null; // the news sentence, until it was played or given up: { done, sounded, said }
  let newsAudio = false; // the latest audio sent to the window was news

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

  // the answer shown for 4 s: { id, send, timer, due }
  let held = null;
  let holdNo = 0;

  // window commands
  const pending = new Map(); // id → resolve
  let doNo = 0;

  const send = (msg) => {
    if (!ended) socket.send(msg);
  };

  function updateState() {
    if (!started || ended) return;
    const next = speaking || queue.length ? "speaking" : request?.state === "choosing" || running > 0 ? "thinking" : "listening";
    if (next !== state) send({ t: "state", state: (state = next) });
    if (news) queueMicrotask(news.wake); // later: news must not start in the middle of what changed the state
  }

  // ---------- news (news.mjs) ----------

  const quiet = () => started && !ended && !ending && !userSpeaking && !speaking && !queue.length && !playing && !reading && !held && !carry && running === 0 && request?.state !== "choosing";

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
    queue.push({ id: `s${++saidNo}`, text, shown: text, end: null, news: item });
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
      }
      updateState();
    };
  }

  const news = redactor ? createNews({ quiet, read, t, translate, redactor, clock, log }) : null;

  // ---------- speech ----------

  function pump() {
    if (ended || speaking || userSpeaking || !queue.length) return updateState();
    speaking = queue.shift();
    send({ t: "said", id: speaking.id, text: speaking.shown });
    updateState();
    service.say(speaking.id, speaking.text);
  }

  function speak(text, { detail = "", end = null } = {}) {
    if (ended) return;
    const said = clip(text);
    queue.push({ id: `s${++saidNo}`, text: said, shown: clip(detail ? `${said} ${detail}` : said, SHOWN_MAX), end });
    pump();
  }

  /** Stops what is being said at once. What was still to be said stays on the bar. */
  function hush() {
    heardNews(false);
    if (speaking) service.hush();
    if (speaking || playing) {
      send({ t: "flush", n: ++flushNo });
      playing = false;
    }
    for (const item of queue.splice(0)) {
      send({ t: "said", id: item.id, text: item.shown });
      if (item.end) end(item.end);
    }
    updateState();
  }

  function sayDone({ id, cut }) {
    if (speaking?.id !== id) return;
    const item = speaking;
    speaking = null;
    if (!item.news) lastAddressed = clock.now();
    if (item.news && item.news === reading) {
      reading.said = true;
      if (cut || !reading.sounded) heardNews(false);
      else if (!playing) heardNews(true);
    }
    if (item.end) return endAfterPlayback(item.end);
    pump();
  }

  function endAfterPlayback(code) {
    if (!playing) return end(code);
    ending = { code, timer: clock.setTimeout(() => end(code), BYE_PLAYED_MS) };
  }

  // ---------- the held answer (spec §6): timed here, so that nothing but this box decides that it goes ----------

  const wordsPending = () => userSpeaking || (!!request && request.state !== "done" && !!wordsOf(request));

  function hold({ title, text, send: go }) {
    if (ended || ending) return;
    if (held) clock.clearTimeout(held.timer);
    const item = (held = { id: `p${++holdNo}`, send: go, due: false, timer: null });
    item.timer = clock.setTimeout(() => {
      item.due = true;
      sendHeld();
    }, PENDING_MS);
    send({ t: "pending", id: item.id, title, text, ms: PENDING_MS });
  }

  /** The held answer doesn't go: the question stays open. */
  function dropHeld(why) {
    if (!held) return;
    const { id, timer } = held;
    clock.clearTimeout(timer);
    held = null;
    send({ t: "pending_done", id, outcome: "not_sent" });
    log({ event: "answer", outcome: "not_sent", why });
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
        log({ event: "command_failed", command: "answer_question", error: String(e?.code ?? e?.name ?? "error") });
        result = { outcome: "failed", say: t.didntWork, detail: await reasonInLanguage(reasonOf(e)) };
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
      log({ event: "answer", outcome: result.outcome });
      if (ended) return;
      send({ t: "pending_done", id: item.id, outcome: result.outcome, ...(result.say ? { message: result.say } : {}) });
      if (result.say) speak(result.say, { detail: result.detail });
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
    request = { id: ++requestNo, segments: new Map(), typed: [], state: "open", seq: 0, stash: null, endAt: null };
    return request;
  }

  const heard = (r, final) => send({ t: "heard", id: `h${r.id}`, text: wordsOf(r), final });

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

  async function chooseFor(r) {
    const words = wordsOf(r);
    const stop = held ? stopsHold(words) : null;
    if (stop) dropHeld("said");
    if (stop === "only") {
      r.state = "done";
      lastAddressed = clock.now();
      carry = null;
      heard(r, true);
      history.push({ words, said: t.notSentAnswer });
      while (history.length > 3) history.shift();
      log({ event: "turn", turn: r.id, words, result: "not_sent", said: t.notSentAnswer });
      return speak(t.notSentAnswer);
    }
    const seq = ++r.seq;
    r.state = "choosing";
    r.stash = null;
    r.endAt ??= clock.now();
    updateState();
    heard(r, true);
    let result;
    const list = { projects: [] };
    try {
      list.projects = await projects();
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
    const at = clock.now();
    const entry = { event: "turn", turn: r.id, words, choiceMs: at - r.endAt };
    const exchange = { words, said: "" };
    history.push(exchange);
    while (history.length > 3) history.shift();

    // "Send it or not?" is answered by his very next words or never: whatever becomes of them, it and the words behind it are gone.
    const asked = carry;
    if (asked?.question === t.sendOrNot) carry = null;

    const stopsBefore = stops;
    // `remember`: what later choices are told was said, when the sentence itself must not go back to the voice service's maker
    const finish = (text, { detail = "", end: code = null, remember = null } = {}) => {
      exchange.said = remember ?? text;
      log({ ...entry, said: detail ? `${text} ${detail}` : text, resultMs: clock.now() - r.endAt, billedSeconds: service.seconds() });
      // told to stop while this was on its way: it goes on the bar and isn't spoken
      if (stops !== stopsBefore && !code) {
        send({ t: "said", id: `s${++saidNo}`, text: clip(detail ? `${clip(text)} ${detail}` : text, SHOWN_MAX) });
        return updateState();
      }
      speak(text, { detail, end: code });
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
        log({ ...entry, billedSeconds: service.seconds() });
        sendHeld();
        return updateState();
      }
    }

    if (choice.kind === "not_for_manta") {
      if (choice.declined) carry = null;
      log({ ...entry, billedSeconds: service.seconds() });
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
    if (choice.kind === "no_such_command") {
      finish(choice.wanted ? t.cant(choice.wanted) : t.cantThat);
      return sendHeld();
    }

    const command = commands.find((c) => c.name === choice.name);
    const ack = command.ack === "check" ? t.letMeCheck : command.ack === "doing" ? t.acks[ackNo++ % t.acks.length] : null;
    const ctx = {
      screen, projects: list, callId, turn: r.id, at: r.endAt, t, log, language, talk, clock,
      words: prior ? `${prior} ${words}` : words,
      translate: translate ? (text) => translate(text, list.map((p) => p.name)) : null,
      rpc, summaryOf, lookup, window: inWindow, answers, classify, hold,
      hush: () => {
        stops++;
        news?.giveUp();
        hush();
      },
    };
    // another answer replaces the held one, which doesn't go while this one is looked at
    const replaced = command.name === "answer_question" ? held : null;
    if (replaced) {
      clock.clearTimeout(replaced.timer);
      replaced.due = false;
    }
    running++;
    updateState();
    if (!replaced) sendHeld();
    let outcome = null;
    const run = (async () => {
      try {
        return await command.run(ctx, choice.args);
      } catch (e) {
        log({ event: "command_failed", turn: r.id, command: command.name, error: String(e?.code ?? e?.name ?? "error") });
        return { say: t.didntWork, detail: await reasonInLanguage(reasonOf(e)), plain: true };
      }
    })().then((o) => (outcome = o));

    let acked = false;
    if (ack) {
      await Promise.race([run, new Promise((resolve) => clock.setTimeout(resolve, ACK_WAIT_MS))]);
      if (!outcome && !ended) {
        acked = true;
        speak(ack);
      }
    }
    await run;
    running--;
    if (replaced && held === replaced) dropHeld("replaced");
    if (ended) {
      log({ ...entry, said: "", ended: true });
      return;
    }
    if (!outcome.say) {
      log({ ...entry, billedSeconds: service.seconds() });
      return updateState();
    }
    const prefix = ack && !acked && !outcome.plain ? `${ack} ` : "";
    // the command asks him something back (which project?): the next words answer it, with these behind them
    if (outcome.ask && requestNo === r.id) carry = { words: [prior, words].filter(Boolean).join(" "), question: outcome.say };
    finish(`${prefix}${outcome.say}`, { detail: outcome.detail, end: outcome.end ?? null, remember: outcome.remember });
  }

  // ---------- what the voice service hears ----------

  const on = {
    speechStart() {
      userSpeaking = true;
      hush();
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
    },
    audio(pcm) {
      if (ended || !speaking) return;
      playing = true;
      newsAudio = !!speaking.news;
      if (speaking.news) speaking.news.sounded = true;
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
    hush();
    const r = openRequest();
    r.typed.push(msg.text);
    r.seq++;
    r.stash = null;
    r.state = "open";
    r.endAt = null;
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
      list = await projects();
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
    const busy = userSpeaking || speaking || queue.length || reading || held || running > 0 || request?.state === "choosing";
    if (!busy && now - lastAddressed >= SILENCE_MS) end("silence");
  }

  /** Ends the call. `silent`: the window is already gone. */
  function end(code, { silent = false } = {}) {
    if (ended) return Promise.resolve();
    if (held) {
      // whatever ends the call, a held answer doesn't go
      clock.clearTimeout(held.timer);
      if (!silent) send({ t: "pending_done", id: held.id, outcome: "not_sent" });
      log({ event: "answer", outcome: "not_sent", why: code });
      held = null;
    }
    if (!silent) send({ t: "ended", code, message: endMessage(code) });
    ended = true;
    news?.giveUp();
    talk.lookup?.abort();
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
          if (msg.t === "played" && !newsAudio) lastAddressed = clock.now(); // the minute of silence starts when Manta has been heard out
          if (ending) return void end(ending.code);
          if (!playing && reading?.said) heardNews(true);
          updateState();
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
