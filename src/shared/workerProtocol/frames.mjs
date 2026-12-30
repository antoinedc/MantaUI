// Frame table, encode/decode/validate (Appendix A). Pure; no I/O.
import { CLOSE, END_CODES, MAX_CHUNKS, MAX_DEPTH, MAX_DRAFT_BYTES, MAX_FRAME_BYTES, PROTOCOL, RPC_ERRORS } from "./constants.mjs";
import { tooDeep } from "./depth.mjs";
import { childConvId, isUlid } from "./ids.mjs";

export class FrameTooLarge extends Error {
  constructor(bytes) {
    super(`frame is ${bytes} bytes; the limit is ${MAX_FRAME_BYTES}`);
    this.name = "FrameTooLarge";
    this.bytes = bytes;
  }
}

/** What a caller asked for can't travel (`code`: too_large | invalid). Thrown before anything is stored. */
export class BadInput extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BadInput";
    this.code = code;
  }
}

// ---- tiny checker DSL: a checker returns null when fine, else a message ----
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? null : "must be a string");
const nullable = (check) => {
  const f = (v) => (v === null ? null : check(v));
  f.nullable = true;
  return f;
};
const int = (v) => (Number.isSafeInteger(v) && v >= 0 ? null : "must be a non-negative integer");
const pint = (v) => (Number.isSafeInteger(v) && v >= 1 ? null : "must be a positive integer");
const nstr = nullable(str);
const commitId = (v) => (typeof v === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v) ? null : "must be a full commit id");
const num = (v) => (typeof v === "number" && Math.abs(v) <= Number.MAX_SAFE_INTEGER ? null : "must be a number in the safe range");
const bool = (v) => (typeof v === "boolean" ? null : "must be a boolean");
const any = () => null;
const obj = (v) => (isObj(v) ? null : "must be an object");
const arr = (v) => (Array.isArray(v) ? null : "must be an array");
const oneOf = (...vals) => (v) => (vals.includes(v) ? null : `must be one of ${vals.join("|")}`);
const upTo = (max, check = int) => (v) => check(v) ?? (v <= max ? null : `must be <= ${max}`);
const arrOf = (check) => (v) => {
  if (!Array.isArray(v)) return "must be an array";
  for (let i = 0; i < v.length; i++) {
    const e = check(v[i]);
    if (e) return `[${i}] ${e}`;
  }
  return null;
};
const shape = (req, opt = {}) => (v) => {
  if (!isObj(v)) return "must be an object";
  for (const [k, c] of Object.entries(req)) {
    if (v[k] === undefined || (v[k] === null && !c.nullable)) return `${k} is required`;
    const e = c(v[k]);
    if (e) return `${k} ${e}`;
  }
  for (const [k, c] of Object.entries(opt)) {
    if (v[k] === undefined) continue;
    const e = c(v[k]);
    if (e) return `${k} ${e}`;
  }
  return null;
};

const KINDS = ["freestyle-home", "freestyle-task", "byo", "local"];
const CRED_MODES = ["edge", "local"];
const JOB_STATES = ["preparing", "launching", "running", "pausing", "stopping", "finishing"];
const CONV_STATES = ["idle", "busy", "retry", "error"];
const TURN_ENDS = ["succeeded", "failed", "interrupted"];
/** Methods a `tool.call` may have. Reading, any other word passes and the coordinator answers `unsupported` (D18). */
export const CALL_METHODS = Object.freeze(["GET", "POST", "DELETE"]);
const ASK_KINDS = ["question", "permission"];
const OUTCOMES = ["done", "failed", "stopped", "timed_out", "paused", "blocked"];
const ids = { jobId: str, attempt: pint, epoch: pint };
// `delivered`: the coordinator holds every commit up to headSha (the worker's upload was answered). Never "pushed to a forge":
// a worker has no forge login; publishing stays the coordinator's (R1 D8).
// `uncommitted`: files changed or new (not ignored) and not in a commit; `paths` names the first ones. Left out = nobody could look.
// `kept`: the box holds what was in no delivered commit (HTTP.kept answered 200), as its commit `sha`. `left`: files still only on the
// machine, so the save is not whole (also as `git.left`, which says it when the box took no save); `setAside`: files that can be made again; `notes`: what to say about how it was saved.
const keptLeft = shape({ count: int, files: arrOf(shape({ path: str }, { bytes: int })) });
const keptShape = shape({ sha: str }, { left: keptLeft, setAside: arrOf(str), notes: arrOf(str) });
const gitShape = shape(
  { branch: nstr, baseSha: nstr, headSha: nstr, delivered: bool, commits: int },
  // restored: what became of the saved work the run was offered (`workdir.kept`), as `checkout` says it. halfRestored: it was only partly
  // put back and could not be undone, so the folder is not to be used again
  { uncommitted: shape({ count: int, paths: arrOf(str) }), kept: keptShape, left: keptLeft, restored: oneOf("applied", "there", "moved", "failed"), halfRestored: bool },
);
// Bytes that belong to a message but don't fit a frame, by hash; fetched from HTTP.attachment. A part names one as url `manta-attachment:<sha256>`.
const attachments = arrOf(shape({ sha256: str, bytes: int }, { mime: str, name: str }));
const commands = arrOf(shape({ id: str, command: str, startedAt: num }));
const limitsShape = { ceilingMs: int, stallMs: int, waitMs: int, maxTokens: int, maxUsd: num };
// Where the code comes from: "local" = a folder already on this machine (never cleaned up by the daemon unless it made it);
// "bundle" = commits fetched from the coordinator over HTTPS; "remote" = clone from repoUrl with the machine's own login.
const workdir = shape(
  { source: oneOf("local", "bundle", "remote") },
  // kept: what an earlier round left uncommitted, saved on the box (`sha`) over its HEAD (`head`); in the base bundle, applied on a fresh checkout
  // author: who commits are made as (the box's own setting for this project); set in the clone, so work from a machine looks like work from the box
  { localPath: str, repoUrl: str, branch: str, baseSha: str, setup: str, author: shape({ name: str, email: str }), kept: shape({ sha: commitId, head: commitId }) },
);
const offerParams = shape(
  {
    kind: oneOf("job"),
    convId: str,
    projectId: str,
    workdir,
    // `id` is chosen by the coordinator: launching twice makes one session, and no two machines can pick the same one
    session: shape({ id: str, agent: str, model: any, ruleset: any, prompt: shape({ messageId: str, text: str }, { attachments }) }, { title: str, parentId: str }),
    limits: shape({ ceilingMs: int, stallMs: int }, limitsShape),
    credMode: oneOf(...CRED_MODES),
  },
  {
    env: obj,
    // files the agent needs in its home (agent definition, brief, skills, instructions), by hash; fetched from HTTP.pack, never a secret
    pack: arrOf(shape({ path: str, sha256: str, bytes: int }, { exec: bool })),
    // a commit of the box's skill folders, fetched from HTTP.skills
    skills: str,
    // the personal command folders the box's own PATH has: the others go to the end of the task's
    pathFirst: arrOf(str),
    continuation: shape({ previousAttempt: pint, previousWorkerId: str, branchHeadSha: nstr }),
  },
);

/**
 * def(dir, flags, required, optional, response?)
 * flags: d = durable (D-frame), r = rpc, e = ephemeral
 */
function def(dir, flags, req, opt = {}, response = null) {
  return { dir, durable: flags.includes("d"), rpc: flags.includes("r"), ephemeral: flags.includes("e"), req, opt, response };
}
const rpcResp = (req, opt = {}) => ({ req, opt });

const DEFS = {
  __proto__: null, // a type named like a member of every object ("constructor") is just unknown
  hello: def(
    "W2C",
    "",
    {
      protocol: pint,
      build: str,
      workerId: str,
      kind: oneOf(...KINDS),
      credMode: oneOf(...CRED_MODES),
      os: str,
      arch: str,
      capacity: shape({ slots: int, ptys: int }),
      // `records`: the format of the message records this engine writes ("opencode-2.0"), stored with every part
      opencode: shape({ version: str, records: str }),
      lastAck: int,
      runs: arrOf(shape({ jobId: str, attempt: pint, epoch: pint, state: str })),
      convs: arrOf(shape({ convId: str, sessionId: str, state: str })),
      ptys: arrOf(shape({ ptyId: str, offset: int })),
    },
    { vmId: str, knows: arrOf(str), repos: arrOf(shape({}, { url: str, fetchable: bool })) },
  ),
  welcome: def("C2W", "", {
    ack: int,
    serverTime: num,
    desired: shape({ build: str, sha256: str, url: str }),
    accept: shape({ min: str, max: str }),
    timers: shape({ heartbeatMs: int, deadAfterMs: int, idleAfterMs: int }),
    reconcile: arrOf(shape({ jobId: str, attempt: pint, epoch: pint, action: oneOf("continue", "start", "cancel", "withdraw", "report") })),
  }, { health: bool }), // health: this server takes `machine.health`
  // says nothing but `ack` (in the envelope): a worker that streams is never idle, so nothing else would ever carry it
  ack: def("C2W", "", {}),
  refuse: def("C2W", "", { reason: oneOf("revoked", "version", "unknown") }),
  ping: def("both", "", {}, { t: num }),
  pong: def("both", "", {}, { t: num }),
  claim: def("W2C", "", { free: int }),
  offer: def("C2W", "", { ...ids, params: offerParams }),
  accept: def("W2C", "d", ids, { reason: str }),
  decline: def("W2C", "d", ids, { reason: str }),
  start: def("C2W", "", ids),
  withdraw: def("C2W", "", ids),
  "job.state": def("W2C", "d", { ...ids, state: oneOf(...JOB_STATES), at: num }),
  "job.progress": def("W2C", "d", { ...ids, at: num, lastActivityAt: num }, { label: str, todos: arr, milestones: arr, waiting: commands }),
  // the five token counts don't overlap: `output` is without `reasoning`, `input` without what came from the cache
  "job.usage": def(
    "W2C",
    "d",
    { ...ids, usageSeq: pint, model: str, tokens: shape({ input: int, output: int, reasoning: int, cacheRead: int, cacheWrite: int }) },
    { usd: num },
  ),
  "job.result": def(
    "W2C",
    "d",
    { ...ids, outcome: oneOf(...OUTCOMES), endCode: oneOf(...END_CODES), resultText: str, git: gitShape, at: num },
    // `complete` false: the conversation parts could not all be sent before the end; stoppedCommands: what was killed with the task
    { endReason: str, complete: bool, stoppedCommands: commands, machine: obj },
  ),
  // what the machine has and uses (src/shared/machineHealth.mjs): each holds the whole truth so far, so a lost one costs nothing
  "machine.health": def("W2C", "e", { ...ids, health: obj }),
  "job.cancel": def("C2W", "", { ...ids, mode: oneOf("stop", "pause") }, { reason: str }),
  "job.limits": def("C2W", "", { ...ids, limits: shape({}, limitsShape) }),
  "conv.open": def(
    "C2W",
    "",
    { convId: str, sessionId: str, projectId: str, workdir, agent: str, model: any, ruleset: any },
    { env: obj },
  ),
  "conv.prompt": def("C2W", "", { convId: str, messageId: str, parts: arr }, { attachments }),
  "conv.abort": def("C2W", "", { convId: str }),
  "conv.answer": def("C2W", "", { convId: str, askId: str, answer: any }),
  // send every finished part again (same ids and revisions, so storing them twice changes nothing): after the coordinator lost data
  "conv.resync": def("C2W", "", { convId: str }),
  "conv.status": def(
    "W2C",
    "d",
    { convId: str, state: oneOf(...CONV_STATES), at: num },
    { outcome: oneOf(...TURN_ENDS), running: commands, detail: any },
  ),
  "conv.part": def(
    "W2C",
    "d",
    { convId: str, sessionId: str, messageId: str, messageSeq: int, partId: str, ordinal: int, rev: int, final: bool, part: any },
    { chunk: int, of: pint },
  ),
  // a subagent's session, before its first frame. It is a conversation of its own: own positions, own read mark, own questions (D17)
  "conv.child": def("W2C", "d", { convId: str, parentConvId: str, sessionId: str }, { title: str, agent: str }),
  "conv.ask": def("W2C", "d", { convId: str, askId: str, kind: oneOf(...ASK_KINDS), body: any }),
  watch: def("C2W", "", { convIds: arrOf(str) }),
  unwatch: def("C2W", "", { convIds: arrOf(str) }),
  // one event of the engine, as it came, while the conversation is watched; a lost one is healed by the next conv.part / conv.status
  "conv.event": def("W2C", "e", { convId: str, event: obj }),
  // an agent's Manta tool: run by the coordinator, for this conversation only, from its allowlist. Not answered before every D-frame up
  // to `afterSeq` is applied (the coordinator checks the call against the stored conversation). Idempotent by
  // callId, which names ONE request: a new one for every request, also when one tool of the agent makes several. `run`: the attempt the
  // agent works for (the worker core adds it), so a call left over from an earlier attempt is refused. `path`: with its query string.
  "tool.call": def(
    "W2C",
    "r",
    { callId: str, convId: str, afterSeq: int, method: str, path: str },
    { payload: any, run: shape(ids) },
    rpcResp({ status: int, body: nullable(any) }),
  ),
  exec: def(
    "C2W",
    "r",
    { execId: str, cwd: str, command: str },
    { timeoutMs: upTo(120000), maxOutput: upTo(65536), env: obj },
    rpcResp({ exitCode: nullable(int), stdout: str, stderr: str, truncated: bool, durationMs: int }),
  ),
  "fs.read": def("C2W", "r", { path: str }, { maxBytes: upTo(262144), offset: int }, rpcResp({ content: str }, { truncated: bool })),
  "fs.list": def("C2W", "r", { path: str }, { maxEntries: upTo(500) }, rpcResp({ entries: arr }, { truncated: bool })),
  "fs.grep": def(
    "C2W",
    "r",
    { pattern: str },
    { path: str, glob: str, maxMatches: upTo(200) },
    rpcResp({ matches: arr }, { truncated: bool }),
  ),
  "pty.open": def("C2W", "r", { ptyId: str, cwd: str, cols: pint, rows: pint }, { cmd: any }, rpcResp({ ok: bool })),
  "pty.in": def("C2W", "", { ptyId: str, data: str }),
  "pty.resize": def("C2W", "", { ptyId: str, cols: pint, rows: pint }),
  "pty.close": def("C2W", "", { ptyId: str }),
  "pty.out": def("W2C", "e", { ptyId: str, offset: int, data: str }),
  "pty.attach": def("C2W", "r", { ptyId: str, fromOffset: int }, {}, rpcResp({ gap: bool }, { data: str, offset: int })),
  "worker.idle": def("W2C", "d", { idleSince: num }),
  revoke: def("C2W", "", {}, { reason: str }),
};

/**
 * Every frame type in Appendix A. `dir`: who sends the request; for an RPC the response
 * travels the other way as a frame of the SAME type carrying `re` (see `response`).
 * @type {Readonly<Record<string, {dir:"W2C"|"C2W"|"both", durable:boolean, rpc:boolean, ephemeral:boolean, required:string[], optional:string[], response?: {required:string[], optional:string[]}}>>}
 */
export const FRAME_TYPES = Object.freeze(
  Object.assign(Object.create(null), Object.fromEntries(
    Object.entries(DEFS).map(([type, d]) => {
      const row = {
        dir: d.dir,
        durable: d.durable,
        rpc: d.rpc,
        ephemeral: d.ephemeral,
        required: Object.keys(d.req),
        optional: Object.keys(d.opt),
      };
      if (d.response) row.response = { required: Object.keys(d.response.req), optional: Object.keys(d.response.opt) };
      return [type, Object.freeze(row)];
    }),
  )),
);

const bad = (error) => ({ ok: false, close: CLOSE.badFrame, error });

function seqError({ seq, prev }) {
  const e = pint(seq);
  if (e) return `durable frame needs seq, which ${e}`;
  return prev !== undefined && (int(prev) || prev >= seq) ? `prev must be a seq before ${seq}` : null;
}

function checkBody(body, req, opt) {
  return shape(req, opt)(body);
}

/**
 * Validate an envelope + body.
 * @param {any} frame
 * @param {{ draft?: boolean, requireAck?: boolean }} [opts]
 *   draft: skip the sender-stamped envelope fields (id, seq, ack) — what reducers emit.
 *   requireAck: a coordinator→worker frame must carry `ack` (the receiving worker passes this).
 * @returns {{ok:true, frame:any} | {ok:true, unknown:true, type:string, frame:any} | {ok:false, close:4400, error:string}}
 */
export function validate(frame, opts = {}) {
  if (!isObj(frame)) return bad("frame must be a JSON object");
  if (frame.v !== PROTOCOL) return bad(`envelope v must be ${PROTOCOL}`);
  if (typeof frame.type !== "string" || frame.type === "") return bad("type is required");
  const d = DEFS[frame.type];
  if (!d) {
    const e = frame.seq === undefined ? null : seqError(frame); // the coordinator counts it, so it must be countable
    return e ? bad(`${frame.type}: ${e}`) : { ok: true, unknown: true, type: frame.type, frame };
  }
  const t = frame.type;
  if (!opts.draft) {
    if (!isUlid(frame.id)) return bad(`${t}: id must be a ULID`);
    if (d.durable) {
      const e = seqError(frame);
      if (e) return bad(`${t}: ${e}`);
    }
    if (d.dir === "C2W" && opts.requireAck && frame.ack === undefined) return bad(`${t}: ack is required on coordinator→worker frames`);
  }
  if (frame.ack !== undefined && int(frame.ack)) return bad(`${t}: ack must be a non-negative integer`);
  if (frame.re !== undefined && (typeof frame.re !== "string" || frame.re === "")) return bad(`${t}: re must be a string`);
  if (!isObj(frame.body)) return bad(`${t}: body is required and must be an object`);

  if (d.rpc && frame.re !== undefined) {
    // RPC response: either the documented result or an error.
    if (frame.body.error !== undefined) return RPC_ERRORS.includes(frame.body.error) ? { ok: true, frame } : bad(`${t} response: error must be one of ${RPC_ERRORS.join("|")}`);
    const e = checkBody(frame.body, d.response.req, d.response.opt);
    return e ? bad(`${t} response: ${e}`) : { ok: true, frame };
  }
  const e = checkBody(frame.body, d.req, d.opt) ?? RULES[t]?.(frame.body, opts);
  return e ? bad(`${t}: ${e}`) : { ok: true, frame };
}

/** What a table of fields can't say. */
const RULES = {
  "tool.call": (b, { draft }) => (draft && !CALL_METHODS.includes(b.method) ? `method must be one of ${CALL_METHODS.join("|")}` : null),
  "conv.part": ({ chunk, of, part }) => {
    if (chunk === undefined && of === undefined) return null;
    if (!(of <= MAX_CHUNKS && chunk < of)) return `chunk ${chunk} of ${of} is not possible`;
    return of > 1 && typeof part !== "string" ? "a chunk must be text" : null;
  },
  "conv.child": (b) => (b.sessionId.includes("/") || b.convId !== childConvId(b.parentConvId, b.sessionId) ? "convId is not the child's" : null),
};

/** A word this build doesn't know, from a newer worker, becomes the nearest one it does (D18). Only when reading: a sender is held to the list. */
const NEAREST = {
  "job.result": { outcome: [OUTCOMES, "failed"], endCode: [END_CODES, "other"] },
  "job.state": { state: [JOB_STATES, "running"] },
  "conv.status": { state: [CONV_STATES, "busy"], outcome: [TURN_ENDS, "failed"] },
  "conv.ask": { kind: [ASK_KINDS, "question"] },
};
function understand(frame) {
  const b = frame?.body;
  if (!isObj(b)) return;
  if (frame.re !== undefined && typeof b.error === "string" && !RPC_ERRORS.includes(b.error)) b.error = "failed";
  for (const [field, [known, nearest]] of Object.entries(Object.hasOwn(NEAREST, frame.type) ? NEAREST[frame.type] : {})) {
    const word = b[field];
    if (typeof word !== "string" || known.includes(word)) continue;
    b[field] = nearest;
    if (field === "endCode") b.endReason = typeof b.endReason === "string" ? `${word}: ${b.endReason}` : word;
  }
}

/** Can this draft travel? null, or a BadInput that says why not. `re`: it answers a request. */
export function checkDraft(d, { re } = {}) {
  let text;
  try {
    text = JSON.stringify(d);
  } catch (e) {
    return new BadInput("invalid", `${d.type}: ${e.message}`);
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_DRAFT_BYTES) return new BadInput("too_large", `${d.type}: ${bytes} bytes; the limit is ${MAX_DRAFT_BYTES}`);
  if (tooDeep(text, MAX_DEPTH)) return new BadInput("invalid", `${d.type}: nested deeper than ${MAX_DEPTH}`);
  const v = validate(re ? { ...d, re } : d, { draft: true });
  return v.ok && !v.unknown ? null : new BadInput("invalid", v.error ?? `${d.type}: no such frame`);
}

/**
 * Parse and validate one text frame. Unknown `type` → `{ok:true, unknown:true, type, frame}`: a worker
 * ignores it; a coordinator hands it to its core like any other, which counts it (D18). Unknown body fields are kept in `frame` and ignored.
 * @param {string} text
 * @param {{ requireAck?: boolean }} [opts]
 */
export function decode(text, opts = {}) {
  if (typeof text !== "string") return bad("frame must be text");
  if (Buffer.byteLength(text, "utf8") > MAX_FRAME_BYTES) return bad(`frame exceeds ${MAX_FRAME_BYTES} bytes`);
  if (tooDeep(text)) return bad(`nested deeper than ${MAX_DEPTH}`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return bad(`invalid JSON: ${e.message}`);
  }
  understand(parsed);
  return validate(parsed, opts);
}

/** @throws {FrameTooLarge} over 1 MiB. Does not validate: reducers emit drafts, senders stamp them. */
export function encode(frame) {
  const text = JSON.stringify(frame);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_FRAME_BYTES) throw new FrameTooLarge(bytes);
  return text;
}

/** A frame as a reducer emits it: no id/seq/ack yet (the sender stamps them). */
export function draft(type, body, extra = {}) {
  return { v: PROTOCOL, type, ...extra, body };
}

/** Add the sender-owned envelope fields to a draft. Key order is fixed for stable fixtures. */
export function stamp(d, { id, seq, prev, ack, re } = {}) {
  const out = { v: d.v, type: d.type, id };
  if (seq !== undefined) out.seq = seq;
  if (prev !== undefined && prev !== seq - 1) out.prev = prev;
  if (ack !== undefined) out.ack = ack;
  if (re !== undefined) out.re = re;
  else if (d.re !== undefined) out.re = d.re;
  out.body = d.body;
  return out;
}

export const isDurableType = (type) => DEFS[type]?.durable === true;
