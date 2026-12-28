#!/usr/bin/env node
// THROWAWAY replay for docs/reviews/2026-12-28-owner-review-voice-answers-2.md. Not product code; delete it once the fix is built.
// No model call, nothing written, both stores opened read-only. Prints counts and yes/no only, never the text it read.
//
//   node docs/reviews/2026-12-28-voice-window-replay.mjs <cases.json, outside the repo>
//
// cases.json: [{ "label": "overnight", "slug": "harbor", "asOf": "2026-12-28T09:10:20+01:00", "budget": 60000,
//                "needles": { "report 08:16": "a few words of that message", "closing line": "Live 28 Dec 08:12" } }]
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HOUR = 3_600_000;
export const RECORD_MAX = 4000;
const KINDS = ["state-set", "shipped", "handler-report", "commented", "suggested", "label-removed", "answered", "held", "created"];
const parse = (s) => { try { return JSON.parse(s) ?? {}; } catch { return {}; } };

/** Whole up to 4,000 characters; longer keeps its start and its end (a report's outcome is at either). */
export const whole = (t) => (t.length <= RECORD_MAX ? t : `${t.slice(0, 2600)}\n…\n${t.slice(-1390)}`);

/** Every ended turn's last text, his messages and the running turn's texts, of the conversations `ids`, in [from, to]. */
export function chatWindow(db, { ids, hidden, from, to }) {
  const sessions = db.prepare(`SELECT id FROM session_v2 WHERE id IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))
    AND parent_id IS NULL AND time_updated >= ?`).all(JSON.stringify(ids), JSON.stringify(hidden), from).map((r) => r.id);
  const ends = db.prepare("SELECT seq, time_created AS at FROM session_message WHERE session_id=? AND type='idle' AND time_created BETWEEN ? AND ? ORDER BY seq");
  const users = db.prepare("SELECT seq, time_created AS at, json_extract(data,'$.text') AS text FROM session_message WHERE session_id=? AND type='user' AND time_created BETWEEN ? AND ? ORDER BY seq");
  const before = db.prepare("SELECT seq, time_created AS at, data FROM session_message WHERE session_id=? AND type='assistant' AND seq<? ORDER BY seq DESC LIMIT 4");
  const running = db.prepare("SELECT seq, time_created AS at, data FROM session_message WHERE session_id=? AND type='assistant' AND seq>? AND time_created BETWEEN ? AND ? ORDER BY seq DESC LIMIT 20");
  const textOf = (r) => (parse(r.data).content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n").trim();
  const out = [];
  for (const sid of sessions) {
    let last = 0;
    for (const u of users.all(sid, from, to)) if (u.text) out.push({ kind: "user", at: u.at, text: u.text });
    for (const e of ends.all(sid, from, to)) {
      last = e.seq;
      for (const r of before.iterate(sid, e.seq)) {
        const text = textOf(r);
        if (!text) continue;
        out.push({ kind: "report", at: r.at, text });
        break;
      }
    }
    for (const r of running.all(sid, last, from, to)) { const text = textOf(r); if (text) out.push({ kind: "running", at: r.at, text }); }
  }
  return { sessions: sessions.length, records: out };
}

export function trackerWindow(db, { slug, from, to }) {
  return db.prepare(`SELECT e.kind, e.at, e.data, i.number, i.title FROM item_event e JOIN item i ON i.id=e.item_id
    WHERE e.kind IN (SELECT value FROM json_each(?)) AND e.at BETWEEN ? AND ? AND i.project_slug=?`).all(JSON.stringify(KINDS), from, to, slug)
    .map((e) => { const d = parse(e.data); return { kind: "tracker", at: e.at, text: [`Task #${e.number}`, e.title, e.kind, d.state, d.reason ?? d.note ?? d.text ?? d.answer].filter(Boolean).join(" · ") }; });
}

/** Newest first until the budget is full, then in date order. */
export function pack(records, budget) {
  const seen = new Set();
  const kept = [];
  let used = 0;
  for (const r of [...records].sort((a, b) => b.at - a.at)) {
    const text = whole(r.text);
    const key = text.slice(0, 400);
    if (seen.has(key)) continue;
    if (used + text.length > budget) break;
    seen.add(key); used += text.length; kept.push({ ...r, text });
  }
  return { kept: kept.reverse(), used };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { createSecretScanner } = await import("../../src/server/knowledge/secretScan.mjs");
  const { internalSessionIds } = await import("../../src/server/internalSessions.mjs");
  const { resolveDbPath } = await import("../../src/server/opencodeDb.mjs");
  const { maskIdentifiers } = await import("../../src/server/projectTimeline.mjs");
  const { statePath } = await import("../../src/shared/paths.mjs");
  const open = (p) => new DatabaseSync(p, { readOnly: true });
  const oc = open(resolveDbPath()), tracker = open(statePath("requests", "state.sqlite")), map = open(statePath("knowledge", "state.sqlite"));
  const hidden = [...(await internalSessionIds())];
  const scan = createSecretScanner().snapshot();
  const sum = (l) => l.reduce((n, r) => n + whole(r.text).length, 0);
  for (const c of JSON.parse(readFileSync(process.argv[2], "utf8"))) {
    const to = Date.parse(c.asOf);
    const ids = map.prepare("SELECT session_id AS id FROM session_project WHERE slug=?").all(c.slug).map((r) => r.id);
    const t0 = performance.now();
    const chat = chatWindow(oc, { ids, hidden, from: to - 48 * HOUR, to });
    const t1 = performance.now();
    const all = [...chat.records, ...trackerWindow(tracker, { slug: c.slug, from: to - 48 * HOUR, to })];
    const t2 = performance.now();
    for (const r of all) { const x = await scan.redact(r.text); if (x.unavailable) throw new Error("secrets can't be checked"); r.text = maskIdentifiers(x.text); }
    const t3 = performance.now();
    console.log(`\n${c.label}: ${chat.sessions} conversations · chat ${Math.round(t1 - t0)} ms · tracker ${Math.round(t2 - t1)} ms · masking ${Math.round(t3 - t2)} ms`);
    for (const h of [12, 24, 48]) {
      const part = all.filter((r) => r.at >= to - h * HOUR);
      console.log(`  last ${h} h: ${["report", "user", "running", "tracker"].map((k) => { const l = part.filter((r) => r.kind === k); return `${k} ${l.length} (${sum(l)} chars)`; }).join(", ")}`);
    }
    for (const budget of new Set([c.budget ?? 60_000, 120_000])) {
      const { kept, used } = pack(all, budget);
      const back = kept.length ? ((to - kept[0].at) / HOUR).toFixed(1) : 0;
      console.log(`  budget ${budget}: ${kept.length} records, ${used} chars, back ${back} h`);
      for (const [name, words] of Object.entries(c.needles ?? {})) {
        const at = kept.map((r, i) => (r.text.includes(words) ? i + 1 : 0)).filter(Boolean);
        console.log(`    ${name}: ${at.length ? `yes, records ${at.join(", ")}` : "NO"}`);
      }
    }
  }
}
