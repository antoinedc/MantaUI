// A real voice call against a fake window (brief A, "done"): the box's voice wiring with Meta's voice and small model, typed words only,
// made-up box answers. Paid, a few cents. Nothing of the box is read or written.
//
//   META_API_KEY_FILE=<path> node scripts/voice/drive.mjs [--language fr] [--speak] ["words" …]
//
// --speak: the words are not typed but spoken (a line answered with silence ends the script: nothing is said to wait for). The service's own voice says them first, and that recording is played into the call as the
// microphone, at real-time pace; printed per line: what was heard, what was said, and the time from the end of speech to the first sound.
import { once } from "node:events";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import WebSocket, { WebSocketServer } from "ws";
import { chooseRemote } from "../../src/server/voice/chooser.mjs";
import { openVoiceService } from "../../src/server/voice/serviceMeta.mjs";
import { createVoice } from "../../src/server/voice/wiring.mjs";
import { FRAME_BYTES, FRAME_MS, MAX_PAYLOAD_BYTES, parseToWindow, SAMPLE_RATE } from "../../src/shared/voiceWire.mjs";

if (!process.env.META_API_KEY_FILE) throw new Error("set META_API_KEY_FILE to a file holding the key");
const key = readFileSync(process.env.META_API_KEY_FILE, "utf8").trim();
const args = process.argv.slice(2);
const speak = args.includes("--speak");
const language = args.includes("--language") ? args[args.indexOf("--language") + 1] : "en";
const given = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--language");
const WORDS = given.length ? given : ["Open Harbor.", "What's new?", "Tell Lantern to add a dark mode.", "Clear all the notes.", "Bye."];

const PROJECTS = [{ slug: "harbor", name: "Harbor" }, { slug: "lantern", name: "Lantern" }];
const ANSWERS = {
  "work:home": () => ({ projects: PROJECTS }),
  "agents:needs-you": () => ({ questions: [{ state: "open", project: "harbor" }] }),
  "artifacts:ready": () => ({ counts: { byProject: { lantern: 2 }, total: 2 } }),
  "agents:open-project-chat": () => ({ sessionId: "ses_test" }),
  "opencode:prompt": () => ({}),
};

const voice = createVoice({
  configGet: async () => ({ voiceMode: "on", voiceLanguage: language }),
  // what the voice really pronounced, to hold against the box's text
  openService: (a) => openVoiceService({ ...a, on: { ...a.on, sayDone: (d) => {
    console.log(`  spoken: ${d.spoken}`);
    a.on.sayDone(d);
  } } }),
  // the only request with no tools is the translation of a summary
  choose: async (request) => {
    const at = Date.now();
    const data = await chooseRemote(request);
    console.log(`  ${request.body.tools ? "choice" : "translation"}: ${Date.now() - at} ms`);
    return data;
  },
  readKey: () => key,
  rpc: async (channel, arg) => {
    console.log(`  box ← ${channel} ${arg ? JSON.stringify(arg) : ""}`);
    return ANSWERS[channel](arg);
  },
  summaryOf: async () => "The calendar fix is in. Reminders are being tested.",
  log: { write: async (e) => console.log(`  log ${JSON.stringify(e)}`) },
});

const server = createServer();
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => void voice.accept(ws)));
await new Promise((r) => server.listen(0, "127.0.0.1", r));

// recorded before the call opens: a window must say hello within 5 s
/** The service's own voice saying each line: the recordings the call then hears. */
async function record(lines) {
  let chunks = [];
  let done;
  const on = { audio: (pcm) => chunks.push(pcm), sayDone: () => done(), speechStart() {}, speechEnd() {}, words() {}, turnEnd() {}, problem: console.log, closed() {} };
  const service = await openVoiceService({ key, names: PROJECTS.map((p) => p.name), on, language });
  const silence = setInterval(() => service.audio(Buffer.alloc(FRAME_BYTES)), FRAME_MS);
  const clips = [];
  for (const [i, line] of lines.entries()) {
    chunks = [];
    await new Promise((resolve) => {
      done = resolve;
      service.say(`r${i}`, line);
    });
    clips.push(Buffer.concat(chunks));
  }
  clearInterval(silence);
  await service.close();
  return clips;
}

const clips = speak ? await record(WORDS) : [];

const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/voice`);
let audioBytes = 0;
let ended = false;
const waiting = [];
let speechEndedAt = null; // when the last audible frame of the line went in
let firstSoundMs = null;
ws.on("message", (data, isBinary) => {
  if (isBinary) {
    if (speechEndedAt !== null) firstSoundMs ??= Date.now() - speechEndedAt;
    audioBytes += data.length;
    return;
  }
  const msg = parseToWindow(data.toString());
  console.log(`window ← ${JSON.stringify(msg)}`);
  if (msg.t === "do") ws.send(JSON.stringify({ t: "did", id: msg.id, ok: true }));
  if (msg.t === "ended") ended = true;
  for (const w of [...waiting]) w(msg);
});
await once(ws, "open");
const until = (match, ms = 20_000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("nothing came in time")), ms);
  const check = (m) => {
    if (!match(m)) return;
    clearTimeout(timer);
    waiting.splice(waiting.indexOf(check), 1);
    resolve(m);
  };
  waiting.push(check);
});

/** Just past the last audible 20 ms of a recording. */
function audibleEnd(pcm) {
  const window = SAMPLE_RATE / 50;
  let end = 0;
  for (let at = 0; at + window * 2 <= pcm.length; at += window * 2) {
    let sum = 0;
    for (let i = 0; i < window; i++) sum += pcm.readInt16LE(at + i * 2) ** 2;
    if (Math.sqrt(sum / window) >= 400) end = at + window * 2;
  }
  return end;
}

// The microphone never stops: silence between lines, at real-time pace.
let clip = null;
function microphone() {
  const startedAt = Date.now();
  let sent = 0;
  return setInterval(() => {
    for (; sent * FRAME_MS <= Date.now() - startedAt && ws.readyState === WebSocket.OPEN; sent++) {
      const frame = Buffer.alloc(FRAME_BYTES);
      if (clip) {
        clip.pcm.copy(frame, 0, clip.at, clip.at + FRAME_BYTES);
        clip.at += FRAME_BYTES;
        if (clip.at >= clip.end) speechEndedAt ??= Date.now();
        if (clip.at >= clip.pcm.length) clip = null;
      }
      ws.send(frame, { binary: true });
    }
  }, FRAME_MS / 2);
}

let mic = null;
try {
  const ready = until((m) => m.t === "ready", 35_000);
  ws.send(JSON.stringify({ t: "hello", v: 1, screen: { view: "home", project: null, page: null } }));
  await ready;
  if (speak) mic = microphone();
  for (const [i, text] of WORDS.entries()) {
    console.log(`\nuser ${speak ? "says" : "types"}: ${text}`);
    const before = audioBytes;
    if (speak) {
      speechEndedAt = firstSoundMs = null;
      clip = { pcm: clips[i], at: 0, end: audibleEnd(clips[i]) };
    } else ws.send(JSON.stringify({ t: "text", id: `t${i}`, text }));
    // the turn is over when the box is listening again after saying something, or has ended
    await until((m) => m.t === "said");
    await until((m) => (m.t === "state" && m.state === "listening") || m.t === "ended");
    // a result that follows its "let me check" is a second sentence
    if (speak) await new Promise((r) => setTimeout(r, 1500));
    ws.send(JSON.stringify({ t: "played" }));
    if (speak) console.log(`  first sound ${firstSoundMs} ms after the end of speech`);
    console.log(`  audio: ${((audioBytes - before) / 2 / SAMPLE_RATE).toFixed(1)} s`);
  }
  if (!ended) ws.send(JSON.stringify({ t: "end" }));
  await new Promise((r) => setTimeout(r, 1500));
} finally {
  clearInterval(mic);
  await voice.close();
  ws.close();
  wss.close();
  server.close();
}
