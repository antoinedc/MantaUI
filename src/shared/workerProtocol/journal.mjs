// The worker's one durable store (Appendix A, "Journal"): the D-frames it still owes the coordinator, and its own checkpoints.
//
// Layout in `dir`:
//   seg-<first commit, 16 digits>.jnl   one commit per line: { n, f?: [frames with seq], s?: { key: value | null } }
//   meta.json                           { fmt, seq, ack, n, s }: high-water marks, and the checkpoints as of commit n
//
// - `commit({ frames, state })` is ATOMIC: one line, one fsync. A crash leaves both the frames and the checkpoint that goes with them,
//   or neither. This is what makes recovery decidable (R1 D1): there is no moment where a result is journalled but the job still
//   reads "finishing", or the reverse. Send and act only after it resolves.
// - Frames get seq +1 each, never reused. `prev` on a frame handed out for sending names the frame before it, so a hole compaction
//   made is declared, not guessed (R1 D2).
// - `trim(ack)` forgets frames up to ack. It writes to disk only when a segment can go: an ack lost in a crash just means a replay of
//   frames the coordinator already has, which it drops as duplicates.
// - `compact()` drops superseded `job.progress` and non-final `conv.part` revisions; every other type is never dropped.
// - Conversation frames may fill the cap minus the reserve; `accept`, `decline` and `job.*` may use the reserve too (R1 D4). Over that,
//   the commit throws JournalFull and changes nothing.
// - A failed write/fsync leaves the journal `broken` (commits reject until a fresh `load()`).
// - A torn last line (crash mid-write) is ignored on load; a bad line anywhere else throws JournalCorrupt.
// - All operations are serialised internally.

import { JOURNAL_CAP_BYTES, JOURNAL_FORMAT, JOURNAL_RESERVE_BYTES, SEGMENT_BYTES } from "./constants.mjs";
import { FRAME_TYPES, validate } from "./frames.mjs";

export class JournalFull extends Error {
  constructor(size, cap) {
    super(`journal is full: ${size} bytes of frames that may never be dropped, cap ${cap}`);
    this.name = "JournalFull";
  }
}
export class JournalCorrupt extends Error {
  constructor(msg) {
    super(`journal is corrupt: ${msg}`);
    this.name = "JournalCorrupt";
  }
}

const SEG_RE = /^seg-(\d{16})\.jnl$/;
const pad = (n) => String(n).padStart(16, "0");
const lineOf = (commit) => `${JSON.stringify(commit)}\n`;
const bytesOf = (s) => Buffer.byteLength(s, "utf8");

function partKey(b) {
  return `${b.convId}|${b.partId}|${b.chunk ?? ""}`;
}

/** Which of `frames` (ordered by seq) compaction may drop. */
function droppable(frames) {
  const latestProgress = new Map();
  const parts = new Map(); // key → frames
  for (const f of frames) {
    if (f.type === "job.progress") {
      const k = `${f.body.jobId}|${f.body.attempt}|${f.body.epoch}`;
      latestProgress.set(k, f); // the one journalled last; the worker's clock may have stepped back
    } else if (f.type === "conv.part") {
      const k = partKey(f.body);
      if (!parts.has(k)) parts.set(k, []);
      parts.get(k).push(f);
    }
  }
  const drop = new Set();
  for (const f of frames) {
    if (f.type === "job.progress") {
      if (latestProgress.get(`${f.body.jobId}|${f.body.attempt}|${f.body.epoch}`) !== f) drop.add(f.seq);
    } else if (f.type === "conv.part" && !f.body.final) {
      const superseded = parts.get(partKey(f.body)).some((g) => g !== f && (g.body.rev > f.body.rev || (g.body.final && g.body.rev >= f.body.rev)));
      if (superseded) drop.add(f.seq);
    }
  }
  return drop;
}

/** Conversation frames can be made again from the engine's own history; these can't, so they may use the reserve. */
const usesReserve = (type) => !type.startsWith("conv.") && type !== "worker.idle";

/**
 * @param {{ fs: ReturnType<typeof import("./fs.mjs").nodeFs>, dir: string, capBytes?: number, reserveBytes?: number, segmentBytes?: number }} opts
 */
export function createJournal({ fs, dir, capBytes = JOURNAL_CAP_BYTES, reserveBytes = Math.min(JOURNAL_RESERVE_BYTES, Math.floor(capBytes / 4)), segmentBytes = SEGMENT_BYTES }) {
  let loaded = false;
  let broken = null;
  let seq = 0;
  let ack = 0;
  let commitNo = 0;
  /** @type {Map<string, any>} checkpoints */
  let state = new Map();
  /** @type {{frame:any, bytes:number}[]} pending frames, ordered by seq */
  let frames = [];
  /** @type {Map<string,{bytes:number, maxSeq:number}>} */
  let segs = new Map();
  /** @type {{name:string, handle:any}|null} */
  let active = null;
  let chain = Promise.resolve();

  const path = (name) => `${dir}/${name}`;
  const serial = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };
  const size = () => [...segs.values()].reduce((n, s) => n + s.bytes, 0);

  async function closeActive() {
    if (!active) return;
    const a = active;
    active = null;
    await fs.close(a.handle);
  }

  async function replaceFile(name, text) {
    const h = await fs.open(path(`${name}.tmp`), "w");
    await fs.append(h, text);
    await fs.fsync(h);
    await fs.close(h);
    await fs.rename(path(`${name}.tmp`), path(name));
    await fs.syncDir(dir);
  }
  const writeMeta = () => replaceFile("meta.json", JSON.stringify({ fmt: JOURNAL_FORMAT, seq, ack, n: commitNo, s: Object.fromEntries(state) }));

  async function dropSegments(names) {
    for (const n of names) {
      if (active && active.name === n) await closeActive();
      await fs.unlink(path(n));
      segs.delete(n);
    }
    if (names.length) await fs.syncDir(dir);
  }

  function applyState(patch) {
    for (const [k, v] of Object.entries(patch ?? {})) v === null ? state.delete(k) : state.set(k, v);
  }

  async function doLoad() {
    broken = null;
    await closeActive();
    await fs.mkdir(dir);
    const names = await fs.readdir(dir);
    let meta = { fmt: JOURNAL_FORMAT, seq: 0, ack: 0, n: 0, s: {} };
    if (names.includes("meta.json")) {
      try {
        meta = JSON.parse(await fs.readFile(path("meta.json")));
      } catch (e) {
        throw new JournalCorrupt(`meta.json: ${e.message}`);
      }
      if (!Number.isInteger(meta.seq) || !Number.isInteger(meta.ack) || !Number.isInteger(meta.n)) throw new JournalCorrupt("meta.json has no seq/ack/n");
      if (meta.fmt > JOURNAL_FORMAT) throw new JournalCorrupt(`written in format ${meta.fmt}, this build reads up to ${JOURNAL_FORMAT}`);
    }
    for (const n of names.filter((x) => x.endsWith(".tmp"))) await fs.unlink(path(n)); // interrupted meta/compaction writes
    const bySeq = new Map();
    const newSegs = new Map();
    const commits = [];
    for (const name of names.filter((n) => SEG_RE.test(n)).sort()) {
      const text = await fs.readFile(path(name));
      const lines = text.split("\n");
      const tail = lines.pop(); // "" when the file ends with a newline; else a torn partial line
      let maxSeq = 0;
      const take = (c) => {
        commits.push(c);
        for (const f of c.f ?? []) {
          maxSeq = Math.max(maxSeq, f.seq);
          if (!bySeq.has(f.seq)) bySeq.set(f.seq, { frame: f, bytes: bytesOf(JSON.stringify(f)) });
        }
      };
      lines.forEach((l, i) => {
        let c;
        try {
          c = JSON.parse(l);
        } catch (e) {
          throw new JournalCorrupt(`${name} line ${i + 1}: ${e.message}`);
        }
        if (!Number.isInteger(c?.n)) throw new JournalCorrupt(`${name} line ${i + 1}: no commit number`);
        take(c);
      });
      if (tail) {
        try {
          const c = JSON.parse(tail); // a complete line that merely lacks its newline is a whole commit
          if (Number.isInteger(c?.n)) take(c);
        } catch {
          // torn tail: this commit was never confirmed. Alone in its segment, the file must go: the next commit takes the same name.
          if (!lines.length) {
            await fs.unlink(path(name));
            continue;
          }
        }
      }
      newSegs.set(name, { bytes: bytesOf(text), maxSeq });
    }
    seq = meta.seq;
    commitNo = meta.n;
    state = new Map(Object.entries(meta.s ?? {}));
    for (const c of commits.sort((a, b) => a.n - b.n)) if (c.n > meta.n) applyState(c.s);
    for (const c of commits) commitNo = Math.max(commitNo, c.n);
    for (const k of bySeq.keys()) if (k > seq) seq = k;
    ack = meta.ack;
    segs = newSegs;
    frames = [...bySeq.values()].filter((e) => e.frame.seq > ack).sort((a, b) => a.frame.seq - b.frame.seq);
    loaded = true;
    if (!names.includes("meta.json")) await writeMeta();
  }

  async function doCompact() {
    const drop = droppable(frames.map((e) => e.frame));
    if (drop.size === 0) return;
    const keep = frames.filter((e) => !drop.has(e.frame.seq));
    // Marks and checkpoints first: the lines about to vanish may carry the highest seq and the newest checkpoint.
    await writeMeta();
    await closeActive();
    const old = [...segs.keys()];
    if (keep.length) {
      const name = `seg-${pad(++commitNo)}.jnl`;
      const text = lineOf({ n: commitNo, f: keep.map((e) => e.frame) });
      await replaceFile(name, text);
      segs.set(name, { bytes: bytesOf(text), maxSeq: keep[keep.length - 1].frame.seq });
    }
    await dropSegments(old);
    frames = keep;
  }

  async function doCommit({ frames: drafts = [], state: stateOf = null }) {
    if (!loaded) throw new Error("journal: call load() first");
    if (broken) throw broken;
    const stored = drafts.map((d, i) => {
      if (!FRAME_TYPES[d?.type]?.durable) throw new TypeError(`journal: ${d?.type} is not a durable frame type`);
      const f = { ...d, seq: seq + 1 + i };
      const v = validate(f);
      if (!v.ok) throw new TypeError(`journal: invalid frame: ${v.error}`);
      return f;
    });
    const patch = typeof stateOf === "function" ? stateOf(stored.map((f) => f.seq)) : stateOf;
    if (!stored.length && !patch) return [];
    const limit = stored.every((f) => usesReserve(f.type)) ? capBytes : capBytes - reserveBytes;
    const line = () => lineOf({ n: commitNo + 1, ...(stored.length ? { f: stored } : {}), ...(patch ? { s: patch } : {}) });
    try {
      if (stored.length && size() + bytesOf(line()) > limit) {
        await doCompact();
        await freeSegments(true);
        if (size() + bytesOf(line()) > limit) throw new JournalFull(size() + bytesOf(line()), limit);
      }
      if (!active || segs.get(active.name).bytes >= segmentBytes) {
        await closeActive();
        const name = `seg-${pad(commitNo + 1)}.jnl`;
        active = { name, handle: await fs.open(path(name), "a") };
        segs.set(name, { bytes: 0, maxSeq: 0 });
        await fs.syncDir(dir);
      }
      const text = line();
      await fs.append(active.handle, text);
      await fs.fsync(active.handle);
      commitNo += 1;
      const seg = segs.get(active.name);
      seg.bytes += bytesOf(text);
      if (stored.length) seg.maxSeq = stored[stored.length - 1].seq;
    } catch (e) {
      if (!(e instanceof JournalFull)) broken = e;
      throw e;
    }
    applyState(patch);
    seq += stored.length;
    const from = frames.length;
    for (const f of stored) frames.push({ frame: f, bytes: bytesOf(JSON.stringify(f)) });
    return frames.slice(from).map((_, i) => wire(from + i));
  }

  /** Delete segments that hold nothing un-acked. Their checkpoints move to meta.json first. */
  async function freeSegments(withActive = false) {
    const done = [...segs].filter(([n, s]) => s.maxSeq <= ack && s.bytes > 0 && (withActive || n !== active?.name || s.bytes >= segmentBytes)).map(([n]) => n);
    if (!done.length) return 0;
    await writeMeta();
    await dropSegments(done);
    return done.length;
  }

  async function doTrim(toAck) {
    if (toAck <= ack) return 0;
    if (toAck > seq) throw new RangeError(`journal: ack ${toAck} is beyond the last seq ${seq}`);
    ack = toAck;
    frames = frames.filter((e) => e.frame.seq > ack);
    return freeSegments(size() > (capBytes - reserveBytes) / 2); // normally the open segment stays; when room is short it goes too
  }

  /** The i-th pending frame as it goes on the wire. */
  function wire(i) {
    const { frame } = frames[i];
    const prev = i > 0 ? frames[i - 1].frame.seq : ack;
    return prev < frame.seq - 1 ? { ...frame, prev } : frame;
  }

  return {
    /** Read the directory back; call once before anything else (and again after a failed write). */
    load: () => serial(doLoad),
    /**
     * Store frames and checkpoints together. `state` is `{ key: value | null }` (null forgets the key) or a function of the assigned
     * seqs returning one. Resolves, once durable, to the frames ready to send.
     * @returns {Promise<any[]>}
     */
    commit: (c) => serial(() => doCommit(c)),
    /** One frame without a checkpoint. @returns {Promise<number>} its seq */
    append: (dframe) => serial(async () => (await doCommit({ frames: [dframe] }))[0].seq),
    /** Frames not yet acknowledged, in seq order, ready to send. */
    pending: () => frames.map((_, i) => wire(i)),
    /** The checkpoints: a plain object, as of the last commit. */
    state: () => Object.fromEntries(state),
    /** Forget everything up to `ack`; resolves to the number of segments deleted. */
    trim: (toAck) => serial(() => doTrim(toAck)),
    sizeBytes: size,
    /** Bytes a conversation frame may still take. */
    room: () => capBytes - reserveBytes - size(),
    compact: () => serial(doCompact),
    lastSeq: () => seq,
    ackedSeq: () => ack,
    close: () => serial(async () => {
      if (loaded && !broken) await writeMeta();
      loaded = false; // a late commit is refused: it would open a segment nobody closes
      await closeActive();
    }),
  };
}
