// A real voice call against a fake window (brief A, "done"): the box's voice wiring with Meta's voice and small model, typed words only,
// made-up box answers. Paid, a few cents. Nothing of the box is read or written.
//
//   META_API_KEY_FILE=<path> node scripts/voice/drive.mjs ["words" …]
import { once } from "node:events";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import WebSocket, { WebSocketServer } from "ws";
import { createVoice } from "../../src/server/voice/wiring.mjs";
import { MAX_PAYLOAD_BYTES, parseToWindow, SAMPLE_RATE } from "../../src/shared/voiceWire.mjs";

if (!process.env.META_API_KEY_FILE) throw new Error("set META_API_KEY_FILE to a file holding the key");
const key = readFileSync(process.env.META_API_KEY_FILE, "utf8").trim();
const WORDS = process.argv.slice(2).length ? process.argv.slice(2) : ["Open Harbor.", "What's new?", "Tell Lantern to add a dark mode.", "Clear all the notes.", "Bye."];

const PROJECTS = [{ slug: "harbor", name: "Harbor" }, { slug: "lantern", name: "Lantern" }];
const ANSWERS = {
  "work:home": () => ({ projects: PROJECTS }),
  "agents:needs-you": () => ({ questions: [{ state: "open", project: "harbor" }] }),
  "artifacts:ready": () => ({ counts: { byProject: { lantern: 2 }, total: 2 } }),
  "agents:open-project-chat": () => ({ sessionId: "ses_test" }),
  "opencode:prompt": () => ({}),
};

const voice = createVoice({
  configGet: async () => ({ voiceMode: "on" }),
  readKey: () => key,
  rpc: async (channel, arg) => {
    console.log(`  box ← ${channel} ${arg ? JSON.stringify(arg) : ""}`);
    return ANSWERS[channel](arg);
  },
  summaryOf: async () => null,
  log: { write: async (e) => console.log(`  log ${JSON.stringify(e)}`) },
});

const server = createServer();
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => void voice.accept(ws)));
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/voice`);
let audioBytes = 0;
let ended = false;
const waiting = [];
ws.on("message", (data, isBinary) => {
  if (isBinary) {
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

try {
  const ready = until((m) => m.t === "ready", 35_000);
  ws.send(JSON.stringify({ t: "hello", v: 1, screen: { view: "home", project: null, page: null } }));
  await ready;
  for (const [i, text] of WORDS.entries()) {
    console.log(`\nuser types: ${text}`);
    const before = audioBytes;
    ws.send(JSON.stringify({ t: "text", id: `t${i}`, text }));
    // the turn is over when the box is listening again after saying something, or has ended
    await until((m) => m.t === "said");
    await until((m) => (m.t === "state" && m.state === "listening") || m.t === "ended");
    ws.send(JSON.stringify({ t: "played" }));
    console.log(`  audio: ${((audioBytes - before) / 2 / SAMPLE_RATE).toFixed(1)} s`);
  }
  if (!ended) ws.send(JSON.stringify({ t: "end" }));
  await new Promise((r) => setTimeout(r, 1500));
} finally {
  await voice.close();
  ws.close();
  wss.close();
  server.close();
}
