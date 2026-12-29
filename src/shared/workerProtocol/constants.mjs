// Protocol constants (Appendix A of the v3 proposal). Pure data, no I/O.

export const PROTOCOL = 1;
export const SUBPROTOCOL = "manta-worker.1";
export const MAX_FRAME_BYTES = 1048576;
/** What a frame's draft may weigh, so that id, seq, prev, ack and re still fit. Both cores check it BEFORE they store (D15). */
export const MAX_DRAFT_BYTES = MAX_FRAME_BYTES - 1024;
/** A result's text on the wire (as JSON); the whole text is in the conversation. */
export const RESULT_TEXT_BYTES = 262144;
/** How deep JSON may nest in a frame or a joined part. A record has a handful of levels; hundreds of thousands overflow whoever copies them. */
export const MAX_DEPTH = 100;
/** One conversation part travels in at most this many chunks. */
export const MAX_CHUNKS = 256;

export const TIMERS = Object.freeze({
  heartbeatMs: 15000,
  deadAfterMs: 45000,
  idleAfterMs: 600000,
  offerTimeoutMs: 30000,
  startAfterWelcomeMs: 120000,
  rpcTimeoutMs: 30000,
});

export const JOURNAL_CAP_BYTES = 67108864;
/** Of the cap, kept for `accept`/`job.*`: a full journal of conversation parts can never block a task's result (R1 decision D4). */
export const JOURNAL_RESERVE_BYTES = 4194304;
/** On-disk format of the worker's journal and checkpoints. A release may only WRITE a format the previous release already reads. */
export const JOURNAL_FORMAT = 1;

/** 4403: a worker reported about a task or conversation that was never given to it (its credential is revoked). 4409: sequence gap, reconnect. */
export const CLOSE = Object.freeze({ badFrame: 4400, refused: 4401, foreign: 4403, gap: 4409, version: 4426 });

/** The coordinator sends an explicit `ack` when it has said nothing else for this long, or after this many applied frames (R1 D3). */
export const ACK_AFTER_MS = 1000;
export const ACK_AFTER_FRAMES = 64;

/** Every way an attempt ends, as a code; `endReason` beside it is free text for people. */
export const END_CODES = Object.freeze([
  "completed", // the agent finished its turn and nothing it started still runs
  "agent-failed", // the engine reported the turn as failed
  "question", // stopped on a question (outcome "blocked")
  "stopped", "paused", // asked for by the coordinator
  "cancelled-before-start",
  "time-limit", "stalled", "token-limit", "usd-limit",
  "prepare-failed", // code or packages could not be put in place; nothing of the task ran
  "launch-failed", // the engine refused the session or the first message
  "engine-lost", // the engine died under a running task ("cut off")
  "machine-lost", // the coordinator gave up on the machine (deleted, or silent past the grace)
  "worker-revoked",
  "worker-forgot", // the worker came back without any record of a running task
  "other", // a code this build doesn't know, from a newer worker; the code itself is at the start of `endReason`
]);

/** Typed answers of a request that failed. A request never hangs: no answer by its deadline is `timeout` for the asker. */
export const RPC_ERRORS = Object.freeze(["denied", "not_found", "too_large", "busy", "timeout", "unsupported", "failed", "unreachable", "outcome_unknown"]);

/**
 * Bulk bytes travel over HTTPS beside the socket, never as frames. Every path carries the run, and the worker's own credential
 * (`Authorization: Worker …`) must be the holder of that run NOW, and the run must be live (assigned or running).
 */
export const HTTP = Object.freeze({
  enroll: "/worker/v1/enroll", // POST { code } → { workerId, credential }; a code works once and lives 10 minutes
  link: "/worker/v1",
  base: "/worker/v1/runs/:jobId/:attempt/base.bundle", // GET ?have=<sha>[,…]: the commits the machine lacks to reach baseSha; 204 = it lacks none (`latest` too)
  latest: "/worker/v1/runs/:jobId/:attempt/latest.bundle", // GET ?have=…[&branch=<name>]: the default branch as the forge has it now (the box fetches it with its own login) and this run's branch; `branch` adds that one (the box's tip, else the forge's; 400 bad name, 404 unknown)
  work: "/worker/v1/runs/:jobId/:attempt/work.bundle", // PUT with HEAD_HEADER: the task's new commits, as a bundle of exactly one ref (HEAD or the run's branch). 200 → the branch is at that head, rewritten history included; 409 → refused (no shared history with the base, or somebody else's commits on the branch), nothing moved, don't retry
  kept: "/worker/v1/runs/:jobId/:attempt/kept.bundle", // PUT with HEAD_HEADER: what the task left in no delivered commit (saveWork.mjs), a bundle of exactly one ref, `refs/manta/kept/<jobId>`. 200 { sha }: the box's own commit of it, on a reference it names itself; 409 refused, 413 too large, 429 over the attempt's quota or too many at once, 404 a server without the route
  pack: "/worker/v1/runs/:jobId/:attempt/pack/:sha256", // GET: one file of the run's `params.pack`
  skills: "/worker/v1/runs/:jobId/:attempt/skills.bundle", // GET [?have=<commit>]: what the machine lacks of `params.skills`, a commit of the box's skill folders; 204 = nothing
  secrets: "/worker/v1/runs/:jobId/:attempt/secrets", // GET [?key=<name>] → { secrets: [{ path, value }] }: the run's secret files; over an encrypted link only
  attachment: "/worker/v1/runs/:jobId/:attempt/attachments/:sha256", // GET: a file or picture of a message, named in its `attachments` (D15)
  file: "/worker/v1/runs/:jobId/:attempt/files/:sha256", // PUT: a file a tool hands to the user
  log: "/worker/v1/runs/:jobId/:attempt/engine.log.gz", // PUT, before `finished`: the engine's own log, at most 20 MiB
});

/** On every answer of `latest`, 204 too: where the box has each branch now (refs.mjs). A machine moves its copy's branches by this alone. */
export const REFS_HEADER = "x-manta-refs";
/** On an answer of `latest` with `branch`: "1" when the box and the forge have it at different commits; the box's is the one given. */
export const BRANCH_DIFFERS_HEADER = "x-manta-branch-differs";
/** On PUT `work` and `kept`: the full commit id the bundle's one ref points at. */
export const HEAD_HEADER = "x-manta-head";

// Appendix B gives these as prose and they need a name.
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
