// The shell-output cap trial's report (token savings 6, spec docs/superpowers/specs/2026-12-16-token-savings-wave1.md, AC6.4 "Measured by").
// Splits the scan's job sessions by the arm the box stamped on them (`metadata.manta.shellCap`, src/server/shellCapTrial.mjs) and gives, per arm:
// sessions, $ per session, model calls per session, and the shell output's size and carry cost (runtime-report §6's carry, shell calls only).
// A session with no stamp is not in the trial and is left out. Pure: runtime-report.mjs passes in what it already computed.

/** The arm stamped on a session ("on" | "off"), or null. `meta` is the session's metadata JSON string (or object). */
export function shellCapArmOfSession(meta) {
  let m = meta;
  if (typeof m === "string") {
    try { m = JSON.parse(m || "{}"); } catch { return null; }
  }
  const v = m?.manta?.shellCap;
  return v === "on" || v === "off" ? v : null;
}

const SHELL_TOOLS = new Set(["shell", "bash"]);

/**
 * `reqs`: model requests `{ s, cost }`; `tools`: tool results `{ s, seq, name, out }` (out = characters); `metaOf(sid)`: the session's metadata;
 * `carry(sid, seq, chars)`: the $ a result of that size costs to carry (runtime-report's §6 function).
 * Returns `{ on: stats, off: stats }`, each `{ sessions, calls, usd, shellResults, shellChars, shellCarryUsd, usdPerSession, callsPerSession }`.
 */
export function splitByShellCapArm({ reqs, tools, metaOf, carry }) {
  const arms = { on: blank(), off: blank() };
  const armOf = new Map();
  const arm = (sid) => {
    if (!armOf.has(sid)) armOf.set(sid, shellCapArmOfSession(metaOf(sid)));
    return armOf.get(sid);
  };
  const seen = { on: new Set(), off: new Set() };
  for (const r of reqs) {
    const a = arm(r.s);
    if (!a) continue;
    seen[a].add(r.s);
    arms[a].calls += 1;
    arms[a].usd += r.cost || 0;
  }
  for (const t of tools) {
    const a = arm(t.s);
    if (!a || !SHELL_TOOLS.has(t.name)) continue;
    arms[a].shellResults += 1;
    arms[a].shellChars += t.out;
    arms[a].shellCarryUsd += carry(t.s, t.seq, t.out);
  }
  for (const a of ["on", "off"]) {
    arms[a].sessions = seen[a].size;
    arms[a].usdPerSession = seen[a].size ? arms[a].usd / seen[a].size : 0;
    arms[a].callsPerSession = seen[a].size ? arms[a].calls / seen[a].size : 0;
  }
  return arms;
}

function blank() {
  return { sessions: 0, calls: 0, usd: 0, shellResults: 0, shellChars: 0, shellCarryUsd: 0, usdPerSession: 0, callsPerSession: 0 };
}

/** The report lines. The decision (AC6.4) is the reader's: on is kept only when $ per session is >= 5% lower, calls per session rise < 5%, and fix rounds per tracker item (the spend report's §4e) do not rise. */
export function renderShellCapArms(arms) {
  const rows = ["on", "off"].map((a) => {
    const s = arms[a];
    return `   ${a.padEnd(4)} ${String(s.sessions).padStart(5)} sessions  $${s.usdPerSession.toFixed(2)}/session  ${s.callsPerSession.toFixed(1)} calls/session  ${s.shellResults} shell results, ${Math.round(s.shellChars / 1e3)}k chars, carry $${s.shellCarryUsd.toFixed(2)}`;
  });
  const { on, off } = arms;
  const pct = (a, b) => (b ? `${(((a - b) / b) * 100).toFixed(1)}%` : "n/a");
  rows.push(`   on vs off: $/session ${pct(on.usdPerSession, off.usdPerSession)}, calls/session ${pct(on.callsPerSession, off.callsPerSession)} (keep on only if $ is <= -5% and calls rise < 5%; fix rounds per tracker item come from the spend report §4e)`);
  return rows;
}
