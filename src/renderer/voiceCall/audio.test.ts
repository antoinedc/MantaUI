// @vitest-environment node
// `played` restarts the box's minute of silence, so it is said only when playback has really finished: the real worklet file, run with the little of
// the worklet globals it uses, and `openAudio` over a fake AudioContext.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openAudio } from "./audio";

type Processor = { port: { onmessage: (e: { data: unknown }) => void; postMessage: (m: unknown) => void }; process(i: unknown, o: Float32Array[][]): boolean };

function player() {
  const posted: unknown[] = [];
  const registry: Record<string, new () => Processor> = {};
  class AudioWorkletProcessor {
    port = { onmessage: null, postMessage: (m: unknown) => void posted.push(m) };
  }
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", readFileSync(resolve("src/renderer/public/voice-worklets.js"), "utf8"))(
    AudioWorkletProcessor,
    (name: string, cls: new () => Processor) => (registry[name] = cls),
    24_000,
  );
  const node = new registry["manta-voice-player"]();
  return {
    posted,
    chunk: (samples: number) => node.port.onmessage({ data: { pcm: new Int16Array(samples).fill(100).buffer } }),
    flush: () => node.port.onmessage({ data: { flush: true } }),
    /** Run the audio clock for this many milliseconds (128 samples a block at 24 kHz). */
    run: (ms: number) => {
      for (let n = 0; n < (ms * 24) / 128; n++) node.process([], [[new Float32Array(128)]]);
    },
  };
}

describe("the player says it has played", () => {
  it("once, only after the queue has stayed empty for half a second", () => {
    const p = player();
    p.chunk(2400);
    p.run(100 + 400);
    expect(p.posted).toEqual([]);
    p.run(200);
    expect(p.posted).toEqual([{ played: 1 }]);
    p.run(2000);
    expect(p.posted).toHaveLength(1);
  });

  it("not in a gap between two chunks of a sentence", () => {
    const p = player();
    p.chunk(2400);
    p.run(400);
    p.chunk(2400);
    p.run(400);
    expect(p.posted).toEqual([]);
    p.run(400);
    expect(p.posted).toEqual([{ played: 2 }]);
  });

  it("not for audio that was flushed", () => {
    const p = player();
    p.chunk(24_000);
    p.run(100);
    p.flush();
    p.run(2000);
    expect(p.posted).toEqual([]);
    p.chunk(2400);
    p.run(200); // all played, still inside the half second
    p.flush();
    p.run(2000);
    expect(p.posted).toEqual([]);
  });
});

describe("openAudio", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("ignores a `played` that doesn't yet count the last chunk handed over", async () => {
    const nodes: Record<string, { port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> } }> = {};
    class Node {
      port = { onmessage: null as ((e: { data: unknown }) => void) | null, postMessage: vi.fn() };
      constructor(_ctx: unknown, name: string) {
        nodes[name] = this;
      }
      connect = (to: unknown) => to;
    }
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) } });
    vi.stubGlobal("document", { baseURI: "file:///app/index.html" });
    vi.stubGlobal("AudioWorkletNode", Node);
    vi.stubGlobal(
      "AudioContext",
      class {
        audioWorklet = { addModule: async () => {} };
        destination = {};
        resume = async () => {};
        close = async () => {};
        createMediaStreamSource = () => ({ connect: (to: unknown) => to });
      },
    );
    const onDrained = vi.fn();
    const audio = await openAudio({ onFrame: () => {}, onDrained, onLost: () => {} });
    const out = nodes["manta-voice-player"].port;
    audio.play(new ArrayBuffer(4));
    audio.play(new ArrayBuffer(4));
    out.onmessage!({ data: { played: 1 } }); // posted before the second chunk arrived
    expect(onDrained).not.toHaveBeenCalled();
    out.onmessage!({ data: { played: 2 } });
    expect(onDrained).toHaveBeenCalledTimes(1);
    audio.play(new ArrayBuffer(1)); // half a sample: nothing to hand over
    expect(out.postMessage).toHaveBeenCalledTimes(2);
  });
});
