// Re-count of what request tracking gave up on (#625, baseline of #449). Run ON THE BOX: it opens the store read-only and calls no
// model. It prints counts, sizes and the summary model's name, never text, titles or ids.
//   node count.mjs --since 2026-12-26T00:00:00Z [--store <state.sqlite>] [--config <config.json>] [--log <file, or - for stdin>]
// --since: when the server version with the fix STARTED on this box (not when it was tagged).
//   journalctl --user -u manta-server --since "<the same time>" -o cat | node count.mjs --since <time> --log -
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const option = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? fallback : process.argv[i + 1]; };
const since = Date.parse(option("since", ""));
if (!Number.isFinite(since)) { console.error("--since <ISO time the fixed server started> is needed"); process.exit(2); }
const db = new DatabaseSync(option("store", join(homedir(), ".manta/requests/state.sqlite")), { readOnly: true });

// `at` is when the message was sent or the answer finished, so an old backlog read late is not counted as new.
const rows = db.prepare(`SELECT x.kind, x.done, x.output IS NOT NULL AS read, x.attempts, length(CAST(x.input AS BLOB)) AS bytes,
    json_array_length(x.input, CASE x.kind WHEN 'intent' THEN '$.candidates' ELSE '$.requests' END) AS offered,
    CASE x.kind WHEN 'intent' THEN json_extract(x.input,'$.source.createdAt') ELSE json_extract(x.input,'$.source.parts[0].completedAt') END AS at
  FROM request_extraction x`).all();
db.close();
const q = (list, p) => (list.length ? [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] : null);
const kb = (b) => (b === null ? "-" : Math.round(b / 102.4) / 10);
const sizes = (list) => `${kb(q(list.map((r) => r.bytes), 0.5))} / ${kb(q(list.map((r) => r.bytes), 0.9))}`;
const table = [];
for (const [period, inside] of [["before", (r) => r.at < since], ["since", (r) => r.at >= since]]) {
  for (const kind of ["intent", "answer"]) {
    const all = rows.filter((r) => r.kind === kind && inside(r)), done = all.filter((r) => r.done), lost = done.filter((r) => !r.read), ok = done.filter((r) => r.read);
    table.push({ period, kind: kind === "intent" ? "messages" : "answers", finished: done.length, "given up": lost.length, "%": done.length ? Math.round((1000 * lost.length) / done.length) / 10 : null,
      unfinished: all.length - done.length, "read after a retry": ok.filter((r) => r.attempts).length,
      "KB p50/p90 read": sizes(ok), "KB p50/p90 lost": sizes(lost), "requests offered, lost p50": q(lost.map((r) => r.offered), 0.5) });
  }
}
console.table(table);

try {
  const m = JSON.parse(readFileSync(option("config", join(homedir(), ".manta/config.json")), "utf8")).summaryModel;
  console.log("summary model:", m ? `${m.providerID}/${m.modelID} (${m.source})` : "none set: each conversation's own model");
} catch { console.log("summary model: couldn't read the config"); }

const log = option("log", null);
if (log) {
  const counts = {};
  for (const line of readFileSync(log === "-" ? 0 : log, "utf8").split("\n")) {
    const gave = /\[requests\] gave up attributing (intent|answer) for \S+ (.*?);/.exec(line);
    const failed = /\[requests\] (intent|answer) attribution failed for \S+ \(attempt \d+\): (.*)$/.exec(line);
    // The provider's own wording can hold anything: only this feature's fixed sentences are printed.
    const reason = failed && (/(timed out|couldn't (?:read|validate|verify) [\w' ]*\w|needs clarification|too large to track)/.exec(failed[2])?.[1] ?? "other (provider or network)");
    const key = gave ? `${gave[1]}: GAVE UP ${gave[2].startsWith("as") ? "(too large)" : "after five tries"}` : failed ? `${failed[1]}: ${reason}${failed[2].includes("quote not in the text") ? " (quote not in the text)" : ""}` : null;
    if (key) counts[key] = (counts[key] ?? 0) + 1;
  }
  console.log("log lines (attempts, not sources):");
  console.table(Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([what, n]) => ({ what, n })));
}
