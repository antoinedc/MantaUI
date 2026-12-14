// Protocol constants (Appendix A of the v3 proposal). Pure data, no I/O.

export const PROTOCOL = 1;
export const SUBPROTOCOL = "manta-worker.1";
export const MAX_FRAME_BYTES = 1048576;

export const TIMERS = Object.freeze({
  heartbeatMs: 15000,
  deadAfterMs: 45000,
  idleAfterMs: 600000,
  offerTimeoutMs: 30000,
  startAfterWelcomeMs: 120000,
  rpcTimeoutMs: 30000,
});

export const JOURNAL_CAP_BYTES = 67108864;

export const CLOSE = Object.freeze({ badFrame: 4400, refused: 4401, version: 4426 });

// Not in the brief's frozen list; Appendix B gives these as prose and they need a name.
/** `waking` → `offered`: wait for the woken worker's `hello` at most 5 minutes (Appendix B). */
export const WAKE_TIMEOUT_MS = 300000;
/** `unreachable` → `lost` for a home/BYO worker (Appendix B: 24 h). */
export const LOST_AFTER_MS = 86400000;
/** A running attempt on an unreachable worker is failed after remaining ceiling + this (Appendix B: 30 min). */
export const UNREACHABLE_GRACE_MS = 1800000;
/** Worker keeps a reported+acked job this long before GC (Appendix B says only "retained → GC"; assumption). */
export const JOB_RETAIN_MS = 3600000;
/** Journal segment roll size (assumption; Appendix A says only "append-only segments"). */
export const SEGMENT_BYTES = 1048576;
