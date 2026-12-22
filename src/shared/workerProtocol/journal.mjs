// The worker's durable journal of D-frames (Appendix A, "Journal").
//
// Layout in `dir`:
//   seg-<first seq, 16 digits>.jnl   one JSON D-frame per line, each carrying its `seq`
//   meta.json                        { seq, ack }: high-water marks, so a seq is never reused
//                                    even when trimming or compaction removed the frames
//
// - `append` assigns seq (+1), writes the line and resolves only after `fs.fsync`.
// - `trim(ack)` forgets frames up to ack and deletes segments that hold nothing newer.
// - `compact()` rewrites the pending frames into one segment, dropping superseded
//   `job.progress` and non-final `conv.part` revisions first; every other type is never dropped.
// - At the cap, `append` compacts once; if the never-drop frames alone exceed it, it throws JournalFull.
// - A failed write/fsync leaves the journal `broken` (appends reject until a fresh `load()`).
// - A torn last line (crash mid-write) is ignored on load; a bad line anywhere else throws JournalCorrupt.
// - All operations are serialised internally.

import { JOURNAL_CAP_BYTES, SEGMENT_BYTES } from "./constants.mjs";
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
const lineOf = (frame) => `${JSON.stringify(frame)}\n`;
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
      const cur = latestProgress.get(k);
      if (!cur || f.body.at >= cur.body.at) latestProgress.set(k, f);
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

/**
 * @param {{ fs: ReturnType<typeof import("./fs.mjs").nodeFs>, dir: string, capBytes?: number, segmentBytes?: number }} opts
 */
export function createJournal({ fs, dir, capBytes = JOURNAL_CAP_BYTES, segmentBytes = SEGMENT_BYTES }) {
  let loaded = false;
  let broken = null;
  let seq = 0;
  let ack = 0;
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
  const pendingBytes = () => frames.reduce((n, f) => n + f.bytes, 0);
  const size = () => [...segs.values()].reduce((n, s) => n + s.bytes, 0);

  async function closeActive() {
    if (!active) return;
    const a = active;
    active = null;
    await fs.close(a.handle);
  }

  async function writeMeta() {
    const tmp = path("meta.json.tmp");
    const h = await fs.open(tmp, "w");
    await fs.append(h, JSON.stringify({ seq, ack }));
    await fs.fsync(h);
    await fs.close(h);
    await fs.rename(tmp, path("meta.json"));
    await fs.syncDir(dir);
  }

  async function dropSegments(names) {
    for (const n of names) {
      if (active && active.name === n) await closeActive();
      await fs.unlink(path(n));
      segs.delete(n);
    }
    if (names.length) await fs.syncDir(dir);
  }

  async function doLoad() {
    broken = null;
    await closeActive();
    await fs.mkdir(dir);
    const names = await fs.readdir(dir);
    let meta = { seq: 0, ack: 0 };
    if (names.includes("meta.json")) {
      try {
        meta = JSON.parse(await fs.readFile(path("meta.json")));
      } catch (e) {
        throw new JournalCorrupt(`meta.json: ${e.message}`);
      }
      if (!Number.isInteger(meta.seq) || !Number.isInteger(meta.ack)) throw new JournalCorrupt("meta.json has no seq/ack");
    }
    for (const n of names.filter((x) => x.endsWith(".tmp"))) await fs.unlink(path(n)); // interrupted meta/compaction writes
    const bySeq = new Map();
    const newSegs = new Map();
    for (const name of names.filter((n) => SEG_RE.test(n)).sort()) {
      const text = await fs.readFile(path(name));
      const lines = text.split("\n");
      const tail = lines.pop(); // "" when the file ends with a newline; else a torn partial line
      let maxSeq = 0;
      lines.forEach((l, i) => {
        let f;
        try {
          f = JSON.parse(l);
        } catch (e) {
          throw new JournalCorrupt(`${name} line ${i + 1}: ${e.message}`);
        }
        if (!Number.isInteger(f.seq)) throw new JournalCorrupt(`${name} line ${i + 1}: no seq`);
        maxSeq = Math.max(maxSeq, f.seq);
        if (!bySeq.has(f.seq)) bySeq.set(f.seq, { frame: f, bytes: bytesOf(l) + 1 });
      });
      if (tail) {
        try {
          const f = JSON.parse(tail);
          // A complete JSON object that merely lacks its newline is a whole frame.
          if (Number.isInteger(f.seq)) {
            maxSeq = Math.max(maxSeq, f.seq);
            if (!bySeq.has(f.seq)) bySeq.set(f.seq, { frame: f, bytes: bytesOf(tail) + 1 });
          }
        } catch {
          // torn tail: the frame was never acknowledged as appended
        }
      }
      newSegs.set(name, { bytes: bytesOf(text), maxSeq });
    }
    seq = meta.seq;
    for (const k of bySeq.keys()) if (k > seq) seq = k;
    ack = meta.ack;
    segs = newSegs;
    frames = [...bySeq.values()].filter((e) => e.frame.seq > ack).sort((a, b) => a.frame.seq - b.frame.seq);
    // Segments that hold nothing un-acked are leftovers of an interrupted trim.
    await dropSegments([...segs].filter(([, s]) => s.maxSeq <= ack).map(([n]) => n));
    loaded = true;
  }

  async function rewriteWith(keep) {
    // Persist the high-water marks first: the frames about to vanish may carry the highest seq.
    await writeMeta();
    await closeActive();
    const old = [...segs.keys()];
    if (keep.length === 0) {
      await dropSegments(old);
      frames = [];
      return;
    }
    const name = `seg-${pad(keep[0].frame.seq)}.jnl`;
    const tmp = path(`${name}.tmp`);
    const text = keep.map((e) => lineOf(e.frame)).join("");
    const h = await fs.open(tmp, "w");
    await fs.append(h, text);
    await fs.fsync(h);
    await fs.close(h);
    await fs.rename(tmp, path(name));
    await fs.syncDir(dir);
    segs.set(name, { bytes: bytesOf(text), maxSeq: keep[keep.length - 1].frame.seq });
    await dropSegments(old.filter((n) => n !== name));
    frames = keep;
  }

  async function doCompact() {
    const drop = droppable(frames.map((e) => e.frame));
    const keep = frames.filter((e) => !drop.has(e.frame.seq));
    if (drop.size === 0 && size() === pendingBytes()) return;
    await rewriteWith(keep);
  }

  async function doAppend(dframe) {
    if (!loaded) throw new Error("journal: call load() first");
    if (broken) throw broken;
    if (!FRAME_TYPES[dframe?.type]?.durable) throw new TypeError(`journal: ${dframe?.type} is not a durable frame type`);
    const next = seq + 1;
    const stored = { ...dframe, seq: next };
    const v = validate(stored);
    if (!v.ok) throw new TypeError(`journal: invalid frame: ${v.error}`);
    const line = lineOf(stored);
    const b = bytesOf(line);
    try {
      if (size() + b > capBytes) {
        await doCompact();
        if (size() + b > capBytes) throw new JournalFull(size() + b, capBytes);
      }
      if (!active || segs.get(active.name).bytes >= segmentBytes) {
        await closeActive();
        const name = `seg-${pad(next)}.jnl`;
        active = { name, handle: await fs.open(path(name), "a") };
        segs.set(name, { bytes: 0, maxSeq: 0 });
        await fs.syncDir(dir);
      }
      await fs.append(active.handle, line);
      await fs.fsync(active.handle);
    } catch (e) {
      if (!(e instanceof JournalFull)) broken = e;
      throw e;
    }
    seq = next;
    frames.push({ frame: stored, bytes: b });
    const seg = segs.get(active.name);
    seg.bytes += b;
    seg.maxSeq = next;
    return next;
  }

  async function doTrim(toAck) {
    if (toAck <= ack) return 0;
    if (toAck > seq) throw new RangeError(`journal: ack ${toAck} is beyond the last seq ${seq}`);
    ack = toAck;
    await writeMeta();
    frames = frames.filter((e) => e.frame.seq > ack);
    const done = [...segs].filter(([, s]) => s.maxSeq <= ack).map(([n]) => n);
    await dropSegments(done);
    return done.length;
  }

  return {
    /** Read the directory back; call once before anything else (and again after a failed write). */
    load: () => serial(doLoad),
    /** @returns {Promise<number>} the assigned seq, once the frame is fsynced */
    append: (dframe) => serial(() => doAppend(dframe)),
    /** Frames not yet acknowledged, in seq order. */
    pending: () => frames.map((e) => e.frame),
    /** Forget everything up to `ack`; resolves to the number of segments deleted. */
    trim: (toAck) => serial(() => doTrim(toAck)),
    sizeBytes: size,
    compact: () => serial(doCompact),
    lastSeq: () => seq,
    ackedSeq: () => ack,
    close: () => serial(closeActive),
  };
}
