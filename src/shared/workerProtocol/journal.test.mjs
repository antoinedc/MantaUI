import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CrashError, JournalCorrupt, JournalFull, createJournal, createUlid, draft, memFs, nodeFs, stamp } from "./index.mjs";

const DIR = "/j";
const uid = createUlid({ now: () => 1766000000000, random: () => 0.5 });
const ids = { jobId: "job-1", attempt: 1, epoch: 1 };
const GIT = { branch: "b", baseSha: "a", headSha: "c", delivered: true, commits: 1 };

const mk = (type, body) => stamp(draft(type, body), { id: uid() });
const F = {
  accept: (jobId = "job-1") => mk("accept", { ...ids, jobId }),
  state: (state = "running") => mk("job.state", { ...ids, state, at: 1 }),
  progress: (at, jobId = "job-1", pad = "") => mk("job.progress", { ...ids, jobId, at, lastActivityAt: at, label: pad }),
  usage: (n) => mk("job.usage", { ...ids, usageSeq: n, model: "m", tokens: { input: 1, output: 1, reasoning: 5, cacheRead: 0, cacheWrite: 0 } }),
  result: () => mk("job.result", { ...ids, outcome: "done", endCode: "completed", resultText: "ok", git: GIT, at: 2 }),
  part: (partId, rev, final, text = "t") => mk("conv.part", { convId: "c", sessionId: "s", messageId: "m", messageSeq: 1, ordinal: 1, partId, rev, final, part: { text } }),
  ask: (askId) => mk("conv.ask", { convId: "c", askId, kind: "question", body: {} }),
  status: () => mk("conv.status", { convId: "c", state: "busy", at: 1 }),
};

async function open(fs, opts = {}) {
  const j = createJournal({ fs, dir: DIR, ...opts });
  await j.load();
  return j;
}
const seqs = (j) => j.pending().map((f) => f.seq);

test("append assigns seq 1,2,3…, resolves after fsync, pending() returns them in order with seq stamped", async () => {
  const fs = memFs();
  const j = await open(fs);
  const frames = [F.accept(), F.state(), F.usage(1)];
  assert.deepEqual([await j.append(frames[0]), await j.append(frames[1]), await j.append(frames[2])], [1, 2, 3]);
  assert.deepEqual(j.pending(), frames.map((f, i) => ({ ...f, seq: i + 1 })));
  assert.equal(j.lastSeq(), 3);
  // durable: the data is on the "disk" side of the fsync boundary
  fs.crash();
  fs.restart();
  const again = await open(fs);
  assert.deepEqual(seqs(again), [1, 2, 3]);
});

test("append rejects non-durable types and invalid frames, and needs load() first", async () => {
  const fs = memFs();
  const j = createJournal({ fs, dir: DIR });
  await assert.rejects(j.append(F.accept()), /load\(\)/);
  await j.load();
  await assert.rejects(j.append(mk("claim", { free: 1 })), /not a durable/);
  await assert.rejects(j.append(mk("conv.event", { convId: "c", event: {} })), /not a durable/);
  await assert.rejects(j.append({ ...F.state(), body: { state: "running" } }), /invalid frame/);
  assert.equal(await j.append(F.accept()), 1, "rejected appends do not consume a seq");
});

test("crash between write and fsync loses nothing that was acknowledged as appended", async () => {
  const fs = memFs();
  let j = await open(fs);
  const acked = [];
  for (let i = 0; i < 3; i++) acked.push(await j.append(F.usage(i + 1)));
  fs.armCrash(1); // the next write lands, then the process dies before fsync
  await assert.rejects(j.append(F.usage(4)), CrashError);
  await assert.rejects(j.append(F.usage(5)), CrashError, "a crashed journal keeps failing");
  fs.restart();
  j = await open(fs);
  assert.deepEqual(seqs(j).slice(0, 3), acked, "every acknowledged frame survived");
  assert.ok(seqs(j).length <= 3, "the un-fsynced one was lost, not half-applied");
  const next = await j.append(F.usage(6));
  assert.ok(next > Math.max(...acked), "seq is never reused for an acknowledged frame");
});

test("a failed append poisons the journal until load(): no frame is ever written after a hole", async () => {
  const fs = memFs();
  let j = await open(fs);
  await j.append(F.accept());
  fs.armCrash(1);
  await assert.rejects(j.append(F.state()), CrashError);
  fs.restart(); // the same instance must not carry on: its state may not match the disk
  await assert.rejects(j.append(F.state()), CrashError);
  await j.load();
  assert.equal(await j.append(F.state()), 2, "after reload the lost, never-acknowledged seq 2 is free again");
});

test("a torn last line (crash mid-write) is ignored; earlier lines survive; a bad line in the middle is corruption", async () => {
  const fs = memFs({ tearBytes: 20 });
  let j = await open(fs);
  await j.append(F.accept());
  await j.append(F.state());
  fs.armCrash(1);
  await assert.rejects(j.append(F.usage(1)), CrashError);
  fs.restart(); // keeps 20 bytes of the un-fsynced line
  const names = fs.list(DIR);
  assert.ok(names.some((n) => n.startsWith("seg-")));
  const seg = names.find((n) => n.startsWith("seg-"));
  assert.ok(!fs.peek(`${DIR}/${seg}`).endsWith("\n"), "the file really ends in a torn line");
  j = await open(fs);
  assert.deepEqual(seqs(j), [1, 2]);
  assert.equal(await j.append(F.usage(2)), 3, "appends go to a fresh segment, not onto the torn line");
  await j.close();
  j = await open(fs);
  assert.deepEqual(seqs(j), [1, 2, 3]);
  // corruption in the middle is loud
  const bad = memFs();
  const b = await open(bad);
  await b.append(F.accept());
  await b.append(F.state());
  const name = bad.list(DIR).find((n) => n.startsWith("seg-"));
  const h = await bad.open(`${DIR}/${name}`, "w");
  const lines = ["{not json", JSON.stringify({ ...F.state(), seq: 2 }), ""].join("\n");
  await bad.append(h, lines);
  await bad.fsync(h);
  await assert.rejects(open(bad), JournalCorrupt);
});

test("trim(ack) drops acknowledged frames and frees the segments that hold nothing newer", async () => {
  const fs = memFs();
  const j = await open(fs, { segmentBytes: 1 }); // one frame per segment
  for (let i = 1; i <= 5; i++) await j.append(F.usage(i));
  assert.equal(fs.list(DIR).filter((n) => n.startsWith("seg-")).length, 5);
  const before = j.sizeBytes();
  assert.equal(await j.trim(3), 3);
  assert.deepEqual(seqs(j), [4, 5]);
  assert.equal(fs.list(DIR).filter((n) => n.startsWith("seg-")).length, 2);
  assert.ok(j.sizeBytes() < before);
  assert.equal(await j.trim(2), 0, "a lower or equal ack changes nothing");
  assert.equal(await j.trim(5), 2);
  assert.deepEqual(seqs(j), []);
  assert.equal(j.sizeBytes(), 0);
  assert.equal(fs.list(DIR).filter((n) => n.startsWith("seg-")).length, 0);
  await assert.rejects(j.trim(9), RangeError);
});

test("trim inside a segment writes nothing: after a crash the acknowledged frames are simply replayed; a clean close keeps the ack", async () => {
  const fs = memFs();
  let j = await open(fs);
  for (let i = 1; i <= 4; i++) await j.append(F.usage(i));
  assert.equal(await j.trim(2), 0, "all four frames share one segment");
  assert.deepEqual(seqs(j), [3, 4]);
  fs.restart();
  j = await open(fs);
  assert.deepEqual(seqs(j), [1, 2, 3, 4], "the coordinator drops 1 and 2 as duplicates");
  await j.trim(2);
  await j.close();
  j = await open(fs);
  assert.deepEqual(seqs(j), [3, 4]);
  assert.equal(j.ackedSeq(), 2);
});

test("seq survives load() after restart and is never reused, even when everything was trimmed or compacted away", async () => {
  const fs = memFs();
  let j = await open(fs);
  await j.append(F.accept());
  await j.append(F.state());
  await j.trim(2);
  fs.restart();
  j = await open(fs);
  await j.trim(2);
  assert.equal(await j.append(F.state()), 3);
  // highest-seq frame removed by compaction
  const p1 = await j.append(F.progress(1));
  const p2 = await j.append(F.progress(2));
  assert.deepEqual([p1, p2], [4, 5]);
  await j.compact();
  assert.deepEqual(seqs(j), [3, 5], "superseded progress (seq 4) is gone");
  const gone = createJournal({ fs, dir: DIR });
  await gone.load();
  assert.equal(await gone.append(F.state()), 6);
  // the last journalled progress wins even if the clock stepped back, so the highest seq is never the one dropped
  const k = await open(memFs());
  await k.append(F.progress(9));
  await k.append(F.progress(7));
  await k.compact();
  assert.deepEqual(seqs(k), [2]);
});

test("a hole compaction made is declared with prev; frames without a hole carry none", async () => {
  const j = await open(memFs());
  await j.append(F.accept()); // 1
  await j.append(F.part("p1", 0, false)); // 2, superseded
  await j.append(F.part("p1", 1, true)); // 3
  await j.append(F.state()); // 4
  assert.deepEqual(j.pending().map((f) => f.prev), [undefined, undefined, undefined, undefined]);
  await j.compact();
  assert.deepEqual(j.pending().map((f) => [f.seq, f.prev]), [[1, undefined], [3, 1], [4, undefined]]);
  await j.trim(1);
  assert.deepEqual(j.pending().map((f) => [f.seq, f.prev]), [[3, 1], [4, undefined]]);
});

test("commit: frames and checkpoint land together or not at all, at every crash point", async () => {
  for (const arm of [1, 2, 3, 4, 5]) for (const tearBytes of [0, 30]) {
    const fs = memFs({ tearBytes });
    let j = await open(fs, { segmentBytes: 1 });
    await j.commit({ frames: [F.accept()], state: { job: { status: "accepted" }, gone: 1 } });
    fs.armCrash(arm);
    let confirmed = false;
    try {
      await j.commit({ frames: [F.result(), F.usage(1)], state: ([seq]) => ({ job: { status: "reported", seq }, gone: null }) });
      confirmed = true;
      await j.trim(3);
    } catch (e) {
      if (!(e instanceof CrashError)) throw e;
    }
    fs.restart();
    j = await open(fs);
    const has = j.lastSeq() === 3;
    if (confirmed) assert.ok(has);
    assert.deepEqual(j.state(), has ? { job: { status: "reported", seq: 2 } } : { job: { status: "accepted" }, gone: 1 }, `arm ${arm} tear ${tearBytes}`);
    if (!has) assert.equal(await j.append(F.state()), 2, "the lost seqs are free, also after a torn first line");
    fs.restart();
    j = await open(fs);
    assert.ok(j.lastSeq() >= 2);
  }
});

test("checkpoints survive trimming the segments they were written in, and later ones win", async () => {
  const fs = memFs();
  let j = await open(fs, { segmentBytes: 1 });
  await j.commit({ frames: [F.accept()], state: { a: 1, b: 1 } });
  await j.commit({ frames: [F.state()], state: { a: 2 } });
  await j.trim(2);
  await j.commit({ state: { b: null } });
  fs.restart();
  j = await open(fs);
  assert.deepEqual(j.state(), { a: 2 });
  assert.equal(j.lastSeq(), 2);
});

test("a journal written by a newer format is refused, not guessed at", async () => {
  const fs = memFs();
  const j = await open(fs);
  await j.close();
  const h = await fs.open(`${DIR}/meta.json`, "w");
  await fs.append(h, JSON.stringify({ fmt: 2, seq: 0, ack: 0, n: 0, s: {} }));
  await fs.fsync(h);
  await assert.rejects(open(fs), JournalCorrupt);
});

test("a journal full of conversation parts still takes the task's result", async () => {
  const j = await open(memFs(), { capBytes: 8000 });
  let parts = 0;
  await assert.rejects(async () => {
    for (;;) {
      await j.append(F.part(`p${parts}`, 1, true, "x".repeat(200)));
      parts++;
    }
  }, JournalFull);
  assert.ok(parts > 5);
  await j.append(F.result());
  assert.equal(j.pending().at(-1).type, "job.result");
  assert.equal(j.pending().length, parts + 1, "nothing was dropped to make room");
});

test("compaction drops superseded job.progress and non-final conv.part revisions only", async () => {
  const fs = memFs();
  const j = await open(fs);
  const keep = [];
  await j.append(F.progress(1)); // superseded by the next
  await j.append(F.progress(2)); // latest for job-1
  keep.push(await j.append(F.progress(1, "job-2"))); // latest (only) for job-2
  await j.append(F.part("p1", 0, false)); // superseded by rev 1
  await j.append(F.part("p1", 1, false)); // superseded by the final
  keep.push(await j.append(F.part("p1", 2, true))); // final: never dropped
  keep.push(await j.append(F.part("p2", 0, false))); // only revision so far: kept
  await j.append(F.part("p3", 3, false)); // older than the final rev 3 below
  keep.push(await j.append(F.part("p3", 3, true)));
  keep.push(await j.append(F.part("p4", 1, true)), await j.append(F.part("p4", 2, true))); // a final is never dropped, even if a later final exists
  keep.push(await j.append(F.accept()), await j.append(F.state()), await j.append(F.usage(1)), await j.append(F.result()), await j.append(F.ask("a1")), await j.append(F.status()));
  const all = seqs(j);
  await j.compact();
  const left = seqs(j);
  assert.deepEqual(left, [2, ...keep].sort((a, b) => a - b), "exactly the superseded frames went");
  assert.ok(left.length < all.length);
  for (const f of j.pending()) assert.ok(f.seq && f.id, "frames keep seq and id");
  // idempotent
  const size = j.sizeBytes();
  await j.compact();
  assert.equal(j.sizeBytes(), size);
  // and what is left reloads identically
  fs.restart();
  const again = await open(fs);
  assert.deepEqual(again.pending(), j.pending());
});

test("chunked parts are superseded per chunk", async () => {
  const j = await open(memFs());
  const chunk = (n, rev) => mk("conv.part", { convId: "c", sessionId: "s", messageId: "m", messageSeq: 1, ordinal: 1, partId: "p", rev, final: false, part: "{}", chunk: n, of: 2 });
  await j.append(chunk(0, 1));
  await j.append(chunk(1, 1));
  await j.append(chunk(0, 2));
  await j.append(chunk(1, 2));
  await j.compact();
  assert.deepEqual(seqs(j), [3, 4]);
});

test("at the cap, append compacts first and keeps every never-drop frame; when those alone exceed the cap it fails loudly", async () => {
  const fs = memFs();
  const probe = Buffer.byteLength(JSON.stringify({ ...F.progress(1, "job-1", "x".repeat(400)), seq: 1 })) + 1;
  const j = await open(fs, { capBytes: probe * 6 });
  const never = [];
  never.push(await j.append(F.accept()));
  for (let at = 1; at <= 5; at++) await j.append(F.progress(at, "job-1", "x".repeat(400)));
  assert.ok(j.sizeBytes() > probe * 5);
  // the cap is reached somewhere in here: that append must compact the four superseded progress frames to fit
  never.push(await j.append(F.result()));
  never.push(await j.append(F.state()));
  for (let i = 1; i <= 4; i++) never.push(await j.append(F.usage(i)));
  const types = j.pending().map((f) => f.type);
  assert.equal(types.filter((t) => t === "job.progress").length, 1, "only the latest progress remains");
  for (const t of ["accept", "job.result", "job.state", "job.usage"]) assert.ok(types.includes(t), `${t} kept`);
  assert.ok(j.sizeBytes() <= probe * 6);
  assert.deepEqual(never.filter((s) => !seqs(j).includes(s)), []);
  // now fill it with frames that may never be dropped
  const tiny = await open(memFs(), { capBytes: 900 });
  let appended = 0;
  await assert.rejects(async () => {
    for (let i = 1; i < 50; i++) {
      await tiny.append(F.usage(i));
      appended++;
    }
  }, JournalFull);
  assert.ok(appended >= 1);
  assert.equal(seqs(tiny).length, appended, "nothing was dropped to make room");
  await tiny.trim(appended);
  assert.equal(await tiny.append(F.usage(99)), appended + 1, "trim makes room again; seq keeps counting");
});

test("a crash in the middle of compaction or trim loses nothing and duplicates nothing", async () => {
  for (const armAfter of [1, 2, 3, 4, 5, 6]) {
    const fs = memFs();
    let j = await open(fs);
    await j.append(F.progress(1));
    await j.append(F.progress(2));
    await j.append(F.accept());
    await j.append(F.result());
    fs.armCrash(armAfter);
    await j.compact().catch(() => {});
    fs.restart();
    j = await open(fs);
    const types = j.pending().map((f) => f.type);
    assert.ok(types.includes("accept") && types.includes("job.result"), `armAfter ${armAfter}`);
    assert.equal(new Set(seqs(j)).size, seqs(j).length, "no duplicate seq after reload");
    assert.deepEqual(seqs(j), [...seqs(j)].sort((a, b) => a - b));
    assert.ok(j.lastSeq() >= 4);
  }
});

test("segments roll at segmentBytes", async () => {
  const fs = memFs();
  const j = await open(fs, { segmentBytes: 600 });
  for (let i = 1; i <= 6; i++) await j.append(F.usage(i));
  const segs = fs.list(DIR).filter((n) => n.startsWith("seg-"));
  assert.ok(segs.length > 1, segs.join());
  fs.restart();
  assert.deepEqual(seqs(await open(fs, { segmentBytes: 600 })), [1, 2, 3, 4, 5, 6]);
});

test("nodeFs: the same journal on a real directory, including restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "journal-"));
  try {
    const dir = join(root, "journal");
    let j = createJournal({ fs: nodeFs(), dir });
    await j.load();
    assert.equal(await j.append(F.accept()), 1);
    assert.equal(await j.append(F.result()), 2);
    await j.close();
    j = createJournal({ fs: nodeFs(), dir });
    await j.load();
    assert.deepEqual(seqs(j), [1, 2]);
    assert.equal(await j.append(F.state()), 3);
    await j.trim(3);
    await j.close();
    assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith(".tmp")), []);
    j = createJournal({ fs: nodeFs(), dir });
    await j.load();
    assert.equal(await j.append(F.state()), 4);
    await j.close();
    await assert.rejects(nodeFs().readFile(join(dir, "nope")), { code: "ENOENT" });
    await assert.rejects(memFs().readFile("/nope"), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
