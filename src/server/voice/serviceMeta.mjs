// The voice service (spec 2026-12-27-voice-mode-v1.md §5.3). The ONLY file with Meta's voice address and events: everything else talks to
// `openVoiceService`. Meta only hears and speaks: replies are held (`create_response: false`), and a sentence is said only when the box asks.
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { SAMPLE_RATE } from "../../shared/voiceWire.mjs";

const URL_VOICE = "wss://api.meta.ai/v1/voice/realtime";
const MODEL = "muse-realtime-voice-1.0";
const END_OF_TURN_MS = 600;
const OPEN_MS = 30_000;
const FINAL_WORDS_MS = 1500;
const REPLY_MS = 15_000; // a sentence whose reply doesn't start in this long is given up
const CLOSE_MS = 3000;
const NAMES_MAX = 200;

// Meta has no language setting for what it hears (its docs, 27 Dec 2026): the instructions say it. A French call takes one of its French
// voices; an English one keeps the default.
const LANGUAGES = { en: { name: "English", voice: null, hears: "" }, fr: { name: "French", voice: "flannel", hears: " The user speaks French, sometimes mixed with English." } };

const instructions = (names, language) =>
  `You are only a voice. Speak only when an instruction tells you to. Say exactly the text between the markers, in ${language.name}, and nothing before or after it.` +
  language.hears +
  (names.length ? ` The user's projects are called ${names.slice(0, NAMES_MAX).join(", ")}.` : "");

const format = { type: "audio/pcm", rate: SAMPLE_RATE };

/**
 * @param {{ key: string, names: string[], on: {
 *   speechStart(): void, speechEnd(): void, words(w: { turn: number, text: string, final: boolean }): void, turnEnd(t: { turn: number }): void,
 *   audio(pcm: Buffer): void, sayDone(d: { id: string, spoken: string, cut: boolean }): void, problem(message: string): void,
 *   closed(c: { code: "refused" | "lost" | "limit", message: string }): void },
 *   connect?: (url: string) => import("ws").WebSocket, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, now?: () => number }} deps
 */
export function openVoiceService({ key, names, on, language = "en", connect = (url) => new WebSocket(url), setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }) {
  const spoken = LANGUAGES[language] ?? LANGUAGES.en;
  const clean = (text) => (key ? String(text ?? "").split(key).join("[key]") : String(text ?? ""));
  const ws = connect(URL_VOICE);
  let connectedAt = null;
  let endedAt = null;
  let closing = false;
  let lastError = null; // { type, param, message }

  const turns = new Map(); // item id → { turn, text, ended, waiting }
  let turnNo = 0;
  let turnOpen = false;
  let current = null; // the item being heard

  let say = null; // { id, eventIds, responseId, started, spoken, cut, timer }
  let replying = false; // is the latest reply the one `say` asked for?

  const send = (type, fields = {}) => {
    const eventId = `evt_${randomUUID()}`;
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event_id: eventId, type, message: { type, ...fields } }));
    return eventId;
  };

  const finishSay = () => {
    const s = say;
    if (!s) return;
    say = null;
    replying = false;
    clearTimer(s.timer);
    on.sayDone({ id: s.id, spoken: s.spoken, cut: s.cut });
  };

  const heard = (itemId) => {
    let t = turns.get(itemId);
    if (!t) {
      if (!turnOpen) turnNo++;
      turnOpen = true;
      t = { turn: turnNo, text: "", ended: false, waiting: null };
      turns.set(itemId, t);
      if (turns.size > 20) turns.delete(turns.keys().next().value);
    }
    current = itemId;
    return t;
  };

  const endTurn = (t) => {
    if (t.ended) return;
    t.ended = true;
    clearTimer(t.waiting);
    on.turnEnd({ turn: t.turn });
  };

  function handle(type, m) {
    switch (type) {
      case "input_audio_buffer.speech_started":
        if (!turnOpen) turnNo++;
        turnOpen = true;
        current = null;
        if (say) {
          say.cut = true; // Meta stops the reply itself; what still arrives of it is dropped
        }
        on.speechStart();
        return;
      case "input_audio_buffer.speech_stopped":
        on.speechEnd();
        return;
      case "conversation.item.input_audio_transcription.delta": {
        const t = heard(m.item_id ?? current ?? `turn${turnNo}`);
        if (t.ended) return;
        t.text += m.delta ?? "";
        on.words({ turn: t.turn, text: t.text, final: false });
        if (t.waiting) endTurn(t);
        return;
      }
      case "input_audio_buffer.committed": {
        const t = heard(m.item_id ?? current ?? `turn${turnNo}`);
        turnOpen = false;
        current = null;
        if (t.ended) return;
        if (t.text.trim()) endTurn(t);
        else t.waiting = setTimer(() => endTurn(t), FINAL_WORDS_MS);
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const t = heard(m.item_id ?? current ?? `turn${turnNo}`);
        if (t.ended || (t.text.trim() && t.waiting === null)) return; // a later correction is ignored
        t.text = m.transcript ?? "";
        on.words({ turn: t.turn, text: t.text, final: true });
        if (t.waiting) endTurn(t);
        return;
      }
      case "response.created":
        replying = !!say && say.responseId === null;
        if (replying) {
          say.responseId = m.response?.id ?? m.response_id ?? "";
          clearTimer(say.timer);
          if (say.cut) send("response.cancel");
        }
        return;
      case "response.output_audio.delta":
        if (replying && say && !say.cut) on.audio(Buffer.from(m.delta, "base64"));
        return;
      case "response.output_audio_transcript.done":
        if (replying && say && !say.cut) say.spoken += m.transcript ?? "";
        return;
      case "response.done":
        if (replying) {
          if ((m.response?.status ?? m.status ?? "completed") !== "completed") say.cut = true;
          finishSay();
        }
        replying = false;
        return;
      case "error": {
        lastError = { type: m.error?.type, param: m.error?.param, message: clean(m.error?.message ?? "error") };
        on.problem(lastError.message);
        // A refused instruction would leave response.create to say something of its own: nothing of that reply is played.
        if (say && say.eventIds.includes(m.error?.event_id)) {
          say.cut = true;
          if (say.responseId !== null) send("response.cancel");
        }
        return;
      }
      case "safety_violation":
        on.problem(`Meta's safety check blocked ${m.violation_type === "PROMPT" ? "the request" : "a reply"}`);
        return;
      default:
    }
  }

  const closeCode = (code) => {
    if (code === 1013 || lastError?.type === "rate_limit_error") return "limit";
    if (code === 1008) return connectedAt !== null && now() - connectedAt >= 59 * 60_000 ? "limit" : "refused";
    return "lost";
  };

  const api = {
    audio(pcm) {
      send("input_audio_buffer.append", { audio: pcm.toString("base64") });
    },
    say(id, text) {
      if (say) throw new Error("one sentence at a time: the desk queues");
      const safe = String(text).replaceAll("<<<", "").replaceAll(">>>", "");
      const item = send("conversation.item.create", {
        item: { type: "instruction", role: "developer", content: [{ type: "input_text", text: `Say exactly the text between the markers, in ${spoken.name}, and nothing else.\n<<<\n${safe}\n>>>` }] },
      });
      say = { id, eventIds: [item], responseId: null, spoken: "", cut: false, timer: null };
      say.eventIds.push(send("response.create"));
      say.timer = setTimer(() => {
        on.problem("the voice service didn't start a reply");
        say.cut = true;
        finishSay();
      }, REPLY_MS);
    },
    hush() {
      if (!say) return;
      say.cut = true;
      if (say.responseId !== null) send("response.cancel");
    },
    close() {
      closing = true;
      if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
      return new Promise((resolve) => {
        const kill = setTimer(() => ws.terminate(), CLOSE_MS);
        ws.once("close", () => {
          clearTimer(kill);
          resolve();
        });
        ws.close(1000);
      });
    },
    seconds() {
      return connectedAt === null ? 0 : Math.round(((endedAt ?? now()) - connectedAt) / 100) / 10;
    },
  };

  return new Promise((resolve, reject) => {
    let ready = false;
    const fail = (code, message) => {
      if (ready) return;
      ready = true;
      clearTimer(timer);
      closing = true;
      reject(Object.assign(new Error(clean(message)), { code }));
    };
    const timer = setTimer(() => {
      fail("lost", "the voice service didn't answer within 30 seconds");
      ws.terminate();
    }, OPEN_MS);

    ws.on("open", () => {
      connectedAt = now(); // billed from the handshake
      ws.send(JSON.stringify({
        model: MODEL,
        authorization: { access_token: key },
        session: {
          instructions: instructions(names, spoken),
          audio: {
            input: { format, turn_detection: { create_response: false, vad_settings: { type: "native_vad", endpointing_delay_ms: END_OF_TURN_MS } } },
            output: { format, ...(spoken.voice ? { voice: spoken.voice } : {}) },
          },
        },
      }));
    });
    ws.on("message", (raw) => {
      let event;
      try {
        event = JSON.parse(raw.toString());
      } catch {
        on.problem("the voice service sent something that isn't JSON");
        return;
      }
      if (event.type === "session.created" && !ready) {
        ready = true;
        clearTimer(timer);
        resolve(api);
        return;
      }
      handle(event.type, event.message ?? {});
    });
    ws.on("error", (e) => {
      lastError ??= { message: clean(e?.message ?? e) };
      fail("lost", lastError.message);
      if (ready && !closing) on.problem(clean(e?.message ?? e));
    });
    ws.on("close", (code) => {
      endedAt ??= now();
      if (!ready) {
        fail(closeCode(code), lastError?.message ?? `the voice service closed the connection (${code})`);
        return;
      }
      clearTimer(say?.timer);
      for (const t of turns.values()) clearTimer(t.waiting);
      if (closing) return;
      closing = true;
      on.closed({ code: closeCode(code), message: lastError?.message ?? `the voice service closed the connection (${code})` });
    });
  });
}
