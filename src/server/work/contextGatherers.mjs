// What the context writer is shown (work modes W5b; spec §2.8 and §5.2): one reader per key prefix, registered in the engine's registry
// (contextWiring.mjs `createGatherRegistry`). A reader takes the context row and answers what `createContextText`'s `gather` documents:
// `{ blocks, sources, seq, options, request, agentOwn }`, or null when what the row is about is gone or no longer open (the engine settles it).
// It THROWS when a read can't be made (the engine retries the row once).
//
// The facts check (contextFacts.mjs) holds the reply to what is written here, so every source states its facts in ONE form:
//   - a task number is `#N`, always (never "task 12", "item 12" or a bare id);
//   - a time is `YYYY-MM-DD HH:MM` in UTC (`stamp`), always (never a relative "3 h ago" or a locale string).
// Every statement is listed in `SQL` (contextSources.test.mjs runs EXPLAIN QUERY PLAN on each: bounded, indexed, no scan of a busy table).
// Nothing here opens the job store, the routines store or the opencode database: the job record comes through the injected `jobOf`.
import { holdIsForUser } from "../tracker/batch.mjs";
import { isOpenDecision } from "../openDecision.mjs";
import { artifactKey, itemOfRun } from "./contextKeys.mjs";

export const EVENTS_MAX = 20;
export const REPORT_MAX = 1500;
export const REQUEST_MAX = 1000;
export const NAMING_MAX = 500;
export const NAMING_COUNT = 3;
export const NAMING_WINDOW_MS = 14 * 86_400_000;
const EVENT_NOTE_MAX = 160;
const LINKED_MAX = 5;
const OWN_WORDS_MAX = 600;

export const SQL = Object.freeze({
  artifact: "SELECT id, item_id, request_id, job_id, kind, source, title, preview, created_at, seen_at, dismissed_at, superseded_by FROM artifact WHERE id=?",
  item: "SELECT id, number, title, state_category, held, parent_id, merged_into, project_slug FROM item WHERE id=?",
  events: `SELECT seq, kind, actor, data, at FROM item_event WHERE item_id=? ORDER BY seq DESC LIMIT ${EVENTS_MAX}`,
  lastReport: "SELECT data, at FROM item_event WHERE item_id=? AND kind='handler-report' ORDER BY seq DESC LIMIT 1",
  latestHeld: "SELECT seq FROM item_event WHERE item_id=? AND kind='held' ORDER BY seq DESC LIMIT 1",
  itemRequest: "SELECT ref FROM item_link WHERE item_id=? AND kind='request' ORDER BY ref LIMIT 1",
  request: "SELECT id, title, source_span, created_at FROM request WHERE id=?",
  // the founder's own messages of the project that name the item's number: the project's enrollments (a handful of rows), their sources by (enrollment, time)
  naming: "SELECT s.message_id AS id, s.text AS text, s.created_at AS at FROM source s WHERE s.enrollment_id IN (SELECT id FROM enrollment WHERE project_slug=?) AND s.created_at>=? AND s.text LIKE ? ESCAPE '\\' ORDER BY s.created_at DESC LIMIT 12",
});

const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const oneLine = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** The one time format of every source: `2026-12-17 14:02` (UTC). */
export const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
export const ref = (number) => `#${number}`;

/** One event as one compact line: when, which item, what, by whom, and its words. */
export function eventLine(number, e) {
  const data = parse(e.data) ?? {};
  const actor = parse(e.actor) ?? {};
  const words = oneLine(data.text ?? data.note ?? data.reason ?? data.title ?? "", EVENT_NOTE_MAX);
  return `${stamp(e.at)} ${ref(number)} ${e.kind}${typeof actor.kind === "string" ? ` by ${actor.kind}` : ""}${words ? `: ${words}` : ""}`;
}

/**
 * @param {{ handle: { get, all, run }, jobOf?: (jobId: string) => Promise<object|null>, questionOf?: (id: string) => Promise<object|null>,
 *   bodyOf?: (artifactId: string) => Promise<string|null> }} deps
 *   `jobOf`: the delegate engine's record of a job (its `result`, its `decision`), null when it is gone; `questionOf`: a stored task or chat question, null when gone;
 *   `bodyOf`: the first text of a text or report artifact (its own words, for the fallback).
 */
export function createContextReaders({ handle, jobOf = async () => null, questionOf = async () => null, bodyOf = async () => null }) {
  // ---- what every kind shares: the item the thing is about ----
  function itemSources(itemId) {
    const item = handle.get(SQL.item, itemId);
    if (!item) return null;
    const events = handle.all(SQL.events, itemId).reverse();
    const blocks = [{ label: "item", text: `${ref(item.number)} ${item.title} (${item.state_category})` }];
    if (events.length) blocks.push({ label: "item events (oldest first, times are UTC)", text: events.map((e) => eventLine(item.number, e)).join("\n"), max: 3000 });
    const linked = [];
    for (const id of [item.parent_id, item.merged_into]) {
      const l = id ? handle.get(SQL.item, id) : null;
      if (l && linked.length < LINKED_MAX) linked.push(`${ref(l.number)} ${l.title}`);
    }
    if (linked.length) blocks.push({ label: "linked items", text: linked.join("\n"), max: 500 });
    const sources = [{ kind: "item-events", ref: itemId, at: events.at(-1)?.at ?? null }];
    return { item, events, blocks, sources, seq: events.at(-1)?.seq ?? null };
  }

  /** The request the item serves: its title in a block, its source message as the quotable `request`. */
  function requestSources(requestId) {
    const r = requestId ? handle.get(SQL.request, requestId) : null;
    if (!r) return null;
    const span = parse(r.source_span) ?? {};
    const quote = typeof span.quote === "string" ? oneLine(span.quote, REQUEST_MAX) : "";
    return {
      blocks: [{ label: "request title", text: r.title, max: 300 }],
      request: quote && typeof span.userMessageId === "string" ? { text: quote, messageRef: span.userMessageId } : null,
      source: { kind: "request", ref: r.id, at: r.created_at },
    };
  }
  const requestOfItem = (itemId) => requestSources(handle.get(SQL.itemRequest, itemId)?.ref);

  /** The founder's own messages that name `#N`, newest first: a bounded look at the project's last 14 days. */
  function namingMessages(project, number, now) {
    if (!project) return [];
    const pattern = `%${ref(number).replace(/[\\%_]/g, "\\$&")}%`;
    const exact = new RegExp(`${ref(number)}(?!\\d)`);
    return handle.all(SQL.naming, project, now - NAMING_WINDOW_MS, pattern).filter((m) => exact.test(m.text)).slice(0, NAMING_COUNT);
  }

  const reportBlock = (text) => (text ? [{ label: "the task's final report", text, max: REPORT_MAX }] : []);
  const finish = (parts) => ({
    blocks: parts.blocks, sources: parts.sources, seq: parts.seq ?? undefined,
    ...(parts.options ? { options: parts.options } : {}), ...(parts.request ? { request: parts.request } : {}), ...(parts.agentOwn ? { agentOwn: parts.agentOwn } : {}),
  });

  // ---- an artifact: a:<artifactId> ----
  async function artifact(row, now) {
    const id = row.key.slice(artifactKey("").length);
    const a = handle.get(SQL.artifact, id);
    if (!a || a.seen_at != null || a.dismissed_at != null || a.superseded_by != null) return null; // gone, seen, dismissed or replaced by a newer version: nothing to write about
    const parts = { blocks: [{ label: "artifact", text: `${a.kind} made by ${a.source}: "${a.title}"${a.preview ? `\n${a.preview}` : ""}\nrecorded ${stamp(a.created_at)}` }], sources: [{ kind: "artifact", ref: a.id, at: a.created_at }] };
    const item = a.item_id ? itemSources(a.item_id) : null;
    if (item) { parts.blocks.push(...item.blocks); parts.sources.push(...item.sources); parts.seq = item.seq; }
    const job = a.job_id ? await jobOf(a.job_id) : null;
    let report = typeof job?.result === "string" ? oneLine(job.result, REPORT_MAX) : "";
    if (!report && item) { // the record is pruned: the item's last report note keeps what the run said
      const last = handle.get(SQL.lastReport, a.item_id);
      report = oneLine((parse(last?.data) ?? {}).note ?? "", REPORT_MAX);
    }
    parts.blocks.push(...reportBlock(report));
    if (report) parts.sources.push({ kind: "run-report", ref: a.job_id ?? a.item_id, at: job?.finishedAt ?? null });
    const req = a.request_id ? requestSources(a.request_id) : a.item_id ? requestOfItem(a.item_id) : null;
    if (req) { parts.blocks.push(...req.blocks); parts.request = req.request; parts.sources.push(req.source); }
    const own = a.kind === "text" || a.kind === "report" ? await bodyOf(a.id) : null;
    parts.agentOwn = oneLine(own || report || a.preview || a.title, OWN_WORDS_MAX);
    return finish(parts);
  }

  // ---- a tracker hold: q:item:<itemId>:<holdSeq> ----
  async function hold(row, now) {
    const cut = row.key.lastIndexOf(":");
    const itemId = row.key.slice("q:item:".length, cut);
    const seq = Number(row.key.slice(cut + 1));
    const item = itemSources(itemId);
    if (!item) return null;
    const held = item.item.held ? parse(item.item.held) : null;
    const open = item.item.state_category === "open" || item.item.state_category === "active";
    if (!open || !held || !holdIsForUser(held) || handle.get(SQL.latestHeld, itemId)?.seq !== seq) return null; // answered, replaced, lapsed, or no longer the user's
    const options = Array.isArray(held.options) ? held.options.map(String) : [];
    const parts = {
      blocks: [{ label: "question", text: `${held.text ?? ""}\nasked ${stamp(held.since ?? item.events.at(-1)?.at ?? now)}` }, ...item.blocks],
      sources: [{ kind: "question", ref: itemId, at: held.since ?? null }, ...item.sources], seq: item.seq, options, agentOwn: oneLine(held.text, OWN_WORDS_MAX),
    };
    if (held.recommended) parts.blocks.push({ label: "the asking agent recommends", text: String(held.recommended), max: 200 });
    const last = handle.get(SQL.lastReport, itemId);
    parts.blocks.push(...reportBlock(oneLine((parse(last?.data) ?? {}).note ?? "", REPORT_MAX)));
    const req = requestOfItem(itemId);
    if (req) { parts.blocks.push(...req.blocks); parts.request = req.request; parts.sources.push(req.source); }
    const named = namingMessages(item.item.project_slug, item.item.number, now);
    if (named.length) {
      parts.blocks.push({ label: `the founder's messages that name ${ref(item.item.number)}`, text: named.map((m) => `${stamp(m.at)}: ${oneLine(m.text, NAMING_MAX)}`).join("\n"), max: NAMING_COUNT * (NAMING_MAX + 40) });
      parts.sources.push(...named.map((m) => ({ kind: "message", ref: m.id, at: m.at })));
    }
    return finish(parts);
  }

  // ---- what a task or a chat asked (taskQuestions), and a finished task's decision: the same question shape ----
  const questionLines = (questions) => questions.map((q, i) => [
    `${questions.length > 1 ? `Question ${i + 1}: ` : ""}${q.question}`,
    ...(Array.isArray(q.options) ? q.options.map((o) => `- ${o.label}${o.description ? ` — ${o.description}` : ""}`) : []),
  ].join("\n")).join("\n");
  const labelsOf = (questions) => questions.flatMap((q) => (Array.isArray(q.options) ? q.options.map((o) => String(o.label)) : []));

  async function asked(row, now) {
    const q = await questionOf(row.key.slice(row.key.indexOf(":", 2) + 1));
    if (!q || q.state !== "open") return null;
    const questions = Array.isArray(q.questions) ? q.questions : [];
    const parts = {
      blocks: [{ label: "question", text: `${q.agentName ? `${q.agentName} asked` : "Asked"}${q.taskName ? ` while working on "${q.taskName}"` : ""} at ${stamp(q.askedAt ?? now)}:\n${questionLines(questions)}` }],
      sources: [{ kind: "question", ref: q.id, at: q.askedAt ?? null }], options: labelsOf(questions), agentOwn: oneLine(questions[0]?.question, OWN_WORDS_MAX),
    };
    const itemId = q.rootJobId ? itemOfRun(handle, q.jobId || q.rootJobId) : null;
    const item = itemId ? itemSources(itemId) : null;
    if (item) { parts.blocks.push(...item.blocks); parts.sources.push(...item.sources); parts.seq = item.seq; }
    const req = itemId ? requestOfItem(itemId) : null;
    if (req) { parts.blocks.push(...req.blocks); parts.request = req.request; parts.sources.push(req.source); }
    return finish(parts);
  }

  async function review(row, now) {
    const jobId = row.key.slice("q:review:".length);
    const job = await jobOf(jobId);
    if (!job || !isOpenDecision(job, { has: () => false })) return null; // gone, or a later round took over
    const questions = Array.isArray(job.decision?.questions) ? job.decision.questions : [];
    const report = typeof job.result === "string" ? oneLine(job.result, REPORT_MAX) : "";
    const parts = {
      blocks: [{ label: "question", text: `A finished task ended on a decision for you${job.finishedAt ? ` at ${stamp(job.finishedAt)}` : ""}:\n${questionLines(questions)}` }, ...reportBlock(report)],
      sources: [{ kind: "run-report", ref: jobId, at: job.finishedAt ?? null }], options: labelsOf(questions), agentOwn: oneLine(questions[0]?.question ?? report, OWN_WORDS_MAX),
    };
    const itemId = itemOfRun(handle, jobId);
    const item = itemId ? itemSources(itemId) : null;
    if (item) { parts.blocks.push(...item.blocks); parts.sources.push(...item.sources); parts.seq = item.seq; }
    const req = itemId ? requestOfItem(itemId) : null;
    if (req) { parts.blocks.push(...req.blocks); parts.request = req.request; parts.sources.push(req.source); }
    return finish(parts);
  }

  return { artifact, hold, asked, review };
}

/** Register a reader for each key prefix (the registry is `contextWiring.mjs`'s). `now` is the clock the readers date a question by when it has no time of its own. */
export function registerContextReaders(gatherers, deps, now = Date.now) {
  const r = createContextReaders(deps);
  gatherers.register("a:", (row) => r.artifact(row, now()));
  gatherers.register("q:item:", (row) => r.hold(row, now()));
  gatherers.register("q:task:", (row) => r.asked(row, now()));
  gatherers.register("q:chat:", (row) => r.asked(row, now()));
  gatherers.register("q:review:", (row) => r.review(row, now()));
  return r;
}
