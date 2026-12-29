// The one voice call of this window (spec docs/superpowers/specs/2026-12-27-voice-mode-v1.md §5): a module store outside React holding the microphone, the playback, the socket and what the bar
// shows. Moving the bar on screen never touches the audio. The box decides every word and action; this only carries sound, shows what it is told and runs the window commands.

import { createElement, useSyncExternalStore } from "react";
import { parseToWindow, VOICE_PROTOCOL, type CallState, type PendingKind, type PendingOutcome, type Screen, type ToBox, type ToWindow } from "../../shared/voiceWire.mjs";
import { useStore } from "../store";
import { openAudio, type AudioHandlers, type AudioIo } from "./audio";
import { voiceLanguage, voiceText } from "./availability";
import { langOf, VOICE_TEXT } from "./text";
import { runWindowCommand, type DidResult } from "./windowCommands";

export const LOST_MESSAGE = VOICE_TEXT.en.lost;
// The box says something at least every 5 s. A network that goes away without closing the socket shows only as silence.
const SILENT_BOX_MS = 15_000;
/** How long the card of an answer stays after it says what became of it. */
export const ANSWER_DONE_MS = 4000;

/** An answer or a message the box holds before it goes (`pending`); `outcome` null while it can still be stopped. */
export type HeldAnswer = { id: string; kind: PendingKind; title: string; text: string; outcome: PendingOutcome | null; message?: string };

/** What the card says became of an answer or a message. */
export function outcomeText(held: HeldAnswer, t = voiceText()): string {
  if (held.outcome === null) return held.kind === "message" ? t.messageGoesIn : t.goesIn;
  if (held.outcome === "sent") return held.kind === "message" ? t.messageSent : t.answered;
  if (held.outcome === "not_sent") return held.kind === "message" ? t.messageNotSent : t.notSentAnswer;
  if (held.outcome === "needs_tap") return t.needsTap;
  return held.message ?? t.answerFailed;
}

export type CallView = {
  phase: "idle" | "connecting" | "live";
  state: CallState;
  muted: boolean;
  /** The last thing heard or said (partial words included). */
  line: string;
  /** The last FINAL line: what a screen reader is told. */
  announced: string;
  typing: boolean;
  draft: string;
  pending: HeldAnswer | null;
};

const IDLE: CallView = { phase: "idle", state: "listening", muted: false, line: "", announced: "", typing: false, draft: "", pending: null };

export type VoiceSocket = {
  binaryType: string;
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: string | ArrayBuffer): void;
  close(): void;
};

export type CallDeps = {
  audio(handlers: AudioHandlers): Promise<AudioIo>;
  socket(url: string): VoiceSocket;
  url(): string;
  command(name: string, args: object): Promise<DidResult>;
  toast(message: string, tone: "error" | "info"): void;
};

const realDeps: CallDeps = {
  audio: openAudio,
  socket: (url) => new WebSocket(url) as unknown as VoiceSocket,
  url: () => window.api.voiceUrl(),
  command: runWindowCommand,
  toast: (message, tone) => {
    const lang = langOf(voiceLanguage());
    useStore.getState().pushAppToast({ message: lang ? createElement("span", { lang }, message) : message, ...(tone === "error" ? { tone } : {}) });
  },
};

let deps = realDeps;
/** Tests inject a fake box and fake audio. */
export function setCallDeps(over: Partial<CallDeps> | null): void {
  deps = over ? { ...realDeps, ...over } : realDeps;
}

let view: CallView = IDLE;
const listeners = new Set<() => void>();
const set = (patch: Partial<CallView>) => {
  view = { ...view, ...patch };
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const getCall = (): CallView => view;
export const useCall = (): CallView => useSyncExternalStore(subscribe, getCall, getCall);
export const useInCall = (): boolean => useSyncExternalStore(subscribe, () => view.phase !== "idle", () => false);

// What the window shows, told to the box in `hello` and again on each change.
let screen: Screen = { view: "other", project: null, page: null };

type Call = { socket: VoiceSocket | null; audio: AudioIo | null; done: Set<string>; typed: number; barFocus: boolean; silent?: ReturnType<typeof setTimeout>; answerDone?: ReturnType<typeof setTimeout> };
let call: Call | null = null;

/** True once per call: the bar takes the focus when Talk opens it, not when it only moves to another panel. */
export function takeBarFocus(): boolean {
  const wanted = call?.barFocus ?? false;
  if (call) call.barFocus = false;
  return wanted;
}

const awaitBox = (mine: Call) => {
  clearTimeout(mine.silent);
  mine.silent = setTimeout(() => finish(voiceText().lost), SILENT_BOX_MS);
};

const send = (msg: ToBox) => {
  if (call?.socket?.readyState === 1) call.socket.send(JSON.stringify(msg));
};

export function setScreen(next: Screen): void {
  if (JSON.stringify(next) === JSON.stringify(screen)) return;
  screen = next;
  if (view.phase === "live") send({ t: "screen", screen });
}

/** The one way out: releases the microphone, closes the socket, puts the window back. */
function finish(message?: string, tone: "error" | "info" = "error"): void {
  const ended = call;
  if (!ended) return;
  call = null;
  clearTimeout(ended.silent);
  clearTimeout(ended.answerDone);
  ended.audio?.close();
  if (ended.socket) {
    ended.socket.onopen = ended.socket.onmessage = ended.socket.onclose = ended.socket.onerror = null;
    ended.socket.close();
  }
  set(IDLE);
  if (message) deps.toast(message, tone);
}

const micProblem = (e: unknown): string => {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return voiceText().micDenied;
  if (name === "NotFoundError") return voiceText().micMissing;
  console.warn("[voice] couldn't open the microphone:", e);
  return voiceText().micFailed(e);
};

/** Talk: the microphone first, then the socket. */
export async function startCall(): Promise<void> {
  if (call) return;
  const mine: Call = { socket: null, audio: null, done: new Set(), typed: 0, barFocus: true };
  call = mine;
  set({ ...IDLE, phase: "connecting" });
  let audio: AudioIo;
  try {
    audio = await deps.audio({
      onFrame: (pcm) => {
        if (call === mine && view.phase === "live" && !view.muted && mine.socket?.readyState === 1) mine.socket.send(pcm);
      },
      onDrained: () => {
        if (call === mine) send({ t: "played" });
      },
      onLost: () => {
        if (call === mine) endCall(voiceText().micStopped);
      },
    });
  } catch (e) {
    if (call === mine) finish(micProblem(e));
    return;
  }
  // End was pressed while the microphone was being asked for
  if (call !== mine) return audio.close();
  mine.audio = audio;
  try {
    const socket = deps.socket(deps.url());
    mine.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.onopen = () => send({ t: "hello", v: VOICE_PROTOCOL, screen });
    socket.onmessage = (e) => {
      if (call !== mine) return;
      if (view.phase === "live") awaitBox(mine);
      if (typeof e.data !== "string") return audio.play(e.data as ArrayBuffer);
      const msg = parseToWindow(e.data);
      if (msg) receive(mine, msg); // an unknown `t` is ignored (§5.2)
    };
    // (an error is always followed by a close, and the close says it)
    socket.onclose = () => {
      if (call === mine) finish(voiceText().lost);
    };
  } catch (e) {
    console.warn("[voice] the call couldn't start:", e);
    finish(voiceText().startFailed(e));
  }
}

function receive(mine: Call, msg: ToWindow): void {
  switch (msg.t) {
    case "ready":
      awaitBox(mine);
      return set({ phase: "live" });
    case "state":
      return set({ state: msg.state });
    case "heard":
      return set({ line: msg.text, ...(msg.final ? { announced: msg.text } : {}) });
    case "said":
      return set({ line: msg.text, announced: msg.text });
    case "flush":
      mine.audio?.flush();
      return send({ t: "flushed", n: msg.n, playing: false });
    case "do":
      if (mine.done.has(msg.id)) return;
      mine.done.add(msg.id);
      void deps
        .command(msg.name, msg.args)
        .catch((e): DidResult => ({ ok: false, code: "failed", message: voiceText().failed(e) }))
        .then((result) => {
          if (call === mine) send({ t: "did", id: msg.id, ...result });
        });
      return;
    case "ended": {
      const quiet = msg.code === "user" || msg.code === "bye";
      const notice = msg.code === "silence" || msg.code === "limit" || msg.code === "taken_over";
      return finish(quiet ? undefined : msg.message, notice ? "info" : "error");
    }
    case "pending": {
      clearTimeout(mine.answerDone);
      const pending: HeldAnswer = { id: msg.id, kind: msg.kind ?? "answer", title: msg.title, text: msg.text, outcome: null };
      // the bar's live region says the card, once
      return set({ pending, announced: [msg.title, msg.text, outcomeText(pending)].filter(Boolean).join(". ") });
    }
    case "pending_done": {
      if (view.pending?.id !== msg.id) return;
      const pending: HeldAnswer = { ...view.pending, outcome: msg.outcome, message: msg.message };
      set({ pending, announced: outcomeText(pending) });
      clearTimeout(mine.answerDone);
      mine.answerDone = setTimeout(() => set({ pending: null }), ANSWER_DONE_MS);
      return;
    }
    default:
      return;
  }
}

/** Don't send: the box holds the answer, so the box is told; the card changes when it says what became of it. */
export function dontSend(): void {
  if (view.pending && view.pending.outcome === null) send({ t: "dont_send", id: view.pending.id });
}

/** End: tells the box, and releases everything at once without waiting for it. */
export function endCall(message?: string): void {
  send({ t: "end" });
  finish(message);
}

export function setMuted(muted: boolean): void {
  if (view.phase !== "live") return;
  send({ t: "mute", on: muted });
  set({ muted });
}

export const setTyping = (typing: boolean): void => set({ typing, ...(typing ? {} : { draft: "" }) });
export const setDraft = (draft: string): void => set({ draft });

/** Enter in the Type field. */
export function sendText(): void {
  const text = view.draft.trim();
  if (!text || !call || view.phase !== "live") return;
  if (call.socket?.readyState !== 1) return; // the close that follows says why; the words stay in the field
  send({ t: "text", id: `t${Date.now()}-${++call.typed}`, text });
  set({ draft: "" });
}

// Closing or reloading the window releases the microphone.
if (typeof window !== "undefined") window.addEventListener("pagehide", () => endCall());
