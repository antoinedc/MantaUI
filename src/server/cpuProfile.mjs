// cpuProfile.mjs — the pure and file-system halves of the automatic main-thread-freeze profile (blockProfiler.mjs starts it, the watchdog
// worker takes it): what a profile says in one line, whether one may be taken now, and writing it without ever filling a disk.
//
// WHY. manta-server's one thread freezes for 3–7 s every 2–3 minutes and nothing says who does it (send-responsiveness spec, §2.1 "Not yet
// attributed"). A CPU profile of a freeze names it. The box's root disk is at 95%, so everything here is bounded: a profile is written only
// into a configured directory, only when the filesystem has room, at most one per cooldown and `dailyCap` per 24 h (counted from the files
// themselves, so a restart loop cannot reset the budget), each file at most `maxBytes`, the newest `keep` files kept.
//
// PRIVACY. A V8 CPU profile holds function names, script URLs and line numbers and timings: no heap contents, no request data, no secrets.

import { chmod, mkdir, readdir, rename, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { statePath } from "../shared/paths.mjs";

export const PROFILE_DIRNAME = "cpu-profiles";
export const PROFILE_SUFFIX = ".cpuprofile";
export const DEFAULT_LIMITS = Object.freeze({
  /** No new profile for this long after the last one (written or attempted). */
  cooldownMs: 30 * 60_000,
  /** At most this many profile files in any 24 h. */
  dailyCap: 12,
  /** Newest files kept; older ones are deleted after every write. Equal to the daily cap, so a day of profiles survives to the morning. */
  keep: 12,
  /** A profile larger than this (serialised) is not written; its one-line summary still is. 12 files x 8 MiB is the worst case on disk. */
  maxBytes: 8 * 1024 * 1024,
  /** Refuse to write when the filesystem of the directory has less than this free: the root disk of the box is well under it. */
  minFreeBytes: 5 * 1024 ** 3,
});

/**
 * Where profiles go: `MANTA_PROFILE_DIR`; else, when the box has a big-disk folder configured (`trialDir` in ~/.manta/config.json, the only
 * existing setting that names one; absolute paths only), `cpu-profiles` inside it; else `<state home>/.manta/cpu-profiles`.
 */
export function resolveProfileDir(env = process.env, config = null) {
  const v = typeof env?.MANTA_PROFILE_DIR === "string" ? env.MANTA_PROFILE_DIR.trim() : "";
  if (v) return v;
  const big = typeof config?.trialDir === "string" ? config.trialDir.trim() : "";
  return big && isAbsolute(big) ? join(big, PROFILE_DIRNAME) : statePath(PROFILE_DIRNAME);
}

const IDLE_NAMES = new Set(["(idle)"]);

function shortUrl(url) {
  const u = String(url ?? "").replace(/^file:\/\//, "");
  if (!u) return "";
  const parts = u.split("/").filter(Boolean);
  const at = parts.lastIndexOf("src");
  return (at >= 0 ? parts.slice(at + 1) : parts.slice(-2)).join("/");
}

/**
 * Self time per function of a V8 `.cpuprofile`, largest first. A sample's duration is the gap to the NEXT sample (the interval its stack was
 * on top); the last sample uses its own delta. Functions are keyed by name + script + line, so two anonymous closures stay apart.
 * @returns {{totalMs:number, idleMs:number, samples:number, top:{name:string, where:string, selfMs:number, pct:number}[]}}
 */
export function summarizeProfile(profile, topN = 10) {
  const nodes = new Map();
  for (const n of profile?.nodes ?? []) nodes.set(n.id, n.callFrame ?? {});
  const samples = profile?.samples ?? [];
  const deltas = profile?.timeDeltas ?? [];
  const byFn = new Map();
  let totalUs = 0;
  let idleUs = 0;
  for (let i = 0; i < samples.length; i++) {
    const us = Number(deltas[i + 1] ?? deltas[i] ?? 0) || 0;
    const cf = nodes.get(samples[i]) ?? {};
    const name = cf.functionName || (cf.url ? "(anonymous)" : "(unknown)");
    totalUs += us;
    if (IDLE_NAMES.has(name)) idleUs += us;
    const where = cf.url ? `${shortUrl(cf.url)}:${(Number(cf.lineNumber) || 0) + 1}` : "";
    const key = `${name}|${where}`;
    const cur = byFn.get(key);
    if (cur) cur.selfUs += us;
    else byFn.set(key, { name, where, selfUs: us });
  }
  const top = [...byFn.values()]
    .sort((a, b) => b.selfUs - a.selfUs)
    .slice(0, topN)
    .map((f) => ({ name: f.name, where: f.where, selfMs: f.selfUs / 1000, pct: totalUs > 0 ? Math.round((1000 * f.selfUs) / totalUs) / 10 : 0 }));
  return { totalMs: totalUs / 1000, idleMs: idleUs / 1000, samples: samples.length, top };
}

/**
 * What starting the profiler cost the main thread, in ms. V8 stamps `profile.startTime` (µs, the same monotonic clock as `hrtime`) when the
 * start command begins to RUN on the main thread, i.e. after any wait for the interrupt to be served; the ack comes back when it is done. So
 * ack − startTime is the main thread's own cost (measured 0.5 s at a 470 MB heap). If that clock does not line up (not within the ack time
 * we measured), fall back to the whole post → ack time, which is an upper bound.
 */
export function estimateStartCostMs({ postedNs, ackNs, startTimeUs }) {
  const whole = Number(ackNs - postedNs) / 1e6;
  const own = Number(ackNs) / 1e6 - Number(startTimeUs) / 1e3;
  return Number.isFinite(own) && own >= 0 && own <= whole + 50 ? own : Math.max(0, whole);
}

/** The one journal line for a taken profile. `file` is the path written, or null with `why` (too large, no room, write failed). */
export function formatProfileLine({ blockedMs, startCostMs = 0, summary, file, bytes, why }) {
  const top = summary.top.map((f) => `${f.name}${f.where ? ` ${f.where}` : ""} ${f.pct}%`).join(" | ");
  const size = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)}MB` : `${Math.round(bytes / 1024)}KB`;
  const where = file ? `file=${file} (${size})` : `file=not written (${why})`;
  const cost = startCostMs >= 50 ? ` (starting the profiler cost ${Math.round(startCostMs)}ms, not counted)` : "";
  return `[cpu-profile] main thread frozen ${(blockedMs / 1000).toFixed(1)}s${cost}; sampled ${(summary.totalMs / 1000).toFixed(1)}s (${summary.samples} samples); top self time: ${top || "none"}; ${where}`;
}

const NAME_RE = /^cpu-\d{8}T\d{6}Z-\d+ms\.cpuprofile$/;

async function profileFiles(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  const out = [];
  for (const name of names) {
    if (!NAME_RE.test(name)) continue;
    try {
      const st = await stat(join(dir, name));
      if (st.isFile()) out.push({ name, path: join(dir, name), mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      /* gone between readdir and stat */
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * May a profile be taken now? Reads only the directory and statfs; creates the directory (0700) when missing.
 * @returns {Promise<{ok:true}|{ok:false, reason:"cooldown"|"daily-cap"|"no-room"|"unusable", detail:string}>}
 */
export async function mayProfile({ dir, now = Date.now(), lastAttemptAt = 0, limits = DEFAULT_LIMITS, statfsFn = statfs } = {}) {
  if (now - lastAttemptAt < limits.cooldownMs) return { ok: false, reason: "cooldown", detail: `last profile ${Math.round((now - lastAttemptAt) / 1000)}s ago` };
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  } catch (e) {
    return { ok: false, reason: "unusable", detail: `cannot use ${dir}: ${e?.message ?? e}` };
  }
  let files;
  try {
    files = await profileFiles(dir);
  } catch (e) {
    return { ok: false, reason: "unusable", detail: `cannot read ${dir}: ${e?.message ?? e}` };
  }
  const newest = Math.max(files[0]?.mtimeMs ?? 0, lastAttemptAt);
  if (now - newest < limits.cooldownMs) return { ok: false, reason: "cooldown", detail: `last profile ${Math.round((now - newest) / 1000)}s ago` };
  const today = files.filter((f) => now - f.mtimeMs < 24 * 3600_000).length;
  if (today >= limits.dailyCap) return { ok: false, reason: "daily-cap", detail: `${today} profiles in the last 24h` };
  try {
    const s = await statfsFn(dir);
    const free = Number(s.bavail) * Number(s.bsize);
    if (!(free >= limits.minFreeBytes)) {
      return { ok: false, reason: "no-room", detail: `free ${Math.round(free / 1048576)}MB at ${dir}, needs ${Math.round(limits.minFreeBytes / 1048576)}MB` };
    }
  } catch (e) {
    return { ok: false, reason: "no-room", detail: `cannot read free space of ${dir}: ${e?.message ?? e}` };
  }
  return { ok: true };
}

const pad = (n) => String(n).padStart(2, "0");
function stamp(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/**
 * Write `profile` (an object) as `cpu-<UTC stamp>-<blockedMs>ms.cpuprofile` (0600; written under a temp name, then renamed), then delete all
 * but the newest `keep` profile files and any stray temp file. A profile over `maxBytes` is not written.
 * @returns {Promise<{file:string|null, bytes:number, why?:string, removed:string[]}>}
 */
export async function writeProfile({ dir, profile, blockedMs, now = Date.now(), limits = DEFAULT_LIMITS }) {
  const body = JSON.stringify(profile);
  const bytes = Buffer.byteLength(body);
  if (bytes > limits.maxBytes) return { file: null, bytes, why: `${(bytes / 1048576).toFixed(1)}MB is over the ${(limits.maxBytes / 1048576).toFixed(0)}MB cap`, removed: [] };
  const file = join(dir, `cpu-${stamp(now)}-${Math.round(blockedMs)}ms${PROFILE_SUFFIX}`);
  const tmp = `${file}.tmp`;
  try {
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    return { file: null, bytes, why: `write failed: ${e?.code ?? e?.message ?? e}`, removed: [] };
  }
  const removed = [];
  const all = await profileFiles(dir).catch(() => []);
  for (const f of all.slice(limits.keep)) {
    await unlink(f.path).then(() => removed.push(f.path), () => {});
  }
  const leftovers = await readdir(dir).catch(() => []);
  for (const name of leftovers) {
    if (name.endsWith(`${PROFILE_SUFFIX}.tmp`) && join(dir, name) !== tmp) await unlink(join(dir, name)).catch(() => {});
  }
  return { file, bytes, removed };
}
