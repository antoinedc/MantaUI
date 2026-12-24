// What keeps a failing or flooding worker from costing the server: token buckets, a count of failed sign-ins per address, and one fair
// queue for every worker's frames that may only use a fixed share of the main thread.

/** What one attempt may send: frames, uploads, and the files its tool calls use. */
export const ATTEMPT_BYTES = 1024 * 1048576;

export function bucket({ rate, burst, now = Date.now }) {
  let tokens = burst;
  let at = now();
  const fill = () => {
    const t = now();
    tokens = Math.min(burst, tokens + ((t - at) / 1000) * rate);
    at = t;
  };
  return {
    take(n = 1) {
      fill();
      if (tokens < n) return false;
      tokens -= n;
      return true;
    },
    /** Spend something already used: may go below zero. */
    spend(n) {
      fill();
      tokens -= n;
    },
    waitMs(n = 1) {
      fill();
      return tokens >= n ? 0 : Math.ceil(((n - tokens) / rate) * 1000);
    },
  };
}

/** At most `max` events a minute per key (at most 10 000 keys are remembered, the oldest forgotten first). */
export function perMinute({ max, now = Date.now, keys = 10_000 }) {
  const seen = new Map();
  const recent = (key) => (seen.get(key) ?? []).filter((t) => t > now() - 60_000);
  return {
    full: (key) => recent(key).length >= max,
    add(key) {
      const list = [...recent(key), now()].slice(-max);
      seen.delete(key);
      seen.set(key, list);
      if (seen.size > keys) seen.delete(seen.keys().next().value);
    },
  };
}

export const FRAME_LIMITS = Object.freeze({
  framesPerSecond: 200,
  frameBurst: 2000, // a journal replayed after a reconnect
  bytesPerSecond: 2 * 1048576,
  byteBurst: 32 * 1048576,
  /** Of the coordinator process's thread, for all workers together: the rest is for the server's requests and the link. */
  threadShare: 0.75,
  threadBurstMs: 100,
  /** What is handed over at once, to be stored in one transaction. */
  batchFrames: 64,
  batchBytes: 256 * 1024,
  /** Frames or bytes waiting before a worker's socket is read no further. */
  queueFrames: 64,
  queueBytes: 4 * 1048576,
});

/**
 * One batch of one worker's frames per turn of the event loop, round robin over the workers that have some, so one worker's flood neither
 * starves another nor the process. While a batch waits for the disk the others' frames queue up, so batches grow with the load.
 * Each source gives: handle(texts), pause(), resume().
 */
export function createPump({ limits = FRAME_LIMITS, now = Date.now, clock = () => performance.now() } = {}) {
  const sources = new Set();
  const thread = bucket({ rate: limits.threadShare * 1000, burst: limits.threadBurstMs, now });
  let scheduled = null;

  const kick = (ms = 0) => {
    if (scheduled) return;
    if (ms === 0) scheduled = setImmediate(step);
    else {
      scheduled = setTimeout(step, ms);
      scheduled.unref?.();
    }
  };

  function step() {
    scheduled = null;
    const busy = thread.waitMs(0);
    if (busy) return kick(busy);
    let wait = null;
    for (const s of sources) {
      const size = s.queue[0]?.length;
      if (size === undefined) continue;
      const due = Math.max(s.frames.waitMs(1), s.bytes.waitMs(size));
      if (due) {
        wait = Math.min(wait ?? due, due);
        continue;
      }
      sources.delete(s); // to the back of the line
      sources.add(s);
      const texts = [];
      let taken = 0;
      while (texts.length < limits.batchFrames && s.queue.length) {
        const n = s.queue[0].length;
        if (texts.length && (taken + n > limits.batchBytes || s.frames.waitMs(1) || s.bytes.waitMs(n))) break;
        texts.push(s.queue.shift());
        taken += n;
        s.queued -= n;
        s.frames.take(1);
        s.bytes.take(n);
      }
      if (s.paused && s.queue.length < limits.queueFrames / 4 && s.queued < limits.queueBytes / 4) {
        s.paused = false;
        s.resume();
      }
      const started = clock();
      try {
        s.handle(texts);
      } finally {
        thread.spend(clock() - started);
        kick();
      }
      return;
    }
    if (wait !== null) kick(wait);
  }

  return {
    /** → a source to push this link's frames to; `remove` it when the link ends. */
    add({ handle, pause, resume }) {
      const s = {
        handle, pause, resume, queue: [], queued: 0, paused: false,
        frames: bucket({ rate: limits.framesPerSecond, burst: limits.frameBurst, now }),
        bytes: bucket({ rate: limits.bytesPerSecond, burst: limits.byteBurst, now }),
      };
      sources.add(s);
      return {
        push(text) {
          s.queue.push(text);
          s.queued += text.length;
          if (!s.paused && (s.queue.length > limits.queueFrames || s.queued > limits.queueBytes)) {
            s.paused = true;
            s.pause();
          }
          kick();
        },
        queuedFrames: () => s.queue.length,
        remove() {
          sources.delete(s);
          s.queue = [];
          s.queued = 0;
        },
      };
    },
  };
}
