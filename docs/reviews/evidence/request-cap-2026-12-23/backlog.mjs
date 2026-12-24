// Read-only. What would be asked about the unread backlog of the request store, with the #83 fix as built ("#83") and with the
// selection this note specifies ("spec"). No model call, no write.
// Usage: node backlog.mjs <state.sqlite>
import { DatabaseSync } from "node:sqlite";
import { checkedPacket, extractionInstruction } from "../../../../src/server/requests/extraction.mjs";

const d = new DatabaseSync(process.argv[2], { readOnly: true });
const cache = new Map();
const pr = (s) => cache.get(s) ?? cache.set(s, d.prepare(s)).get(s);
const all = (s, ...a) => pr(s).all(...a), get = (s, ...a) => pr(s).get(...a);
const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))];
const st = (a) => ({ n: a.length, total: a.reduce((x, y) => x + y, 0), p50: pct(a, 0.5), p90: pct(a, 0.9), max: Math.max(0, ...a) });
const bytes = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v));
const LIMIT = 64 * 1024, WINDOW = 50;

for (const kind of ["intent", "answer"]) {
  const b = {};
  for (const x of all("SELECT input,output FROM request_extraction WHERE kind=? AND done=1", kind)) {
    const i = JSON.parse(x.input), n = (i.candidates ?? i.requests).length;
    const k = n <= 5 ? "0-5" : n <= 10 ? "6-10" : n <= 15 ? "11-15" : "16-20";
    b[k] ??= { asked: 0, givenUp: 0 }; b[k].asked++; if (!x.output) b[k].givenUp++;
  }
  console.log(`history, ${kind}, by candidates offered:`, JSON.stringify(b));
}

const spans = (id, rev) => {
  const seen = new Set();
  return all("SELECT source_span FROM request_revision WHERE request_id=? AND revision<=? ORDER BY revision DESC LIMIT 20", id, rev)
    .map((r) => JSON.parse(r.source_span)).filter((s) => { const k = `${s.userMessageId}:${s.start}:${s.end}`; return !seen.has(k) && seen.add(k); });
};
const requestsOf = new Map();
const rows = (e) => requestsOf.get(e) ?? requestsOf.set(e, all("SELECT r.*,(SELECT created_at FROM source WHERE message_id=json_extract(r.source_span,'$.userMessageId')) sc FROM request r WHERE enrollment_id=? ORDER BY updated_at DESC,id", e)
  .map((r) => ({ at: r.sc ?? r.created_at, c: { request: { projectSlug: r.project_slug, requestId: r.id }, requestRevision: r.revision, objective: r.objective, sourceSpans: spans(r.id, r.revision) } }))).get(e);
const built = (e) => rows(e).slice(0, 20);
const specced = (e, at) => rows(e).filter((r) => r.at <= at).slice(0, 20);

const enrollments = all("SELECT * FROM enrollment");
// The engine lists at most 50 projects of at most ~300 bytes each; the real slugs, no briefs: a lower bound.
const projects = [...new Set(enrollments.map((e) => e.project_slug))].slice(0, 50).map((slug) => ({ slug, name: slug, brief: "" }));
const packetOf = (e, s, cands) => ({ v: 1, source: { sessionId: s.session_id, userMessageId: s.message_id, text: s.text, createdAt: s.created_at }, projectSlug: e.project_slug, candidates: cands.map((r) => ({ ...r.c, currentFinding: null })), pendingClarifications: [], projects });

const out = { "#83": { size: [], over: 0, newer: 0, offered: 0, touched: 0 }, spec: { size: [], over: 0, newer: 0, offered: 0, touched: 0 } };
for (const e of enrollments) {
  const recent = new Set(all("SELECT message_id m FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC,message_id DESC LIMIT ?", e.id, WINDOW).map((x) => x.m));
  for (const s of all("SELECT * FROM source WHERE enrollment_id=? AND state='delivered' AND classification IS NULL", e.id)) {
    for (const [name, pick] of [["#83", built(e.id)], ["spec", recent.has(s.message_id) ? specced(e.id, s.created_at) : null]]) {
      if (!pick) continue;
      const o = out[name], packet = checkedPacket("intent", packetOf(e, s, pick));
      o.size.push(bytes(extractionInstruction("intent", packet)));
      if (bytes(packet) > LIMIT) { o.over++; console.log(`${name}: over 64 KB, chat ${e.id.slice(-6)}, ${bytes(packet)} bytes, message ${s.text.length} chars`); }
      const newer = pick.filter((r) => r.at > s.created_at).length;
      o.offered += pick.length; o.newer += newer; if (newer) o.touched++;
    }
  }
}
for (const [name, o] of Object.entries(out)) console.log(`${name}: messages asked`, o.size.length, "instruction bytes", JSON.stringify(st(o.size)), "over 64 KB", o.over, `| candidates newer than the message: ${o.newer} of ${o.offered}, in ${o.touched} messages`);

const ans = { "#83": 0, spec: 0, noCandidate: 0 }, size = { "#83": [], spec: [] };
for (const e of enrollments) {
  const start = all("SELECT created_at t FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC,message_id DESC LIMIT ?", e.id, WINDOW).at(-1)?.t ?? 0;
  for (const { s } of all("SELECT session_id s FROM session_scope WHERE enrollment_id=?", e.id)) for (const row of all("SELECT * FROM request_completed WHERE session_id=? ORDER BY rowid DESC LIMIT 100", s)) {
    if (get("SELECT 1 FROM request_answer_context WHERE session_id=? AND message_id=?", s, row.message_id)) continue;
    const c = JSON.parse(row.data);
    const ask = (name, cands) => {
      if (!cands.length) return false;
      ans[name]++;
      size[name].push(bytes(extractionInstruction("answer", checkedPacket("answer", { v: 1, source: { sessionId: s, messageId: c.messageId, parts: c.parts }, requests: cands.map(({ c: { sourceSpans, ...r } }) => ({ ...r, userSources: sourceSpans })), receipts: [] }))));
      return true;
    };
    const eligible = specced(e.id, c.completedAt).length > 0;
    if (!ask("#83", built(e.id).filter((r) => r.at <= c.completedAt)) && eligible) ans.noCandidate++;
    if (c.completedAt >= start) ask("spec", specced(e.id, c.completedAt));
  }
}
console.log("answers asked", JSON.stringify(ans), "(noCandidate: #83 offers nothing although the chat had requests by then)");
for (const k of ["#83", "spec"]) console.log(`${k} answer instruction bytes`, JSON.stringify(st(size[k])));
