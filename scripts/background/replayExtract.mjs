// replayExtract.mjs — bounded, READ-ONLY extraction of this box's real background history for the offline replay
// (spec docs/specs/consolidated-work/2026-12-13-fix-design-background.md §5). It only reads:
//   * the prompt-origin table (knowledge/state.sqlite) and OpenCode's V2 history, both opened readOnly with query_only;
//   * the delegate job store and the routines store (JSON files) for the facts that decide who led a conversation.
// Rows are copied to memory by indexed lookups (message id, session + seq), both database handles are closed before this
// returns, and nothing is written, sent or run. Private text lives in the returned objects only; the report builder in
// replay.mjs never writes any of it out.

import { existsSync, readFileSync, statSync } from "node:fs";

const BG_ORIGINS = ["schedule", "routine", "peer", "webhook", "plugin", "tracker"];
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const parse = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
const textOf = (c) => (c?.state?.content ?? []).map((x) => x?.text ?? "").join(" ");

/** One tool call of an assistant message, reduced to what the replay decides on (text only in memory). */
function callOf(c, seq) {
  const t = c.time ?? c.state?.time ?? {};
  return {
    seq,
    name: c.name,
    status: c.state?.status ?? null,
    input: c.state?.input ?? null,
    said: textOf(c),
    ranAt: num(t.ran) || null,
    completedAt: num(t.completed) || null,
    createdAt: num(t.created) || null,
  };
}

/**
 * @param {object} o
 * @param {number} o.cutoff  epoch ms: the pinned window ends here
 * @param {boolean} o.includeRecent  also read the complete window after the cutoff
 * @param {number} o.budgetMs
 * @param {string} o.dbPath  OpenCode V2 history
 * @param {string} o.originsPath  knowledge/state.sqlite
 * @param {string} [o.jobsPath]
 * @param {string} [o.routinesPath]
 * @param {string} [o.agentsRoot]  ~/.manta/agents (the lead's folder)
 * @param {(msg:string)=>void} [o.log]
 */
export async function extractHistory({ cutoff, includeRecent, budgetMs, dbPath, originsPath, jobsPath, routinesPath, agentsRoot, log = () => {} }) {
  const { DatabaseSync } = await import("node:sqlite");
  const started = Date.now();
  const overBudget = () => Date.now() - started > budgetMs;
  const hist = new DatabaseSync(dbPath, { readOnly: true });
  const orig = new DatabaseSync(originsPath, { readOnly: true });
  hist.exec("PRAGMA query_only = ON");
  orig.exec("PRAGMA query_only = ON");
  try {
    const originRows = orig
      .prepare(`SELECT message_id, session_id, origin, at, source_ref FROM prompt_origin WHERE origin IN (${BG_ORIGINS.map(() => "?").join(",")}) ORDER BY at`)
      .all(...BG_ORIGINS);

    const msgStmt = hist.prepare("SELECT id, session_id, seq, type, time_created, json_extract(data,'$.text') AS text FROM session_message WHERE id = ?");
    const spanStmt = hist.prepare("SELECT seq, type, time_created, data FROM session_message WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?");
    const sessStmt = hist.prepare("SELECT parent_id, directory, metadata, time_created FROM session_v2 WHERE id = ?");

    function readSpan(sessionId, seq, startAt) {
      const span = { cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, assistantTurns: 0, models: [], tools: [], calls: [], texts: [], complete: true, unpriced: false, endType: "none", endSeq: seq, startAt, endAt: startAt, firstStepAt: null };
      let cursor = seq;
      for (let page = 0; page < 10; page++) {
        const rows = spanStmt.all(sessionId, cursor, 60);
        if (rows.length === 0) break;
        for (const r of rows) {
          cursor = r.seq;
          if (r.type !== "assistant") {
            span.endType = r.type;
            span.endMsgAt = r.time_created;
            return span;
          }
          const d = parse(r.data) ?? {};
          span.endSeq = r.seq;
          span.assistantTurns += 1;
          span.cost += num(d.cost);
          span.tokens.input += num(d.tokens?.input);
          span.tokens.output += num(d.tokens?.output);
          span.tokens.reasoning += num(d.tokens?.reasoning);
          span.tokens.cacheRead += num(d.tokens?.cache?.read);
          span.tokens.cacheWrite += num(d.tokens?.cache?.write);
          const m = d.model?.id;
          if (m && !span.models.includes(m)) span.models.push(m);
          if (span.firstStepAt == null) span.firstStepAt = num(d.time?.created) || r.time_created;
          if (d.time?.completed == null) span.complete = false;
          else span.endAt = Math.max(span.endAt, num(d.time.completed));
          if (d.cost == null && num(d.tokens?.input) + num(d.tokens?.output) > 0) span.unpriced = true;
          for (const c of d.content ?? []) {
            if (c.type === "text" && typeof c.text === "string" && c.text.trim()) span.texts.push(c.text);
            if (c.type !== "tool") continue;
            if (c.name && !span.tools.includes(c.name)) span.tools.push(c.name);
            span.calls.push(callOf(c, r.seq));
          }
        }
      }
      if (span.endType === "none") span.complete = false;
      return span;
    }

    const sessionFacts = new Map();
    const sessionOrd = new Map();
    const ordOf = (s) => {
      if (!sessionOrd.has(s)) sessionOrd.set(s, sessionOrd.size + 1);
      return sessionOrd.get(s);
    };
    const factsOf = (sid) => {
      if (sessionFacts.has(sid)) return sessionFacts.get(sid);
      const s = sessStmt.get(sid);
      const md = s?.metadata ? parse(s.metadata) : null;
      const f = s ? { found: true, parentId: s.parent_id ?? null, directory: s.directory ?? "", createdAt: s.time_created, internal: md?.manta?.internal === true, routineId: md?.manta?.routineId ?? null, runId: md?.manta?.runId ?? null } : { found: false };
      sessionFacts.set(sid, f);
      return f;
    };

    const events = [];
    for (const r of originRows) {
      if (overBudget()) break;
      if (r.at > cutoff && !includeRecent) continue;
      const m = msgStmt.get(r.message_id);
      const ev = { n: 0, origin: r.origin, sessionId: r.session_id, sessionOrd: ordOf(r.session_id), messageId: r.message_id, at: r.at, sourceRef: r.source_ref ?? null, window: r.at <= cutoff ? "pinned" : "recent", found: !!m, text: m?.text ?? null, seq: m?.seq ?? null, createdAt: m?.time_created ?? null, span: null };
      if (m) ev.span = readSpan(r.session_id, m.seq, m.time_created);
      events.push(ev);
    }

    // task results: not in prompt_origin (the box posts them as synthetic input); their ids are in the delegate job store
    let jobs = [];
    let jobsSeen = 0;
    let jobsMissing = 0;
    let jobsMissingPinned = 0;
    if (jobsPath && existsSync(jobsPath)) {
      const parsed = JSON.parse(readFileSync(jobsPath, "utf8"));
      jobs = Array.isArray(parsed) ? parsed : (parsed.jobs ?? []);
      for (const j of jobs) {
        if (overBudget()) break;
        if (!j.completionMessageId || !j.parentSessionID) continue;
        jobsSeen++;
        const m = msgStmt.get(j.completionMessageId);
        if (!m) {
          jobsMissing++;
          if ((j.finishedAt ?? j.createdAt ?? 0) <= cutoff) jobsMissingPinned++;
          continue;
        }
        if (m.time_created > cutoff && !includeRecent) continue;
        events.push({ n: 0, origin: "job", sessionId: m.session_id, sessionOrd: ordOf(m.session_id), messageId: m.id, at: m.time_created, sourceRef: j.id, window: m.time_created <= cutoff ? "pinned" : "recent", found: true, text: m.text ?? "", seq: m.seq, createdAt: m.time_created, span: readSpan(m.session_id, m.seq, m.time_created) });
      }
    }
    events.sort((a, b) => a.at - b.at);
    events.forEach((e, i) => (e.n = i + 1));
    for (const e of events) e.session = factsOf(e.sessionId);

    // Every schedule_create / schedule_cancel call of the sessions that hold schedule prompts (generation, cron, cancellation).
    const bySession = new Map();
    for (const e of events) if (e.origin === "schedule" && e.found) bySession.set(e.sessionId, [...(bySession.get(e.sessionId) ?? []), e]);
    const scheduleCalls = [];
    const callStmt = hist.prepare("SELECT seq, data FROM session_message WHERE session_id = ? AND type = 'assistant' AND (data LIKE '%schedule_cancel%' OR data LIKE '%schedule_create%') ORDER BY seq");
    for (const [sid] of bySession) {
      if (overBudget()) break;
      for (const row of callStmt.all(sid)) {
        const d = parse(row.data);
        for (const c of d?.content ?? []) if (c.type === "tool" && (c.name === "schedule_cancel" || c.name === "schedule_create")) scheduleCalls.push({ sessionId: sid, ...callOf(c, row.seq) });
      }
    }

    // The conversation's own timeline around the schedule events: who was busy when (turns), and the cache neighbours.
    const stepStmt = hist.prepare(
      "SELECT seq, type, time_created, json_extract(data,'$.time.completed') AS done, json_extract(data,'$.cost') AS cost, json_extract(data,'$.tokens.input') AS ti, json_extract(data,'$.tokens.output') AS tout, json_extract(data,'$.tokens.reasoning') AS tr, json_extract(data,'$.tokens.cache.read') AS cr, json_extract(data,'$.tokens.cache.write') AS cw, json_extract(data,'$.model.id') AS model FROM session_message WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq",
    );
    const timelines = new Map();
    for (const [sid, evs] of bySession) {
      if (overBudget()) break;
      const lo = Math.max(0, Math.min(...evs.map((e) => e.seq)) - 400);
      const hi = Math.max(...evs.map((e) => e.span?.endSeq ?? e.seq)) + 400;
      timelines.set(
        sid,
        stepStmt.all(sid, lo, hi).map((r) => ({ seq: r.seq, type: r.type, createdAt: r.time_created, doneAt: r.done == null ? null : num(r.done), cost: r.cost == null ? null : num(r.cost), tokens: { input: num(r.ti), output: num(r.tout) + num(r.tr), cacheRead: num(r.cr), cacheWrite: num(r.cw) }, model: r.model ?? null })),
      );
    }
    // Assistant rows of the models in play, for the price per token each model was actually charged (a least-squares fit in replay.mjs).
    const rateRows = [];
    const rateStmt = hist.prepare("SELECT json_extract(data,'$.model.id') AS model, json_extract(data,'$.cost') AS cost, json_extract(data,'$.tokens.input') AS ti, json_extract(data,'$.tokens.output') AS tout, json_extract(data,'$.tokens.reasoning') AS tr, json_extract(data,'$.tokens.cache.read') AS cr, json_extract(data,'$.tokens.cache.write') AS cw FROM session_message WHERE type = 'assistant' AND time_created BETWEEN ? AND ? AND json_extract(data,'$.cost') IS NOT NULL ORDER BY time_created LIMIT 6000");
    if (!overBudget() && events.length > 0) {
      const lo = Math.min(...events.map((e) => e.at)) - 3600_000;
      const hi = Math.max(...events.map((e) => e.at)) + 3600_000;
      for (const r of rateStmt.all(lo, hi)) rateRows.push({ model: r.model, cost: num(r.cost), tokens: { input: num(r.ti), output: num(r.tout) + num(r.tr), cacheRead: num(r.cr), cacheWrite: num(r.cw) } });
    }

    const routines = routinesPath && existsSync(routinesPath) ? (JSON.parse(readFileSync(routinesPath, "utf8")).runs ?? []).map((r) => ({ id: r.id, sessionID: r.sessionID ?? null, startedAt: r.startedAt ?? null, endedAt: r.endedAt ?? null, status: r.status ?? null })) : null;
    const jobRecords = jobs.map((j) => ({ id: j.id, childSessionID: j.childSessionID ?? null, parentSessionID: j.parentSessionID ?? null, createdAt: j.createdAt ?? null, startedAt: j.startedAt ?? null, finishedAt: j.finishedAt ?? null, status: j.status ?? null }));
    const leadDir = agentsRoot ? `${agentsRoot}/manta` : null;
    const lead = { slug: "manta", present: !!leadDir && existsSync(leadDir), root: agentsRoot ?? null, since: leadDir && existsSync(leadDir) ? (statSync(leadDir).birthtimeMs || null) : null };

    return {
      cutoff,
      partial: overBudget(),
      extractedMs: Date.now() - started,
      originRows: originRows.length,
      events,
      scheduleCalls,
      timelines,
      rateRows,
      jobs: jobRecords,
      routines,
      lead,
      jobsSeen,
      jobsMissing,
      jobsMissingPinned,
    };
  } finally {
    hist.close();
    orig.close();
  }
}
