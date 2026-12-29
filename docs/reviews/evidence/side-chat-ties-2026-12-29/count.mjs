// How far ties by task result carried, and which would stay under the rule of 2026-12-29-fix-design-side-chat-ties.md (#1059).
// Run ON THE BOX. It opens both stores read-only, calls no model and prints counts and line ids, never text or titles.
//   node count.mjs --since 2026-12-28T00:00:00Z [--store <state.sqlite>] [--history <opencode.db>]
// Approximation: "the results that started the reply" are the task results posted since the reply before it ended. Good for counting only.
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

const option = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? fallback : process.argv[i + 1]; };
const since = Date.parse(option("since", ""));
if (!Number.isFinite(since)) { console.error("--since <ISO time> is needed"); process.exit(2); }
const db = new DatabaseSync(option("store", join(homedir(), ".manta/requests/state.sqlite")), { readOnly: true });
const history = new DatabaseSync(option("history", join(homedir(), ".local/share/opencode/opencode.db")), { readOnly: true });

const run = db.prepare("SELECT job_id,item_id,branch,code_version,session_id FROM item_run WHERE job_id=?");
const links = db.prepare("SELECT ref,ask_id,from_session,how,at FROM ask_link WHERE kind='run' AND ask_id<>'' AND at>=? ORDER BY at").all(since);
const before = history.prepare("SELECT type,data FROM session_message WHERE session_id=? AND time_created<=? ORDER BY seq DESC LIMIT 400");
const first = history.prepare("SELECT data FROM session_message WHERE session_id=? AND type='user' ORDER BY seq LIMIT 1");

/** The brief as its author wrote it: without the base line before it and what the box adds after it (that repeats the last results). */
function briefOf(sessionId) {
  const row = sessionId && first.get(sessionId);
  if (!row) return null;
  const text = JSON.parse(row.data).text;
  return typeof text === "string" ? text.replace(/^Based on [^\n]*\n\n/, "").split("\n\n---\n")[0] : null;
}
function startedBy(link) {
  const ids = [];
  for (const r of before.all(link.from_session, link.at)) {
    if (r.type === "idle") break;
    const data = JSON.parse(r.data);
    if (r.type === "assistant") { if (data.finish && data.finish !== "tool-calls") break; continue; }
    if (r.type === "synthetic" && data.metadata?.manta?.jobId) ids.push(data.metadata.manta.jobId);
  }
  return [...new Set(ids)];
}
const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (text, w) => new RegExp(`(?<![\\w-])${escaped(w)}(?![\\w-])`).test(text);
function evidence(next, brief, p) {
  if (next?.item_id && next.item_id === p.item_id) return "same item";
  if (brief === null) return null;
  if (p.branch && /[-/_\d]/.test(p.branch) && word(brief, p.branch)) return "names its branch";
  if (p.code_version && (brief.match(/\b[0-9a-f]{7,40}\b/g) ?? []).some((h) => p.code_version.startsWith(h))) return "names its commit";
  if (word(brief, p.job_id) || (p.session_id && word(brief, p.session_id))) return "names the task";
  return null;
}

const kept = new Map(links.filter((l) => l.how !== "result").map((l) => [l.ref, l.ask_id])), why = {}, perLine = new Map();
for (const l of links) {
  const line = perLine.get(l.ask_id) ?? { line: l.ask_id, "tasks tied": 0, "by result": 0, "stay tied": 0 };
  perLine.set(l.ask_id, line);
  line["tasks tied"]++;
  if (l.how !== "result") { line["stay tied"]++; continue; }
  line["by result"]++;
  const next = run.get(l.ref), brief = briefOf(next?.session_id), from = startedBy(l).map((id) => run.get(id)).filter(Boolean);
  const hits = from.map((p) => ({ p, e: evidence(next, brief, p) })).filter((x) => x.e);
  const good = hits.find((x) => kept.get(x.p.job_id) === l.ask_id || db.prepare("SELECT at FROM ask_link WHERE kind='run' AND ref=? AND ask_id=?").get(x.p.job_id, l.ask_id)?.at < since);
  const reason = good ? `stays: ${good.e}` : hits.length ? "goes: names a task that is no longer tied" : !from.length ? "goes: the starting result was not found" : brief === null ? "goes: brief unreadable" : "goes: names none of them";
  why[reason] = (why[reason] ?? 0) + 1;
  if (good) { kept.set(l.ref, l.ask_id); line["stay tied"]++; }
}
console.log("tasks by how they were tied:", links.reduce((o, l) => ({ ...o, [l.how]: (o[l.how] ?? 0) + 1 }), {}));
console.log("tasks tied by a result, under the new rule:", why);
console.table([...perLine.values()].sort((a, b) => b["by result"] - a["by result"]));
