// The browser's microphone and speaker for a voice call. `openAudio` asks for the microphone first, so a refusal opens no socket (call.ts).

import { voiceText } from "./availability";

export type AudioIo = {
  /** Queue 16-bit mono PCM at 24 kHz. */
  play(pcm: ArrayBuffer): void;
  /** Drop what is queued, now. */
  flush(): void;
  /** Release the microphone and the speaker. Safe to call twice. */
  close(): void;
};

export type AudioHandlers = {
  /** One 40 ms microphone frame. */
  onFrame(pcm: ArrayBuffer): void;
  /** Playback has finished: everything handed over was played and nothing more came. */
  onDrained(): void;
  /** The microphone stopped by itself (unplugged, or its permission withdrawn). */
  onLost(): void;
};

export async function openAudio({ onFrame, onDrained, onLost }: AudioHandlers): Promise<AudioIo> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error(voiceText().noMicApi);
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  let ctx: AudioContext | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const t of stream.getTracks()) t.stop();
    ctx?.close().catch((e) => console.warn("[voice] couldn't close the audio context:", e));
  };
  try {
    ctx = new AudioContext({ sampleRate: 24_000 });
    await ctx.audioWorklet.addModule(new URL("voice-worklets.js", document.baseURI).href);
    await ctx.resume();
    const mic = ctx.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(ctx, "manta-voice-capture");
    capture.port.onmessage = (e) => onFrame(e.data as ArrayBuffer);
    // (the capture node outputs silence; connecting it is what keeps it running)
    mic.connect(capture).connect(ctx.destination);
    const player = new AudioWorkletNode(ctx, "manta-voice-player", { numberOfInputs: 0, outputChannelCount: [1] });
    let handed = 0; // chunks given to the player
    // (a `played` posted before the last chunk reached the player is not the end)
    player.port.onmessage = (e) => {
      if ((e.data as { played: number }).played === handed) onDrained();
    };
    player.connect(ctx.destination);
    for (const t of stream.getAudioTracks()) t.addEventListener("ended", onLost);
    let odd: number | null = null; // a chunk may end in half a sample
    return {
      play(pcm) {
        let bytes = new Uint8Array(pcm);
        if (odd !== null) {
          const joined = new Uint8Array(bytes.length + 1);
          joined[0] = odd;
          joined.set(bytes, 1);
          bytes = joined;
        }
        odd = bytes.length % 2 ? bytes[bytes.length - 1] : null;
        const whole = bytes.slice(0, bytes.length - (bytes.length % 2)).buffer;
        if (!whole.byteLength) return;
        handed++;
        player.port.postMessage({ pcm: whole }, [whole]);
      },
      flush() {
        odd = null;
        player.port.postMessage({ flush: true });
      },
      close,
    };
  } catch (e) {
    close();
    throw e;
  }
}
