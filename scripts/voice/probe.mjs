// Step 1 of voice mode (brief A): what Meta really does with held replies. Paid; under $0.20 a run.
//
//   META_API_KEY_FILE=<path> node scripts/voice/probe.mjs <folder of recorded requests (*.pcm, 16-bit mono 24 kHz)>
//
// Options: --delay 600|400 (end-of-turn delay), --early (also choose at speech_stopped), --say N (given sentences, default 20),
// --clips r01,r02 (only these). The recordings are read, never copied. Nothing is written but what it prints.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { FRAME_BYTES, FRAME_MS, SAMPLE_RATE } from "../../src/shared/voiceWire.mjs";

const URL_VOICE = "wss://api.meta.ai/v1/voice/realtime";
const URL_RESPONSES = "https://api.meta.ai/v1/responses";
const PROJECTS = ["Harbor", "Lantern", "Bluebird", "Cedar Notes"];
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000;

// 20 sentences of the kind the box says. Made-up names only.
export const SENTENCES = [
  "Harbor is open.", "Home is open.", "Back.", "Sent to Harbor.", "Nothing needs you.",
  "Harbor needs an answer, and two more are waiting.", "I can't clear notes yet.", "There's nothing to go back to.",
  "Harbor has no page yet.", "The login page is open.", "That didn't go through. Say it again.", "What should I do?",
  "There's no summary for Lantern yet.", "Bluebird finished the calendar fix and is testing reminders.", "Let me check.",
  "On it. Cedar Notes is open.", "I don't know if it went. Check the page.", "That didn't work.",
  "Lantern is waiting for your answer about the export format.", "Call ended after a minute of silence.",
];

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const delay = Number(opt("--delay", 600));
const early = args.includes("--early");
const sayCount = Number(opt("--say", SENTENCES.length));
const only = opt("--clips", null)?.split(",");
const dir = args[0];

const keyFile = process.env.META_API_KEY_FILE;
if (!keyFile || !dir) throw new Error("usage: META_API_KEY_FILE=<path> node scripts/voice/probe.mjs <clips folder>");
const key = readFileSync(keyFile, "utf8").trim();
const clean = (text) => String(text).split(key).join("[key]");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (v) => {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
};
const words = (s) => String(s).toLowerCase().replace(/[’]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, " ").split(" ").filter(Boolean);

/** Offset just past the last audible 20 ms window. */
function speechEnd(pcm) {
  let end = 0;
  for (let at = 0; at + 2 <= pcm.length; at += 20 * BYTES_PER_MS) {
    const part = pcm.subarray(at, at + 20 * BYTES_PER_MS);
    let sum = 0;
    for (let i = 0; i + 1 < part.length; i += 2) sum += part.readInt16LE(i) ** 2;
    if (Math.sqrt(sum / (part.length / 2)) >= 400) end = at + part.length;
  }
  return end;
}

// Stands in for the box's chooser: the same model and settings, a few commands, one function each.
const fn = (name, properties = {}) => ({ type: "function", name, parameters: { type: "object", properties, required: Object.keys(properties) } });
const string = { type: "string" };
const TOOLS = [
  fn("open_project", { project: string }), fn("open_page"), fn("show_note", { which: string }), fn("leave_note", { text: string }),
  fn("send_notes"), fn("answer_question", { option: { type: "integer" } }), fn("whats_new"), fn("project_status", { project: string }),
  fn("tell_project", { project: string, message: string }), fn("go_back"), fn("stop_talking"), fn("not_for_manta"),
];
const usage = { input: 0, output: 0 };
async function choose(text) {
  const res = await fetch(URL_RESPONSES, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "muse-ember-1.1", reasoning: { effort: "minimal" }, store: false, tools: TOOLS, parallel_tool_calls: false,
      instructions: `Turn what the user said into exactly one function call. Projects: ${PROJECTS.join(", ")}.`,
      input: text,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`chooser ${res.status}: ${clean(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  usage.input += data.usage?.input_tokens ?? 0;
  usage.output += data.usage?.output_tokens ?? 0;
  return (data.output ?? []).find((i) => i.type === "function_call")?.name ?? "none";
}

const ws = new WebSocket(URL_VOICE);
let connectedAt = 0;
let turn = null; // the request being measured
const unasked = []; // replies Meta started that nobody asked for
let asked = 0; // response.create sent and not yet answered
const replies = new Map(); // response id → { asked, firstAudioAt, said, done }
let current = null;
const eventTypes = new Set();

const send = (type, fields = {}) => ws.send(JSON.stringify({ event_id: `evt_${randomUUID()}`, type, message: { type, ...fields } }));
function sayExactly(text) {
  send("conversation.item.create", {
    item: { type: "instruction", role: "developer", content: [{ type: "input_text", text: `Say exactly the text between the markers.\n<<<\n${text}\n>>>` }] },
  });
  asked++;
  send("response.create");
}

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("no session.created within 30 s")), 30_000);
  ws.on("open", () => {
    connectedAt = Date.now();
    ws.send(JSON.stringify({
      model: "muse-realtime-voice-1.0",
      authorization: { access_token: key },
      session: {
        instructions:
          "You are only a voice. Speak only when an instruction tells you to. Say exactly the text between the markers, " +
          `in English, and nothing before or after it. The user's projects are called ${PROJECTS.join(", ")}.`,
        audio: {
          input: { format: { type: "audio/pcm", rate: SAMPLE_RATE }, turn_detection: { create_response: false, vad_settings: { type: "native_vad", endpointing_delay_ms: delay } } },
          output: { format: { type: "audio/pcm", rate: SAMPLE_RATE } },
        },
      },
    }));
  });
  ws.on("error", (e) => reject(new Error(clean(e.message))));
  ws.on("close", (code) => reject(new Error(`Meta closed the session (${code})`)));
  ws.on("message", (raw) => {
    const event = JSON.parse(raw);
    const m = event.message ?? {};
    const at = Date.now();
    eventTypes.add(event.type);
    if (event.type === "session.created") {
      clearTimeout(timer);
      resolve();
    } else if (event.type === "error") {
      console.log(`error event: ${clean(m.error?.message)}`);
    } else if (event.type === "safety_violation") {
      console.log(`safety_violation ${m.violation_type}`);
    } else if (event.type === "input_audio_buffer.speech_stopped" && turn) {
      turn.stoppedAt ??= at;
      if (early && !turn.early && turn.partial) turn.early = { text: turn.partial, result: choose(turn.partial).then((r) => ({ r, at: Date.now() })) };
    } else if (event.type === "input_audio_buffer.committed" && turn) {
      turn.endAt ??= at;
      turn.onEnd?.();
    } else if (event.type === "conversation.item.input_audio_transcription.delta" && turn) {
      turn.partial += m.delta;
      turn.firstWordAt ??= at;
    } else if (event.type === "conversation.item.input_audio_transcription.completed" && turn) {
      turn.final = m.transcript;
      turn.finalAt = at;
    } else if (event.type === "response.created") {
      const id = m.response?.id ?? m.response_id ?? `r${replies.size}`;
      const reply = { asked: asked > 0, firstAudioAt: null, said: "", done: false };
      if (asked > 0) asked--;
      else unasked.push({ at, during: turn?.name ?? "between turns" });
      replies.set(id, reply);
      current = reply;
    } else if (event.type === "response.output_audio.delta" && current) {
      current.firstAudioAt ??= at;
    } else if (event.type === "response.output_audio_transcript.done" && current) {
      current.said += m.transcript;
    } else if (event.type === "response.done" && current) {
      current.done = true;
    }
  });
});

// The microphone never stops: silence between clips, at real-time pace.
const queue = [];
const startedAt = Date.now();
let sent = 0;
const pacer = setInterval(() => {
  while (ws.readyState === WebSocket.OPEN && sent * FRAME_MS <= Date.now() - startedAt) {
    const frame = Buffer.alloc(FRAME_BYTES);
    const clip = queue[0];
    if (clip) {
      clip.pcm.copy(frame, 0, clip.offset, clip.offset + FRAME_BYTES);
      clip.offset += FRAME_BYTES;
      if (clip.offset >= clip.end && !clip.marked) {
        clip.marked = true;
        clip.onEnd(Date.now());
      }
      if (clip.offset >= clip.pcm.length) queue.shift();
    }
    send("input_audio_buffer.append", { audio: frame.toString("base64") });
    sent++;
  }
}, FRAME_MS / 2);

const until = async (check, ms) => {
  const stop = Date.now() + ms;
  while (!check()) {
    if (Date.now() > stop) return false;
    await sleep(20);
  }
  return true;
};
const latest = () => [...replies.values()].at(-1);

const rows = [];
try {
  await sleep(1000);
  const files = readdirSync(dir).filter((f) => f.endsWith(".pcm") && f.startsWith("r") && (!only || only.includes(f.split("-")[0]))).sort();
  for (const file of files) {
    const pcm = readFileSync(join(dir, file));
    const t = { name: file.split("-")[0], partial: "", final: null, speechEndAt: null };
    turn = t;
    queue.push({ pcm, offset: 0, end: speechEnd(pcm), onEnd: (at) => (t.speechEndAt = at) });
    if (!(await until(() => t.endAt && !queue.length, 30_000))) {
      rows.push({ name: t.name, error: "no turn end within 30 s" });
      continue;
    }
    // Final words can come after the end of the turn: use the partial ones, wait up to 1.5 s if there are none.
    await until(() => t.partial || t.final, 1500);
    const text = t.partial || t.final || "";
    let chosen;
    if (t.early && words(t.early.text).join(" ") === words(text).join(" ")) chosen = await t.early.result;
    else chosen = { r: await choose(text), at: Date.now() };
    const before = replies.size;
    sayExactly(chosen.r === "not_for_manta" ? "Okay." : "On it.");
    await until(() => replies.size > before && latest().firstAudioAt, 8000);
    const reply = latest();
    await until(() => reply.done, 8000);
    await sleep(700); // anything Meta says on its own would start now
    rows.push({
      name: t.name, heard: text.trim(), final: t.final?.trim() ?? null, wordsBeforeEnd: t.firstWordAt ? t.firstWordAt < t.endAt : false,
      command: chosen.r, earlyUsed: chosen.at < t.endAt + 1,
      turnEndMs: t.endAt - t.speechEndAt, choiceMs: Math.round(chosen.at - t.speechEndAt),
      firstSoundMs: reply?.firstAudioAt ? reply.firstAudioAt - t.speechEndAt : null,
    });
    console.log(JSON.stringify(rows.at(-1)));
  }
  turn = null;

  let exact = 0;
  const wrong = [];
  const sayDelays = [];
  for (const text of SENTENCES.slice(0, sayCount)) {
    const before = replies.size;
    const at = Date.now();
    sayExactly(text);
    await until(() => replies.size > before && latest().done, 20_000);
    const reply = latest();
    if (reply.firstAudioAt) sayDelays.push(reply.firstAudioAt - at);
    if (words(reply.said).join(" ") === words(text).join(" ")) exact++;
    else wrong.push({ given: text, said: reply.said });
  }
  await sleep(3000);

  const got = (k) => rows.map((r) => r[k]).filter((v) => typeof v === "number");
  const seconds = (Date.now() - connectedAt) / 1000;
  console.log(JSON.stringify({
    delayMs: delay, early, requests: rows.length,
    medianTurnEndMs: median(got("turnEndMs")), medianChoiceMs: median(got("choiceMs")), medianFirstSoundMs: median(got("firstSoundMs")),
    noSound: rows.filter((r) => r.firstSoundMs === null || r.firstSoundMs === undefined).length,
    wordsBeforeTurnEnd: rows.filter((r) => r.wordsBeforeEnd).length,
    unaskedReplies: unasked, sentences: { exact, of: Math.min(sayCount, SENTENCES.length), wrong, medianFirstSoundMs: median(sayDelays) },
    billedSeconds: Math.round(seconds), voiceUsd: Number(((seconds / 60) * 0.02).toFixed(4)),
    chooserUsd: Number((usage.input * 0.07e-6 + usage.output * 0.35e-6).toFixed(6)),
    eventTypes: [...eventTypes].sort(),
  }, null, 1));
} finally {
  clearInterval(pacer);
  ws.removeAllListeners("close");
  ws.close(1000);
}
