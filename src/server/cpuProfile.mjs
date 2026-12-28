// cpuProfile.mjs — the pure and file-system halves of the automatic main-thread-freeze profile (blockProfiler.mjs starts it, the watchdog
// worker takes it): what a profile says in one line, whether one may be taken now, and writing it without ever filling a disk.
//
// WHY. manta-server's one thread freezes for 3–7 s every 2–3 minutes and nothing says who does it (send-responsiveness spec, §2.1 "Not yet
// attributed"). A CPU profile of a freeze shows where the thread was, with one limit: V8 cannot interrupt a database read, so after one the
// profile starts in the function that ran NEXT, and "top self time" lists the work that followed. Its first sample (`stopped in:`) is the
// closest to the cause: check that function's query and the one before it. NO BUDGET ON HOW OFTEN (owner decision 2026-12-20: "if we need a profile and if we need
// some tracing, we should be able to do it"): there is no cooldown, no daily cap, no count limit. Only the DISK is guarded, because the box's
// root disk is at 95%: a profile is written only into a configured directory (the big volume), only when its filesystem has 5 GiB free, each
// file at most `maxBytes` (64 MiB), and after every write the oldest files go until the directory totals at most `maxTotalBytes` (512 MiB).
//
// PRIVACY. A V8 CPU profile holds function names, script URLs and line numbers and timings: no heap contents, no request data, no secrets.

import { chmod, mkdir, readdir, rename, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { statePath } from "../shared/paths.mjs";

export const PROFILE_DIRNAME = "cpu-profiles";
export const PROFILE_SUFFIX = ".cpuprofile";
export const DEFAULT_LIMITS = Object.freeze({
  /** A profile larger than this (serialised) is not written; its one-line summary still is. */
  maxBytes: 64 * 1024 * 1024,
  /** After every write the oldest profile files are deleted until the directory's profiles total at most this (the newest is always kept). */
  maxTotalBytes: 512 * 1024 * 1024,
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

const SERVER_SCRIPT = /^(?!.*\/node_modules\/).*\/src\/(server|shared)\//;
const whereOf = (cf) => (cf.url ? `${shortUrl(cf.url)}:${(Number(cf.lineNumber) || 0) + 1}` : "");

/** The server's own functions on the stack of the first sample, innermost first, at most three: where the thread was when first interrupted. */
function firstSampleStack(profile) {
  const parent = new Map();
  for (const n of profile?.nodes ?? []) for (const child of n.children ?? []) parent.set(child, n.id);
  const byId = new Map((profile?.nodes ?? []).map((n) => [n.id, n.callFrame ?? {}]));
  const out = [];
  for (let id = profile?.samples?.[0]; byId.has(id) && out.length < 3; id = parent.get(id)) {
    const cf = byId.get(id);
    if (SERVER_SCRIPT.test(cf.url ?? "")) out.push(`${cf.functionName || "(anonymous)"} ${whereOf(cf)}`);
  }
  return out;
}

/**
 * Self time per function of a V8 `.cpuprofile`, largest first. A sample's duration is the gap to the NEXT sample (the interval its stack was
 * on top); the last sample uses its own delta. Functions are keyed by name + script + line, so two anonymous closures stay apart.
 * @returns {{totalMs:number, idleMs:number, samples:number, stoppedIn:string[], top:{name:string, where:string, selfMs:number, pct:number}[]}}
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
    const where = whereOf(cf);
    const key = `${name}|${where}`;
    const cur = byFn.get(key);
    if (cur) cur.selfUs += us;
    else byFn.set(key, { name, where, selfUs: us });
  }
  const top = [...byFn.values()]
    .sort((a, b) => b.selfUs - a.selfUs)
    .slice(0, topN)
    .map((f) => ({ name: f.name, where: f.where, selfMs: f.selfUs / 1000, pct: totalUs > 0 ? Math.round((1000 * f.selfUs) / totalUs) / 10 : 0 }));
  return { totalMs: totalUs / 1000, idleMs: idleUs / 1000, samples: samples.length, stoppedIn: firstSampleStack(profile), top };
}

/**
 * What starting the profiler cost the main thread, in ms. V8 stamps `profile.startTime` (µs, the same monotonic clock as `hrtime`) when the
 * start command begins to RUN on the main thread, i.e. after any wait for the interrupt to be served; the ack comes back when it is done. So
 * ack − startTime is the main thread's own cost (measured 1.1–2.4 s on the prod box, 26 profiles; 0.5 s on a 470 MB heap in a test VM). If that clock does not line up (not within the ack time
 * we measured), fall back to the whole post → ack time, which is an upper bound.
 */
export function estimateStartCostMs({ postedNs, ackNs, startTimeUs }) {
  const whole = Number(ackNs - postedNs) / 1e6;
  const own = Number(ackNs) / 1e6 - Number(startTimeUs) / 1e3;
  return Number.isFinite(own) && own >= 0 && own <= whole + 50 ? own : Math.max(0, whole);
}

const topText = (summary) => summary.top.map((f) => `${f.name}${f.where ? ` ${f.where}` : ""} ${f.pct}%`).join(" | ") || "none";
const fileText = ({ file, bytes, why }) => {
  const size = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)}MB` : `${Math.round(bytes / 1024)}KB`;
  return file ? `file=${file} (${size})` : `file=not written (${why})`;
};

/** The one journal line for a taken profile. `file` is the path written, or null with `why` (too large, no room, write failed). */
export function formatProfileLine({ blockedMs, startCostMs = 0, summary, file, bytes, why }) {
  const cost = startCostMs >= 50 ? ` (starting the profiler cost ${Math.round(startCostMs)}ms, not counted)` : "";
  const stoppedIn = summary.stoppedIn.join(" < ") || "no server function";
  return `[cpu-profile] main thread frozen ${(blockedMs / 1000).toFixed(1)}s${cost}; sampled ${(summary.totalMs / 1000).toFixed(1)}s (${summary.samples} samples); stopped in: ${stoppedIn}; top self time: ${topText(summary)}; ${fileText({ file, bytes, why })}`;
}

/**
 * The journal line for an on-demand capture: how long and how finely it sampled, the top functions, the file (or why none), and the freezes
 * the watchdog saw while it ran (`freezes` = their lengths in ms; a freeze during a capture is noted here, not profiled a second time).
 */
export function formatCaptureLine({ seconds, intervalUs, startCostMs = 0, summary, file, bytes, why, freezes = [] }) {
  const cost = startCostMs >= 50 ? ` (starting the profiler cost ${Math.round(startCostMs)}ms)` : "";
  const idle = summary.totalMs > 0 ? `, ${Math.round((100 * summary.idleMs) / summary.totalMs)}% idle` : "";
  const froze = freezes.length ? `; ${freezes.length} freeze${freezes.length === 1 ? "" : "s"} during the capture (${freezes.map((f) => `${(f / 1000).toFixed(1)}s`).join(", ")})` : "; no freeze during the capture";
  return `[cpu-profile] capture ${seconds}s at ${intervalUs}µs${cost}; sampled ${(summary.totalMs / 1000).toFixed(1)}s (${summary.samples} samples${idle}); top self time: ${topText(summary)}; ${fileText({ file, bytes, why })}${froze}`;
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
 * May a profile FILE be written? Only the disk decides, never a count or a clock: the directory is usable (created 0700 when missing) and its
 * filesystem has room. Sampling does not depend on it: with no room the profiler still runs and the summary line is still logged.
 * @returns {Promise<{ok:true}|{ok:false, reason:"no-room"|"unusable", detail:string}>}
 */
export async function mayProfile({ dir, limits = DEFAULT_LIMITS, statfsFn = statfs } = {}) {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  } catch (e) {
    return { ok: false, reason: "unusable", detail: `cannot use ${dir}: ${e?.message ?? e}` };
  }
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

/** The profile files in `dir`, newest first: `[{name, size, mtime (ISO)}]`. A directory that does not exist yet has none; any other read error throws. */
export async function listProfiles(dir) {
  return (await profileFiles(dir)).map((f) => ({ name: f.name, size: f.size, mtime: new Date(f.mtimeMs).toISOString() }));
}

const pad = (n) => String(n).padStart(2, "0");
function stamp(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/**
 * Write `profile` (an object) as `cpu-<UTC stamp>-<blockedMs>ms.cpuprofile` (0600; written under a temp name, then renamed), then delete the
 * oldest profile files until the directory's profiles total at most `maxTotalBytes` (the file just written always stays), and any stray temp
 * file. A profile over `maxBytes` is not written.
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
  let total = bytes; // the new file counts first: it is never the one to go
  let full = false; // once one file does not fit, every older one goes too: the newest files are what is kept
  for (const f of all) {
    if (f.path === file) continue;
    full ||= total + f.size > limits.maxTotalBytes;
    if (full) await unlink(f.path).then(() => removed.push(f.path), () => {});
    else total += f.size;
  }
  const leftovers = await readdir(dir).catch(() => []);
  for (const name of leftovers) {
    if (name.endsWith(`${PROFILE_SUFFIX}.tmp`) && join(dir, name) !== tmp) await unlink(join(dir, name)).catch(() => {});
  }
  return { file, bytes, removed };
}
