#!/usr/bin/env node
// settle-lag-report.mjs — how late finished background jobs gave their slot back (read-only).
//
//   node scripts/settle-lag-report.mjs [--log <delegate-liveness.jsonl>] [--tz Europe/Paris] [--since <epoch ms>] [--json]
//
// Every Manta-owned job that ends writes one line to delegate-liveness.jsonl (src/server/delegateLivenessLog.mjs). For a job that
// ended `done`, the settle lag is the terminal write (`at`) minus the job's last sign of progress (`lastProgressAt`): how long a
// finished job kept its slot. Per day it prints the number of jobs, p50, p90, max and how many were later than 10 and 30 minutes
// (spec docs/reviews/2026-12-14-slots-queue-needs-you-topics.md §D). Lines written after the release-promptly change also say
// `settledBy` (event | recheck | sweep); their counts are listed per day. Run it on a COPY of the log, never on a live file in place.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { statePath } from "../src/shared/paths.mjs";

const MIN = 60_000;

/** The value at percentile `p` (0..1) of a sorted array, nearest-rank. */
function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

/**
 * `lines` are parsed log records. Returns `[{ day, jobs, p50, p90, max, over10, over30, settledBy }]` in day order, lags in minutes.
 * Only `done` segments with a known last-progress time count (a stopped or failed job's lag means something else).
 */
export function summarizeSettleLag(lines, { tz, since } = {}) {
  const fmt = new Intl.DateTimeFormat("sv-SE", { timeZone: tz || undefined, year: "numeric", month: "2-digit", day: "2-digit" });
  const days = new Map();
  for (const l of lines) {
    if (!l || l.type || l.status !== "done" || !Number.isFinite(l.at) || !Number.isFinite(l.lastProgressAt)) continue;
    if (since !== undefined && l.at < since) continue;
    const day = fmt.format(l.at);
    const entry = days.get(day) ?? { lags: [], settledBy: {} };
    entry.lags.push(Math.max(0, l.at - l.lastProgressAt) / MIN);
    if (l.settledBy) entry.settledBy[l.settledBy] = (entry.settledBy[l.settledBy] ?? 0) + 1;
    days.set(day, entry);
  }
  return [...days.keys()]
    .sort()
    .map((day) => {
      const { lags, settledBy } = days.get(day);
      const sorted = [...lags].sort((a, b) => a - b);
      return {
        day,
        jobs: sorted.length,
        p50: percentile(sorted, 0.5),
        p90: percentile(sorted, 0.9),
        max: sorted.at(-1),
        over10: sorted.filter((m) => m > 10).length,
        over30: sorted.filter((m) => m > 30).length,
        settledBy,
      };
    });
}

export function parseLog(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* a line cut off by a rotation or a crash is skipped */
    }
  }
  return out;
}

export function renderReport(rows) {
  const f = (m) => (m === null ? "-" : m.toFixed(1));
  const head = ["day", "jobs", "p50 min", "p90 min", "max min", ">10 min", ">30 min", "settled by"];
  const body = rows.map((r) => [r.day, String(r.jobs), f(r.p50), f(r.p90), f(r.max), String(r.over10), String(r.over30), Object.entries(r.settledBy).map(([k, v]) => `${k} ${v}`).join(", ") || "-"]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((c, i) => (i === 0 || i === 7 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ").trimEnd();
  return [line(head), ...body.map(line)].join("\n") + "\n";
}

export async function run(argv, { write = (s) => process.stdout.write(s) } = {}) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") o.json = true;
    else if (["log", "tz", "since"].includes(argv[i].slice(2))) o[argv[i].slice(2)] = argv[++i];
  }
  const path = o.log ? resolve(o.log) : statePath("delegate-liveness.jsonl");
  const rows = summarizeSettleLag(parseLog(await readFile(path, "utf8")), { tz: o.tz, since: o.since === undefined ? undefined : Number(o.since) });
  write(o.json ? JSON.stringify(rows, null, 2) + "\n" : renderReport(rows));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`settle-lag-report: ${e?.message ?? e}`);
      process.exit(1);
    },
  );
}
