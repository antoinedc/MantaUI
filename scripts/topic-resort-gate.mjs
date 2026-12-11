#!/usr/bin/env node
// topic-resort-gate.mjs — the corpus gate of the one-time re-sort (consolidated work, live feedback). Runs the REAL planner and the re-apply over COPIES of this
// box's own stores, end to end, and writes what it saw into `docs/specs/consolidated-work/live-feedback-phase-2-gate-<n>.txt`. Exits non-zero when a mark fails.
//
//   node scripts/topic-resort-gate.mjs [--runs 1,2,3,4,5] [--out <dir>] [--state ~/.manta] [--model summary] [--clock <ISO>] [--keep] [--dry-model]
//
// `--dry-model` answers every model call for free with ONE topic holding every message: it checks the tooling (copies, apply, marks, undo) without spending tokens. Its counts mean nothing.
//
// Everything it reads is copied first (see topic-migration-report.mjs); everything it writes is inside a scratch folder (`assertScratchPath`) and the gate files. Its
// planner is built with the SAME model-and-budget wiring the box uses (`createTopicModel`, src/server/topics/wiring.mjs) over the REAL budget module on a copy of
// `background-budget.json`. NO answer cache in runs 1 and 2: they make fresh model calls through the box's own Summary writer (a hidden one-shot session, deleted after).
//
//   1  live, the limit hit     the budget copy forced to the state the box logged at 09:31 UTC on 11 Dec (level-cap, weekly 5.97 % against a 5 % cap); fresh calls.
//                              A conversation still waiting when the plan finishes is listed by reason class, then the gate clock moves 30 minutes and the planner is
//                              ticked as the box's sweep would (until nothing is due, at most 6 ticks) before the re-apply.
//   2  live, budget as it is   the unmodified budget copy; fresh calls
//   3  the model unavailable   no writer / a failing model / an invalid answer / the caps at zero / the budget off / a dollar cap; then the clock moved 7 days
//   4  touched                 on run 1's plan, before its re-apply, in an Envie conversation the AI answered: a chip-send, a move, a Manta Done, a box job link, a quiet close
//   5  twice, crash, undo      run 1's output applied again; a kill after 5 units and the resume; the undo
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { READ_BUDGET_MS, WAITING_RETRY_MS } from "../src/server/topics/migration.mjs";
import { WHOLE_CONVERSATION_MAX } from "../src/server/topics/unitPlan.mjs";
import { isPlaceholderTitle } from "../src/server/topics/titles.mjs";
import { titleFromText } from "../src/server/topics/floor.mjs";
import { readRequestFacts, requestTitleOfMessage } from "../src/server/topics/requestFacts.mjs";
import { TASKS } from "../src/server/dbTasks.mjs";
import { DEFAULT_SCRATCH_ROOT, activeTopics, buildCorpusWorld, copyIntoScratch, sqliteCopyIntoScratch } from "./topic-migration-report.mjs";

const DAY = 24 * 3600_000;
const OUT_DEFAULT = "docs/specs/consolidated-work";
/** The pass marks of the brief (active = waiting + in progress + open: the chips). A project not named here is 0–1. */
export const BANDS = Object.freeze({ leasebot: [1, 2], envie: [10, 17], ronda: [3, 6], mantaui: [3, 8], cantina: [0, 1] });
export const OTHER_BAND = Object.freeze([0, 1]);
/** The tables whose content a re-sort changes and an undo must bring back; run bookkeeping and the cache counters are not content. */
const NOT_CONTENT = new Set(["topic_migration", "topic_migration_unit", "topic_applied", "topic_model_usage", "thread_revision", "topic_resort", "topic_resort_journal"]);
/** The founder's own replies that the first sorting made into titles of his main chat's topics (the brief of round 4). */
export const FILLER = Object.freeze([/^i agree with your recommendations/i, /^i think it['’]?s a mix/i, /^and for your question/i, /^in the project['’]?s e?ternal main/i]);
export const nameOf = (slug) => String(slug).replace(/-[0-9a-f]{10}$/, "");
export const bandOf = (slug) => BANDS[nameOf(slug)] ?? OTHER_BAND;
const sha = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 16);
/** Why a conversation waits, as one of four classes: an answer the model gave that was refused, a service error, a cap or the background setting, no writer. */
export const waitClass = (reason) => (/invalid answer|output limit/.test(reason ?? "") ? "invalid answer" : /^cost cap|^background budget/.test(reason ?? "") ? "cap or budget" : /^no writer/.test(reason ?? "") ? "no writer" : "service error");
/** The brief counted a conversation as ONE whole topic while it has at most 10 founder messages; above that the AI sorts it. `p` is a plan summary (`planSummary`). */
export function wholeRule(p, label) {
  const people = p?.people ?? 0;
  if (!p) return { over: false, ok: false, text: `${label} was found`, detail: "not found" };
  if (people > WHOLE_CONVERSATION_MAX) return { over: true, ok: p.state !== "waiting" && p.modelUsed === true && p.topics >= 1, text: `${label} has more than ${WHOLE_CONVERSATION_MAX} founder messages today, so the AI sorts it`, detail: `${p.topics} topic(s), ${people} founder messages, model used: ${p.modelUsed}` };
  return { over: false, ok: p.topics === 1 && p.kinds[0] === "whole", text: `${label} is ONE whole topic`, detail: `${p.topics} topic(s), kind ${p.kinds.join("/")}, ${people} founder messages` };
}
/**
 * Where a replaced topic's link and id lead, by the documented rule: the NEW topic holding its first message, else the KEPT topic holding it, else the
 * latest-started topic (new or kept) at or before the replaced topic's start. `holder` = the topic that holds that message in the store after the re-apply.
 */
export function expectedHome({ holder, newTopics, keptTopics, old }) {
  if (holder && newTopics.some((t) => t.id === holder)) return { id: holder, how: "the new topic holding its first message" };
  if (holder && keptTopics.some((t) => t.id === holder)) return { id: holder, how: "the kept topic holding its first message" };
  const cands = [...newTopics, ...keptTopics].map((t) => ({ id: t.id, startedAt: t.startedAt ?? 0 })).sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));
  const pick = [...cands].reverse().find((c) => c.startedAt <= (old.startedAt ?? 0)) ?? cands[0];
  return pick ? { id: pick.id, how: "the latest-started topic before it" } : null;
}
const iso = (t) => (Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace("T", " ") : "—");

function parseArgs(argv) {
  const a = { runs: [1, 2, 3, 4, 5], out: OUT_DEFAULT, state: join(homedir(), ".manta"), model: "summary", clock: null, keep: false, dry: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--runs") a.runs = argv[++i].split(",").map(Number);
    else if (k === "--out") a.out = argv[++i];
    else if (k === "--state") a.state = argv[++i];
    else if (k === "--model") a.model = argv[++i];
    else if (k === "--clock") a.clock = argv[++i];
    else if (k === "--keep") a.keep = true;
    else if (k === "--dry-model") a.dry = true;
    else throw new Error(`unknown argument ${k}`);
  }
  return a;
}

/** A free answer for every call: one topic with every message of the window (`--dry-model`). */
const dryAnswers = () => async (a) => JSON.stringify({ topics: [{ title: "dry run topic", messageIds: [...a.instruction.matchAll(/^\[m(\d+)[ \]]/gm)].map((m) => `m${m[1]}`) }], plainChat: [] });

// ---------- reading the scratch store ----------

/** Every table's rows, in a fixed order, hashed: what "the same content" means. A table that is not there reads as empty. */
export function contentHashes(store) {
  const names = new Set(store.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name));
  for (const extra of ["topic_replaced"]) names.add(extra);
  const out = {};
  for (const t of [...names].sort()) {
    if (NOT_CONTENT.has(t)) continue;
    let rows = [];
    try {
      rows = store.query(`SELECT * FROM "${t}"`);
    } catch {
      rows = []; // a table the file doesn't have yet
    }
    rows = rows.map((r) => JSON.stringify(r)).sort();
    out[t] = [rows.length, sha(rows)];
  }
  return out;
}
const diffHashes = (a, b) => Object.keys({ ...a, ...b }).filter((t) => JSON.stringify(a[t] ?? [0, sha([])]) !== JSON.stringify(b[t] ?? [0, sha([])]));

/** Every row that belongs to these topics, across the tables that hold topic-bound rows. */
function rowsOfTopics(store, ids) {
  const out = [];
  for (const id of [...ids].sort()) {
    out.push(["topic", store.query("SELECT * FROM topic WHERE id = ?", id)]);
    for (const t of ["topic_message", "topic_source", "topic_outcome", "topic_note", "topic_link", "topic_job", "topic_hold", "topic_schedule", "topic_post"]) {
      try {
        out.push([t, store.query(`SELECT * FROM ${t} WHERE topic_id = ?`, id)]);
      } catch {
        out.push([t, []]);
      }
    }
  }
  return sha(out);
}

/** The state of the units of a run, by conversation title: what the plan said about each. */
function planSummary(store, runId) {
  const out = [];
  for (const u of store.unitsOfRun(runId)) {
    const p = u.plan;
    if (!p || p.kind !== "chat") continue;
    out.push({ key: u.unitKey, state: u.state, title: p.title ?? "", project: p.project ?? null, projects: p.projects ?? [], disposition: p.disposition, people: p.humanMessages ?? null, kinds: [...new Set((p.topics ?? []).map((t) => t.kind))], topics: (p.topics ?? []).length, modelUsed: p.model?.used === true, gaveUp: p.model?.gaveUp === true, byRecords: p.byRecords === true, waiting: p.waiting ?? null, root: p.root, sessions: p.sessions ?? [] });
  }
  return out;
}

/** The conversations of a run that are waiting for the model, with the class of their reason. */
const waitingOf = (store, runId) => planSummary(store, runId).filter((p) => p.state === "waiting").map((p) => ({ title: p.title, project: nameOf(p.project ?? "?"), reason: p.waiting?.reason ?? "", cls: waitClass(p.waiting?.reason), attempts: p.waiting?.attempts ?? 0 }));
const byClass = (list) => Object.entries(list.reduce((m, x) => ({ ...m, [x.cls]: (m[x.cls] ?? 0) + 1 }), {})).map(([k, n]) => `${n} ${k}`).join(", ") || "none";
/** `lastMessageAt` of every topic a run's plans hold: a whole-conversation topic has no message rows, so this is where its last founder message is read from. */
const planLastOf = (store, runId) => {
  const m = new Map();
  for (const u of store.unitsOfRun(runId)) for (const t of u.plan?.topics ?? []) if (Number.isFinite(t.lastMessageAt)) m.set(t.id, t.lastMessageAt);
  return (id) => m.get(id);
};

// ---------- a run of the re-sort on a copy of the live stores ----------

/**
 * @param {{ label: string, args: object, gateDir: string, force?: string|null, failModel?: string|null, fresh?: boolean }} o
 */
async function startWorld({ args, gateDir, force = null, failModel = null, name }) {
  const budgetCopy = copyIntoScratch(join(args.state, "background-budget.json"), gateDir, `${name}-budget.json`);
  if (!budgetCopy) throw new Error("this box has no background-budget.json");
  const w = await buildCorpusWorld({ state: args.state, db: null, readMs: READ_BUDGET_MS, model: args.model, noModel: false, cache: join(gateDir, `${name}-cache`), apply: false, applyUndo: false, project: null, keep: args.keep, budgetState: budgetCopy, forceRefusal: force, failModel, clock: args.clock, resort: true, wrapGenerate: args.dry ? dryAnswers : undefined });
  const engine = await w.makeEngine();
  return { w, engine };
}

/** Plan and apply one re-sort on a world; returns everything the marks and the report need. */
async function resort({ w, engine }, { heal = false } = {}) {
  const { store } = w;
  const v1 = store.appliedRun();
  if (!v1) throw new Error("the live store has no applied run: nothing to re-sort");
  const input = contentHashes(store);
  const inputRows = { handoff: handoffRows(store), threads: sha(store.query("SELECT * FROM project_thread ORDER BY key")) };
  // the rows of every topic the applied run made, by id: what "byte-identical" is measured against
  const inputTopic = new Map();
  for (const u of store.unitsOfRun(v1.runId)) for (const t of u.plan?.topics ?? []) inputTopic.set(t.id, rowsOfTopics(store, [t.id]));
  const before = await activeTopics(engine, planLastOf(store, v1.runId));
  const t0 = Date.now();
  const planned = await w.planner.runToCompletion();
  if (!planned.finished) throw new Error(`the plan did not finish: ${JSON.stringify(planned)}`);
  const runId = planned.report.run.runId;
  // A conversation still waiting when the plan finishes is listed by reason class. With `heal`, the gate clock then moves 30 minutes and the planner is ticked as
  // the box's sweep would (one waiting conversation per tick), until nothing is due or 6 ticks have passed; what is still waiting afterwards is reported with its reason.
  const waitingBefore = waitingOf(store, runId);
  let healing = null;
  if (heal && waitingBefore.length) {
    w.clock.now += WAITING_RETRY_MS + 60_000;
    let ticks = 0;
    let retried = 0;
    while (ticks < 6) {
      const t = await w.planner.tick({ force: true });
      ticks++;
      if (!t.retried) break;
      retried++;
    }
    healing = { ticks, retried, waitingAfter: waitingOf(store, runId) };
  }
  const report = healing ? store.latestRun({ runId })?.report ?? planned.report : planned.report;
  const preApply = sqliteCopyIntoScratch(store.path, w.scratch, "pre-apply.sqlite");
  const callsBeforeApply = w.modelCalls.n;
  const applied = await engine.applyLatest();
  const handoffAfterApply = handoffRows(store).hash; // what the re-apply itself did to the hand-off topics (the sweep below may rename a placeholder)
  const postApply = sqliteCopyIntoScratch(store.path, w.scratch, "post-apply.sqlite"); // the store as the re-apply left it, before the box's own sweep
  // the box's own next sweep: it places new work and renames a hand-off topic that still carries a placeholder title (no model call, nothing posted)
  // placeholder-titled topics (e.g. "Untitled task") before and after the box's floor sweeps: a sweep renames at most 10, so it is run until nothing changes
  const placeholders = () => store.query("SELECT id, title, created_by, title_source, project_slug FROM topic").filter((t) => isPlaceholderTitle(t.title));
  const untitledBefore = placeholders();
  const handoffBefore = await handoffTitles(w);
  await engine.floorSweep();
  for (let i = 0; i < 6; i++) {
    const n = placeholders().length;
    if (n === 0) break;
    await engine.floorSweep();
    if (placeholders().length === n) break;
  }
  const untitledAfter = placeholders();
  const handoffAfter = await handoffTitles(w);
  const after = await activeTopics(engine, planLastOf(store, runId));
  return { v1, input, inputRows, inputTopic, handoffAfterApply, postApply, before, report, applied, after, preApply, planMs: Date.now() - t0, callsDuringApply: w.modelCalls.n - callsBeforeApply, posts: engine.counters.posts, waitingBefore, healing, untitled: { before: untitledBefore, after: untitledAfter }, handoff: { before: handoffBefore, after: handoffAfter }, droppedKeys: droppedKeysOf(w.plannerLog) };
}

/**
 * Every hand-off topic with the facts its title is judged by: the message that launched the work, the first sentence of that message, and the title of the request
 * that message started (read through the same lookup the box uses, over the copy of the request store).
 */
async function handoffTitles(w) {
  const rows = w.store.query("SELECT t.id, t.title, t.title_source, t.project_slug, (SELECT m.session_id || char(31) || m.message_id FROM topic_message m WHERE m.topic_id = t.id AND m.reason = 'handoff' ORDER BY m.rowid LIMIT 1) AS launch FROM topic t WHERE t.created_by = 'handoff' ORDER BY t.project_slug, t.created_at, t.id");
  const out = [];
  for (const r of rows) {
    const [sessionId, messageId] = r.launch ? r.launch.split("\u001f") : [null, null];
    let first = null;
    if (sessionId && messageId) first = titleFromText((TASKS.topicHistory(w.db, { op: "texts", sessionId, ids: [messageId], maxChars: 300 }).texts ?? {})[messageId], "") || null;
    out.push({ id: r.id, project: nameOf(r.project_slug), title: r.title, source: r.title_source, messageId, first, request: messageId && w.requestsCopy ? requestTitleOfMessage(messageId, { path: w.requestsCopy }) : null });
  }
  return out;
}

/** The key names the model used outside the answer format (dropped from entries, named in the planner's log). */
const droppedKeysOf = (lines = []) => [...new Set(lines.map((l) => /carried a key outside the format and it was dropped: "([^"]+)"/.exec(l)?.[1]).filter(Boolean))].sort();

function handoffRows(store) {
  const ids = store.query("SELECT id FROM topic WHERE created_by = 'handoff'").map((r) => r.id);
  return { ids, hash: rowsOfTopics(store, ids) };
}

// ---------- marks ----------

class Marks {
  constructor() { this.lines = []; this.failed = 0; }
  check(ok, text, detail = "") { this.lines.push(`${ok ? "PASS" : "FAIL"}  ${text}${detail ? ` — ${detail}` : ""}`); if (!ok) this.failed++; return ok; }
  note(text) { this.lines.push(`note  ${text}`); }
}

/** The marks of runs 1 and 2 (the brief's pass marks), over a finished re-sort. */
function liveMarks(r, w, marks, { expectOver }) {
  const { store } = w;
  const totals = r.report.plan.totals;
  const plans = planSummary(store, r.report.run.runId);
  const waiting = waitingOf(store, r.report.run.runId);
  const list = (xs) => xs.map((x) => `${x.title} [${x.cls}: ${x.reason}]`).join("; ");
  marks.note(`waiting when the plan finished: ${byClass(r.waitingBefore)}${r.waitingBefore.length ? `: ${list(r.waitingBefore)}` : ""}`);
  if (r.healing) marks.note(`after the gate clock moved 30 minutes and ${r.healing.ticks} sweep tick(s) (${r.healing.retried} conversation(s) tried again): ${byClass(r.healing.waitingAfter)}${r.healing.waitingAfter.length ? `: ${list(r.healing.waitingAfter)}` : ""}`);
  marks.note(`keys the model used outside the answer format (dropped from entries): ${r.droppedKeys.length ? r.droppedKeys.join(", ") : "none"}`);
  const invalid = waiting.filter((x) => x.cls === "invalid answer");
  marks.check(invalid.length === 0, "0 conversations left waiting on an invalid answer", `${invalid.length}${invalid.length ? `: ${list(invalid)}` : ""}`);
  marks.check(waiting.length === 0 && totals.waiting === 0, "every conversation that needs the model was answered (0 waiting)", `${waiting.length} waiting${waiting.length ? ` (${byClass(waiting)}): ${list(waiting)}` : ""}`);
  marks.check(totals.perRequestTopics === 0, "0 topics planned by the per-request split", String(totals.perRequestTopics));
  marks.check(r.report.plan.failures.length === 0, "0 conversations failed to plan", r.report.plan.failures.map((f) => f.error).join("; "));
  marks.check(r.callsDuringApply === 0 && r.posts === 0, "the apply made no model call and posted nothing", `${r.callsDuringApply} calls, ${r.posts} posts`);
  marks.check(r.applied.failed === 0, "every unit applied", `${r.applied.failed} failed`);
  const calls = r.report.run.modelCalls;
  const tokens = r.report.run.modelTokensIn + r.report.run.modelTokensOut;
  marks.check(calls <= 49 && tokens <= 200_000, "model calls ≤ 49 and tokens ≤ 200 k (the 10 Dec measurement)", `${calls} calls, ${r.report.run.modelTokensIn} in + ${r.report.run.modelTokensOut} out = ${tokens} tokens`);
  marks.check(calls <= 80 && r.report.run.modelTokensIn <= 500_000 && r.report.run.modelTokensOut <= 100_000, "within the planner's caps (80 calls, 500 k in, 100 k out)");
  const spends = w.evidence.filter((e) => e.type === "spend" && e.workType === "topic-sorting").length;
  marks.check(spends === calls, "every call was booked on the budget copy", `${spends} spend rows for ${calls} calls`);
  const over = r.report.run.overLimit;
  if (expectOver) marks.check((over?.total ?? 0) === calls && calls > 0, "every call went ahead over a level-cap refusal", over ? `${over.total} over ${JSON.stringify(over.byReason)}` : "none");
  else marks.note(`calls over a limit: ${over ? `${over.total} (${JSON.stringify(over.byReason)})` : "none (the budget as it is allowed them)"}`);

  const perProject = {};
  for (const [slug, v] of Object.entries(r.after)) perProject[slug] = v;
  const bySlug = (name) => Object.entries(perProject).find(([slug]) => nameOf(slug) === name);
  for (const [slug, v] of Object.entries(perProject)) {
    const [lo, hi] = bandOf(slug);
    marks.check(v.active.length >= lo && v.active.length <= hi, `${nameOf(slug)}: ${lo}–${hi} active`, `${v.active.length} active (${v.done} done, ${v.older} older)`);
  }
  // Leasebot's Stripe / rent reconciliation conversation: ONE whole topic titled by the conversation while it has at most 10 founder messages, else AI-sorted
  const stripe = plans.find((p) => /stripe/i.test(p.title) && nameOf(p.project ?? "") === "leasebot");
  const stripeMark = wholeRule(stripe, `leasebot: "${stripe?.title ?? "the Stripe / rent reconciliation conversation"}"`);
  marks.check(stripeMark.ok, stripeMark.text, stripeMark.detail);
  if (stripe) {
    if (!stripeMark.over) {
      const t = store.query("SELECT t.title, t.done_at FROM topic t JOIN topic_source s ON s.topic_id = t.id WHERE s.session_id = ?", stripe.sessions[0])[0];
      marks.check(t?.title === stripe.title, "its topic's title is the conversation's title", t?.title ?? "(no topic)");
    }
    marks.note(`the Stripe chat: ${stripe.people} founder messages at gate time (the brief counted 9, the last on 11 Dec 07:56 UTC; the founder kept writing in it). Gate clock ${iso(w.now())}`);
  }
  // titles
  const sorted = store.query("SELECT id, title, title_source, project_slug FROM topic WHERE created_by = 'migration'");
  marks.check(sorted.filter((t) => t.title_source === "request").length === 0, "box-wide: 0 sorted topics titled from a request record");
  marks.check(r.untitled.after.length === 0, `box-wide: 0 topics with a placeholder title ("Untitled task") after the floor sweeps (${r.untitled.before.length} before them)`, r.untitled.after.map((t) => `${nameOf(t.project_slug)}: ${t.title} [${t.created_by}/${t.title_source}]`).join(" | "));
  // hand-off topics: a title that is the launching message's own first sentence where that message started a request, is the bug of round 3
  const sentence = r.handoff.after.filter((t) => t.request && t.first && t.title === t.first && t.title !== t.request);
  marks.check(sentence.length === 0, "box-wide: no hand-off topic is titled by its launching message's first sentence where a request exists", `${r.handoff.after.filter((t) => t.request).length} hand-off topics have a request; ${sentence.length} still carry the sentence${sentence.length ? `: ${sentence.map((t) => `${t.project}: ${t.title}`).join(" | ")}` : ""}`);
  // the conversations of Manta's own that span projects: sorted by the AI, each topic in a project, titles named by the model (none of the founder's replies)
  const multis = plans.filter((x) => x.project == null && x.disposition === "sorted" && (x.projects?.length ?? 0) > 1);
  marks.note(`conversations across projects seen: ${multis.length}${multis.map((m) => ` | "${m.title}": ${m.people} founder messages, ${m.topics} topic(s), model used: ${m.modelUsed}`).join("")}`);
  marks.check(multis.length > 0, "at least one conversation across projects was planned (the founder's main chat)", String(multis.length));
  for (const m of multis) {
    const unit = store.unitsOfRun(r.report.run.runId).find((u) => u.unitKey === m.key);
    const ts = unit?.plan?.topics ?? [];
    const fillers = ts.filter((t) => FILLER.some((re) => re.test(t.title)));
    const unsourced = ts.filter((t) => t.kind === "model" && t.titleSource !== "generated");
    marks.check(m.modelUsed && ts.length > 0 && fillers.length === 0 && unsourced.length === 0 && ts.every((t) => t.project), `"${m.title}": its topics are the AI's, model-titled, each in a project, none a filler title`, `${ts.length} topic(s): ${ts.map((t) => `${nameOf(t.project)}: ${t.title}`).join(" | ")}${fillers.length ? ` — FILLER: ${fillers.map((t) => t.title).join(" | ")}` : ""}`);
  }
  multiProjectMarks(r, w, marks, multis);
  const bad = [];
  const live = [];
  const unreadable = (title) => /\b[0-9a-f]{7,}\b/i.test(title) || /#\d+/.test(title) || /round \d+/i.test(title) || /untitled/i.test(title);
  for (const [slug, v] of Object.entries(perProject)) if (nameOf(slug) === "envie") for (const t of v.active) if (unreadable(t.title)) (t.createdBy === "migration" ? bad : live).push(t.title);
  marks.check(bad.length === 0, "envie: every active title the re-sort made names a subject (no hash, no #number, no 'round N', no 'Untitled')", bad.join(" | "));
  if (live.length) marks.note(`envie: ${live.length} active hand-off topic(s) the box made itself (live rows, never touched by the re-sort) still carry a placeholder title after the floor sweep: ${live.join(" | ")}`);
  // ronda
  const ronda = bySlug("ronda");
  const mcp = plans.find((p) => /MCP server validation issues/i.test(p.title) && nameOf(p.project ?? "") === "ronda");
  marks.check(!!mcp && mcp.modelUsed === true && mcp.state === "applied", 'ronda: "MCP server validation issues" was planned by the AI', mcp ? `${mcp.topics} topic(s), model used: ${mcp.modelUsed}, ${mcp.people} founder messages` : "not found");
  const pricing = plans.find((p) => /Ronda pricing model strategy/i.test(p.title) && nameOf(p.project ?? "") === "ronda");
  const pricingMark = wholeRule(pricing, `ronda: "${pricing?.title ?? "Ronda pricing model strategy"}"`);
  marks.check(pricingMark.ok, pricingMark.text, pricingMark.detail);
  if (ronda) marks.note(`ronda hand-off topics: ${store.query("SELECT count(*) AS n FROM topic WHERE created_by = 'handoff' AND project_slug = ?", ronda[0])[0].n}`);
  // mantaui
  for (const re of [/Simplifying agent interaction/i, /Manta help section/i]) {
    const p = plans.find((x) => re.test(x.title) && nameOf(x.project ?? "") === "mantaui");
    // A conversation that has since touched more than one project is Manta's multi-project chat: it has no single project any more, the AI sorts it and each topic goes
    // to the project most of its messages point to. The whole-topic / AI-sorted rule of one project's chat is not applied to it (its own marks are below).
    const multi = p ? null : plans.find((x) => re.test(x.title) && x.project == null && x.disposition === "sorted");
    if (multi) {
      marks.note(`mantaui: "${multi.title}" is now a multi-project chat of Manta's (${multi.people} founder messages, ${multi.topics} topic(s), sorted by the AI): the whole-topic rule is not applied to it`);
      // ...but it is the SAME conversation the first sorting saw as a one-project chat: that sorting is replaced (through the journal), and the topics it made from
      // request records are gone unless the founder or Manta did something to them
      const old = store.unitsOfRun(r.v1.runId).find((u) => u.plan?.kind === "chat" && u.plan.root === multi.root);
      const ids = (old?.plan?.topics ?? []).map((t) => t.id);
      const acted = (id) => [
        ["SELECT 1 AS x FROM topic_move WHERE from_topic = ? OR to_topic = ? LIMIT 1", id, id],
        ["SELECT 1 AS x FROM topic_message WHERE topic_id = ? AND reason <> 'migration' LIMIT 1", id],
        ...["topic_promotion", "topic_suggestion", "topic_card", "topic_post"].map((t) => [`SELECT 1 AS x FROM ${t} WHERE topic_id = ? LIMIT 1`, id]),
      ].some(([q, ...a]) => store.query(q, ...a).length > 0);
      const left = ids.length ? store.query(`SELECT id, title FROM topic WHERE title_source = 'request' AND id IN (${ids.map(() => "?").join(",")})`, ...ids).filter((t) => !acted(t.id)) : [];
      marks.check(!!old && old.state === "replaced" && left.length === 0, `mantaui: "${multi.title}" — its first sorting is replaced and none of its request-titled topics is left behind (untouched ones)`, !old ? "the first sorting's unit for this conversation was not found" : `older unit ${old.state}; ${left.length} left${left.length ? `: ${left.map((t) => t.title).join(" | ")}` : ""}`);
    }
    else {
      const m = wholeRule(p, `mantaui: "${p?.title ?? re}"`);
      marks.check(m.ok, m.text, m.detail);
    }
  }
  const longer = plans.filter((p) => nameOf(p.project ?? "") === "mantaui" && (p.people ?? 0) > 10 && p.disposition === "sorted");
  marks.check(longer.length > 0 && longer.every((p) => p.modelUsed), "mantaui: the longer chats are AI-sorted", longer.map((p) => `${p.title} (${p.people}: ${p.modelUsed ? "AI" : "no AI"})`).join("; "));
  // box-wide
  marks.check(r.handoffAfterApply === r.inputRows.handoff.hash, `box-wide: the ${r.inputRows.handoff.ids.length} hand-off topics, their membership rows and job links are unchanged`);
  marks.check(sha(store.query("SELECT * FROM project_thread ORDER BY key")) === r.inputRows.threads, `box-wide: all ${store.query("SELECT count(*) AS n FROM project_thread")[0].n} project_thread rows unchanged`);
  marks.check(w.store.path.startsWith(w.scratch), "no write outside the scratch folder: the store the run wrote is in it", w.store.path);
}

/**
 * A message in a conversation across projects points to a project only when it STARTED one of that project's requests (round 5). Pure: the topics of one plan,
 * the request facts, and what the model answered. Returns the topics with no such message, the Ethernal-style placement report and the plain-chat count.
 * @param {{ topics: object[], modelResult?: { topics?: object[] }, plainChat?: string[] }} plan
 * @param {{ id: string, sourceMessageId: string, project: string|null }[]} requests
 */
export function multiProjectFacts(plan, requests) {
  const sourceOf = new Map(requests.map((q) => [q.sourceMessageId, q]));
  const topics = (plan?.topics ?? []).map((t) => {
    const own = (t.members ?? []).filter((m) => sourceOf.get(m.messageId)?.project === t.project);
    return { id: t.id, title: t.title, project: t.project, kind: t.kind, startedAt: t.startedAt, ownSources: own.map((m) => ({ messageId: m.messageId, at: m.at, request: sourceOf.get(m.messageId).id })) };
  });
  const answered = plan?.modelResult?.topics?.length ?? null;
  const made = (plan?.topics ?? []).filter((t) => t.kind === "model").length;
  return { topics, withoutOwn: topics.filter((t) => t.ownSources.length === 0), answered, made, plainTopics: answered == null ? null : answered - made, plainMessages: (plan?.plainChat ?? []).length };
}

/** The round-5 marks of the conversations across projects, and the counts the report asks for. */
function multiProjectMarks(r, w, marks, multis) {
  const requests = w.requestsCopy ? readRequestFacts({ path: w.requestsCopy, now: w.now() }).requests : [];
  marks.check(requests.length > 0, "the request store copy was read (the multi-project marks need it)", `${requests.length} requests`);
  let plain = 0;
  for (const m of multis) {
    const plan = r.report.run && w.store.unitsOfRun(r.report.run.runId).find((u) => u.unitKey === m.key)?.plan;
    const f = multiProjectFacts(plan, requests);
    plain += f.plainTopics ?? 0;
    marks.check(f.withoutOwn.length === 0, `"${m.title}": every topic contains a request source message of its own project`, `${f.topics.length} topic(s): ${f.topics.map((t) => `${nameOf(t.project)}: ${t.title} [${t.ownSources.length} own request message(s)]`).join(" | ")}`);
    marks.note(`"${m.title}": the model answered ${f.answered ?? "?"} topic(s), ${f.made} became topics, ${f.plainTopics ?? "?"} became plain chat (${f.plainMessages} plain-chat messages in all)`);
    if (/Simplifying agent interaction/i.test(m.title)) {
      const eth = f.topics.filter((t) => nameOf(t.project) === "ethernal");
      const carried = eth.filter((t) => t.ownSources.length > 0);
      marks.check(eth.length <= 1 && carried.length === eth.length, `the founder's main chat has nothing in ethernal except the topic carried by a request labelled ethernal (the 15:08 one, label from the request tracker)`, `${eth.length} ethernal topic(s)${eth.map((t) => `: "${t.title}" carried by request ${t.ownSources.map((s) => `${s.request} at ${iso(s.at)} UTC`).join(", ") || "none"}`).join("")}`);
    }
  }
  marks.note(`multi-project topics that became plain chat, all conversations across projects: ${plain}`);
}

// ---------- the report text ----------

function describeRun(title, conditions, r, w, marks) {
  const L = [];
  L.push(`# ${title}`, "", `Gate clock: ${new Date(w.now()).toISOString()}. Planner: ${r.report.plan.plannerVersion}. Scratch folder: ${w.scratch} (removed afterwards).`, "", "## Conditions", ...conditions.map((c) => `- ${c}`), "");
  L.push("## Counts", `- Run ${r.report.run.runId}; the run it replaced: ${r.v1.runId} (planner ${r.v1.version}); planned in ${Math.round(r.planMs / 1000)} s.`, `- Units: ${r.report.plan.totals.units}; by disposition ${JSON.stringify(r.report.plan.totals.byDisposition)}.`, `- Model calls this run: ${r.report.run.modelCalls} (${r.report.run.modelTokensIn} tokens in, ${r.report.run.modelTokensOut} out). Calls the real writer received: ${w.modelCalls.n}.`, `- Calls over a background-limit refusal: ${r.report.run.overLimit ? `${r.report.run.overLimit.total} ${JSON.stringify(r.report.run.overLimit.byReason)}` : "none"}.`, `- Waiting for the model at the end: ${r.report.plan.totals.waiting} (${byClass(waitingOf(w.store, r.report.run.runId))}); planned by the per-request split: ${r.report.plan.totals.perRequestTopics}; failures: ${r.report.plan.failures.length}.`, `- Applied: ${r.applied.applied} unit(s), ${r.applied.failed} failed.`, "");
  L.push("## Active topics per project (before → after the re-sort)", "");
  for (const slug of Object.keys(r.after).sort()) {
    const a = r.after[slug];
    const b = r.before[slug];
    L.push(`### ${nameOf(slug)} — ${b?.active.length ?? 0} → ${a.active.length} active (${a.done} done, ${a.older} older)`, "");
    for (const t of a.active) L.push(`- "${t.title}" — ${t.why}`);
    const kept = new Set(a.active.map((t) => t.title));
    const closed = (b?.active ?? []).filter((t) => !kept.has(t.title));
    if (closed.length) {
      L.push("", `Active before, not active now (${closed.length}):`);
      for (const t of closed) L.push(`- "${t.title}" (${t.why})`);
    }
    L.push("");
  }
  const changed = r.handoff.after.filter((t, i) => t.title !== r.handoff.before[i]?.title);
  L.push(`## Hand-off topic titles: before → after the floor sweeps (${r.handoff.after.length} hand-off topics, ${changed.length} renamed)`, "");
  for (const t of r.handoff.after) {
    const b = r.handoff.before.find((x) => x.id === t.id);
    if (b && b.title !== t.title) L.push(`- ${t.project}: "${b.title}" → "${t.title}" (launching message: "${t.first ?? "—"}"; its request: ${t.request ? `"${t.request}"` : "none"})`);
  }
  const kept = r.handoff.after.filter((t) => t.title === r.handoff.before.find((x) => x.id === t.id)?.title);
  L.push("", `Unchanged: ${kept.length}.${kept.some((t) => t.request && t.title !== t.request) ? ` Of them, with a request whose title differs: ${kept.filter((t) => t.request && t.title !== t.request).map((t) => `${t.project}: "${t.title}" (request "${t.request}")`).join(" | ")}` : ""}`, "");
  L.push("## Marks", ...marks.lines.map((m) => `- ${m}`), "", `Result: ${marks.failed === 0 ? "ALL MARKS PASS" : `${marks.failed} MARK(S) FAILED`}`, "");
  return L.join("\n");
}

// ---------- the gate ----------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = process.env.MANTA_REPORT_TMP ?? DEFAULT_SCRATCH_ROOT;
  mkdirSync(root, { recursive: true });
  const gateDir = mkdtempSync(join(root, "topic-resort-gate-"));
  const outDir = resolve(args.out);
  mkdirSync(outDir, { recursive: true });
  const sha1 = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  const header = (n) => `Live feedback, one-time re-sort: gate run ${n}. Code at ${sha1}. Made by scripts/topic-resort-gate.mjs on copies of this box's stores.\n`;
  const write = (n, text) => writeFileSync(join(outDir, `live-feedback-phase-2-gate-${n}.txt`), `${header(n)}\n${text}`);
  let failed = 0;
  let run1 = null;
  let tokens = { calls: 0, inTokens: 0, outTokens: 0 };
  const want = new Set(args.runs);
  try {
    for (const [n, force, label] of [[1, "level-cap", "Run 1 — live, background limit hit (level-cap forced to the 11 Dec 09:31 UTC state)"], [2, null, "Run 2 — live, the budget as it is now (unmodified copy)"]]) {
      if (!want.has(n) && !(n === 1 && (want.has(4) || want.has(5)))) continue;
      const wr = await startWorld({ args, gateDir, force, name: `run${n}` });
      const r = await resort(wr, { heal: true });
      const marks = new Marks();
      liveMarks(r, wr.w, marks, { expectOver: force === "level-cap" });
      tokens = { calls: tokens.calls + r.report.run.modelCalls, inTokens: tokens.inTokens + r.report.run.modelTokensIn, outTokens: tokens.outTokens + r.report.run.modelTokensOut };
      const conditions = [`Inputs: a fresh copy of the live topic store, request store, delegate / schedule / routine stores, prompt-origin store and background-budget.json; the live OpenCode database read-only; tmux windows.`, `Budget: the real budget module over the copy${force ? `, forced to "${force}" (weekly 5.97 % of a 5 % cap, the plan at 7 %)` : ", unmodified"}; evidence log kept in the scratch folder.`, "Answer cache: none (an empty folder); fresh calls through the box's Summary writer.", `Active = waiting + in progress + open, as the chips count them.`];
      if (want.has(n)) {
        write(n, describeRun(label, conditions, r, wr.w, marks));
        console.log(`run ${n}: ${marks.failed === 0 ? "all marks pass" : `${marks.failed} mark(s) failed`}; ${r.report.run.modelCalls} calls, ${r.report.run.modelTokensIn + r.report.run.modelTokensOut} tokens`);
        failed += marks.failed;
      }
      if (n === 1) run1 = { ...wr, r };
      else wr.w.close();
    }

    if (want.has(3)) failed += await runThree({ args, gateDir, write });
    if (run1 && want.has(4)) failed += await runFour({ run1, args, gateDir, write });
    if (run1 && want.has(5)) failed += await runFive({ run1, write });
    console.log(`\nAI use across runs 1 and 2: ${tokens.calls} calls, ${tokens.inTokens} tokens in, ${tokens.outTokens} out (${tokens.inTokens + tokens.outTokens} in all)`);
    write("tokens", `AI use of runs 1 and 2 (fresh calls): ${tokens.calls} calls, ${tokens.inTokens} tokens in, ${tokens.outTokens} out, ${tokens.inTokens + tokens.outTokens} in all.\n`);
  } finally {
    run1?.w.close();
    if (!args.keep) rmSync(gateDir, { recursive: true, force: true });
  }
  if (failed > 0) {
    console.error(`topic-resort-gate: ${failed} mark(s) failed`);
    process.exit(1);
  }
}

// ---------- run 3: the AI is unavailable ----------

async function runThree({ args, gateDir, write }) {
  const modes = [["no-writer", null, "no-writer"], ["throw", null, "throw"], ["invalid", null, "invalid"], ["cost-cap", null, "cost-cap"], ["off", "off", null], ["usd-cap", "usd-cap", null]];
  const L = ["# Run 3 — the AI is unavailable: nothing may use the rough split", "", "Each condition is a fresh copy of the live stores; no answer cache. The planner runs, the re-apply runs, then the clock is moved 7 days and the waiting conversations are asked about again.", ""];
  let failed = 0;
  for (const [name, force, fail] of modes) {
    const wr = await startWorld({ args, gateDir, force, failModel: fail, name: `run3-${name}` });
    const marks = new Marks();
    try {
      const { w, engine } = wr;
      const { store } = w;
      const v1 = store.appliedRun();
      const v1Plans = new Map(store.unitsOfRun(v1.runId).map((u) => [u.unitKey, u]));
      const r = await resort(wr);
      const plans = planSummary(store, r.report.run.runId);
      const waiting = plans.filter((p) => p.state === "waiting");
      marks.check(r.report.plan.totals.perRequestTopics === 0, "0 units planned by request groups", String(r.report.plan.totals.perRequestTopics));
      const roughly = plans.filter((p) => p.state !== "waiting" && p.disposition === "sorted" && (p.people ?? 0) > 10 && !p.modelUsed && !p.byRecords && !p.gaveUp);
      marks.check(roughly.length === 0, "no conversation that needs the AI was sorted without it", roughly.map((p) => p.title).join("; "));
      marks.check(waiting.length > 0, "every conversation that needs the AI is waiting", `${waiting.length} waiting`);
      marks.check(r.report.run.modelCalls === 0 || fail === "throw" || fail === "invalid", "no call was made that was not forced to fail", `${r.report.run.modelCalls} calls booked, ${w.modelCalls.n} reached the real writer`);
      marks.check(w.modelCalls.n === 0, "the real writer received no call", String(w.modelCalls.n));
      // v1 rows of every waiting unit are byte-identical
      const same = [];
      const diff = [];
      for (const p of waiting) {
        const ids = (v1Plans.get(p.key)?.plan?.topics ?? []).map((t) => t.id);
        (ids.every((id) => rowsOfTopics(store, [id]) === r.inputTopic.get(id)) ? same : diff).push(p.title);
      }
      marks.check(diff.length === 0, "the old rows of every waiting conversation are byte-identical to the input", `${same.length} identical${diff.length ? `; CHANGED: ${diff.join("; ")}` : ""}`);
      // 7 days later
      w.clock.now += 7 * DAY + 60_000;
      let ticks = 0;
      while (store.retryableCount(r.report.run.runId) > 0 && ticks++ < 400) await w.planner.tick({ force: true });
      const afterApply = await engine.applyLatest();
      const after = planSummary(store, r.report.run.runId);
      const gave = after.filter((p) => p.gaveUp);
      marks.check(store.retryableCount(r.report.run.runId) === 0 && gave.length === waiting.length, "after 7 days every waiting conversation became one closed topic", `${gave.length} of ${waiting.length} (${ticks} ticks)`);
      marks.check(gave.every((p) => p.topics === 1 && p.kinds[0] === "earlier"), 'each is ONE "Earlier in …" topic', gave.slice(0, 3).map((p) => p.title).join("; ") + (gave.length > 3 ? " …" : ""));
      const closedTopics = store.query("SELECT count(*) AS n FROM topic WHERE title LIKE 'Earlier in %' AND done_at IS NOT NULL AND run_id = ?", r.report.run.runId)[0].n;
      marks.check(closedTopics >= gave.length, "and it is closed, with no card", `${closedTopics} closed; ${store.query("SELECT count(*) AS n FROM topic_post")[0].n} posts queued`);
      marks.check(w.modelCalls.n === 0 && afterApply.failed === 0, "still no call reached the real writer; the apply after 7 days failed nothing", `${w.modelCalls.n} calls, ${afterApply.failed} failed`);
      L.push(`## ${name}${force ? ` (budget forced to ${force})` : ""}${fail ? ` (writer: ${fail})` : ""}`, "", `Waiting units: ${waiting.length}; ticks after the clock moved 7 days: ${ticks}.`, ...marks.lines.map((m) => `- ${m}`), "");
    } finally {
      wr.w.close();
    }
    failed += marks.failed;
    console.log(`run 3 / ${name}: ${marks.failed === 0 ? "all marks pass" : `${marks.failed} mark(s) failed`}`);
  }
  L.push(`Result: ${failed === 0 ? "ALL MARKS PASS" : `${failed} MARK(S) FAILED`}`, "");
  write(3, L.join("\n"));
  return failed;
}

// ---------- run 4: touched ----------

async function runFour({ run1, args, gateDir, write }) {
  const { w, r } = run1;
  const marks = new Marks();
  const { createTopicStore } = await import("../src/server/topics/store.mjs");
  const copy = sqliteCopyIntoScratch(r.preApply, w.scratch, "touched.sqlite");
  const store = createTopicStore({ path: copy, now: w.now });
  const engine = await w.makeEngine({ store });
  const v1 = store.appliedRun();
  const v2run = r.report.run.runId;
  // The conversation to touch: an Envie one with enough sorted topics whose NEW unit the AI answered (a waiting one replaces nothing, and a run on it would pass on nothing)
  const v2Units = new Map(store.unitsOfRun(v2run).map((u) => [u.unitKey, u]));
  const answered = (u) => { const n = v2Units.get(u.unitKey); return n?.state === "planned" && n.plan?.disposition === "sorted" && n.plan?.model?.used === true && (n.plan?.topics?.length ?? 0) > 0; };
  const envieSorted = store.unitsOfRun(v1.runId).filter((u) => u.plan?.kind === "chat" && nameOf(u.plan.project ?? "") === "envie" && (u.plan.topics?.length ?? 0) >= 6 && u.state === "applied");
  const v1Plan = envieSorted.filter(answered);
  if (!v1Plan.length) {
    marks.check(false, "run 4 can't run: no Envie conversation with at least 6 sorted topics was answered by the AI in run 1", `${envieSorted.length} Envie conversation(s) had enough topics; their new units: ${envieSorted.map((u) => `${u.plan.title}: ${v2Units.get(u.unitKey)?.state ?? "none"}${v2Units.get(u.unitKey)?.plan?.waiting?.reason ? ` (${v2Units.get(u.unitKey).plan.waiting.reason})` : ""}`).join("; ") || "none"}`);
    write(4, ["# Run 4 — touched topics survive the re-sort", "", "## Marks", ...marks.lines.map((m) => `- ${m}`), "", `Result: ${marks.failed} MARK(S) FAILED`, ""].join("\n"));
    engine.stop();
    store.close();
    console.log("run 4: can't run");
    return marks.failed;
  }
  const chatKey = store.query("SELECT key FROM project_thread WHERE project_slug = ?", v1Plan[0].plan.project)[0]?.key;
  const unit = v1Plan.find((u) => u.plan.root === chatKey) ?? v1Plan.sort((a, b) => b.plan.topics.length - a.plan.topics.length)[0];
  const topics = unit.plan.topics.filter((t) => (t.members?.length ?? 0) >= 1);
  const twoPlus = topics.filter((t) => t.members.length >= 2);
  const moveFrom = twoPlus[0] ?? topics[0];
  const rest = topics.filter((t) => t !== moveFrom);
  const [chipT, moveTo, doneT, jobT, quietT] = rest;
  if (!quietT) throw new Error("the Envie conversation has too few sorted topics to touch five of them");
  const session = chipT.members[0].sessionId;
  const chipMsg = "msg_gate_chip";
  engine.live.ensure();
  const clockBefore = w.clock.now;
  w.clock.now += 1000;
  // the founder's deliberate acts and the box's own, on the copy before the re-apply
  if (engine.core.threadOfSession(session)) await engine.beforeSend({ sessionId: session, messageId: chipMsg, topicId: chipT.id, origin: "user" });
  else engine.live.setRow({ sessionId: session, messageId: chipMsg, topicId: chipT.id, reason: "chip", at: w.now() });
  const movedMsg = moveFrom.members[0]?.messageId;
  const mv = movedMsg ? await engine.move({ sessionId: moveFrom.members[0].sessionId, messageId: movedMsg, toTopicId: moveTo.id }) : { ok: false, error: "no message to move" };
  const where = engine.core.threadOfSession(session);
  let moveNote = mv.ok ? `moved ${movedMsg}` : `the move went through the live path and said: ${mv.error}`;
  if (!mv.ok && movedMsg) {
    // the conversation is not the project chat's own lineage: record the move the way the engine's own path does
    engine.live.journalMove({ sessionId: moveFrom.members[0].sessionId, messageId: movedMsg, from: moveFrom.id, to: moveTo.id, prev: { row: engine.live.row(moveFrom.members[0].sessionId, movedMsg), outcomeSeen: null }, at: w.now(), by: "user" });
    engine.live.setRow({ sessionId: moveFrom.members[0].sessionId, messageId: movedMsg, topicId: moveTo.id, reason: "moved", at: w.now() });
    moveNote += " (recorded directly: " + (where ? "the conversation is a project chat" : "the conversation is not a project chat's lineage") + ")";
  }
  engine.live.setDone({ id: doneT.id, at: w.now(), kind: "done" }); // Manta's Done
  engine.live.linkJob("job_gate_box_link", jobT.id, w.now()); // a job the box linked by its own rules
  engine.live.setDone({ id: quietT.id, at: w.now(), kind: "quiet" }); // the quiet close of the box
  const applied = await engine.applyLatest();
  w.clock.now = clockBefore;
  marks.check(applied.failed === 0, "the re-apply of the touched copy applied every unit", `${applied.applied} units, ${applied.failed} failed`);
  for (const [name, t] of [["a chip-send into a sorted Envie topic", chipT], ["a move out of one (the topic it left)", moveFrom], ["a move into one", moveTo], ["a Manta Done", doneT]]) {
    const there = !!engine.live.topic(t.id);
    const memberRowsKept = store.query("SELECT count(*) AS n FROM topic_message WHERE topic_id = ?", t.id)[0].n;
    marks.check(there && memberRowsKept > 0, `${name}: the topic "${t.title}" is kept with its messages`, `${memberRowsKept} message row(s)${there ? "" : "; GONE"}`);
  }
  marks.check(engine.live.row(session, chipMsg)?.topic_id === chipT.id, "the chip-sent message is still in its topic");
  const topicRow = (id) => store.query("SELECT id, title, run_id FROM topic WHERE id = ?", id)[0] ?? null;
  const quietRow = topicRow(quietT.id);
  marks.check(!quietRow || quietRow.run_id === v2run, "the quiet-closed topic was replaced by the new run's (a quiet close is the box's, not a deliberate act)", quietRow ? `its id is now a topic of the new run: "${quietRow.title}"` : quietT.title);
  // where the box's link and the replaced id must lead, by the documented rule, read from the store after the re-apply
  const newUnit = store.unitsOfRun(v2run).find((u) => u.unitKey === unit.unitKey);
  const keptIds = [chipT, moveFrom, moveTo, doneT].map((t) => t.id);
  const newTopics = (newUnit?.plan?.topics ?? []).map((t) => ({ id: t.id, startedAt: t.startedAt }));
  const keptTopics = [chipT, moveFrom, moveTo, doneT].map((t) => ({ id: t.id, startedAt: t.startedAt }));
  const holderOf = (t) => {
    const first = t.members.find((m) => m.messageId === t.firstMessageId) ?? t.members[0];
    const row = store.query("SELECT topic_id FROM topic_message WHERE session_id = ? AND message_id = ?", first.sessionId, first.messageId)[0];
    return row?.topic_id || null;
  };
  const label = (id) => { const t = topicRow(id); return t ? `"${t.title}"${keptIds.includes(id) ? " (kept)" : t.run_id === v2run ? " (new)" : ""}` : "no such topic"; };
  const wantJob = expectedHome({ holder: holderOf(jobT), newTopics, keptTopics, old: jobT });
  const jt = engine.live.jobTopic("job_gate_box_link");
  marks.check(!!wantJob && jt === wantJob.id, `the job link the box made is in ${wantJob ? `${label(wantJob.id)}, ${wantJob.how}` : "(no candidate topic)"}`, `it points to ${jt ? label(jt) : "nothing"}`);
  const replaced = store.query("SELECT count(*) AS n FROM topic_replaced")[0].n;
  marks.check(replaced > 0, "replaced topic ids redirect", `${replaced} id(s) recorded`);
  const wantQuiet = expectedHome({ holder: holderOf(quietT), newTopics, keptTopics, old: quietT });
  const redirected = engine.live.follow(quietT.id);
  marks.check(!!wantQuiet && redirected === wantQuiet.id, `the replaced quiet-closed topic's id leads to ${wantQuiet ? `${label(wantQuiet.id)}, ${wantQuiet.how}` : "(no candidate topic)"}`, `it leads to ${redirected ? label(redirected) : "nothing"}${redirected === quietT.id ? " (the new run's topic has the same id)" : ""}`);
  const stillRough = store.query("SELECT count(*) AS n FROM topic WHERE created_by = 'migration' AND title_source = 'request'")[0].n;
  marks.note(`the kept topics keep the titles they had (${stillRough} of them from a request record, from the first sorting); the new topics have none`);
  marks.note(moveNote);
  const text = ["# Run 4 — touched topics survive the re-sort", "", `Conditions: run 1's plan, copied before its re-apply. In the Envie conversation "${unit.plan.title}" (${topics.length} sorted topics): a chip-send into "${chipT.title}", a move of one message from "${moveFrom.title}" into "${moveTo.title}", a Manta Done on "${doneT.title}", a job the box linked to "${jobT.title}", a quiet close of "${quietT.title}".`, "", "## Marks", ...marks.lines.map((m) => `- ${m}`), "", `Result: ${marks.failed === 0 ? "ALL MARKS PASS" : `${marks.failed} MARK(S) FAILED`}`, ""].join("\n");
  write(4, text);
  engine.stop();
  store.close();
  console.log(`run 4: ${marks.failed === 0 ? "all marks pass" : `${marks.failed} mark(s) failed`}`);
  return marks.failed;
}

// ---------- run 5: twice, crash, undo ----------

async function runFive({ run1, write }) {
  const { w, r, engine } = run1;
  const marks = new Marks();
  const { store } = w;
  const runId = r.report.run.runId;
  // a second pass makes no call and changes no row
  const afterFirst = contentHashes(store);
  const { createTopicStore } = await import("../src/server/topics/store.mjs");
  const reference = createTopicStore({ path: r.postApply, now: w.now });
  const afterApplyOnly = contentHashes(reference); // the store as the re-apply left it, before the box's own sweep: what a resume and an undo are measured on
  const callsBefore = w.modelCalls.n;
  const again = await engine.applyLatest();
  const sweep = await w.planner.sweep();
  marks.check(w.modelCalls.n === callsBefore, "a second pass makes 0 model calls", `${w.modelCalls.n - callsBefore}`);
  marks.check(diffHashes(afterFirst, contentHashes(store)).length === 0, "a second pass changes 0 rows", diffHashes(afterFirst, contentHashes(store)).join(", "));
  marks.check(again.applied === 0 && store.latestRun().runId === runId, "no unit is applied again and no new run is made", `applied ${again.applied}; planner: ${JSON.stringify(sweep)}`);
  // a kill after 5 units, then the resume
  const copy = sqliteCopyIntoScratch(r.preApply, w.scratch, "crash.sqlite");
  const crashStore = createTopicStore({ path: copy, now: w.now });
  const realWrite = crashStore.write;
  let writes = 0;
  crashStore.write = (fn) => {
    if (writes >= 6) throw new Error("killed"); // the schema write of the new engine and five units, then the process dies
    writes++;
    return realWrite(fn);
  };
  const e1 = await w.makeEngine({ store: crashStore });
  await e1.applyLatest(); // dies after 5 transactions
  const half = crashStore.unitsOfRun(runId).filter((u) => u.state === "applied").length;
  crashStore.write = realWrite;
  e1.stop();
  crashStore.close();
  const resumeStore = createTopicStore({ path: copy, now: w.now });
  const e2 = await w.makeEngine({ store: resumeStore });
  const callsAtResume = w.modelCalls.n;
  const resumed = await e2.applyLatest();
  marks.check(half >= 1 && half < r.applied.applied, "the kill left the re-sort half applied", `${half} of ${r.applied.applied} units were applied when it died`);
  marks.check(resumed.failed === 0 && w.modelCalls.n === callsAtResume, "the resume applied the rest with no model call", `${resumed.applied} more unit(s)`);
  const d = diffHashes(afterApplyOnly, contentHashes(resumeStore));
  marks.check(d.length === 0, "after the resume every table equals the uninterrupted re-sort's", d.join(", "));
  e2.stop();
  resumeStore.close();
  // the undo, on the store as the re-apply left it
  const undone = reference.undoRun(runId);
  const inputNow = contentHashes(reference);
  reference.close();
  const du = diffHashes(r.input, inputNow);
  marks.check(undone.undone === true, "undo of the re-sort ran", JSON.stringify(undone.removed));
  marks.check(du.length === 0, "after the undo every table has the input's row count and content hash (live rows included)", du.map((t) => `${t}: ${JSON.stringify(r.input[t])} → ${JSON.stringify(inputNow[t])}`).join("; "));
  write(5, ["# Run 5 — twice, a crash in the middle, and the undo", "", "Conditions: run 1's store after its re-apply; a copy of its plan taken just before the re-apply for the crash.", "", "## Marks", ...marks.lines.map((m) => `- ${m}`), "", `Result: ${marks.failed === 0 ? "ALL MARKS PASS" : `${marks.failed} MARK(S) FAILED`}`, ""].join("\n"));
  console.log(`run 5: ${marks.failed === 0 ? "all marks pass" : `${marks.failed} mark(s) failed`}`);
  return marks.failed;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(`topic-resort-gate: ${e?.stack ?? e}`);
    process.exit(1);
  });
}
