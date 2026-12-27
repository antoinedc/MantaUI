// The two audio worklets of a voice call (voiceCall/audio.ts). A plain file served beside index.html, loaded relative to document.baseURI: imported through
// Vite it would become a `data:` address, which the page's security policy blocks in the built app. The AudioContext runs at 24 kHz, the wire's rate.

const FRAME_SAMPLES = 960; // 40 ms at 24 kHz
const QUIET_SAMPLES = 12000; // 0.5 s with nothing queued: playback has finished, this is no gap in a sentence

/** Microphone → 16-bit mono frames of 40 ms. */
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(FRAME_SAMPLES);
    this.filled = 0;
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      this.frame[this.filled++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.filled === FRAME_SAMPLES) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(FRAME_SAMPLES);
        this.filled = 0;
      }
    }
    return true;
  }
}

/**
 * Plays queued PCM. `{ pcm }` adds a chunk, `{ flush: true }` drops what is queued. When what was queued has been played and nothing more came for half a second it says `{ played: n }`,
 * once, with the chunks received so far.
 */
class PlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.offset = 0;
    this.chunks = 0;
    this.quiet = null; // samples of silence since the queue ran out; null: nothing to report
    this.port.onmessage = ({ data }) => {
      if (data.flush) {
        this.queue = [];
        this.offset = 0;
        this.quiet = null; // dropped, not played
      } else {
        this.queue.push(new Int16Array(data.pcm));
        this.chunks++;
        this.quiet = null;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    const had = this.queue.length > 0;
    for (let i = 0; i < out.length; i++) {
      const chunk = this.queue[0];
      if (!chunk) {
        out[i] = 0;
        continue;
      }
      out[i] = chunk[this.offset++] / 0x8000;
      if (this.offset >= chunk.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }
    if (had && this.queue.length === 0) this.quiet = 0;
    else if (this.quiet !== null && (this.quiet += out.length) >= QUIET_SAMPLES) {
      this.quiet = null;
      this.port.postMessage({ played: this.chunks });
    }
    return true;
  }
}

registerProcessor("manta-voice-capture", CaptureProcessor);
registerProcessor("manta-voice-player", PlayerProcessor);
