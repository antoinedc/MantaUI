#!/usr/bin/env node
// join-cases-extract.mjs — step 1 of the hand-off join check's replay gate (spec docs/superpowers/specs/2026-12-12-hand-off-topics-join-open-topic.md §7.3).
// For every hand-off topic made on one day it writes what the join check WOULD have been shown: the launching message, the request title and the
// project chat's open topics at that moment. The output holds PRIVATE chat text: it is refused inside this repository and must stay out of it. The
// committed fixture (src/server/topics/fixtures/joinCases.json) is a hand-written, generic rewrite of these cases (see the README next to it).
//
//   node scripts/topics/join-cases-extract.mjs --state <topics state.sqlite COPY> --db <opencode-v2.db> --out <private file.json>
//        [--day 2026-12-11] [--jobs <delegate-jobs.json copy>] [--requests <requests state.sqlite copy>]
//
// Every input is opened read-only; take copies of the live stores first (a topics store copy made BEFORE any re-sort, `state.sqlite.pre-resort-*`, is the
// state the floor actually saw). A day is a UTC day.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { JOIN_MAX_CANDIDATES } from "../../src/server/topics/joinCheck.mjs";
import { requestTitleOfChild, requestTitleOfMessage } from "../../src/server/topics/requestFacts.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const statePath = arg("state", "");
const dbPath = arg("db", "");
const outPath = arg("out", "");
const day = arg("day", "2026-12-11");
const jobsPath = arg("jobs", "");
const requestsPath = arg("requests", "");
if (!statePath || !dbPath || !outPath) {
  console.error("usage: node scripts/topics/join-cases-extract.mjs --state <copy> --db <opencode db> --out <file outside the repo> [--day YYYY-MM-DD] [--jobs <copy>] [--requests <copy>]");
  process.exit(2);
}
const rel = relative(REPO, resolve(outPath));
if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
  console.error(`refusing to write ${outPath}: it is inside the repository and holds private chat text`);
  process.exit(2);
}

const state = new DatabaseSync(statePath, { readOnly: true });
const oc = new DatabaseSync(dbPath, { readOnly: true });
const dayStart = Date.parse(`${day}T00:00:00Z`);
const dayEnd = dayStart + 24 * 3600_000;
const jobs = jobsPath && existsSync(jobsPath) ? JSON.parse(readFileSync(jobsPath, "utf8")) : [];
const jobList = Array.isArray(jobs) ? jobs : Object.values(jobs.jobs ?? jobs);
const childOfJob = new Map(jobList.map((j) => [j.id, j.childSessionID]));

const handoffs = state
  .prepare(
    `SELECT t.id, t.project_slug, t.thread_key, t.title, t.created_at, m.session_id, m.message_id
     FROM topic t JOIN topic_message m ON m.topic_id = t.id AND m.reason = 'handoff'
     WHERE t.created_by = 'handoff' AND t.created_at >= ? AND t.created_at < ? ORDER BY t.created_at, t.id`,
  )
  .all(dayStart, dayEnd);

/** A topic's newest real activity (message, linked job, creation) — the floor lists open topics by it. */
const activityAt = state.prepare(
  `SELECT MAX(a) AS at FROM (SELECT created_at AS a FROM topic WHERE id = @id UNION ALL SELECT MAX(at) FROM topic_message WHERE topic_id = @id AND at <= @t UNION ALL SELECT MAX(at) FROM topic_job WHERE topic_id = @id AND at <= @t)`,
);
const cases = [];
for (const h of handoffs) {
  const t = h.created_at;
  const topics = state.prepare("SELECT id, title, created_at, done_at FROM topic WHERE thread_key = ? AND created_at < ? AND (done_at IS NULL OR done_at > ?)").all(h.thread_key, t, t);
  const candidates = topics
    .map((c) => ({
      id: c.id,
      title: c.title,
      asked: state.prepare("SELECT asked FROM topic_note WHERE topic_id = ?").get(c.id)?.asked ?? "",
      at: Number(activityAt.get({ id: c.id, t })?.at ?? c.created_at),
    }))
    .sort((a, b) => b.at - a.at)
    .slice(0, JOIN_MAX_CANDIDATES);
  const textQ = (where) => `SELECT substr(json_extract(data, '$.text'), 1, 600) AS text FROM session_message WHERE ${where} AND id = ? AND type = 'user'`;
  // the message can sit in another part of the same hand-off chain than the session the topic remembers: look in that one first, then by id alone
  let row = oc.prepare(textQ("session_id = ?")).get(h.session_id, h.message_id);
  const inOtherSession = !row;
  row ??= oc.prepare(textQ("1 = 1")).get(h.message_id);
  const jobIds = state.prepare("SELECT job_id FROM topic_job WHERE topic_id = ? ORDER BY at").all(h.id).map((r) => r.job_id);
  let requestTitle = null;
  if (requestsPath) {
    for (const id of jobIds) {
      const child = childOfJob.get(id);
      requestTitle = child ? requestTitleOfChild(child, { path: requestsPath }) : null;
      if (requestTitle) break;
    }
    requestTitle ??= requestTitleOfMessage(h.message_id, { path: requestsPath });
  }
  cases.push({
    n: cases.length + 1,
    at: t,
    project: h.project_slug,
    thread: h.thread_key,
    handoffTopic: h.id,
    handoffTitle: h.title,
    messageId: h.message_id,
    message: row?.text ?? null,
    messageInOtherSession: inOtherSession && Boolean(row),
    requestTitle,
    jobs: jobIds.length,
    candidates,
  });
}
writeFileSync(outPath, `${JSON.stringify({ day, extractedAt: new Date().toISOString(), cases }, null, 1)}\n`, { mode: 0o600 });
console.error(`${cases.length} cases written to ${outPath} (${cases.filter((c) => !c.message).length} without a message text, ${cases.filter((c) => !c.candidates.length).length} with no open topic)`);
