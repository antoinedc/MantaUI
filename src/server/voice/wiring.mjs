// Voice mode as the box runs it (spec 2026-12-27-voice-mode-v1.md §5): whether it is available, one call per window socket, and the end of
// the call when the box stops. Off unless box config `voiceMode` is "on": then nothing here connects anywhere.
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { loadSecretsStrict } from "../secrets.mjs";
import { startPoller } from "../startPoller.mjs";
import { buildRequest, buildTranslation, chooseRemote, readChoice, readTranslation } from "./chooser.mjs";
import { COMMANDS } from "./commands.mjs";
import { createCall, createDesk } from "./desk.mjs";
import { createVoiceLog } from "./log.mjs";
import { createLookup } from "./lookup.mjs";
import { PICK_MS, buildPick, readPick } from "./mockup.mjs";
import { createNames } from "./names.mjs";
import { createRecords, mergedCommitsOf } from "./records.mjs";
import { openVoiceService } from "./serviceMeta.mjs";
import { languageOf, textsFor } from "./text.mjs";

const KEY_NAME = "META_DEV_API_KEY";
const PRUNE_EVERY_MS = 24 * 60 * 60_000;

/** The shared secret, read at each start; null when there is none or the store can't be read (said in the log, never the value). */
export function readVoiceKey({ load = loadSecretsStrict, warn = console.warn } = {}) {
  try {
    return load().find((s) => s.scope === "shared" && s.key === KEY_NAME)?.value || null;
  } catch {
    warn("[voice] couldn't read the secrets store");
    return null;
  }
}

// better at these answers than the Summary model: the user took the longer wait and the higher cost
const ANSWER_MODEL = "claude-sonnet-5-5";

/**
 * The writer of an answer: Claude Sonnet 5.5, at `low` effort when it offers that level, when the box lists it under the provider of
 * `writer`'s model. Otherwise, or when the model list can't be read, that model as it is.
 */
export const answerWriter = ({ writer, listModels, warn = console.warn }) => async (sid) => {
  const model = await writer(sid);
  if (!model) return model;
  try {
    const listed = (await listModels()).find((m) => m.providerID === model.providerID && m.id === ANSWER_MODEL);
    if (!listed) return model;
    const low = listed.variants?.some((v) => v.id === "low");
    return { providerID: model.providerID, modelID: ANSWER_MODEL, ...(low ? { variant: "low" } : {}) };
  } catch (e) {
    warn(`[voice] couldn't read the model list, writing with the Summary model: ${e?.code ?? e?.name ?? "error"}`);
    return model;
  }
};

/**
 * The ids of the box's own sessions, asked again for up to `ms` while one is being registered: on a busy box that takes longer than the
 * read itself waits, and a question can wait a little more. It still fails when they can't be read: nothing is then taken from conversations.
 */
export const patientIds = (read, { ms = 4000, now = Date.now } = {}) => async () => {
  const until = now() + ms;
  for (;;) {
    try {
      return await read();
    } catch (e) {
      if (!String(e?.message).startsWith("provenance-") || now() >= until) throw e;
    }
  }
};

/** What moved in the projects (records.mjs): the question readers, plus the local git history of each project's registered folders. */
export const voiceRecords = ({ readers, foldersOf, scrub, clock }) =>
  createRecords({ mergedCommits: mergedCommitsOf(foldersOf), ...readers }, { scrub, ...(clock ? { clock } : {}) });

/**
 * @param {object} deps
 * @param {() => Promise<object>} deps.configGet
 * @param {(channel: string, arg?: unknown) => Promise<any>} deps.rpc  the same handlers the buttons use
 * @param {(slug: string) => Promise<string|null>} deps.summaryOf
 * @param {(slug: string) => Promise<string[]>} [deps.foldersOf]  the project's registered folders, for its other names
 * @param {{ question(input: object): Promise<object>, itemWait(input: object): Promise<object> }} deps.answers  the engines' own answer calls (the RPC layer refuses `via: "voice-call"`)
 * @param {(questionId: string) => Promise<void>} deps.classify
 * @param {object} deps.readers  what a question about a project is answered from (lookup.mjs): read functions only
 */
export function createVoice({
  configGet, rpc, summaryOf, foldersOf = async () => [], readers, answers, classify,
  readKey = readVoiceKey, openService = openVoiceService, choose = chooseRemote, log = createVoiceLog(), clock, commands = COMMANDS,
}) {
  const desk = createDesk();
  const lookup = createLookup(readers, clock ? { clock } : {});
  const records = voiceRecords({ readers, foldersOf, scrub: lookup.scrub, clock });

  /** Deletes the log's old days now and once a day, whether voice mode is on or not. */
  const keepLog = () => startPoller(() => log.prune(), { intervalMs: PRUNE_EVERY_MS, label: "voice-log-prune" });

  /** `voice:status`. `language` is said only when it isn't English: the window's own words follow it. */
  async function status() {
    const config = await configGet();
    if (config.voiceMode !== "on") return { available: false, reason: "off" };
    if (!readKey()) return { available: false, reason: "no_key" };
    return languageOf(config.voiceLanguage) === "fr" ? { available: true, language: "fr" } : { available: true };
  }

  const named = createNames({ foldersOf });
  const projects = async () => named((await rpc("work:home")).projects.map((p) => ({ slug: p.slug, name: p.name })));

  function startCall(ws, key, language) {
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
      openService: ({ names, on }) => openService({ key, names, on, language }),
      language,
      translate: language === "fr" ? async (text, names) => readTranslation(await choose({ key, body: buildTranslation(text, names) })) : null,
      choose: async (input) => {
        const data = await choose({ key, body: buildRequest({ commands, ...input, language }) });
        return readChoice(data, commands, language);
      },
      // the second choice about the open mockup: apart from the chooser, which never sees what a page says
      pick: async ({ words, options }) => readPick(await choose({ key, body: buildPick({ words, options, language }), timeoutMs: PICK_MS }), options),
      commands,
      rpc,
      summaryOf,
      answers,
      classify,
      lookup,
      records,
      projects,
      redactor: readers?.redactor,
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
    let language = "en";
    try {
      language = languageOf((await configGet()).voiceLanguage);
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
      const t = textsFor(language);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "ended", code, message: code === "off" ? t.off : t.noKey }));
      ws.close(1000);
      return;
    }
    call = startCall(ws, key, language);
    for (const [data, isBinary] of early.splice(0)) receive(data, isBinary);
  }

  return { status, accept, keepLog, offer: desk.offer, close: () => desk.close() };
}
