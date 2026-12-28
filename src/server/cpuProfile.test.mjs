import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIMITS, estimateStartCostMs, formatCaptureLine, formatProfileLine, listProfiles, mayProfile, resolveProfileDir, summarizeProfile, writeProfile } from "./cpuProfile.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "cpuprofile-"));
const GB = 1024 ** 3;
const roomy = async () => ({ bavail: 100 * GB, bsize: 1 });
const limits = { ...DEFAULT_LIMITS, minFreeBytes: 0 };

// Worked example, computed by hand: the duration of a sample is the gap to the NEXT sample, the last sample uses its own gap.
//   samples [fnA, fnA, idle, fnA], timeDeltas [0, 2000, 1000, 3000] µs  ->  fnA 2000+1000+3000 = 6000, idle 3000, total 9000 µs
const PROFILE = {
  nodes: [
    { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 } },
    { id: 2, callFrame: { functionName: "sweepEverything", url: "file:///home/dev/manta/src/server/delegate.mjs", lineNumber: 41 } },
    { id: 3, callFrame: { functionName: "(idle)", url: "", lineNumber: -1 } },
  ],
  samples: [2, 2, 3, 2],
  timeDeltas: [0, 2000, 1000, 3000],
};

test("summarizeProfile: self time per function from the next-sample gap, largest first, with a short script path and a 1-based line", () => {
  const s = summarizeProfile(PROFILE, 10);
  assert.equal(s.totalMs, 9);
  assert.equal(s.idleMs, 3);
  assert.equal(s.samples, 4);
  assert.deepEqual(s.top.map((f) => [f.name, f.where, f.selfMs, f.pct]), [
    ["sweepEverything", "server/delegate.mjs:42", 6, 66.7],
    ["(idle)", "", 3, 33.3],
  ]);
  assert.equal(summarizeProfile(PROFILE, 1).top.length, 1);
});

test("formatProfileLine: one line with the freeze, the top functions and the file, or why there is no file", () => {
  const summary = summarizeProfile(PROFILE, 10);
  const ok = formatProfileLine({ blockedMs: 5200, summary, file: "/data/cpu-x.cpuprofile", bytes: 1572864 });
  assert.equal(ok.includes("\n"), false);
  assert.match(formatProfileLine({ blockedMs: 5200, startCostMs: 490, summary, file: null, why: "x" }), /^\[cpu-profile\] main thread frozen 5\.2s \(starting the profiler cost 490ms, not counted\); sampled/);
  assert.match(ok, /^\[cpu-profile\] main thread frozen 5\.2s; sampled 0\.0s \(4 samples\); stopped in: sweepEverything server\/delegate\.mjs:42; top self time: sweepEverything server\/delegate\.mjs:42 66\.7% \| \(idle\) 33\.3%; file=\/data\/cpu-x\.cpuprofile \(1\.5MB\)$/);
  assert.match(formatProfileLine({ blockedMs: 5200, summary, file: null, bytes: 9e6, why: "too big" }), /file=not written \(too big\)$/);
});

// The first sample is where the thread was when V8 could first interrupt it: here node's own `all`, called by four functions of ours; the
// rest of the profile is the work that ran afterwards.
const frame = (functionName, url, lineNumber = 0) => ({ functionName, url, lineNumber });
const STOPPED = {
  nodes: [
    { id: 1, callFrame: frame("(root)", "", -1), children: [2, 8] },
    { id: 2, callFrame: frame("tick", "file:///opt/manta/src/server/tracker/engine.mjs", 9), children: [3] },
    { id: 3, callFrame: frame("pass", "file:///opt/manta/src/server/tracker/engine.mjs", 19), children: [4] },
    { id: 4, callFrame: frame("settleHandlerEnds", "file:///opt/manta/src/server/tracker/engine.mjs", 29), children: [5] },
    { id: 5, callFrame: frame("helper", "file:///opt/manta/node_modules/lib/src/server/index.js"), children: [6] },
    { id: 6, callFrame: frame("rows", "file:///opt/manta/src/server/requests/store.mjs", 39), children: [7] },
    { id: 7, callFrame: frame("all", "node:sqlite") },
    { id: 8, callFrame: frame("later", "file:///opt/manta/src/server/routines.mjs", 4) },
  ],
  samples: [7, 8, 8],
  timeDeltas: [0, 1000, 1000],
};

test("formatProfileLine: names where the thread was when first interrupted, the server's own functions innermost first, at most three", () => {
  const line = formatProfileLine({ blockedMs: 3000, summary: summarizeProfile(STOPPED, 10), file: null, why: "x" });
  assert.ok(line.includes("; stopped in: rows server/requests/store.mjs:40 < settleHandlerEnds server/tracker/engine.mjs:30 < pass server/tracker/engine.mjs:20; top self time: later server/routines.mjs:5 "), line);
});

test("formatProfileLine: a first sample with none of the server's functions says so", () => {
  const line = formatProfileLine({ blockedMs: 3000, summary: summarizeProfile({ ...STOPPED, samples: [1, 8, 8] }, 10), file: null, why: "x" });
  assert.ok(line.includes("; stopped in: no server function; top self time: later "), line);
});

test("resolveProfileDir: MANTA_PROFILE_DIR wins, then cpu-profiles inside the configured big-disk folder (absolute only), else the state home", () => {
  assert.equal(resolveProfileDir({ MANTA_PROFILE_DIR: " /mnt/vol/profiles " }, { trialDir: "/mnt/big" }), "/mnt/vol/profiles");
  assert.equal(resolveProfileDir({}, { trialDir: " /mnt/big/agent-trials " }), "/mnt/big/agent-trials/cpu-profiles");
  assert.match(resolveProfileDir({}, { trialDir: "relative/dir" }), /\.manta[/\\]cpu-profiles$/);
  assert.match(resolveProfileDir({}, null), /\.manta[/\\]cpu-profiles$/);
  assert.match(resolveProfileDir({}), /\.manta[/\\]cpu-profiles$/);
});

test("estimateStartCostMs: the main thread's own cost is ack minus V8's startTime (the wait for the interrupt is not ours); a clock that does not line up falls back to the whole wait", () => {
  const ms = (n) => BigInt(n) * 1_000_000n;
  // posted at 1000 ms, the interrupt was served at 1800 ms (V8 stamps startTime then, in µs), the ack came at 2300 ms: cost 500, wait 800
  assert.equal(estimateStartCostMs({ postedNs: ms(1000), ackNs: ms(2300), startTimeUs: 1_800_000 }), 500);
  // startTime from another clock (here: far in the past) -> the whole post-to-ack time, an upper bound
  assert.equal(estimateStartCostMs({ postedNs: ms(1000), ackNs: ms(2300), startTimeUs: 5 }), 1300);
  assert.equal(estimateStartCostMs({ postedNs: ms(1000), ackNs: ms(2300), startTimeUs: undefined }), 1300);
});

test("the limits are the owner's: nothing about how often, 64 MiB a file, 512 MiB in total, 5 GiB free", () => {
  assert.deepEqual({ ...DEFAULT_LIMITS }, { maxBytes: 64 * 1024 ** 2, maxTotalBytes: 512 * 1024 ** 2, minFreeBytes: 5 * GB });
});

test("mayProfile: yes with room, however many profiles there already are or how recent; no without room", async () => {
  const dir = await tmp();
  const now = Date.now();
  assert.deepEqual(await mayProfile({ dir, limits: DEFAULT_LIMITS, statfsFn: roomy }), { ok: true });
  assert.equal((await stat(dir)).mode & 0o777, 0o700);

  // thirty files from the last hour (the old cooldown and daily cap would both have said no)
  for (let i = 0; i < 30; i++) {
    const f = join(dir, `cpu-20261217T10${String(i).padStart(2, "0")}00Z-5000ms.cpuprofile`);
    await writeFile(f, "{}");
    await utimes(f, new Date(now - i * 60_000), new Date(now - i * 60_000));
  }
  assert.deepEqual(await mayProfile({ dir, limits: DEFAULT_LIMITS, statfsFn: roomy }), { ok: true });

  const dir2 = await tmp();
  const noRoom = await mayProfile({ dir: dir2, limits: DEFAULT_LIMITS, statfsFn: async () => ({ bavail: 3 * GB, bsize: 1 }) });
  assert.equal(noRoom.reason, "no-room");
  assert.match(noRoom.detail, /free 3072MB/);
  assert.equal((await mayProfile({ dir: dir2, limits: DEFAULT_LIMITS, statfsFn: async () => { throw new Error("EIO"); } })).reason, "no-room");
});

test("mayProfile: a directory that cannot be created is 'unusable', never a throw", async () => {
  const dir = await tmp();
  const blocker = join(dir, "file");
  await writeFile(blocker, "x");
  const r = await mayProfile({ dir: join(blocker, "sub"), limits, statfsFn: roomy });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "unusable");
});

test("writeProfile: a private file named by time and freeze length, no temp file left", async () => {
  const dir = await tmp();
  const r = await writeProfile({ dir, profile: PROFILE, blockedMs: 5234.6, now: Date.UTC(2026, 11, 17, 14, 5, 9), limits });
  assert.equal(r.file, join(dir, "cpu-20261217T140509Z-5235ms.cpuprofile"));
  assert.equal((await stat(r.file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ["cpu-20261217T140509Z-5235ms.cpuprofile"]);
});

test("writeProfile: a profile over the size cap is not written", async () => {
  const dir = await tmp();
  const big = { ...PROFILE, pad: "x".repeat(2000) };
  const r = await writeProfile({ dir, profile: big, blockedMs: 3000, limits: { ...limits, maxBytes: 1000 } });
  assert.equal(r.file, null);
  assert.match(r.why, /over the \d+MB cap/);
  assert.deepEqual(await readdir(dir), []);
});

test("writeProfile: 600 files of 1 MiB are trimmed to at most 512 MiB, the oldest first, the new profile and the newest old ones kept; a stray temp file and a folder are handled", async () => {
  const dir = await tmp();
  const now = Date.now();
  const MiB = 1024 ** 2;
  const names = [];
  for (let i = 0; i < 600; i++) {
    const name = `cpu-20261101T${String(Math.floor(i / 60)).padStart(2, "0")}${String(i % 60).padStart(2, "0")}00Z-4000ms.cpuprofile`;
    const f = join(dir, name);
    const fh = await open(f, "w");
    await fh.truncate(MiB); // sparse: reads as 1 MiB, takes no disk
    await fh.close();
    const t = new Date(now - (1000 - i) * 60_000); // i = 599 is the newest
    await utimes(f, t, t);
    names.push(name);
  }
  await writeFile(join(dir, "cpu-20261201T100000Z-4000ms.cpuprofile.tmp"), "partial");
  await mkdir(join(dir, "keepme"));
  const r = await writeProfile({ dir, profile: PROFILE, blockedMs: 4000, now, limits: DEFAULT_LIMITS });
  const left = await listProfiles(dir);
  const total = left.reduce((sum, f) => sum + f.size, 0);
  assert.ok(total <= 512 * MiB, `total ${total}`);
  assert.equal(left.length, 512, "the new profile + the 511 newest of the old ones");
  assert.equal(r.removed.length, 600 - 511);
  assert.ok(left.some((f) => r.file.endsWith(f.name)), "the new profile is kept");
  assert.ok(left.some((f) => f.name === names[599]), "the newest old file is kept");
  assert.equal(left.some((f) => f.name === names[0]), false, "the oldest is gone");
  assert.equal(left.some((f) => f.name === names[88]), false, "the 89th oldest is gone");
  assert.ok(left.some((f) => f.name === names[89]), "the 90th oldest is the oldest kept");
  const rest = await readdir(dir);
  assert.ok(rest.includes("keepme"), "a folder that is not a profile is left alone");
  assert.equal(rest.some((n) => n.endsWith(".tmp")), false);
});

test("writeProfile: many small profiles are never dropped for their count, and a profile alone over the total is still kept", async () => {
  const dir = await tmp();
  const now = Date.now();
  for (let i = 0; i < 60; i++) {
    const f = join(dir, `cpu-20261110T10${String(i).padStart(2, "0")}00Z-4000ms.cpuprofile`);
    await writeFile(f, "{}");
    await utimes(f, new Date(now - (100 - i) * 60_000), new Date(now - (100 - i) * 60_000));
  }
  const r = await writeProfile({ dir, profile: PROFILE, blockedMs: 4000, now, limits });
  assert.equal(r.removed.length, 0);
  assert.equal((await readdir(dir)).length, 61);
  const tiny = await tmp();
  const r2 = await writeProfile({ dir: tiny, profile: PROFILE, blockedMs: 4000, now, limits: { ...limits, maxTotalBytes: 10 } });
  assert.ok(r2.file, "the newest profile always stays");
});

test("listProfiles: newest first with name, size and ISO time; a missing directory is empty; other files are not listed", async () => {
  const dir = await tmp();
  assert.deepEqual(await listProfiles(join(dir, "nope")), []);
  const old = join(dir, "cpu-20261101T000000Z-4000ms.cpuprofile");
  const fresh = join(dir, "cpu-20261102T000000Z-5000ms.cpuprofile");
  await writeFile(old, "{}");
  await writeFile(fresh, "{ }");
  await writeFile(join(dir, "notes.txt"), "x");
  await utimes(old, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
  await utimes(fresh, new Date("2026-11-02T00:00:00Z"), new Date("2026-11-02T00:00:00Z"));
  assert.deepEqual(await listProfiles(dir), [
    { name: "cpu-20261102T000000Z-5000ms.cpuprofile", size: 3, mtime: "2026-11-02T00:00:00.000Z" },
    { name: "cpu-20261101T000000Z-4000ms.cpuprofile", size: 2, mtime: "2026-11-01T00:00:00.000Z" },
  ]);
});

test("formatCaptureLine: seconds, interval, top functions, file or why, and the freezes seen during it", () => {
  const summary = summarizeProfile(PROFILE, 10);
  assert.equal(
    formatCaptureLine({ seconds: 60, intervalUs: 1000, startCostMs: 1500, summary, file: "/d/cpu-x.cpuprofile", bytes: 2048, freezes: [2300, 4100] }),
    "[cpu-profile] capture 60s at 1000µs (starting the profiler cost 1500ms); sampled 0.0s (4 samples, 33% idle); top self time: sweepEverything server/delegate.mjs:42 66.7% | (idle) 33.3%; file=/d/cpu-x.cpuprofile (2KB); 2 freezes during the capture (2.3s, 4.1s)",
  );
  assert.match(formatCaptureLine({ seconds: 1, intervalUs: 250, summary, file: null, bytes: 0, why: "no room", freezes: [] }), /file=not written \(no room\); no freeze during the capture$/);
});
