// Reads what the task's machine uses. A sandbox holds one task, so the machine is read; on a user's own server, the workspace's
// cgroup. What can't be read is null, never guessed.
import { readFile as fsReadFile, statfs as fsStatfs } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { isSafeCgroupPath, parseCgroupBytes, parseMeminfo } from "../server/resourceSnapshot.mjs";

const MIN_SPAN_MS = 1000;
const field = (text, name) => {
  const m = new RegExp(`^${name} (\\d+)$`, "m").exec(text ?? "");
  return m ? Number(m[1]) : null;
};

export function createHealthReader({ shared, home, readFile = fsReadFile, statfs = fsStatfs, cores = availableParallelism, now = Date.now }) {
  const read = (path) => readFile(path, "utf8").catch(() => null); // unreadable is "unknown", which the line says
  let last = null; // the processor counter at the previous reading
  /** The share since the previous reading; two readings close together would say nothing but noise. */
  function share(cpu) {
    if (last && now() - last.at < MIN_SPAN_MS) return null;
    const percent = cpu && last && cpu.total > last.total ? Math.min(100, Math.max(0, (100 * (cpu.busy - last.busy)) / (cpu.total - last.total))) : null;
    last = cpu && { ...cpu, at: now() };
    return percent;
  }

  async function cgroup() {
    const path = /^0::(.*)$/m.exec((await read("/proc/self/cgroup")) ?? "")?.[1];
    return path && isSafeCgroupPath(path) ? `/sys/fs/cgroup${path}` : null;
  }

  /** → { busy, total } in any one unit: the share between two readings is the processor's use. */
  async function processor(group) {
    if (shared) {
      const usec = group && field(await read(`${group}/cpu.stat`), "usage_usec");
      return usec === null ? null : { busy: usec, total: now() * 1000 * cores() };
    }
    const ticks = /^cpu +(.+)$/m.exec((await read("/proc/stat")) ?? "")?.[1].split(/ +/).slice(0, 8).map(Number);
    if (!ticks || ticks.length < 5) return null;
    const total = ticks.reduce((a, b) => a + b, 0);
    return { busy: total - ticks[3] - ticks[4], total }; // less idle and iowait
  }

  async function memory(group, host) {
    if (!shared) return host.totalBytes === null || host.availableBytes === null ? null : host.totalBytes - host.availableBytes;
    if (!group) return null;
    const current = parseCgroupBytes(await read(`${group}/memory.current`));
    const inactive = field(await read(`${group}/memory.stat`), "inactive_file");
    return current === null || inactive === null ? null : Math.max(0, current - inactive);
  }

  /** → { size, shared, now, kills: the kernel's counter }. */
  return async function reading() {
    const group = shared ? await cgroup() : null;
    const host = parseMeminfo(await read("/proc/meminfo"));
    const disk = await statfs(home).catch(() => null);
    const cpuPercent = share(await processor(group));
    const events = shared ? group && `${group}/memory.events` : "/proc/vmstat";
    return {
      size: { cpus: cores(), memoryBytes: host.totalBytes, diskBytes: disk ? disk.blocks * disk.bsize : null },
      shared,
      now: { memoryBytes: await memory(group, host), cpuPercent, diskBytes: disk ? (disk.blocks - disk.bfree) * disk.bsize : null },
      kills: events ? field(await read(events), "oom_kill") : null,
    };
  };
}

const higher = (a, b) => (a === null || a === undefined ? b : b === null ? a : Math.max(a, b));

/**
 * One reading added to a round. `kept` (stored with the task, null at first) holds the peaks and where the kill counter started.
 * `callIds`: the shell commands that ran since the previous reading. → { kept, health, killed: the counter rose }.
 */
export function addReading(kept, r, callIds, at) {
  const before = kept?.count ?? 0;
  // a counter that went back started over (a new cgroup, a reboot): all it holds is new
  const restarted = r.kills !== null && r.kills < (kept?.last ?? 0);
  const start = restarted ? -before : (kept?.start ?? r.kills);
  // unreadable now: kills already counted still happened, but "none" can no longer be said
  const count = r.kills === null || start === null ? before || null : r.kills - start;
  const killed = count !== null && count > before;
  // (a kill with no command seen is recorded too: the server then doesn't pin it on an earlier one)
  const calls = killed ? [...(kept?.calls ?? []), { callIds: callIds.slice(0, 10), at }].slice(-5) : (kept?.calls ?? []);
  const peak = Object.fromEntries(Object.entries(r.now).map(([k, v]) => [k, higher(kept?.peak?.[k] ?? null, v)]));
  return {
    kept: { start, last: r.kills ?? kept?.last, count: count ?? before, peak, calls },
    health: { v: 1, at, size: r.size, shared: r.shared, now: r.now, peak, kills: { count, calls } },
    killed,
  };
}
