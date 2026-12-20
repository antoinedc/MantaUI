// The shell-output cap trial's report (token savings 6, spec docs/superpowers/specs/2026-12-16-token-savings-wave1.md, AC6.4 "Measured by").
// Splits the scan's job sessions by the arm the box stamped on them (`metadata.manta.shellCap`, src/server/shellCapTrial.mjs) and counts per
// JOB, not per session: a job's sessions (its resumed sessions, its subagents, which inherit the stamp, its follow-up rounds) share one task key
// (`shellCapTask`), so they are one job and its cost is the sum. Per arm: jobs, $ per job, model calls per job, the shell output's size and carry
// cost (runtime-report §6's carry, shell calls only), and fix rounds per tracker item (a round = one job record, `shellCapRound`; an item =
// `shellCapItem`). A session with no stamp is not in the trial and is left out. Pure: runtime-report.mjs passes in what it already computed.
// `samples` (beside `on` and `off`) keeps one number per job ($, calls) and per tracker item (rounds), for the intervals in the report.

import { bootstrapRelativeDiff } from "./ciCore.mjs";

/** The trial stamp on a session's metadata (a JSON string or an object): `{ arm, task, round, item }`, or null when it carries no arm. */
export function shellCapStampOfSession(meta) {
  let m = meta;
  if (typeof m === "string") {
    try { m = JSON.parse(m || "{}"); } catch { return null; }
  }
  const manta = m?.manta;
  if (manta?.shellCap !== "on" && manta?.shellCap !== "off") return null;
  const str = (v) => (typeof v === "string" && v ? v : null);
  return { arm: manta.shellCap, task: str(manta.shellCapTask), round: str(manta.shellCapRound), item: str(manta.shellCapItem) };
}

const SHELL_TOOLS = new Set(["shell", "bash"]);

/**
 * `reqs`: model requests `{ s, cost }`; `tools`: tool results `{ s, seq, name, out }` (out = characters); `metaOf(sid)`: the session's metadata;
 * `parentOf(sid)`: its parent session id (a session with no task key of its own takes its nearest ancestor's, else it is its own job);
 * `carry(sid, seq, chars)`: the $ a result of that size costs to carry (runtime-report's §6 function).
 * Returns `{ on: stats, off: stats, samples }`, each `{ jobs, calls, usd, usdPerJob, callsPerJob, shellResults, shellChars, shellCarryUsd, items, rounds, roundsPerItem }`.
 */
export function splitByShellCapArm({ reqs, tools, metaOf, parentOf = () => null, carry }) {
  const arms = { on: blank(), off: blank() };
  const stamps = new Map();
  const stampOf = (sid) => {
    if (!stamps.has(sid)) stamps.set(sid, shellCapStampOfSession(metaOf(sid)));
    return stamps.get(sid);
  };
  const jobKey = (sid) => {
    for (let at = sid, hops = 0; at && hops < 20; at = parentOf(at), hops++) {
      const st = stampOf(at);
      if (st?.task) return st.task;
    }
    return sid;
  };
  const seen = { on: new Set(), off: new Set() };
  const rounds = { on: new Set(), off: new Set() };
  const items = { on: new Set(), off: new Set() };
  const jobs = { on: new Map(), off: new Map() }; // job key -> { usd, calls }
  const roundsOfItem = { on: new Map(), off: new Map() }; // item -> its rounds
  const note = (sid) => {
    const st = stampOf(sid);
    if (!st) return null;
    const key = jobKey(sid);
    seen[st.arm].add(key);
    if (!jobs[st.arm].has(key)) jobs[st.arm].set(key, { usd: 0, calls: 0 });
    if (st.item && st.round) {
      rounds[st.arm].add(`${st.item}/${st.round}`);
      items[st.arm].add(st.item);
      if (!roundsOfItem[st.arm].has(st.item)) roundsOfItem[st.arm].set(st.item, new Set());
      roundsOfItem[st.arm].get(st.item).add(st.round);
    }
    return st.arm;
  };
  for (const r of reqs) {
    const a = note(r.s);
    if (!a) continue;
    arms[a].calls += 1;
    arms[a].usd += r.cost || 0;
    const job = jobs[a].get(jobKey(r.s));
    job.calls += 1;
    job.usd += r.cost || 0;
  }
  for (const t of tools) {
    const a = note(t.s);
    if (!a || !SHELL_TOOLS.has(t.name)) continue;
    arms[a].shellResults += 1;
    arms[a].shellChars += t.out;
    arms[a].shellCarryUsd += carry(t.s, t.seq, t.out);
  }
  for (const a of ["on", "off"]) {
    const jobCount = seen[a].size;
    Object.assign(arms[a], {
      jobs: jobCount,
      usdPerJob: jobCount ? arms[a].usd / jobCount : 0,
      callsPerJob: jobCount ? arms[a].calls / jobCount : 0,
      items: items[a].size,
      rounds: rounds[a].size,
      roundsPerItem: items[a].size ? rounds[a].size / items[a].size : 0,
    });
  }
  const samplesOf = (a) => ({ usd: [...jobs[a].values()].map((j) => j.usd), calls: [...jobs[a].values()].map((j) => j.calls), rounds: [...roundsOfItem[a].values()].map((r) => r.size) });
  return { ...arms, samples: { on: samplesOf("on"), off: samplesOf("off") } };
}

function blank() {
  return { jobs: 0, calls: 0, usd: 0, usdPerJob: 0, callsPerJob: 0, shellResults: 0, shellChars: 0, shellCarryUsd: 0, items: 0, rounds: 0, roundsPerItem: 0 };
}

/** The report lines. The decision (AC6.4) is the reader's: on is kept only when $ per job is >= 5% lower, calls per job rise < 5%, and rounds per tracker item do not rise. */
export function renderShellCapArms(arms) {
  const rows = ["on", "off"].map((a) => {
    const s = arms[a];
    return `   ${a.padEnd(4)} ${String(s.jobs).padStart(5)} jobs  $${s.usdPerJob.toFixed(2)}/job  ${s.callsPerJob.toFixed(1)} calls/job  ${s.roundsPerItem.toFixed(2)} rounds/item (${s.rounds} rounds, ${s.items} items)  ${s.shellResults} shell results, ${Math.round(s.shellChars / 1e3)}k chars, carry $${s.shellCarryUsd.toFixed(2)}`;
  });
  const { on, off } = arms;
  const pct = (a, b) => (b ? `${(((a - b) / b) * 100).toFixed(1)}%` : "n/a");
  rows.push(`   on vs off: $/job ${pct(on.usdPerJob, off.usdPerJob)}, calls/job ${pct(on.callsPerJob, off.callsPerJob)}, rounds/item ${pct(on.roundsPerItem, off.roundsPerItem)} (keep on only if $ is <= -5%, calls rise < 5% and rounds per item do not rise)`);
  if (arms.samples) {
    const ci = (key) => {
      const r = bootstrapRelativeDiff(arms.samples.on[key], arms.samples.off[key]);
      const f = (x) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
      return r ? `${f(r.lo)}…${f(r.hi)}` : "n/a";
    };
    rows.push(`   95% CI of on vs off (bootstrap: jobs resampled for $ and calls, tracker items for rounds): $/job ${ci("usd")}, calls/job ${ci("calls")}, rounds/item ${ci("rounds")}`);
  }
  return rows;
}
