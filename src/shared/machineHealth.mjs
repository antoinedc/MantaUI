// What a task's machine had and used (spec 2026-12-28-machine-task-parity, section 12): the contract and its wording. Pure.
//   { v: 1, at, size: { cpus, memoryBytes, diskBytes }, shared, now: Use, peak: Use, kills: { count, calls: [{ callIds, at }] } }
//   Use = { memoryBytes, cpuPercent, diskBytes }. null = unknown, 0 = measured and zero.

const num = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
const use = (u) => ({ memoryBytes: num(u?.memoryBytes), cpuPercent: num(u?.cpuPercent), diskBytes: num(u?.diskBytes) });

/** A machine's own words, held to the contract (under 1 KB). null: not a reading. */
export function cleanHealth(h) {
  if (h?.v !== 1) return null;
  const calls = Array.isArray(h.kills?.calls) ? h.kills.calls.slice(-5) : [];
  return {
    v: 1,
    at: num(h.at),
    size: { cpus: num(h.size?.cpus), memoryBytes: num(h.size?.memoryBytes), diskBytes: num(h.size?.diskBytes) },
    shared: h.shared === true,
    now: use(h.now),
    peak: use(h.peak),
    kills: { count: num(h.kills?.count), calls: calls.map((c) => ({ callIds: (Array.isArray(c?.callIds) ? c.callIds : []).filter((i) => typeof i === "string").slice(0, 10).map((i) => i.slice(0, 80)), at: num(c?.at) })) },
  };
}

const GIB = 1024 ** 3;
const size = (b) => (b === null ? "unknown" : `${Number((b / GIB).toFixed(1))} GB`);
const percent = (p) => (p === null ? "unknown" : `${Math.round(p)}%`);
const figures = (u) => `memory ${size(u.memoryBytes)}, processor ${percent(u.cpuPercent)}, disk ${size(u.diskBytes)}`;

/** `commands`: the first line of each command a kill happened under, as the server looked them up. `others`: they may not be all that ran. */
function killText(count, commands, others) {
  if (count === null) return "Memory kills unknown.";
  if (count === 0) return "No memory kills.";
  const said = `${count} process${count === 1 ? "" : "es"} killed for lack of memory`;
  if (!commands?.length) return `${said}.`;
  const more = others ? " (background or helper commands may have been running too)" : "";
  return `${said}, ${commands.length === 1 ? "while running" : "while these ran"}: ${commands.join("; ")}${more}`;
}

const body = (h) => `${h.size.cpus ?? "unknown"} CPU, ${size(h.size.memoryBytes)} memory, ${size(h.size.diskBytes)} disk${h.shared ? " (the whole server's)" : ""}.`;

const HIGHEST = "Highest reading (one every 5 s, short peaks are missed)";

export const BOX_LINE = "Machine: the box. Use per task isn't measured there.";
export const NO_READINGS = "Machine: no readings.";

/** The line in a task's result. `silentMs`: how long before the end the machine was last heard, when it sent no final figures. */
export function resultLine(h, { commands, others, silentMs = null } = {}) {
  if (!h) return NO_READINGS;
  const heard = silentMs === null ? "" : ` (last heard ${Math.max(0, Math.round(silentMs / 60_000))} min before the end)`;
  return `Machine${heard}: ${body(h)} ${HIGHEST}: ${figures(h.peak)}. ${killText(h.kills.count, commands, others)}`;
}

/** The line of a running task: current figures and how old they are. */
export function runningLine(h, { commands, others, ageMs }) {
  if (!h) return NO_READINGS;
  return `Machine (read ${Math.max(0, Math.round(ageMs / 1000))} s ago): ${body(h)} Now: ${figures(h.now)}. ${HIGHEST}: ${figures(h.peak)}. ${killText(h.kills.count, commands, others)}`;
}
