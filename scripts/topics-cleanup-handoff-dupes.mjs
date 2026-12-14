#!/usr/bin/env node
// topics-cleanup-handoff-dupes.mjs — one-off cleanup of the open topics the handoff floor made before Fix B (#1922): a handoff or delegate launched from a
// lead chat often opened a NEW topic instead of joining the topic its launch belonged to. For every open `created_by = 'handoff'` topic of every project:
//
//   1. its jobs all say, by the evidence the box kept, that they belong in an OLDER open topic of the same conversation → merged into it (messages, jobs,
//      schedules, holds, links move; the old id is recorded in `topic_replaced`, so `liveStore.follow` leads sends and moves to the successor; the duplicate is deleted);
//   2. else its work has ended (no running job, nothing waiting on the founder, no schedule still firing, and nothing happened in it for the quiet window)
//      → closed the way the box's quiet close of a sorted topic does (`closeSorted`, outcome.mjs): `done_kind = 'quiet'`, no card, no model call;
//   3. else it is left alone.
//
// A topic the founder or Manta did something to is never touched (`touchedReason` = resort.mjs `touched()` for a topic with no plan: a move, a message sent
// into it, a title somebody set, a Done that is not a quiet close, a card / promotion / suggestion / post). It is listed.
//
//   node scripts/topics-cleanup-handoff-dupes.mjs [--store <state.sqlite>] [--dry-run | --apply | --undo <runId>] [--live]
//     [--requests <requests/state.sqlite>] [--jobs <delegate-jobs.json>] [--schedule <schedule.json>] [--quiet-hours <n>] [--schedule-leftovers] [--now <ms>] [--run-id <id>]
//     [--report <file.json>] [--samples <n>] [--json]
//
//   --dry-run (default)  plan and print; nothing is written (no backup, no journal)
//   --apply              make a verified copy of the store beside it (resort.mjs `backup`, VACUUM INTO, table counts compared, never overwritten), then write, ONE
//                        TRANSACTION PER CONVERSATION (busy timeout 5 s: manta-server keeps the file open in WAL mode). Every row it deletes or changes goes into
//                        `topic_resort_journal` under the run id. On the box's own store (the default path) it needs --live.
//   --move-job <jobId> --to <topicId>   (with --dry-run or --apply) move ONE job's link to another open topic of the same conversation; nothing else moves
//   --undo <runId>       take a run back from its journal. A row somebody changed since is left as it is and listed.
//   --schedule-leftovers also close, whatever their age, the topics a schedule made and left behind: linked to schedules that are all gone from schedule.json,
//                        nothing running or waiting, no hold, and a title that is not that of any of its jobs (a schedule's label). Closed as seen (nothing for the founder to read).
//   --quiet-hours        the quiet window (default: the box's, `QUIET_AFTER_MS` = 72 h). The report also says what a shorter window would close.
//
// Evidence (all read-only; never written): the topic store; the request store (`operation`: the job's request, its source message, `continueJob`, `item`);
// `delegate-jobs.json` (job status, `continues`, `branch`); `schedule.json`. A job whose record is gone has finished (the box deletes finished records).
// No session, message, job, request, schedule or tracker record is touched, nothing is posted, no model is called.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createTopicStore, journalWriter } from "../src/server/topics/store.mjs";
import { createLiveStore } from "../src/server/topics/liveStore.mjs";
import { createResort } from "../src/server/topics/resort.mjs";
import { OLDER_AFTER_MS, QUIET_AFTER_MS, topicStatus } from "../src/server/topics/status.mjs";
import { workOutcome } from "../src/server/topics/unitPlan.mjs";
import { isOpenDecision } from "../src/server/openDecision.mjs";

const HOUR = 3600_000;
/** The reasons the box itself writes on a membership row; any other reason is a person's or Manta's deliberate act (a chip send, a Manta move). */
const BOX_REASONS = Object.freeze(["handoff", "migration"]);
const WORKING_JOB = new Set(["running", "paused", "queued", "pending"]);
/** The what-if windows the report prints next to the real one. */
const WHAT_IF_HOURS = Object.freeze([12, 24, 48]);
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
export const projectName = (slug) => String(slug ?? "").replace(/-[0-9a-f]{10}$/, "");
const stamp = (at) => new Date(at).toISOString().slice(0, 16).replace("T", " ");

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// evidence
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The read-only facts outside the topic store. Every path is required: a file that is missing is an error, never "no evidence".
 * @returns {{ opOfJob: (id: string) => ({ requestId: string|null, source: string|null, continueJob: string|null, item: string|null }|null), jobsOnItem: (item: string) => string[],
 *   job: (id: string) => object|null, schedule: (id: string) => object|null, close: () => void }}
 */
export function readEvidence({ requestsPath, jobsPath, schedulePath }) {
  for (const [what, p] of [["request store", requestsPath], ["delegate jobs", jobsPath], ["schedule", schedulePath]]) {
    if (!p || !existsSync(p)) throw new Error(`the ${what} is missing (${p ?? "no path"}): refusing to plan without it`);
  }
  const jobs = new Map((JSON.parse(readFileSync(jobsPath, "utf8")).jobs ?? []).filter((j) => j?.id).map((j) => [j.id, j]));
  const schedules = new Map((JSON.parse(readFileSync(schedulePath, "utf8")).jobs ?? []).filter((j) => j?.id).map((j) => [j.id, j]));
  const rq = new DatabaseSync(requestsPath, { readOnly: true });
  rq.exec("PRAGMA query_only = 1");
  const opSql = rq.prepare(
    `SELECT o.request_id, json_extract(o.source_span, '$.userMessageId') AS source, json_extract(o.intent, '$.intent.input.continueJob') AS cont, json_extract(o.intent, '$.intent.input.item') AS item,
            json_extract(o.intent, '$.intent.input.title') AS ititle, r.title AS rtitle
       FROM operation o LEFT JOIN request r ON r.id = o.request_id WHERE o.job_id = ? ORDER BY o.rowid LIMIT 1`,
  );
  const itemSql = rq.prepare("SELECT job_id FROM operation WHERE job_id IS NOT NULL AND json_extract(intent, '$.intent.input.item') = ?");
  return {
    opOfJob(id) {
      const r = opSql.get(id);
      return r ? { requestId: r.request_id ?? null, source: r.source || null, continueJob: r.cont || null, item: r.item || null, titles: [r.ititle, r.rtitle].filter(Boolean) } : null;
    },
    jobsOnItem: (item) => itemSql.all(item).map((r) => r.job_id),
    job: (id) => jobs.get(id) ?? null,
    schedule: (id) => schedules.get(id) ?? null,
    close: () => rq.close(),
  };
}

/** A job id as the record that stands for it now (a follow-up round supersedes the earlier one), as core.mjs `jobIndex.resolve`. */
function resolveJob(ev, id) {
  let j = ev.job(id);
  for (let i = 0; j?.supersededBy && i < 20; i++) j = ev.job(j.supersededBy) ?? j;
  return j;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// touched
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Did the founder or Manta do something to this topic? resort.mjs `touched()`, for a topic that has no plan to compare with: a title somebody set (the box's own
 * titling keeps `title_source = 'handoff'`), a Done that is not a quiet close, a move, a message sent into it (any reason the box does not write itself), a card,
 * a promotion, a suggestion or a post. Returns the reason, or null.
 */
export function touchedReason(h, topic) {
  if ((topic.title_source ?? "handoff") !== "handoff") return "renamed";
  if (topic.done_at != null && topic.done_kind !== "quiet") return "finished";
  if (h.get("SELECT 1 AS x FROM topic_move WHERE from_topic = ? OR to_topic = ? LIMIT 1", topic.id, topic.id)) return "moved";
  if (h.get(`SELECT 1 AS x FROM topic_message WHERE topic_id = ? AND reason NOT IN (${BOX_REASONS.map(() => "?").join(",")}) LIMIT 1`, topic.id, ...BOX_REASONS)) return "sent into";
  for (const t of ["topic_promotion", "topic_suggestion", "topic_card", "topic_post"]) if (h.get(`SELECT 1 AS x FROM ${t} WHERE topic_id = ? LIMIT 1`, topic.id)) return t.slice(6);
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The topics a job's launch belongs with, by the rules Fix B (floor.mjs `topicOfEarlierWork`, then the launch message) applies, read from what the box kept:
 * the job it continues (the request's `continueJob`, the record's `continues`), a job on the same branch, a job on the same tracker item, the topic of the
 * human message the request names. Returns `{ votes: Map<topicId, via[]>, selfSource, hasEvidence }`.
 * A message id can be a member of two topics of one conversation (the successor session of a handoff chain holds a copy of the message, and each copy that launched
 * work made its own topic): when the request's source message is held by `own` AND by an older topic, the older one is its home (a vote); when it is held by `own`
 * alone, `selfSource` is true and the topic legitimately holds the launch, whatever the other rules say. Votes for `own` are not kept: a job's lineage lying in
 * the same topic proves nothing about where the topic belongs.
 */
function votesOfJob({ jobId, own, ownCreatedAt, ev, topicOfJob, topicsOfMessage, jobsOfBranch }) {
  const votes = new Map();
  const vote = (topicId, via, detail) => {
    if (!topicId || topicId === own) return;
    if (!votes.has(topicId)) votes.set(topicId, []);
    votes.get(topicId).push({ via, detail });
  };
  const op = ev.opOfJob(jobId);
  const rec = ev.job(jobId);
  const seen = new Set();
  for (let id = op?.continueJob ?? rec?.continues ?? null; id && !seen.has(id) && seen.size < 20; id = ev.job(id)?.continues ?? null) {
    seen.add(id);
    vote(topicOfJob(id), "continues", id);
  }
  if (typeof rec?.branch === "string" && rec.branch) for (const other of jobsOfBranch(rec.branch)) if (other !== jobId) vote(topicOfJob(other), "branch", `${rec.branch} (${other})`);
  if (op?.item) for (const other of ev.jobsOnItem(op.item)) if (other !== jobId) vote(topicOfJob(other), "item", `${op.item} (${other})`);
  let selfSource = false;
  if (op?.source) {
    const holders = topicsOfMessage(op.source);
    const older = holders.filter((t) => t.id !== own && t.createdAt < ownCreatedAt);
    const label = `${op.source}${op.requestId ? ` (${op.requestId})` : ""}`;
    if (holders.some((t) => t.id === own)) {
      selfSource = older.length === 0;
      for (const t of older) vote(t.id, "request source, a copy of it in an older topic", label);
    } else for (const t of holders) vote(t.id, "request source", label);
  }
  return { votes, selfSource, hasEvidence: !!op || !!rec, titles: [...(op?.titles ?? []), ...(rec?.title ? [rec.title] : [])] };
}

/**
 * A topic a schedule made and left behind: it is linked to schedules and every one of them is gone from schedule.json, and its title is not the title of any of
 * its jobs (the floor titles a topic from its job's request, else the job, else the launch message; a title that is none of them is the schedule's own label,
 * "retry 5 handoffs"). The caller has already established that nothing runs, nothing waits and no hold is set; its jobs, if any, have finished or are gone.
 * A job nobody left a record of (no request, no job record) makes it undecidable: not a leftover. The launch message the floor attached (reason "handoff") is
 * the box's guess, not something the founder sent into the topic: a message he sent there makes the topic "touched" and it never gets here.
 */
function isScheduleLeftover(d, f) {
  if (!(f.schedules > 0 && f.existingSchedules === 0)) return false;
  if (!d.jobEvidence.every((j) => j.hasEvidence)) return false;
  const own = titleKey(d.title).slice(0, 50);
  return !d.jobEvidence.some((j) => j.titles.some((t) => titleKey(t).slice(0, 50) === own));
}

/** `a` and `b` name the same work: the same title once case and spacing are ignored. */
const titleKey = (t) => String(t ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const prToken = (t) => /\bPR\s*#?(\d{2,6})\b/i.exec(String(t ?? ""))?.[1] ?? null;

/**
 * Read everything and decide, for every open handoff topic, one of: merge, close, keep-active, keep-recent, keep-touched. Writes nothing.
 * `scheduleLeftovers`: also close, whatever their age, the topics a schedule made whose schedules are all gone (`isScheduleLeftover`).
 * @param {{ store: ReturnType<typeof createTopicStore>, live: ReturnType<typeof createLiveStore>, evidence: ReturnType<typeof readEvidence>, now: number, quietMs?: number, scheduleLeftovers?: boolean }} a
 */
export function planCleanup({ store, live, evidence: ev, now, quietMs = QUIET_AFTER_MS, scheduleLeftovers = false }) {
  live.ensure();
  const threads = live.threads();
  const sql = (fn) => store.read(fn);
  const topicsOfMessage = (mid, threadKey) =>
    sql((h) => h.all("SELECT DISTINCT t.id, t.created_at FROM topic_message m JOIN topic t ON t.id = m.topic_id WHERE m.message_id = ? AND t.thread_key = ?", mid, threadKey)).map((r) => ({ id: r.id, createdAt: r.created_at ?? 0 }));
  const decisions = [];
  const candidates = [];
  const merged = new Map(); // duplicate id -> target id (chains are followed)
  const absorbed = new Map(); // survivor id -> duplicate ids merged into it
  const finalOf = (id) => {
    for (let i = 0; merged.has(id) && i < 50; i++) id = merged.get(id);
    return id;
  };
  const before = { open: {}, openHandoff: {} };
  const countOpen = (topics, into, f) => { for (const t of topics) if (t.doneAt == null && f(t)) into[projectName(t.project)] = (into[projectName(t.project)] ?? 0) + 1; };

  for (const thread of threads) {
    const topics = live.topicsOfThread(thread.key);
    countOpen(topics, before.open, () => true);
    countOpen(topics, before.openHandoff, (t) => t.createdBy === "handoff");
    const byId = new Map(topics.map((t) => [t.id, t]));
    const jobLinks = live.jobLinksOfThread(thread.key);
    const jobsOf = new Map();
    for (const l of jobLinks) (jobsOf.get(l.topic_id) ?? jobsOf.set(l.topic_id, []).get(l.topic_id)).push(l);
    const topicOfJob = (id) => jobLinks.find((l) => l.job_id === id)?.topic_id ?? null;
    const holdsOf = new Map();
    for (const hd of live.holdsOfThread(thread.key)) (holdsOf.get(hd.topic_id) ?? holdsOf.set(hd.topic_id, []).get(hd.topic_id)).push(hd);
    const newestMember = new Map(live.statsOfThread(thread.key).map((r) => [r.id, r.newest ?? 0]));
    const jobsOfBranch = (branch) => jobLinks.filter((l) => ev.job(l.job_id)?.branch === branch).map((l) => l.job_id);
    const rowOf = (id) => sql((h) => h.get("SELECT * FROM topic WHERE id = ?", id));

    /** The facts a survivor's closing is decided from: its own and those of every duplicate merged into it. */
    const factsOf = (id) => {
      const ids = [id, ...(absorbed.get(id) ?? []).flatMap((x) => [x, ...(absorbed.get(x) ?? [])])];
      const links = ids.flatMap((i) => jobsOf.get(i) ?? []);
      const records = [...new Map(links.map((l) => [l.job_id, resolveJob(ev, l.job_id)]).filter(([, r]) => r)).values()];
      const schedules = ids.flatMap((i) => live.scheduleIdsOf(i));
      const existingSchedules = schedules.filter((s) => ev.schedule(s));
      const liveSchedules = existingSchedules.filter((s) => !ev.schedule(s).disabled);
      const working = records.filter((j) => WORKING_JOB.has(j.status));
      const ended = records.filter((j) => !working.includes(j) && Number.isFinite(j.finishedAt)).sort((a, b) => b.finishedAt - a.finishedAt);
      const last = ended[0] ?? null;
      const lastWork = last ? { outcome: workOutcome({ status: last.status, blocked: isOpenDecision(last, new Set()) }), endedAt: last.finishedAt } : null;
      const holds = ids.flatMap((i) => holdsOf.get(i) ?? []);
      const newestMessageAt = Math.max(...ids.map((i) => newestMember.get(i) ?? 0), ...links.map((l) => l.at ?? 0), 0) || null;
      const status = topicStatus({ openAsks: 0, holds: holds.length, lastWork, seenAt: thread.lastSeenAt, runningWork: working.length, turnRunning: false, liveCard: false, doneAt: null, newestMessageAt }, now);
      const lastActivity = Math.max(...ids.map((i) => Math.max(byId.get(i)?.createdAt ?? 0, byId.get(i)?.updatedAt ?? 0)), newestMessageAt ?? 0, ...records.map((j) => j.finishedAt ?? 0));
      return { ids, jobs: links.length, working: working.length, holds: holds.length, schedules: schedules.length, existingSchedules: existingSchedules.length, liveSchedules: liveSchedules.length, status, lastWork, lastActivity, newestMessageAt };
    };

    const handoffs = topics.filter((t) => t.createdBy === "handoff" && t.doneAt == null).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    for (const t of handoffs) {
      const base = { topicId: t.id, title: t.title, project: projectName(t.project), threadKey: thread.key, createdAt: t.createdAt };
      const row = rowOf(t.id);
      const why = sql((h) => touchedReason(h, row));
      if (why) {
        decisions.push({ ...base, kind: "keep-touched", reason: why });
        continue;
      }
      // ----- 1. merge
      const links = jobsOf.get(t.id) ?? [];
      const per = links.map((l) => ({ jobId: l.job_id, ...votesOfJob({ jobId: l.job_id, own: t.id, ownCreatedAt: t.createdAt, ev, topicOfJob, topicsOfMessage: (mid) => topicsOfMessage(mid, thread.key), jobsOfBranch }) }));
      let blocked = null;
      let ownMessage = false; // the topic legitimately holds its launch: nothing to report
      let target = null;
      if (per.length) {
        if (per.some((p) => p.selfSource)) ownMessage = true;
        else if (per.some((p) => !p.votes.size)) blocked = per.some((p) => !p.hasEvidence) ? "a job has no record in the request store" : "a job has no evidence for another topic";
        else {
          const common = [...per[0].votes.keys()].filter((id) => per.every((p) => p.votes.has(id)));
          if (!common.length) blocked = "the jobs name different topics";
          else if (common.length > 1) blocked = `ambiguous: ${common.length} topics fit every job`;
          else target = common[0];
        }
      }
      if (target) {
        const final = finalOf(target);
        const dest = byId.get(final);
        const sources = sql((h) => h.get("SELECT count(*) AS n FROM topic_source WHERE topic_id = ?", t.id)).n;
        let refusal = null;
        if (!dest) refusal = "the target topic is not in this conversation";
        else if (dest.createdAt >= t.createdAt) refusal = "the target is not older than the duplicate";
        else if (dest.doneAt != null) refusal = "the target is closed (merging would reopen it)";
        else if (Number(sources) > 0) refusal = "the duplicate is the history of a session (topic_source)";
        if (refusal) blocked = refusal;
        else {
          merged.set(t.id, final);
          (absorbed.get(final) ?? absorbed.set(final, []).get(final)).push(t.id);
          decisions.push({
            ...base, kind: "merge", target: final, targetTitle: dest.title, targetCreatedAt: dest.createdAt,
            jobs: links.length, messages: sql((h) => h.get("SELECT count(*) AS n FROM topic_message WHERE topic_id = ?", t.id)).n,
            evidence: per.map((p) => ({ jobId: p.jobId, via: p.votes.get(target) ?? p.votes.get(final) ?? [] })),
          });
          continue;
        }
      }
      if (blocked && !ownMessage && per.some((p) => p.votes.size)) candidates.push({ ...base, kind: "merge-blocked", reason: blocked, jobs: links.length });
      decisions.push({ ...base, kind: "pending-close", ownLaunch: ownMessage, jobEvidence: per.map((p) => ({ jobId: p.jobId, hasEvidence: p.hasEvidence, selfSource: p.selfSource, titles: p.titles })) });
    }

    // ----- 2/3. close or keep: with the duplicates merged in, so a target's facts include what it took over
    for (const d of decisions) {
      if (d.threadKey !== thread.key || d.kind !== "pending-close") continue;
      const f = factsOf(d.topicId);
      d.lastActivity = f.lastActivity;
      d.facts = { jobs: f.jobs, working: f.working, holds: f.holds, schedules: f.schedules, existingSchedules: f.existingSchedules, liveSchedules: f.liveSchedules, status: f.status };
      const running = f.working > 0;
      const waiting = f.status === "waiting" || f.holds > 0;
      const ended = !running && !waiting && f.liveSchedules === 0 && f.status !== "inProgress";
      d.ended = ended;
      if (!ended) {
        d.kind = "keep-active";
        d.reason = running ? "a job is running" : waiting ? "waiting on the founder" : f.liveSchedules > 0 ? "a schedule is still firing" : "work in progress";
      } else if (scheduleLeftovers && isScheduleLeftover(d, f)) {
        // whatever its age: a schedule made it (its title is the schedule's label), the schedule is gone, no job of it runs or waits, no hold
        d.kind = "close";
        d.at = f.lastActivity;
        d.leftover = true;
        d.reason = `schedule leftover (${f.schedules} schedule(s) gone, ${f.jobs} job(s) ended), last activity ${stamp(f.lastActivity)}`;
      } else if (now - f.lastActivity >= quietMs) {
        d.kind = "close";
        d.at = f.lastActivity;
        d.reason = `no activity since ${stamp(f.lastActivity)}`;
      } else {
        d.kind = "keep-recent";
        d.reason = `work ended, last activity ${stamp(f.lastActivity)} (${Math.round((now - f.lastActivity) / HOUR)} h ago)`;
      }
    }

    // ----- candidates the evidence does not settle: open topics of this conversation that name the same work
    const open = topics.filter((t) => t.doneAt == null && !merged.has(t.id));
    const group = (keyOf) => {
      const m = new Map();
      for (const t of open) { const k = keyOf(t); if (k) (m.get(k) ?? m.set(k, []).get(k)).push(t); }
      return [...m.entries()].filter(([, v]) => v.length > 1 && v.some((t) => t.createdBy === "handoff"));
    };
    for (const [k, v] of group((t) => titleKey(t.title))) candidates.push({ kind: "same-title", project: projectName(thread.project), threadKey: thread.key, key: k, topics: v.map((t) => ({ id: t.id, title: t.title, createdBy: t.createdBy })) });
    for (const [k, v] of group((t) => (prToken(t.title) ? `PR ${prToken(t.title)}` : null))) {
      if (new Set(v.map((t) => titleKey(t.title))).size > 1) candidates.push({ kind: "same-pr", project: projectName(thread.project), threadKey: thread.key, key: k, topics: v.map((t) => ({ id: t.id, title: t.title, createdBy: t.createdBy })) });
    }
  }
  const handled = decisions.filter((d) => d.kind !== "pending-close");
  return { now, quietMs, before, decisions: handled, candidates, threads: threads.map((t) => t.key) };
}

/** What a shorter quiet window would close: topics that are ended and not merged, by the age of their last activity. */
export function whatIf(plan, hours = WHAT_IF_HOURS) {
  const out = {};
  for (const h of hours) {
    out[h] = {};
    for (const d of plan.decisions) {
      if (!d.ended || d.kind === "close" || d.kind === "keep-active") continue;
      if (plan.now - d.lastActivity >= h * HOUR) out[h][d.project] = (out[h][d.project] ?? 0) + 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

const marks = (n) => Array.from({ length: n }, () => "?").join(",");
const bumpRevision = (h, key) => h.run("INSERT INTO thread_revision (key, n) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET n = n + 1", key);

/** Insert a row captured by `SELECT *` (column names come from the database itself): store.mjs `putRow`, which is not exported. */
function putRow(h, tbl, row, replace) {
  const cols = Object.keys(row);
  h.run(`INSERT OR ${replace ? "REPLACE" : "IGNORE"} INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...cols.map((c) => row[c]));
}

/**
 * Merge `from` into `to`, inside the caller's transaction: its messages, jobs, schedules, holds and links move, the rest of its rows go (all journalled), the id
 * leads to the target (`topic_replaced`, and every older replaced id that led to it). Mirrors resort.mjs `replaceUnit`.
 */
function mergeRows(h, j, { from, to, runId, at }) {
  const key = (r, cols) => Object.fromEntries(cols.map((c) => [c, r[c]]));
  for (const r of h.all("SELECT * FROM topic_message WHERE topic_id = ?", from)) {
    j("was", "topic_message", { key: key(r, ["session_id", "message_id"]), prior: { ...r }, to: { topic_id: to } });
    h.run("UPDATE topic_message SET topic_id = ? WHERE session_id = ? AND message_id = ?", to, r.session_id, r.message_id);
  }
  for (const r of h.all("SELECT * FROM topic_job WHERE topic_id = ?", from)) {
    j("was", "topic_job", { key: key(r, ["job_id"]), prior: { ...r }, to: { topic_id: to } });
    h.run("UPDATE topic_job SET topic_id = ? WHERE job_id = ?", to, r.job_id);
  }
  for (const r of h.all("SELECT * FROM topic_schedule WHERE topic_id = ?", from)) {
    j("was", "topic_schedule", { key: key(r, ["schedule_job_id"]), prior: { ...r }, to: { topic_id: to } });
    h.run("UPDATE topic_schedule SET topic_id = ? WHERE schedule_job_id = ?", to, r.schedule_job_id);
  }
  for (const r of h.all("SELECT * FROM topic_hold WHERE topic_id = ?", from)) {
    j("row", "topic_hold", { ...r });
    h.run("DELETE FROM topic_hold WHERE topic_id = ? AND source_ref = ?", from, r.source_ref);
    if (h.get("SELECT 1 AS x FROM topic_hold WHERE topic_id = ? AND source_ref = ?", to, r.source_ref)) continue;
    h.run("INSERT INTO topic_hold (topic_id, source_ref, kind, text, at) VALUES (?,?,?,?,?)", to, r.source_ref, r.kind, r.text, r.at);
    j("was", "topic_hold", { key: { topic_id: to, source_ref: r.source_ref }, prior: null });
  }
  for (const r of h.all("SELECT * FROM topic_link WHERE topic_id = ?", from)) {
    j("row", "topic_link", { ...r });
    h.run("DELETE FROM topic_link WHERE topic_id = ? AND url = ?", from, r.url);
    if (h.get("SELECT 1 AS x FROM topic_link WHERE topic_id = ? AND url = ?", to, r.url)) continue;
    h.run("INSERT INTO topic_link (topic_id, kind, url, label, source, observed_at) VALUES (?,?,?,?,?,?)", to, r.kind, r.url, r.label, r.source, r.observed_at);
    j("was", "topic_link", { key: { topic_id: to, url: r.url }, prior: null });
  }
  for (const t of ["topic_outcome", "topic_note", "topic_link_check"]) {
    for (const r of h.all(`SELECT * FROM ${t} WHERE topic_id = ?`, from)) j("row", t, { ...r });
    h.run(`DELETE FROM ${t} WHERE topic_id = ?`, from);
  }
  j("row", "topic", { ...h.get("SELECT * FROM topic WHERE id = ?", from) });
  h.run("DELETE FROM topic WHERE id = ?", from);
  // the id leads on; ids an earlier re-sort or cleanup replaced by this one now lead to the target too
  for (const r of h.all("SELECT * FROM topic_replaced WHERE new_id = ?", from)) {
    j("was", "topic_replaced", { key: { old_id: r.old_id }, prior: { ...r }, to: { new_id: to } });
    h.run("UPDATE topic_replaced SET new_id = ? WHERE old_id = ?", to, r.old_id);
  }
  const prior = h.get("SELECT * FROM topic_replaced WHERE old_id = ?", from);
  j("was", "topic_replaced", { key: { old_id: from }, prior: prior ? { ...prior } : null, to: { new_id: to } });
  h.run("INSERT INTO topic_replaced (old_id, new_id, run_id, at) VALUES (?,?,?,?) ON CONFLICT(old_id) DO UPDATE SET new_id=excluded.new_id, run_id=excluded.run_id, at=excluded.at", from, to, runId, at);
}

/** Close a topic the way outcome.mjs `closeSorted` does (no card, no model call): `setDone` kind quiet, `saveOutcome` from the note, seen when it is already old. */
function closeRows(h, j, { id, doneAt, now, seen = false }) {
  const t = h.get("SELECT * FROM topic WHERE id = ?", id);
  j("was", "topic", { key: { id }, prior: { ...t }, to: { done_at: doneAt, done_kind: "quiet" } });
  const o = h.get("SELECT * FROM topic_outcome WHERE topic_id = ?", id);
  j("was", "topic_outcome", { key: { topic_id: id }, prior: o ? { ...o } : null, to: { source: "box" } });
  const note = h.get("SELECT * FROM topic_note WHERE topic_id = ?", id);
  // liveStore.saveOutcome
  h.run(
    `INSERT INTO topic_outcome (topic_id, asked, conclusion, started_at, ended_at, links, posted_message_id, source) VALUES (?,?,?,?,?,?,NULL,?)
     ON CONFLICT(topic_id) DO UPDATE SET asked=excluded.asked, conclusion=excluded.conclusion, started_at=excluded.started_at, ended_at=excluded.ended_at, links=excluded.links, posted_message_id=NULL, source=excluded.source`,
    id, clip(note?.asked || t.title, 240), clip(note?.where_it_stood || "", 600), t.created_at, doneAt, "[]", "box",
  );
  // liveStore.setDone
  h.run("UPDATE topic SET done_at = ?, done_kind = ?, outcome_seen_at = NULL, updated_at = MAX(COALESCE(updated_at,0), ?) WHERE id = ?", doneAt, "quiet", doneAt, id);
  // liveStore.markSeen, as closeSorted calls it: a topic that went quiet over two days ago is already seen (Older)
  if (seen || doneAt <= now - OLDER_AFTER_MS) h.run("UPDATE topic SET outcome_seen_at = ? WHERE id = ? AND done_at IS NOT NULL AND outcome_seen_at IS NULL", doneAt, id);
}

/**
 * Write the plan: one transaction per conversation. Inside it every decision is checked again against the rows as they are now (a topic somebody touched, closed
 * or gave new work since the plan was made is skipped and listed). Makes the verified copy first.
 * @returns {{ runId: string, backup: string, applied: { merged: number, closed: number }, skipped: { topicId: string, why: string }[], failed: { threadKey: string, error: string }[] }}
 */
export async function applyPlan({ store, live, plan, runId, now }) {
  const backup = await createResort({ store, live, now: () => now }).backup({ toVersion: `cleanup-${runId}` });
  if (!backup.ok) throw new Error(`no verified copy of the store, nothing written: ${backup.reason}`);
  const out = { runId, backup: backup.path, applied: { merged: 0, closed: 0 }, skipped: [], failed: [] };
  // merges first (oldest duplicate first, so a chain lands on its final target), then the closes: a target that is closed first could not take what is merged into it
  const acts = plan.decisions.filter((d) => d.kind === "merge" || d.kind === "close").sort((a, b) => Number(a.kind === "close") - Number(b.kind === "close") || a.createdAt - b.createdAt);
  for (const threadKey of [...new Set(acts.map((d) => d.threadKey))]) {
    try {
      const r = store.write((h) => {
        const j = journalWriter(h, runId, threadKey);
        const res = { merged: 0, closed: 0, skipped: [] };
        for (const d of acts.filter((x) => x.threadKey === threadKey)) {
          const t = h.get("SELECT * FROM topic WHERE id = ?", d.topicId);
          const stale = !t ? "the topic is gone" : t.done_at != null ? "the topic is closed now" : touchedReason(h, t) ? `touched since the plan (${touchedReason(h, t)})` : null;
          if (stale) { res.skipped.push({ topicId: d.topicId, why: stale }); continue; }
          if (d.kind === "merge") {
            const target = h.get("SELECT * FROM topic WHERE id = ?", d.target);
            const jobsNow = h.get("SELECT count(*) AS n FROM topic_job WHERE topic_id = ?", d.topicId).n;
            const why = !target || target.done_at != null || target.thread_key !== threadKey ? "the target changed" : Number(jobsNow) !== d.jobs ? "the duplicate got other work since the plan" : null;
            if (why) { res.skipped.push({ topicId: d.topicId, why }); continue; }
            mergeRows(h, j, { from: d.topicId, to: d.target, runId, at: now });
            res.merged++;
          } else {
            const newest = h.get("SELECT max(at) AS m FROM topic_message WHERE topic_id = ?", d.topicId).m ?? 0;
            const linked = h.get("SELECT max(at) AS m FROM topic_job WHERE topic_id = ?", d.topicId).m ?? 0;
            if (Math.max(newest, linked, t.created_at ?? 0) > d.at) { res.skipped.push({ topicId: d.topicId, why: "new activity since the plan" }); continue; }
            closeRows(h, j, { id: d.topicId, doneAt: d.at, now, seen: d.leftover === true });
            res.closed++;
          }
        }
        j("run", "cleanup", { runId, at: now, quietMs: plan.quietMs, merged: res.merged, closed: res.closed });
        bumpRevision(h, threadKey);
        return res;
      });
      out.applied.merged += r.merged;
      out.applied.closed += r.closed;
      out.skipped.push(...r.skipped);
    } catch (e) {
      out.failed.push({ threadKey, error: String(e?.message ?? e) });
    }
  }
  live.flush();
  return out;
}

/**
 * Take a run back from its journal, one transaction per conversation. A deleted row comes back (never over a row that is there now); a moved or closed row goes
 * back only if it is still as the run left it (else it is listed in `kept`: somebody changed it since).
 */
export function undoCleanup({ store, runId, now = Date.now() }) {
  const entries = store.read((h) => h.all("SELECT * FROM topic_resort_journal WHERE run_id = ? ORDER BY seq DESC", runId));
  if (!entries.some((e) => e.op === "run")) throw new Error(`no cleanup run ${runId} in the journal`);
  if (entries.some((e) => e.op === "undone")) throw new Error(`cleanup run ${runId} was already undone`);
  const out = { runId, restored: 0, kept: [], threads: [] };
  const threadKeys = [...new Set(entries.map((e) => e.unit_key))];
  for (const threadKey of threadKeys) {
    store.write((h) => {
      for (const e of entries.filter((x) => x.unit_key === threadKey)) {
        const p = e.row == null ? null : JSON.parse(e.row);
        if (e.op === "row") {
          putRow(h, e.tbl, p, false);
          out.restored++;
        } else if (e.op === "was") {
          const where = Object.keys(p.key).map((c) => `"${c}" = ?`).join(" AND ");
          const cur = h.get(`SELECT * FROM "${e.tbl}" WHERE ${where}`, ...Object.values(p.key));
          const asLeft = p.to ? !!cur && Object.entries(p.to).every(([c, v]) => cur[c] === v) : !!cur; // a row made by the run: delete it if it is still there
          if (!asLeft) { out.kept.push({ tbl: e.tbl, key: p.key, why: "changed since the run" }); continue; }
          if (p.prior) putRow(h, e.tbl, p.prior, true);
          else h.run(`DELETE FROM "${e.tbl}" WHERE ${where}`, ...Object.values(p.key));
          out.restored++;
        }
      }
      bumpRevision(h, threadKey);
      h.run("INSERT INTO topic_resort_journal (run_id, unit_key, op, tbl, row) VALUES (?,?,?,?,?)", runId, threadKey, "undone", "cleanup", JSON.stringify({ at: now }));
    });
    out.threads.push(threadKey);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// move one job
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Move one job's link from the topic it is in to another open topic of the same conversation (the operator names both; the evidence is the operator's).
 * Nothing else moves: not the topic's messages, not its other jobs, not its title (a title change would make the topic "touched").
 * @returns {{ jobId: string, from: string, fromTitle: string, to: string, toTitle: string, threadKey: string, jobsLeft: number, jobsAfter: number }}
 */
export function planMoveJob({ store, live, jobId, toTopicId }) {
  live.ensure();
  const from = live.jobTopic(jobId);
  if (!from) throw new Error(`job ${jobId} is not linked to any topic`);
  const to = live.follow(toTopicId);
  const src = live.topic(from);
  const dest = live.topic(to);
  if (!dest) throw new Error(`there is no topic ${toTopicId}`);
  if (from === to) throw new Error(`job ${jobId} is already in ${to}`);
  if (src.threadKey !== dest.threadKey) throw new Error("the two topics are in different conversations");
  if (dest.doneAt != null) throw new Error("the target topic is closed (moving the job would reopen it)");
  return { jobId, from, fromTitle: src.title, to, toTitle: dest.title, threadKey: dest.threadKey, jobsLeft: live.jobsOfTopic(from).length - 1, jobsAfter: live.jobsOfTopic(to).length + 1 };
}

/** Write a planned move: verified copy first, then one transaction, journalled under the run id (undo with `undoCleanup`). */
export async function applyMoveJob({ store, live, move, runId, now }) {
  const backup = await createResort({ store, live, now: () => now }).backup({ toVersion: `cleanup-${runId}` });
  if (!backup.ok) throw new Error(`no verified copy of the store, nothing written: ${backup.reason}`);
  store.write((h) => {
    const j = journalWriter(h, runId, move.threadKey);
    const link = h.get("SELECT * FROM topic_job WHERE job_id = ?", move.jobId);
    const dest = h.get("SELECT * FROM topic WHERE id = ?", move.to);
    if (link?.topic_id !== move.from) throw new Error(`job ${move.jobId} is not in ${move.from} any more`);
    if (!dest || dest.done_at != null || dest.thread_key !== move.threadKey) throw new Error("the target topic changed since the plan");
    j("was", "topic_job", { key: { job_id: move.jobId }, prior: { ...link }, to: { topic_id: move.to } });
    h.run("UPDATE topic_job SET topic_id = ? WHERE job_id = ?", move.to, move.jobId);
    // liveStore.linkJob: the target is as new as the work it took
    const updated = Math.max(dest.updated_at ?? 0, link.at ?? 0);
    if (updated !== (dest.updated_at ?? 0)) {
      j("was", "topic", { key: { id: move.to }, prior: { ...dest }, to: { updated_at: updated } });
      h.run("UPDATE topic SET updated_at = ? WHERE id = ?", updated, move.to);
    }
    j("run", "cleanup", { runId, at: now, moveJob: move.jobId, from: move.from, to: move.to });
    bumpRevision(h, move.threadKey);
  });
  live.flush();
  return { runId, backup: backup.path };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// fingerprint and report
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** Tables an undo does not bring back byte for byte: revisions are counters, the journal is the undo's own record. */
const NOT_CONTENT = new Set(["thread_revision", "topic_resort_journal"]);

/** Row counts and a content checksum per table of a store file, opened read-only. */
export function fingerprint(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
    const out = {};
    for (const t of tables) {
      const rows = db.prepare(`SELECT * FROM "${t}"`).all().map((r) => JSON.stringify(r)).sort();
      out[t] = { n: rows.length, sha: createHash("sha256").update(rows.join("\n")).digest("hex").slice(0, 16), content: !NOT_CONTENT.has(t) };
    }
    return out;
  } finally {
    db.close();
  }
}
export const sameContent = (a, b) => Object.keys({ ...a, ...b }).filter((t) => (a[t] ?? b[t]).content).every((t) => a[t]?.n === b[t]?.n && a[t]?.sha === b[t]?.sha);
export const diffTables = (a, b) => Object.keys({ ...a, ...b }).filter((t) => (a[t] ?? b[t]).content && (a[t]?.n !== b[t]?.n || a[t]?.sha !== b[t]?.sha));

/** Open topics per project, read from the store file. */
export function openCounts(store) {
  const rows = store.read((h) => h.all("SELECT project_slug, created_by, count(*) AS n FROM topic WHERE done_at IS NULL GROUP BY 1, 2"));
  const out = {};
  for (const r of rows) {
    const p = (out[projectName(r.project_slug)] ??= { open: 0, handoff: 0 });
    p.open += Number(r.n);
    if (r.created_by === "handoff") p.handoff += Number(r.n);
  }
  return out;
}

/** The per-project table of a plan (what `--dry-run` prints, and what `--apply` was asked to do). */
export function summarize(plan) {
  const by = {};
  const row = (p) => (by[p] ??= { merge: 0, close: 0, "keep-active": 0, "keep-recent": 0, "keep-touched": 0, candidates: 0 });
  for (const d of plan.decisions) row(d.project)[d.kind]++;
  for (const c of plan.candidates) row(c.project).candidates++;
  return by;
}

export function renderReport({ plan, afterCounts, applied, whatIfTable, samples = 10 }) {
  const by = summarize(plan);
  const projects = [...new Set([...Object.keys(plan.before.open), ...Object.keys(by)])].sort();
  const L = [];
  L.push(`quiet window ${plan.quietMs / HOUR} h, clock ${stamp(plan.now)} UTC`);
  L.push("");
  L.push("project      open before (handoff) | open after | merged | closed | kept-active | kept-recent | kept-touched | candidates");
  for (const p of projects) {
    const r = by[p] ?? row0();
    const after = afterCounts ? String(afterCounts[p]?.open ?? 0).padStart(4) : "   -";
    L.push(`${p.padEnd(12)} ${String(plan.before.open[p] ?? 0).padStart(4)} (${String(plan.before.openHandoff[p] ?? 0).padStart(3)})          | ${after}       | ${String(r.merge).padStart(6)} | ${String(r.close).padStart(6)} | ${String(r["keep-active"]).padStart(11)} | ${String(r["keep-recent"]).padStart(11)} | ${String(r["keep-touched"]).padStart(12)} | ${r.candidates}`);
  }
  if (applied) L.push("", `applied: merged ${applied.applied.merged}, closed ${applied.applied.closed}; skipped ${applied.skipped.length}; failed ${applied.failed.length}; backup ${applied.backup}`);
  L.push("", "merges (duplicate title -> target title):");
  for (const d of plan.decisions.filter((x) => x.kind === "merge")) L.push(`  [${d.project}] ${JSON.stringify(d.title)} (${stamp(d.createdAt)}) -> ${JSON.stringify(d.targetTitle)} (${stamp(d.targetCreatedAt)}); ${d.jobs} job(s), ${d.messages} message(s)`);
  L.push("", "closed:");
  for (const d of plan.decisions.filter((x) => x.kind === "close")) L.push(`  [${d.project}] ${JSON.stringify(d.title)}: ${d.reason}`);
  L.push("", "kept because touched:");
  for (const d of plan.decisions.filter((x) => x.kind === "keep-touched")) L.push(`  [${d.project}] ${JSON.stringify(d.title)}: ${d.reason}`);
  L.push("", "candidates left alone:");
  for (const c of plan.candidates) L.push(c.kind === "merge-blocked" ? `  [${c.project}] ${JSON.stringify(c.title)}: merge blocked, ${c.reason}` : `  [${c.project}] ${c.kind} ${JSON.stringify(c.key)}: ${c.topics.map((t) => JSON.stringify(clip(t.title, 40))).join(" | ")}`);
  if (whatIfTable) {
    L.push("", "what a shorter quiet window would close (ended work, no merge):");
    for (const [h, per] of Object.entries(whatIfTable)) L.push(`  ${h} h: ${JSON.stringify(per)}`);
  }
  L.push("", `samples (first ${samples} merges, with evidence):`);
  for (const d of plan.decisions.filter((x) => x.kind === "merge").slice(0, samples)) {
    L.push(`  ${JSON.stringify(d.title)} -> ${JSON.stringify(d.targetTitle)}`);
    for (const e of d.evidence.slice(0, 3)) L.push(`      job ${e.jobId}: ${e.via.map((v) => `${v.via} ${v.detail}`).join("; ")}`);
  }
  return L.join("\n");
}
const row0 = () => ({ merge: 0, close: 0, "keep-active": 0, "keep-recent": 0, "keep-touched": 0, candidates: 0 });

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// command line
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export function parseArgs(argv) {
  const a = { mode: "dry-run", samples: 10 };
  const takes = new Set(["--store", "--requests", "--jobs", "--schedule", "--quiet-hours", "--now", "--run-id", "--report", "--samples", "--undo", "--move-job", "--to"]);
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--apply") a.mode = "apply";
    else if (k === "--dry-run") a.mode = "dry-run";
    else if (k === "--live") a.live = true;
    else if (k === "--schedule-leftovers") a.scheduleLeftovers = true;
    else if (k === "--json") a.json = true;
    else if (takes.has(k)) {
      const v = argv[++i];
      if (v == null) throw new Error(`${k} needs a value`);
      if (k === "--undo") { a.mode = "undo"; a.undo = v; } else if (k === "--move-job") a.moveJob = v; else a[k.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    } else throw new Error(`unknown option ${k}`);
  }
  return a;
}

export async function main(argv = process.argv.slice(2), io = { log: console.log }) {
  const a = parseArgs(argv);
  const home = join(homedir(), ".manta");
  const livePath = join(home, "topics", "state.sqlite");
  const storePath = a.store ?? livePath;
  if (a.mode !== "dry-run" && storePath === livePath && !a.live) throw new Error("this is the box's own topic store: pass --live to write to it (or --store <a copy>)");
  const now = a.now ? Number(a.now) : Date.now();
  const quietMs = a.quietHours ? Number(a.quietHours) * HOUR : QUIET_AFTER_MS;
  if (!Number.isFinite(now) || !Number.isFinite(quietMs) || quietMs <= 0) throw new Error("--now and --quiet-hours must be numbers (quiet hours above 0)");
  if (!existsSync(storePath)) throw new Error(`there is no topic store at ${storePath}`);
  const store = createTopicStore({ path: storePath, now: () => now });
  const live = createLiveStore({ store, now: () => now });
  try {
    if (a.mode === "undo") {
      const r = undoCleanup({ store, runId: a.undo, now });
      io.log(JSON.stringify(r, null, 2));
      return r;
    }
    if (a.moveJob) {
      if (!a.to) throw new Error("--move-job needs --to <topicId>");
      const move = planMoveJob({ store, live, jobId: a.moveJob, toTopicId: a.to });
      const applied = a.mode === "apply" ? await applyMoveJob({ store, live, move, runId: a.runId ?? `cleanup_move_${new Date(now).toISOString().replace(/\D/g, "").slice(0, 14)}`, now }) : null;
      io.log(JSON.stringify({ mode: a.mode, move, applied }, null, 2));
      return { move, applied };
    }
    const evidence = readEvidence({ requestsPath: a.requests ?? join(home, "requests", "state.sqlite"), jobsPath: a.jobs ?? join(home, "delegate-jobs.json"), schedulePath: a.schedule ?? join(home, "schedule.json") });
    try {
      const plan = planCleanup({ store, live, evidence, now, quietMs, scheduleLeftovers: a.scheduleLeftovers === true });
      let applied = null;
      if (a.mode === "apply") applied = await applyPlan({ store, live, plan, runId: a.runId ?? `cleanup_${new Date(now).toISOString().replace(/\D/g, "").slice(0, 14)}`, now });
      const report = { mode: a.mode, plan, whatIf: whatIf(plan), applied, after: applied ? openCounts(store) : null };
      if (a.report) writeFileSync(a.report, JSON.stringify(report, null, 2));
      io.log(a.json ? JSON.stringify(report, null, 2) : renderReport({ plan, afterCounts: report.after, applied, whatIfTable: report.whatIf, samples: Number(a.samples) }));
      if (applied?.failed.length) throw new Error(`${applied.failed.length} conversation(s) failed: ${applied.failed.map((f) => `${f.threadKey}: ${f.error}`).join("; ")}`);
      return report;
    } finally {
      evidence.close();
    }
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`topics-cleanup-handoff-dupes: ${e?.message ?? e}`);
    process.exit(1);
  });
}
