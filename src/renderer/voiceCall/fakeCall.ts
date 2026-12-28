// Test support: a fake box and fake audio for a voice call. Not shipped (only tests import it).
import { vi } from "vitest";
import type { ToBox, ToWindow } from "../../shared/voiceWire.mjs";
import type { AudioHandlers } from "./audio";
import { setCallDeps, type CallDeps, type VoiceSocket } from "./call";

export function fakeCall(over: Partial<CallDeps> = {}) {
  const sent: ToBox[] = [];
  const frames: ArrayBuffer[] = [];
  const toasts: [string, "error" | "info"][] = [];
  const sockets: VoiceSocket[] = [];
  const audio = { handlers: null as AudioHandlers | null, played: [] as ArrayBuffer[], flush: vi.fn(), close: vi.fn() };
  setCallDeps({
    audio: async (handlers) => {
      audio.handlers = handlers;
      return { play: (p) => void audio.played.push(p), flush: audio.flush, close: audio.close };
    },
    url: () => "wss://box.test/voice?token=t",
    socket: () => {
      const s: VoiceSocket = {
        binaryType: "blob",
        readyState: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (d) => (typeof d === "string" ? void sent.push(JSON.parse(d) as ToBox) : void frames.push(d)),
        close: vi.fn(function (this: VoiceSocket) {
          this.readyState = 3;
        }),
      };
      sockets.push(s);
      return s;
    },
    toast: (m, tone) => void toasts.push([m, tone]),
    ...over,
  });
  const socket = () => sockets[sockets.length - 1];
  const box = (msg: ToWindow | object) => socket().onmessage?.({ data: JSON.stringify(msg) });
  /** The socket opens and the box says it is ready. */
  const answer = () => {
    socket().readyState = 1;
    socket().onopen?.();
    box({ t: "ready", callId: "c1" });
  };
  return { sent, frames, toasts, sockets, audio, socket, box, answer, ofType: (t: ToBox["t"]) => sent.filter((m) => m.t === t) };
}
