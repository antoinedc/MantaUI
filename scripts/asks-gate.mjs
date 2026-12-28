#!/usr/bin/env node
// asks-gate.mjs — the measurement of the ask record's trial (docs/superpowers/specs/2026-12-26-asks.md §2.9). Every store is opened read-only,
// no model is called, and everything is written into --out, which only its owner can read (delete it after scoring).
//
//   node scripts/asks-gate.mjs dump  --out <dir> --project <slug> [--project <slug>…] --since <ISO> [--until <ISO>]
//   node scripts/asks-gate.mjs score --out <dir> --truth <truth.json>                      writes <dir>/marks.tsv, the sheet to fill in
//   node scripts/asks-gate.mjs score --out <dir> --truth <truth.json> --marks <marks.tsv>  writes <dir>/score.md; exit 0 pass, 1 not
//
// 1. `dump` writes what was said, one file per project plus Manta's own chat. It never opens the ask record.
// 2. From those files alone, write the true asks, and save them before looking at any record:
//      {"asks": [{"id": "T1", "project": "<slug>", "what": "…", "messages": ["msg_…", "msg_…"]}]}
//    `messages`: the user messages the ask rests on (the ids in the headings).
// 3. `score` without --marks lists what was recorded as a tab-separated sheet. Fill every empty cell ("-" cells stay):
//      holds            line rows: the true asks in this line, e.g. T1 or T2,T3; `-` when it is none of them
//      first_title_ok   yes/no: the subject is recognised from the first title alone
//      last_title_ok    yes/no: the same for the last title
//      done_ok          yes/no, lines marked done: the result was delivered, live or accepted as asked
//      now_ok           yes/no, sub-line rows: plain (no technical terms) AND true from `at` until `shown_until` (`runs`: the ask's runs then)
// 4. `score` with --marks compares. Read every mismatch it lists by hand.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { CARD_DISMISSED_REF, USER_COMMAND_REF } from "../src/server/chatCommandRules.mjs";
import { loadJobsStrict } from "../src/server/delegate.mjs";
import { createGitRunner } from "../src/server/knowledge/gitRunner.mjs";
import { createIdentityResolver, createProjectRegistry } from "../src/server/knowledge/identity.mjs";
import { createSecretScanner, REDACTED } from "../src/server/knowledge/secretScan.mjs";
import { attachArchive } from "../src/server/historyArchiveFile.mjs";
import { resolveDbPath } from "../src/server/opencodeDb.mjs";
import { LEAD_SLUG } from "../src/shared/agentsShared.mjs";
import { statePath } from "../src/shared/paths.mjs";

const MIN_TRUE_ASKS = 60;
const CLOSE_POINTS = 3;
const OWN = "own";
const UNPLACED = "unplaced";
const TITLE_WORDS = 5;
const COLUMNS = ["row", "key", "project", "at", "state", "messages", "first_title", "last_title", "result", "sub_line", "shown_until", "runs", "holds", "first_title_ok", "last_title_ok", "done_ok", "now_ok"];

const iso = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
const readOnly = (path) => new DatabaseSync(path, { readOnly: true });

/** OpenCode's history, archived conversations included, read-only. */
function openHistory() {
  const path = resolveDbPath();
  if (!path) throw new Error("this box has no OpenCode history to read");
  const db = readOnly(path);
  attachArchive(db, path);
  return db;
}
const messagesOf = (db) => {
  const q = db.prepare("SELECT id, type, time_created, time_updated, data FROM session_message WHERE session_id = ? AND time_created >= ? ORDER BY seq");
  return (sessionID, from) => q.all(sessionID, from).map((r) => ({ id: r.id, type: r.type, at: r.time_created, updated: r.time_updated, data: JSON.parse(r.data) }));
};

// ---------- the private folder ----------

export function privateFolder(dir) {
  const path = resolve(dir);
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  else if (statSync(path).mode & 0o077) throw new Error(`${path} must be readable by its owner only (chmod 700, or name a new folder)`);
  return path;
}
export function writePrivate(path, text, flag = "w") {
  writeFileSync(path, text, { mode: 0o600, flag });
  chmodSync(path, 0o600);
}

/** Text as it may be written out: what looks like a key is masked. Fails when the scanner can't run. */
function masker() {
  const scan = createSecretScanner().snapshot();
  return async (text) => {
    const r = await scan.redact(String(text ?? ""));
    if (r.unavailable) throw new Error("the secret scanner isn't available, so nothing was written");
    return r.text
      .replace(/\b(password|passwd|passcode|secret|token|api[ _-]?key)(\s*(?:is\s|=|:)\s*)\S+/gi, `$1$2${REDACTED}`)
      .replace(/\b(?:sk|pk|rk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, REDACTED)
      .replace(/[A-Za-z0-9_+=-]{20,}/g, (word) => (/[A-Za-z]/.test(word) && /\d/.test(word) ? REDACTED : word));
  };
}

/** The slash commands the box tied to a message (command-origins.json): Map id → {name, arguments, sessionId, at, userTyped}. */
function commandOrigins() {
  const file = statePath("command-origins.json");
  return new Map(existsSync(file) ? Object.entries(JSON.parse(readFileSync(file, "utf8"))) : []);
}

// ---------- which project a conversation is ----------

/** → `(session) => slug | "own" | "unplaced" | null` (null: a specialist's chat, or a folder that is no listed project's). Reads only. */
async function placer(history, wanted) {
  const file = statePath("knowledge", "projects.json");
  const doc = JSON.parse(readFileSync(file, "utf8"));
  const resolver = createIdentityResolver({ git: createGitRunner() });
  const registry = createProjectRegistry({ resolver, load: async () => structuredClone(doc), save: async () => { throw new Error("the gate never writes the project list"); } });
  const known = new Set((await registry.list()).map((p) => p.slug));
  for (const slug of wanted) if (!known.has(slug)) throw new Error(`no project ${slug} on this box. Known: ${[...known].join(", ")}`);
  const worktreeOf = history.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project'").get() ? history.prepare("SELECT worktree FROM project WHERE id = ?") : null;
  const inside = (dir, root) => dir === root || dir.startsWith(`${root}${sep}`);
  const agents = statePath("agents");
  return async (session) => {
    let dir = session.directory;
    if (inside(dir, agents)) return inside(dir, join(agents, LEAD_SLUG)) ? OWN : null;
    if (!existsSync(dir)) {
      // a removed worktree: OpenCode still knows the main one
      dir = worktreeOf?.get(session.project_id)?.worktree;
      if (!dir || dir === "/" || !existsSync(dir)) return UNPLACED;
    }
    if (dir === "/" || realpathSync(dir) === realpathSync(homedir()) || inside(dir, statePath())) return OWN;
    const found = await registry.lookup(dir, { strict: true });
    return found && wanted.includes(found.slug) ? found.slug : null;
  };
}

// ---------- dump ----------

/** When the reply to the message at `i` ended, or null while it hasn't. */
function replyEnd(records, i) {
  for (const r of records.slice(i + 1)) {
    if (r.type === "idle") return r.at;
    if (r.type === "assistant" && r.data.finish && r.data.finish !== "tool-calls") return r.data.time?.completed ?? r.updated;
  }
  return null;
}

async function dump({ out, projects, since, until }) {
  const dir = privateFolder(out);
  const origins = readOnly(statePath("knowledge", "state.sqlite"));
  const history = openHistory();
  const typed = new Set();
  const sessions = new Set();
  // the box's own rule (createUserStarted): a message, a card answer or a slash command; a dismissed card is none of them
  const rows = origins.prepare("SELECT message_id, session_id, at FROM prompt_origin WHERE ((origin = 'user' AND source_ref IS NOT ?) OR source_ref = ?) AND at <= ?").all(CARD_DISMISSED_REF, USER_COMMAND_REF, until);
  origins.close();
  const commands = commandOrigins();
  for (const [id, c] of commands) if (c.userTyped && c.at <= until) rows.push({ message_id: id, session_id: c.sessionId, at: c.at });
  for (const r of rows) {
    // a chat that delivered something in the window after being asked earlier is read too
    sessions.add(r.session_id);
    if (r.at >= since) typed.add(r.message_id);
  }

  const place = await placer(history, projects);
  const read = messagesOf(history);
  const sessionOf = history.prepare("SELECT directory, project_id FROM session_v2 WHERE id = ?");
  const mask = masker();
  const meta = { projects, since, until, sessions: [], messages: {} };
  const entries = new Map([...projects, OWN].map((k) => [k, []]));
  const found = new Set();
  for (const sessionID of sessions) {
    const session = sessionOf.get(sessionID);
    if (!session) continue;
    const key = await place(session);
    if (!key) {
      for (const r of read(sessionID, since)) found.add(r.id);
      continue;
    }
    const records = read(sessionID, since);
    let last = until;
    records.forEach((r, i) => {
      if (!typed.has(r.id)) return;
      found.add(r.id);
      const end = replyEnd(records, i);
      meta.messages[r.id] = { project: key, at: r.at, replyEnd: end };
      last = Math.max(last, end ?? 0);
    });
    let used = false;
    for (const r of records) {
      if (r.at > last) continue;
      const command = commands.get(r.id);
      // a command's stored text is its expanded template: what was typed is its name and arguments
      const said = command ? `/${command.name} ${command.arguments ?? ""}`.trim() : r.data.text;
      const text = r.type === "user" && typed.has(r.id) ? said : r.type === "assistant" ? (r.data.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n") : "";
      if (!text?.trim()) continue;
      if (!entries.has(key)) entries.set(key, []);
      const head = r.type === "user" ? `## ${iso(r.at)} · ${r.id}\n\n**User**` : `### ${iso(r.at)}\n\n**Manta**`;
      entries.get(key).push({ at: r.at, text: `${head} (conversation ${sessionID.slice(-6)}):\n\n${(await mask(text)).trim()}\n` });
      used = true;
    }
    if (used) meta.sessions.push(sessionID);
  }
  history.close();

  for (const [key, list] of entries) {
    const name = key === OWN ? "manta-own-chat" : key;
    const title = key === OWN ? "Manta's own chat (may concern any project)" : key === UNPLACED ? "Conversations whose project couldn't be told" : key;
    writePrivate(join(dir, `${name}.md`), `# ${title}\n\n${new Date(since).toISOString()} to ${new Date(until).toISOString()} (UTC)\n\n${list.sort((a, b) => a.at - b.at).map((e) => e.text).join("\n")}`);
  }
  writePrivate(join(dir, "dump.json"), JSON.stringify(meta));
  const count = (key) => Object.values(meta.messages).filter((m) => m.project === key).length;
  for (const key of entries.keys()) console.log(`${key}: ${count(key)} user messages`);
  const gone = [...typed].filter((id) => !found.has(id)).length;
  if (gone) console.log(`WARNING: ${gone} user messages are recorded but no longer in the history; they are in no file.`);
  console.log(`Written to ${dir}`);
}

// ---------- score ----------

function readTruth(path, meta) {
  const asks = JSON.parse(readFileSync(path, "utf8"))?.asks;
  if (!Array.isArray(asks) || !asks.length) throw new Error(`${path} must hold {"asks": [...]}`);
  const ids = new Set();
  return asks.map((a) => {
    if (typeof a.id !== "string" || !/^[^,\s-][^,\s]*$/.test(a.id) || ids.has(a.id)) throw new Error(`${path}: every ask needs its own id, without commas or spaces (${a.id})`);
    ids.add(a.id);
    if (!meta.projects.includes(a.project)) throw new Error(`${path}: ${a.id} names a project that wasn't dumped (${a.project})`);
    if (!Array.isArray(a.messages) || !a.messages.length) throw new Error(`${path}: ${a.id} lists no messages`);
    const rests = a.messages.map((id) => {
      const m = meta.messages[id];
      if (!m || ![a.project, OWN, UNPLACED].includes(m.project)) throw new Error(`${path}: ${a.id}: ${id} isn't a user message of ${a.project} in this dump`);
      return m;
    });
    return { id: a.id, project: a.project, first: rests.sort((x, y) => x.at - y.at)[0] };
  });
}

// ---------- the sub-line, rebuilt from the record and the run records ----------

/** When a run counted as live: from its record's creation (queued included) to its end. */
function liveSpan(job) {
  const from = job.createdAt ?? job.startedAt ?? 0;
  const open = job.status === "running" || job.status === "queued";
  return { job, from, started: job.startedAt ?? from, to: job.finishedAt ?? (open ? Infinity : (job.pausedAt ?? from)) };
}
function merged(spans) {
  const out = [];
  for (const s of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else out.push({ from: s.from, to: s.to });
  }
  return out;
}
const runText = (s) => `${s.job.name ?? s.job.id} [${s.job.status}, ${iso(s.from)} to ${s.to === Infinity ? "still going" : iso(s.to)}]`;

/**
 * The one place that knows how the record keeps a sub-line: `ask_event` rows of kind `now`, data `{to, run?}`, one only when the text
 * changes, `to` "" when it was cleared, `run` only when the change came with a run. → [{seq, at, text}], oldest first.
 */
const subLineEvents = (events) => events.filter((e) => e.kind === "now").map((e) => ({ seq: e.seq, at: e.at, text: e.data.to ?? "" }));

/** Each sub-line Manta wrote, with how long it showed: until replaced or cleared, or until no run of the ask was live. */
function subLines(askId, events, spans, gone, shown) {
  const nows = subLineEvents(events);
  const live = merged(spans);
  return nows.flatMap((e, i) => {
    if (!e.text) return [];
    const next = nows[i + 1]?.at ?? Infinity;
    const running = live.find((s) => s.to >= e.at && s.from < next);
    const end = running ? Math.min(next, running.to) : e.at;
    const during = running ? spans.filter((s) => s.from <= end && s.to >= e.at) : [];
    const runs = [...during.map(runText), ...gone.map((id) => `${id} [no record]`)].join("; ") || "no run was live";
    return [{ key: `${askId}@${e.seq}`, at: e.at, text: e.text, until: end > shown ? "end of the dump" : iso(end), runs }];
  });
}

/** The box's own sentences for a line while it was open, from the run times. A waiting question (which comes first) isn't rebuilt. */
function boxSentences(from, shown, events, spans) {
  const marks = [from, shown, ...events.map((e) => e.at), ...spans.flatMap((s) => [s.from, s.started, s.to])];
  const points = [...new Set(marks.filter((t) => t >= from && t <= shown))].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const at = points[i];
    if ((events.findLast((e) => e.kind === "state" && e.at <= at)?.data.to ?? "open") !== "open") continue;
    const live = spans.filter((s) => s.from <= at && at < s.to);
    let sentence;
    if (live.some((s) => s.started <= at)) {
      if (subLineEvents(events).findLast((e) => e.at <= at)?.text) continue; // Manta's own text showed
      sentence = "Working on it";
    } else if (live.length) sentence = "Waiting to start";
    else sentence = `Nothing running since ${iso(Math.max(from, ...spans.map((s) => s.to).filter((t) => t <= at), ...events.filter((e) => e.at <= at).map((e) => e.at)))}`;
    const last = out.at(-1);
    if (last?.sentence === sentence && last.to === at) last.to = points[i + 1];
    else out.push({ sentence, from: at, to: points[i + 1] });
  }
  return out.map((s) => `${iso(s.from)} to ${iso(s.to)} "${s.sentence}"`);
}

/** The recorded lines of the dumped window, and what else the record says about it. */
async function readRecords(meta) {
  const db = readOnly(statePath("requests", "state.sqlite"));
  const jobs = new Map((await loadJobsStrict(statePath("delegate-jobs.json"))).map((j) => [j.id, j]));
  const lines = [];
  // as far as the dump goes: its end, or the end of a reply that ran past it
  const shown = Math.max(meta.until, ...Object.values(meta.messages).map((m) => m.replyEnd ?? 0));
  const messages = db.prepare("SELECT message_id, how FROM ask_message WHERE ask_id = ? ORDER BY at");
  const events = db.prepare("SELECT rowid AS seq, kind, data, at FROM ask_event WHERE ask_id = ? AND at <= ? ORDER BY at, rowid");
  const runLinks = db.prepare("SELECT ref FROM ask_link WHERE ask_id = ? AND kind = 'run'");
  for (const project of meta.projects) {
    for (const a of db.prepare("SELECT * FROM ask WHERE project_slug = ? ORDER BY created_at, id").all(project)) {
      const rests = messages.all(a.id);
      const opened = rests.filter((m) => m.how === "opened");
      // a line belongs to the window by the message that opened it, however late it was written down
      if (opened.length ? !opened.some((m) => meta.messages[m.message_id]) : a.created_at < meta.since || a.created_at > meta.until) continue;
      const history = events.all(a.id, shown).map((e) => ({ ...e, data: JSON.parse(e.data) }));
      const titles = history.filter((e) => e.kind === "title").map((e) => e.data.to);
      const refs = runLinks.all(a.id).map((r) => r.ref);
      const spans = refs.filter((id) => jobs.has(id)).map((id) => liveSpan(jobs.get(id)));
      const gone = refs.filter((id) => !jobs.has(id));
      lines.push({
        id: a.id, project, at: a.created_at, result: a.result ?? "",
        state: history.findLast((e) => e.kind === "state")?.data.to ?? a.state,
        everDone: history.some((e) => e.kind === "state" && e.data.to === "done"),
        messages: rests.map((m) => m.message_id),
        firstTitle: titles[0] ?? a.title, lastTitle: titles.at(-1) ?? a.title,
        nows: subLines(a.id, history, spans, gone, shown),
        lostNows: Boolean(a.now_text) && !subLineEvents(history).length,
        gone: gone.length,
        box: boxSentences(a.created_at, shown, history, spans),
      });
    }
  }
  const sessions = new Set(meta.sessions);
  const untied = db.prepare("SELECT from_session, at, how FROM ask_link WHERE kind = 'run' AND ask_id = ''").all().filter((r) => sessions.has(r.from_session) && r.at >= meta.since && r.at <= meta.until);
  db.close();
  // `waiting`: the launch named a title that no ask was ever opened with
  return { lines, unlinked: untied.length, waiting: untied.filter((r) => r.how === "waiting").length };
}

function askOnlySteps(meta) {
  const history = openHistory();
  const read = messagesOf(history);
  let n = 0;
  for (const sessionID of meta.sessions) {
    for (const r of read(sessionID, meta.since)) {
      if (r.type !== "assistant" || r.at > meta.until) continue;
      const tools = (r.data.content ?? []).filter((c) => c.type === "tool");
      if (tools.length && tools.every((c) => c.name === "ask")) n++;
    }
  }
  history.close();
  return n;
}

async function sheet(lines) {
  const mask = masker();
  const cell = async (value) => (await mask(value)).replace(/\s+/g, " ").trim();
  const rows = [];
  for (const l of lines) {
    rows.push({ row: "line", key: l.id, project: l.project, at: iso(l.at), state: l.state, messages: l.messages.join(","), first_title: await cell(l.firstTitle), last_title: await cell(l.lastTitle), result: (await cell(l.result)) || "-", sub_line: "-", shown_until: "-", runs: "-", holds: "", first_title_ok: "", last_title_ok: "", done_ok: l.everDone ? "" : "-", now_ok: "-" });
    for (const n of l.nows) rows.push({ row: "now", key: n.key, project: l.project, at: iso(n.at), state: "-", messages: "-", first_title: "-", last_title: await cell(l.lastTitle), result: "-", sub_line: await cell(n.text), shown_until: n.until, runs: await cell(n.runs), holds: "-", first_title_ok: "-", last_title_ok: "-", done_ok: "-", now_ok: "" });
  }
  return [COLUMNS.join("\t"), ...rows.map((r) => COLUMNS.map((c) => r[c]).join("\t"))].join("\n") + "\n";
}

/** The filled sheet → Map key → cells. Every record needs its row, and every cell that applies an answer. */
function readMarks(path, lines, truth) {
  const [head, ...body] = readFileSync(path, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split("\t"));
  const missing = COLUMNS.filter((c) => !head.includes(c));
  if (missing.length) throw new Error(`${path}: the sheet lacks the columns ${missing.join(", ")}`);
  const marks = new Map(body.map((cells) => [cells[head.indexOf("key")], Object.fromEntries(head.map((name, i) => [name, (cells[i] ?? "").trim()]))]));
  const problems = [];
  const yesNo = (key, m, column) => {
    const v = m[column].toLowerCase();
    if (v !== "yes" && v !== "no") problems.push(`${key}: ${column} must be yes or no`);
    return v === "yes";
  };
  const out = new Map();
  const keys = new Set();
  for (const l of lines) {
    keys.add(l.id);
    const m = marks.get(l.id);
    if (!m) problems.push(`${l.id}: no row in the sheet`);
    else {
      const holds = m.holds === "-" ? [] : [...new Set(m.holds.split(",").map((s) => s.trim()).filter(Boolean))];
      if (!m.holds || holds.some((id) => !truth.some((t) => t.id === id && t.project === l.project))) problems.push(`${l.id}: holds must be true asks of its project, or -`);
      out.set(l.id, { holds, titleOk: [yesNo(l.id, m, "first_title_ok"), yesNo(l.id, m, "last_title_ok")].every(Boolean), doneOk: l.everDone ? yesNo(l.id, m, "done_ok") : null });
    }
    for (const n of l.nows) {
      keys.add(n.key);
      const row = marks.get(n.key);
      if (!row) problems.push(`${n.key}: no row in the sheet`);
      else out.set(n.key, { ok: yesNo(n.key, row, "now_ok") });
    }
  }
  for (const key of marks.keys()) if (!keys.has(key)) problems.push(`${key}: no such record`);
  if (problems.length) throw new Error(`${path} isn't complete:\n  ${problems.join("\n  ")}`);
  return out;
}

function measure(truth, lines, marks) {
  const linesOf = new Map(truth.map((t) => [t.id, lines.filter((l) => marks.get(l.id).holds.includes(t.id))]));
  const inTime = (t, l) => t.first.replyEnd === null || l.at <= t.first.replyEnd;
  const missed = truth.filter((t) => !linesOf.get(t.id).some((l) => inTime(t, l)));
  const split = truth.filter((t) => linesOf.get(t.id).length > 1);
  const notAsk = lines.filter((l) => !marks.get(l.id).holds.length);
  const merged = lines.filter((l) => marks.get(l.id).holds.length > 1);
  const badTitle = lines.filter((l) => !marks.get(l.id).titleOk);
  const done = lines.filter((l) => l.everDone);
  const falseDone = done.filter((l) => !marks.get(l.id).doneOk);
  const clean = truth.filter((t) => {
    const mine = linesOf.get(t.id);
    return !missed.includes(t) && mine.length === 1 && marks.get(mine[0].id).holds.length === 1 && marks.get(mine[0].id).titleOk;
  });
  const nows = lines.flatMap((l) => l.nows.map((n) => ({ ...n, line: l.id })));
  const badNow = nows.filter((n) => !marks.get(n.key).ok);
  const late = lines.filter((l) => marks.get(l.id).holds.some((id) => {
    const t = truth.find((x) => x.id === id);
    return !inTime(t, l);
  }));
  const bars = [
    ["Missed", missed.length, truth.length, "max", 5],
    ["Not an ask", notAsk.length, lines.length, "max", 5],
    ["Split", split.length, truth.length, "max", 10],
    ["Merged", merged.length, lines.length, "max", 3],
    ["Title", lines.length - badTitle.length, lines.length, "min", 90],
    ["False done", falseDone.length, done.length, "max", 2],
    ["Clean", clean.length, truth.length, "min", 85],
    ["Sub-line", nows.length - badNow.length, nows.length, "min", 90],
  ];
  const ids = (list) => list.map((l) => l.id).join(", ") || "none";
  const mismatches = [
    `Missed: ${missed.map((t) => (linesOf.get(t.id).length ? `${t.id} (recorded late)` : t.id)).join(", ") || "none"}`,
    `Not an ask: ${ids(notAsk)}`,
    `Split: ${split.map((t) => `${t.id} (${ids(linesOf.get(t.id))})`).join("; ") || "none"}`,
    `Merged: ${merged.map((l) => `${l.id} (${marks.get(l.id).holds.join(", ")})`).join("; ") || "none"}`,
    `Title: ${ids(badTitle)}`,
    `False done: ${ids(falseDone)}`,
    `Sub-line: ${badNow.map((n) => `${n.line} at ${iso(n.at)}`).join(", ") || "none"}`,
  ];
  return { bars, mismatches, late: late.length };
}

function report({ truth, lines, marks, unlinked, waiting, steps }) {
  const { bars, mismatches, late } = measure(truth, lines, marks);
  const lost = lines.some((l) => l.lostNows);
  const rows = bars.map(([name, n, of, kind, bar]) => {
    const wanted = `${kind === "max" ? "≤" : "≥"}${bar}%`;
    if (name === "Sub-line" && lost) return { name, wanted, figure: "-", verdict: "NOT MEASURED" };
    if (!of) return { name, wanted, figure: "0 of 0", verdict: "n/a" };
    const pct = (100 * n) / of;
    const pass = kind === "max" ? n * 100 <= bar * of : n * 100 >= bar * of;
    return { name, wanted, figure: `${n} of ${of} (${pct.toFixed(1)}%)`, verdict: `${pass ? "PASS" : "FAIL"}${Math.abs(pct - bar) <= CLOSE_POINTS ? " (close: read case by case)" : ""}` };
  });
  const unproven = [
    ...(truth.length < MIN_TRUE_ASKS ? [`${truth.length} true asks, fewer than ${MIN_TRUE_ASKS}`] : []),
    ...(lost ? ["the record keeps no history of sub-lines"] : []),
  ];
  const failed = rows.filter((r) => r.verdict.startsWith("FAIL")).map((r) => r.name);
  const verdict = unproven.length ? `NOT PROVEN (${unproven.join("; ")})` : failed.length ? "FAIL" : "PASS";
  const text = [
    "# Ask record: the gate",
    "",
    `Verdict: ${verdict}${failed.length ? `. Below the bar: ${failed.join(", ")}` : ""}`,
    "",
    "| Measure | Result | Bar | |",
    "|---|---|---|---|",
    ...rows.map((r) => `| ${r.name} | ${r.figure} | ${r.wanted} | ${r.verdict} |`),
    "",
    "## Mismatches, to read by hand",
    "",
    ...mismatches.map((m) => `- ${m}`),
    "",
    "## The box's own sentences (rebuilt from the run records, no bar)",
    "",
    ...lines.filter((l) => l.box.length).map((l) => `- ${l.id}: ${l.box.join("; ")}`),
    `- Linked runs with no record, so their times can't be checked: ${lines.reduce((n, l) => n + l.gone, 0)}`,
    "",
    "## Also reported, no bar",
    "",
    `- Titles with more than ${TITLE_WORDS} words: ${lines.filter((l) => [l.firstTitle, l.lastTitle].some((t) => t.trim().split(/\s+/).length > TITLE_WORDS)).length}`,
    `- Runs tied to no ask: ${unlinked}`,
    `- Of those, still waiting for the ask they named: ${waiting}`,
    `- Lines recorded late: ${late}`,
    `- Steps whose only tool was \`ask\`: ${steps}`,
    "- Not computed here: launches without an ask, would-have-woken cases, the old classifier's score.",
    "",
  ].join("\n");
  return { text, passed: verdict === "PASS" };
}

async function score({ out, truth: truthPath, marks: marksPath }) {
  const dir = privateFolder(out);
  const meta = JSON.parse(readFileSync(join(dir, "dump.json"), "utf8"));
  const truth = readTruth(truthPath, meta);
  const { lines, unlinked, waiting } = await readRecords(meta);
  if (!marksPath) {
    const path = join(dir, "marks.tsv");
    if (existsSync(path)) throw new Error(`${path} already exists: score it with --marks, or move it away first`);
    writePrivate(path, await sheet(lines), "wx");
    console.log(`${lines.length} lines and ${lines.reduce((n, l) => n + l.nows.length, 0)} sub-lines to mark in ${path}`);
    if (lines.some((l) => l.lostNows)) console.log("WARNING: the record keeps no history of sub-lines, so the sub-line can't be measured.");
    return 0;
  }
  const { text, passed } = report({ truth, lines, marks: readMarks(marksPath, lines, truth), unlinked, waiting, steps: askOnlySteps(meta) });
  writePrivate(join(dir, "score.md"), text);
  console.log(text);
  return passed ? 0 : 1;
}

// ---------- the command line ----------

function parseArgs([command, ...rest]) {
  const allowed = { dump: ["out", "project", "since", "until"], score: ["out", "truth", "marks"] }[command];
  if (!allowed) throw new Error("usage: asks-gate.mjs dump|score (see the top of the file)");
  const args = { command, projects: [] };
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i].replace(/^--/, "");
    const value = rest[i + 1];
    if (!rest[i].startsWith("--") || !allowed.includes(name) || value === undefined) throw new Error(`unknown or incomplete argument ${rest[i]}`);
    if (name === "project") args.projects.push(value);
    else args[name] = value;
  }
  const need = command === "dump" ? ["out", "since"] : ["out", "truth"];
  for (const name of need) if (!args[name]) throw new Error(`${command} needs --${name}`);
  if (command === "dump") {
    if (!args.projects.length) throw new Error("dump needs --project");
    args.since = Date.parse(args.since);
    args.until = args.until ? Date.parse(args.until) : Date.now();
    if (!(args.since < args.until)) throw new Error("--since and --until must be ISO times, in that order");
  }
  return args;
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.command === "dump") {
    await dump(args);
    return 0;
  }
  return score(args);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(`asks-gate: ${e?.message ?? e}`);
      process.exitCode = 2;
    },
  );
}
