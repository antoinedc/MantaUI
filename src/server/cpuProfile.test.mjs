import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIMITS, estimateStartCostMs, formatProfileLine, mayProfile, resolveProfileDir, summarizeProfile, writeProfile } from "./cpuProfile.mjs";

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
  assert.match(ok, /^\[cpu-profile\] main thread frozen 5\.2s; sampled 0\.0s \(4 samples\); top self time: sweepEverything server\/delegate\.mjs:42 66\.7% \| \(idle\) 33\.3%; file=\/data\/cpu-x\.cpuprofile \(1\.5MB\)$/);
  assert.match(formatProfileLine({ blockedMs: 5200, summary, file: null, bytes: 9e6, why: "too big" }), /file=not written \(too big\)$/);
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

test("mayProfile: yes with room; no inside the cooldown (also for an attempt that wrote nothing); no past the daily cap; no without room", async () => {
  const dir = await tmp();
  const now = Date.now();
  assert.deepEqual(await mayProfile({ dir, now, limits: DEFAULT_LIMITS, statfsFn: roomy }), { ok: true });
  assert.equal((await stat(dir)).mode & 0o777, 0o700);

  assert.equal((await mayProfile({ dir, now, lastAttemptAt: now - 60_000, limits: DEFAULT_LIMITS, statfsFn: roomy })).reason, "cooldown");

  // a file from 10 minutes ago is inside the 30-minute cooldown
  const recent = join(dir, "cpu-20261217T100000Z-5000ms.cpuprofile");
  await writeFile(recent, "{}");
  await utimes(recent, new Date(now - 10 * 60_000), new Date(now - 10 * 60_000));
  assert.equal((await mayProfile({ dir, now, limits: DEFAULT_LIMITS, statfsFn: roomy })).reason, "cooldown");

  // twelve files spread over the last day: the cooldown is over, the daily cap is not
  for (let i = 0; i < 12; i++) {
    const f = join(dir, `cpu-20261217T${10 + i}0000Z-5000ms.cpuprofile`);
    await writeFile(f, "{}");
    const t = new Date(now - (1 + i) * 3600_000);
    await utimes(f, t, t);
  }
  await utimes(recent, new Date(now - 2 * 3600_000), new Date(now - 2 * 3600_000));
  const capped = await mayProfile({ dir, now, limits: DEFAULT_LIMITS, statfsFn: roomy });
  assert.equal(capped.reason, "daily-cap");

  const dir2 = await tmp();
  const noRoom = await mayProfile({ dir: dir2, now, limits: DEFAULT_LIMITS, statfsFn: async () => ({ bavail: 3 * GB, bsize: 1 }) });
  assert.equal(noRoom.reason, "no-room");
  assert.match(noRoom.detail, /free 3072MB/);
  assert.equal((await mayProfile({ dir: dir2, now, limits: DEFAULT_LIMITS, statfsFn: async () => { throw new Error("EIO"); } })).reason, "no-room");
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

test("writeProfile: keeps only the newest `keep` profiles and deletes a stray temp file", async () => {
  const dir = await tmp();
  const now = Date.now();
  for (let i = 0; i < 4; i++) {
    const f = join(dir, `cpu-2026121${i}T100000Z-4000ms.cpuprofile`);
    await writeFile(f, "{}");
    await utimes(f, new Date(now - (10 - i) * 86400_000), new Date(now - (10 - i) * 86400_000));
  }
  await writeFile(join(dir, "cpu-20261201T100000Z-4000ms.cpuprofile.tmp"), "partial");
  await mkdir(join(dir, "keepme"));
  const r = await writeProfile({ dir, profile: PROFILE, blockedMs: 4000, now, limits: { ...limits, keep: 2 } });
  const left = (await readdir(dir)).sort();
  assert.equal(r.removed.length, 3);
  assert.equal(left.length, 3);
  assert.ok(left.includes("cpu-20261213T100000Z-4000ms.cpuprofile"), "the newest old file is kept");
  assert.ok(left.includes("keepme"), "a folder that is not a profile is left alone");
  assert.ok(left.some((n) => n === r.file.split("/").pop()), "the new profile is kept");
  assert.equal(left.some((n) => n.endsWith(".tmp")), false);
});
