// Voice mode as the box runs it (spec 2026-12-27-voice-mode-v1.md §5): whether it is available, one call per window socket, and the end of
// the call when the box stops. Off unless box config `voiceMode` is "on": then nothing here connects anywhere.
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { loadSecretsStrict } from "../secrets.mjs";
import { startPoller } from "../startPoller.mjs";
import { buildRequest, chooseRemote, readChoice } from "./chooser.mjs";
import { COMMANDS } from "./commands.mjs";
import { createCall, createDesk } from "./desk.mjs";
import { createVoiceLog } from "./log.mjs";
import { openVoiceService } from "./serviceMeta.mjs";

const KEY_NAME = "META_DEV_API_KEY";
const PRUNE_EVERY_MS = 24 * 60 * 60_000;
const REFUSED = {
  off: "Voice mode is off on this box.",
  no_key: "Voice mode has no key on this box.",
};

/** The shared secret, read at each start; null when there is none or the store can't be read (said in the log, never the value). */
export function readVoiceKey({ load = loadSecretsStrict, warn = console.warn } = {}) {
  try {
    return load().find((s) => s.scope === "shared" && s.key === KEY_NAME)?.value || null;
  } catch {
    warn("[voice] couldn't read the secrets store");
    return null;
  }
}

/**
 * @param {object} deps
 * @param {() => Promise<object>} deps.configGet
 * @param {(channel: string, arg?: unknown) => Promise<any>} deps.rpc  the same handlers the buttons use
 * @param {(slug: string) => Promise<string|null>} deps.summaryOf
 */
export function createVoice({
  configGet, rpc, summaryOf,
  readKey = readVoiceKey, openService = openVoiceService, choose = chooseRemote, log = createVoiceLog(), clock, commands = COMMANDS,
}) {
  const desk = createDesk();

  /** Deletes the log's old days now and once a day, whether voice mode is on or not. */
  const keepLog = () => startPoller(() => log.prune(), { intervalMs: PRUNE_EVERY_MS, label: "voice-log-prune" });

  /** `voice:status`. */
  async function status() {
    if ((await configGet()).voiceMode !== "on") return { available: false, reason: "off" };
    return readKey() ? { available: true } : { available: false, reason: "no_key" };
  }

  const projects = async () => (await rpc("work:home")).projects.map((p) => ({ slug: p.slug, name: p.name }));

  function startCall(ws, key) {
    const socket = {
      send: (msg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg)),
      sendAudio: (pcm) => ws.readyState === WebSocket.OPEN && ws.send(pcm, { binary: true }),
      ping: () => ws.readyState === WebSocket.OPEN && ws.ping(),
      close: () => ws.close(1000),
      terminate: () => ws.terminate(),
    };
    return desk.start((onEnd) => createCall({
      callId: randomBytes(8).toString("hex"),
      socket,
      openService: ({ names, on }) => openService({ key, names, on }),
      choose: async (input) => {
        const data = await choose({ key, body: buildRequest({ commands, ...input }) });
        return readChoice(data, commands);
      },
      commands,
      rpc,
      summaryOf,
      projects,
      log: (entry) => void log.write(entry),
      clock,
      onEnd,
    }));
  }

  /** A signed-in window's `/voice` socket. */
  async function accept(ws) {
    // Listened to from the start: the window's `hello` follows the handshake at once, before the settings are read.
    const early = [];
    let call = null;
    let closed = false;
    const receive = (data, isBinary) => {
      if (!call) early.push([data, isBinary]);
      else if (isBinary) call.audio(data);
      else call.text(data.toString());
    };
    ws.on("message", receive);
    ws.on("pong", () => call?.pong());
    ws.on("error", (e) => console.warn(`[voice] window socket: ${e?.code ?? "error"}`));
    ws.on("close", () => {
      closed = true;
      void call?.gone();
    });
    let refused, key;
    try {
      const now = await status();
      refused = now.available ? null : now.reason;
      key = refused ? null : readKey();
    } catch (e) {
      console.warn(`[voice] couldn't read the settings: ${e?.code ?? "error"}`);
      refused = "off";
    }
    if (closed) return;
    if (refused || !key) {
      const code = refused ?? "no_key";
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "ended", code, message: REFUSED[code] }));
      ws.close(1000);
      return;
    }
    call = startCall(ws, key);
    for (const [data, isBinary] of early.splice(0)) receive(data, isBinary);
  }

  return { status, accept, keepLog, close: () => desk.close() };
}
