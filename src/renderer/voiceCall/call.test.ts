// @vitest-environment jsdom
// The call's store against a fake box and fake audio (spec 2026-12-27-voice-mode-v1.md §5.2, §9).
import { afterEach, describe, expect, it, vi } from "vitest";
import { endCall, getCall, sendText, setCallDeps, setDraft, setMuted, setScreen, startCall } from "./call";
import { fakeCall } from "./fakeCall";

const tick = () => new Promise((r) => setTimeout(r, 0));
const frame = () => new ArrayBuffer(1920);

afterEach(() => {
  endCall();
  setCallDeps(null);
});

async function live(over = {}) {
  const f = fakeCall(over);
  await startCall();
  f.answer();
  return f;
}

describe("a voice call", () => {
  it("a refused microphone opens no socket and says where to allow it", async () => {
    const f = fakeCall({ audio: () => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })) });
    await startCall();
    expect(f.sockets).toHaveLength(0);
    expect(getCall().phase).toBe("idle");
    expect(f.toasts).toHaveLength(1);
    expect(f.toasts[0][0]).toMatch(/microphone.*Privacy & Security/);
  });

  it("says hello with the screen first, and sends the screen again only when it changes", async () => {
    setScreen({ view: "home", project: null, page: null });
    const f = await live();
    expect(f.sent[0]).toEqual({ t: "hello", v: 1, screen: { view: "home", project: null, page: null } });
    setScreen({ view: "home", project: null, page: null });
    setScreen({ view: "project", project: "harbor", page: null });
    expect(f.ofType("screen")).toEqual([{ t: "screen", screen: { view: "project", project: "harbor", page: null } }]);
  });

  it("sends microphone frames once the box is ready, and none while muted", async () => {
    const f = fakeCall();
    await startCall();
    f.audio.handlers!.onFrame(frame());
    f.answer();
    f.audio.handlers!.onFrame(frame());
    expect(f.frames).toHaveLength(1);
    setMuted(true);
    f.audio.handlers!.onFrame(frame());
    expect(f.frames).toHaveLength(1);
    expect(f.ofType("mute")).toEqual([{ t: "mute", on: true }]);
    setMuted(false);
    f.audio.handlers!.onFrame(frame());
    expect(f.frames).toHaveLength(2);
  });

  it("plays the box's audio, empties it on flush, and says when it has all played", async () => {
    const f = await live();
    f.socket().onmessage!({ data: new ArrayBuffer(100) });
    expect(f.audio.played).toHaveLength(1);
    f.box({ t: "flush", n: 3 });
    expect(f.audio.flush).toHaveBeenCalledTimes(1);
    expect(f.ofType("flushed")).toEqual([{ t: "flushed", n: 3, playing: false }]);
    f.audio.handlers!.onDrained();
    expect(f.ofType("played")).toHaveLength(1);
  });

  it("shows partial words at once but announces only final ones", async () => {
    const f = await live();
    f.box({ t: "heard", id: "h1", text: "open Har", final: false });
    expect(getCall()).toMatchObject({ line: "open Har", announced: "" });
    f.box({ t: "heard", id: "h1", text: "open Harbor", final: true });
    expect(getCall().announced).toBe("open Harbor");
    f.box({ t: "said", id: "s1", text: "Harbor is open." });
    expect(getCall()).toMatchObject({ line: "Harbor is open.", announced: "Harbor is open." });
  });

  it("runs a repeated `do` id once and answers with the window's result", async () => {
    const command = vi.fn(async () => ({ ok: true as const }));
    const f = await live({ command });
    const msg = { t: "do", id: "d1", name: "open_home", args: {} };
    f.box(msg);
    f.box(msg);
    await tick();
    expect(command).toHaveBeenCalledTimes(1);
    expect(f.ofType("did")).toEqual([{ t: "did", id: "d1", ok: true }]);
  });

  it("a command that throws is answered as a failure", async () => {
    const f = await live({ command: () => Promise.reject(new Error("no window")) });
    f.box({ t: "do", id: "d2", name: "open_home", args: {} });
    await tick();
    expect(f.ofType("did")).toEqual([{ t: "did", id: "d2", ok: false, code: "failed", message: "no window" }]);
  });

  it("sends what was typed", async () => {
    const f = await live();
    setDraft("  what's new  ");
    sendText();
    expect(f.ofType("text")).toEqual([{ t: "text", id: expect.any(String), text: "what's new" }]);
    expect(getCall().draft).toBe("");
  });

  it("End tells the box and releases the microphone", async () => {
    const f = await live();
    endCall();
    expect(f.ofType("end")).toHaveLength(1);
    expect(f.audio.close).toHaveBeenCalled();
    expect(f.socket().close).toHaveBeenCalled();
    expect(getCall().phase).toBe("idle");
    expect(f.toasts).toEqual([]);
  });

  it("a dropped socket releases the microphone and says the call ended", async () => {
    const f = await live();
    f.socket().onclose!();
    expect(f.audio.close).toHaveBeenCalled();
    expect(f.toasts).toEqual([["The connection to your box dropped. The call ended.", "error"]]);
  });

  describe("a box that goes silent", () => {
    afterEach(() => vi.useRealTimers());
    const fakeLive = async () => {
      vi.useFakeTimers();
      return live();
    };
    const LOST = [["The connection to your box dropped. The call ended.", "error"]];

    it("after 15 s without a message the call ends and the microphone is released", async () => {
      const f = await fakeLive();
      vi.advanceTimersByTime(14_999);
      expect(getCall().phase).toBe("live");
      vi.advanceTimersByTime(1);
      expect(getCall().phase).toBe("idle");
      expect(f.audio.close).toHaveBeenCalledTimes(1);
      expect(f.toasts).toEqual(LOST);
    });

    it("any message, audio too, starts the 15 s again, and a repeated state leaves what is shown as it was", async () => {
      const f = await fakeLive();
      f.box({ t: "said", id: "s1", text: "Harbor is open." });
      f.box({ t: "state", state: "listening" });
      const shown = getCall();
      for (let i = 0; i < 12; i++) {
        vi.advanceTimersByTime(5000);
        f.box({ t: "state", state: "listening" });
      }
      vi.advanceTimersByTime(10_000);
      f.socket().onmessage!({ data: new ArrayBuffer(100) });
      vi.advanceTimersByTime(14_999);
      expect(getCall()).toEqual(shown);
      expect(f.toasts).toEqual([]);
    });

    it("a call that has ended leaves no timer behind", async () => {
      await fakeLive();
      endCall();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("closing the window releases the microphone", async () => {
    const f = await live();
    window.dispatchEvent(new Event("pagehide"));
    expect(f.audio.close).toHaveBeenCalled();
  });

  it("an unplugged microphone ends the call", async () => {
    const f = await live();
    f.audio.handlers!.onLost();
    expect(f.audio.close).toHaveBeenCalled();
    expect(f.toasts[0][0]).toMatch(/microphone stopped/);
  });

  it("End while the microphone is still being asked for releases it and opens no socket", async () => {
    let give!: () => void;
    const close = vi.fn();
    const f = fakeCall({ audio: () => new Promise((resolve) => (give = () => resolve({ play: () => {}, flush: () => {}, close }))) });
    const starting = startCall();
    endCall();
    give();
    await starting;
    expect(close).toHaveBeenCalled();
    expect(f.sockets).toHaveLength(0);
  });

  it.each(["off", "no_key"] as const)("`%s` as the first and only message, with no `ready`, ends the call and says why", async (code) => {
    const f = fakeCall();
    await startCall();
    f.socket().readyState = 1;
    f.socket().onopen!();
    f.box({ t: "ended", code, message: `because ${code}` });
    expect(f.toasts).toEqual([[`because ${code}`, "error"]]);
    expect(f.audio.close).toHaveBeenCalled();
    expect(f.frames).toEqual([]);
    expect(getCall().phase).toBe("idle");
  });

  it("shows a late result that comes with no audio and no `speaking` state", async () => {
    const f = await live();
    f.box({ t: "state", state: "listening" });
    f.box({ t: "said", id: "s9", text: "Sent to Harbor." });
    expect(getCall()).toMatchObject({ line: "Sent to Harbor.", announced: "Sent to Harbor.", state: "listening" });
  });

  it("shows the box's message for every ending but his own", async () => {
    for (const [code, shown] of [["user", false], ["bye", false], ["silence", true], ["service_lost", true], ["off", true], ["taken_over", true]] as const) {
      const f = await live();
      f.box({ t: "ended", code, message: `because ${code}` });
      expect(f.toasts.map((t) => t[0]), code).toEqual(shown ? [`because ${code}`] : []);
      expect(f.audio.close, code).toHaveBeenCalled();
      expect(getCall().phase).toBe("idle");
    }
  });
});
