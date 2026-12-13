#!/usr/bin/env node
// Read-only scan of the OpenCode V2 store for the runtime token audit (docs/specs/token-optimisation.md, "Runtime flows").
// One row per model request (assistant message: tokens, cache read/write, timing, tools), one per tool result (size),
// every job result (synthetic), instruction update (system) and compaction. Walks the message table in 1-hour windows
// on its time index; never writes. Run it in a throwaway process, NOT inside manta-server:
//   node scripts/audit/tokens/runtime-scan.mjs [--days 7] [--db <path>] [--out scan.json]
// Then: node scripts/audit/tokens/runtime-report.mjs scan.json
import { DatabaseSync } from "node:sqlite";
import { writeFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
function defaultDb() {
  if (process.env.MANTA_OPENCODE_DB) return process.env.MANTA_OPENCODE_DB;
  if (process.env.OPENCODE_DB) return process.env.OPENCODE_DB;
  const st = join(homedir(), ".manta", "v2-migration.json");
  if (existsSync(st)) { try { const s = JSON.parse(readFileSync(st, "utf8")); if (s.state === "completed" && s.mode === "copy" && existsSync(s.targetDb)) return s.targetDb; } catch {} }
  return join(homedir(), ".local", "share", "opencode", "opencode.db");
}
const DB = arg("--db", defaultDb());
const DAYS = +arg("--days", "7");
const OUT = arg("--out", "scan.json");
const db = new DatabaseSync(DB, { readOnly: true });
db.exec("PRAGMA query_only=1; PRAGMA busy_timeout=5000;");
const now = Date.now();
const start = now - DAYS * 86400e3;
const WIN = 3600e3;
const stmt = db.prepare("select id, session_id, type, seq, time_created, data from session_message where time_created >= ? and time_created < ? and type in ('assistant','synthetic','system','compaction','user','idle')");
const reqs = [], tools = [], synth = [], sys = [], comp = [], users = [];
for (let t = start; t < now; t += WIN) {
  for (const r of stmt.iterate(t, t + WIN)) {
    let d; try { d = JSON.parse(r.data); } catch { continue; }
    if (r.type === "assistant") {
      const tk = d.tokens || {};
      const content = Array.isArray(d.content) ? d.content : [];
      const toolNames = [];
      let txt = 0;
      for (const c of content) {
        if (c.type === "tool") {
          toolNames.push(c.name);
          // text characters only: an attachment (image, file) is billed by its own rules, not by its base64 length
          let out = 0, att = 0;
          const cc = c.state?.content;
          if (Array.isArray(cc)) for (const x of cc) { if (x.type === "text") out += x.text?.length || 0; else att++; }
          else if (typeof c.state?.output === "string") out += c.state.output.length;
          tools.push({ s: r.session_id, t: r.time_created, seq: r.seq, name: c.name, out, att, inLen: JSON.stringify(c.state?.input ?? {}).length,
            trunc: !!c.state?.metadata?.truncated, status: c.state?.status });
        } else if (c.type === "text") txt += c.text?.length || 0;
      }
      reqs.push({ s: r.session_id, seq: r.seq, t: d.time?.created ?? r.time_created, done: d.time?.completed ?? null,
        prov: d.model?.providerID, model: d.model?.id, agent: d.agent, in: tk.input || 0, out: tk.output || 0, rd: tk.cache?.read || 0,
        wr: tk.cache?.write || 0, cost: d.cost || 0, finish: d.finish, tools: toolNames, txt, err: d.error ? (d.error.name || "err") : null });
    } else if (r.type === "synthetic") {
      synth.push({ s: r.session_id, seq: r.seq, t: r.time_created, len: (d.text || "").length, src: d.metadata?.source, state: d.metadata?.state,
        job: d.metadata?.manta?.jobId || null, child: d.metadata?.childID || null, text: d.text });
    } else if (r.type === "system") {
      sys.push({ s: r.session_id, seq: r.seq, t: r.time_created, len: (d.text || "").length, src: (d.metadata?.instructionSources || []).join(","), notice: d.metadata?.notice });
    } else if (r.type === "compaction") {
      comp.push({ s: r.session_id, seq: r.seq, t: r.time_created, len: r.data.length });
    } else if (r.type === "user") {
      users.push({ s: r.session_id, seq: r.seq, t: r.time_created, len: (d.text || JSON.stringify(d.content || "")).length });
    } else if (r.type === "idle") {
      users.push({ s: r.session_id, seq: r.seq, t: r.time_created, idle: true });
    }
  }
}
const sids = [...new Set([...reqs, ...synth, ...sys, ...comp].map((r) => r.s))];
const sess = {};
const sq = db.prepare("select id, parent_id, agent, directory, title, metadata, time_created from session_v2 where id = ?");
for (const id of sids) { const r = sq.get(id); if (r) sess[id] = { p: r.parent_id, agent: r.agent, dir: r.directory, meta: r.metadata, tc: r.time_created }; }
writeFileSync(OUT, JSON.stringify({ start, now, reqs, tools, synth, sys, comp, users, sess }));
console.log({ reqs: reqs.length, tools: tools.length, synth: synth.length, sys: sys.length, comp: comp.length, sess: Object.keys(sess).length });
