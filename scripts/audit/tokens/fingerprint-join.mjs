// Joins the plugin's request-fingerprint log (docs/opencode-plugins-v2/manta-claude-max/lib/fingerprint.ts, one content-free JSON line
// per request) to the cache losses runtime-report.mjs finds in the store, by session + time, so every loss is counted under the first
// section of its request that differed from the previous request of the session ("system[2]", "tools", "messages", "seat", …).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const FINGERPRINT_FILE = "request-fingerprints.jsonl";
/** The fingerprint line of a request is written when the plugin's http hook runs: after the assistant message was created. */
export const MATCH_BEFORE_MS = 5_000;
export const MATCH_AFTER_MS = 60_000;

/** The default log (+ its one rotated file), oldest first. */
export function defaultFingerprintPaths(home = process.env.MANTA_STATE_HOME || homedir()) {
  const f = join(home, ".manta", FINGERPRINT_FILE);
  return [`${f}.1`, f];
}

/** Lines of the given files that exist; a line that is not JSON (a write cut short) is skipped. */
export function loadFingerprints(paths) {
  const out = [];
  for (const p of paths) {
    if (!existsSync(p)) continue;
    for (const l of readFileSync(p, "utf8").split("\n")) {
      if (!l) continue;
      try {
        const x = JSON.parse(l);
        if (x && typeof x.sid === "string" && typeof x.t === "number") out.push(x);
      } catch {
        /* skip */
      }
    }
  }
  return out;
}

/**
 * For each loss ({ r: the request that lost the cache, … }) the fingerprint line of that request, or null: the same session and
 * provider/model, written within [r.t - 5 s, r.t + 60 s], the nearest in time; a line answers at most one loss (losses are taken
 * in time order). Returns [{ loss, line }] in the order of `losses`.
 */
export function attribute(losses, lines) {
  const bySession = new Map();
  for (const l of lines) {
    if (!bySession.has(l.sid)) bySession.set(l.sid, []);
    bySession.get(l.sid).push(l);
  }
  const claimed = new Set();
  const answers = new Map();
  for (const loss of losses.slice().sort((a, b) => a.r.t - b.r.t)) {
    let best = null;
    for (const l of bySession.get(loss.r.s) ?? []) {
      if (claimed.has(l)) continue;
      if (l.model !== loss.r.model) continue;
      const dt = l.t - loss.r.t;
      if (dt < -MATCH_BEFORE_MS || dt > MATCH_AFTER_MS) continue;
      if (!best || Math.abs(dt) < Math.abs(best.t - loss.r.t)) best = l;
    }
    if (best) claimed.add(best);
    answers.set(loss, best);
  }
  return losses.map((loss) => ({ loss, line: answers.get(loss) ?? null }));
}

/** The section a line blames; "none" = the request's prefix was identical to the previous one's, "start" = nothing to compare with. */
export const sectionOf = (line) => (line ? String(line.diff) : "no fingerprint");

/** The cause labels of a cache loss, in the order the report prints them. */
export const CAUSES = [
  "seat move",
  "restart / reload",
  "tools changed",
  "system block",
  "history edited (tool output pruned)",
  "history edited (other)",
  "model or effort change",
  "parallel request",
  "request too large to compare",
  "first request seen",
  "none-explained",
  "no fingerprint",
];

/**
 * The cause label of a loss, from its fingerprint line. `earlier` = the session's earlier line of the same kind (any process), when
 * the caller has it: a `start` line that has an earlier line from ANOTHER process or plugin setup is a restart / reload; a `start`
 * with nothing earlier is simply the first request the log saw. A prefix identical to the previous request's ("none") is
 * "parallel request" when another request of the session was still waiting for its response, else none-explained.
 */
export function causeOf(line, earlier = null) {
  if (!line) return "no fingerprint";
  switch (String(line.diff)) {
    case "seat":
      return "seat move";
    case "tools":
      return "tools changed";
    case "billing":
      return "system block";
    case "model":
    case "effort":
      return "model or effort change";
    case "messages":
      return line.tool === true ? "history edited (tool output pruned)" : "history edited (other)";
    case "too-large":
      return "request too large to compare";
    case "start":
      return earlier && (earlier.proc !== line.proc || earlier.gen !== line.gen) ? "restart / reload" : "first request seen";
    case "none":
      return Number(line.par) > 0 ? "parallel request" : "none-explained";
    default:
      return String(line.diff).startsWith("system[") ? "system block" : "none-explained";
  }
}

/** For each line, the session's previous line of the same kind (by time), or null: what `causeOf` needs to tell a restart from a first request. */
export function withEarlier(lines) {
  const last = new Map();
  const out = new Map();
  for (const l of lines.slice().sort((a, b) => a.t - b.t)) {
    const key = `${l.sid}\u0000${l.kind ?? ""}`;
    out.set(l, last.get(key) ?? null);
    last.set(key, l);
  }
  return out;
}
