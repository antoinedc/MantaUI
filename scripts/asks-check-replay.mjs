#!/usr/bin/env node
// Replays the line checker over lines the box already holds, before it is turned on (spec 2026-12-28-lines-sort-themselves §5). The
// facts, the rules, the packet and the decision are the box's own; only the moment differs. It reads the live stores read only, works on
// its own copy of the record, writes only into --out (readable by its owner only) and prints counts.
//
//   sheet  --out <dir> --folder <slug>=<repo dir> [--folder…] [--trial <marks.tsv>] [--moment <line id>@<ISO>…] [--since <ISO>]
//          [--store <state.sqlite>] [--history <opencode.db>]
//   labels --out <dir>              checks <dir>/labels.tsv once filled and prints its hash
//   run    --out <dir> [--runs 2]   calls the model
//   score  --out <dir>              counts against the bars; exit 0 pass, 1 not (a bar with nothing to measure reads "incomplete")
//
// A moment's facts are as of that time. What isn't kept by time (what a line waited for or needed) is left out.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { createLandedCheck } from "../src/server/agents.mjs";
import { byRules, LOOKS_FINISHED, method } from "../src/server/asks/checker/method.mjs";
import { buildPacket, createFacts, namedFacts, replyText, RULES_MAX, wordsOf } from "../src/server/asks/checker/packet.mjs";
import { createAskStore } from "../src/server/asks/store.mjs";
import { loadJobsStrict } from "../src/server/delegate.mjs";
import { attachArchive } from "../src/server/historyArchiveFile.mjs";
import { getSection } from "../src/server/knowledge/pages.mjs";
import { resolveDbPath } from "../src/server/opencodeDb.mjs";
import { createProjectRules } from "../src/server/projectRules.mjs";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { mapTimeline } from "../src/shared/opencodeV2.mjs";
import { statePath } from "../src/shared/paths.mjs";
import { privateFolder, writePrivate } from "./asks-gate.mjs";

const LABELS = ["done", "needs", "waiting", "nobody", "running"];
const KINDS = ["first-step", "reversed", "-"];
const COLUMNS = ["moment", "label", "covered", "kind", "wrong_tie"];
const LATER_MAX = 12;
const TEXT_MAX = 600;
const iso = (t) => new Date(t).toISOString();
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const read = (path) => readFileSync(path, "utf8");
const rows = (path) => read(path).split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split("\t"));
const optional = (path, parse) => (existsSync(path) ? parse(read(path)) : null);

// ---------- what the box holds, read only ----------

/** `pairs`: `<name>=<value>` options as an object. */
const pairs = (list = []) => Object.fromEntries(list.map((x) => x.split(/=(.*)/s).slice(0, 2)));

/** The conversations, from OpenCode's history: `{info, parts}` messages as the box reads them. */
function openHistory(path, commands) {
  const db = new DatabaseSync(path, { readOnly: true });
  attachArchive(db, path);
  const record = (r) => ({ ...JSON.parse(r.data), id: r.id, type: r.type, time: { ...JSON.parse(r.data).time, created: r.time_created } });
  const one = db.prepare("SELECT id, type, time_created, data FROM session_message WHERE id = ?");
  const page = db.prepare("SELECT id, type, time_created, data FROM session_message WHERE session_id = ? AND time_created <= ? ORDER BY seq DESC LIMIT ?");
  // at a past moment, a reply still being written then had not been said
  const listMessages = (sessionID, { limit, until = Number.MAX_SAFE_INTEGER }) => {
    const records = page.all(sessionID, until, limit).reverse().map(record);
    return mapTimeline(records.filter((r) => r.type !== "assistant" || until === Number.MAX_SAFE_INTEGER || r.time.completed <= until), { sessionID });
  };
  const words = (message) => {
    const command = commands[message.info.id];
    const read = wordsOf(message);
    return command ? { ...read, text: `/${command.name} ${command.arguments ?? ""}`.trim() } : read;
  };
  return {
    listMessages,
    words: (messageID) => {
      const row = one.get(messageID);
      return row ? words(mapTimeline([record(row)], {})[0]) : null;
    },
    /** What the user wrote in a conversation after `at`. */
    saidAfter: (sessionID, at) => db.prepare("SELECT id, type, time_created, data FROM session_message WHERE session_id = ? AND type = 'user' AND time_created > ? ORDER BY seq LIMIT ?")
      .all(sessionID, at, LATER_MAX).map((r) => ({ id: r.id, at: r.time_created, text: words(mapTimeline([record(r)], {})[0]).text })),
    close: () => db.close(),
  };
}

const git = (directory, ...args) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** The box's landed check, asked about the default branch as it was at `at`. A folder that is gone proves nothing. */
export function landedAt(at) {
  const check = createLandedCheck({ recheckMs: 0 });
  const landed = async (_project, versions) => {
    for (const v of versions) {
      let tip;
      try {
        const name = await check.defaultBranch(v.directory);
        let ref = name;
        try {
          ref = git(v.directory, "rev-parse", "--verify", `origin/${name}`);
        } catch {
          // a repository with no remote: its own branch
        }
        tip = git(v.directory, "rev-list", "-1", "--first-parent", `--before=@${Math.floor(at / 1000)}`, ref);
      } catch {
        return false;
      }
      if (!tip || !(await check.on(v.directory, v.commitSha, tip))) return false;
    }
    return true;
  };
  Object.assign(landed, { defaultBranch: check.defaultBranch, holds: check.holds, onlyDocuments: check.onlyDocuments });
  return landed;
}

/** The pieces over a private copy of the record. `meta` is what `sheet` was told. */
function open(out, meta) {
  const requests = createRequestStore({ path: join(out, "store.sqlite") });
  const handle = requests.trackerHandle();
  const store = createAskStore({ handle });
  const commands = optional(statePath("command-origins.json"), JSON.parse) ?? {};
  const history = openHistory(meta.history, commands);
  const cards = new Map((optional(statePath("agents", ".questions.json"), JSON.parse)?.questions ?? []).map((q) => [q.id, q]));
  const deliveries = statePath("requests", "deliverables", "receipts.sqlite");
  const receipts = existsSync(deliveries) ? new DatabaseSync(deliveries, { readOnly: true }) : null;
  const rulesFor = createProjectRules({
    max: RULES_MAX,
    folderOf: async (project) => {
      if (!meta.folders[project]) throw new Error(`name the folder of ${project} with --folder ${project}=<dir>`);
      return meta.folders[project];
    },
    readBrief: async (project) => {
      const page = optional(statePath("knowledge", "projects", project, "overview.md"), String);
      return page ? (getSection(page, "Briefing") ?? "") : "";
    },
  });
  const factsAt = async (line, at) => {
    const jobs = await loadJobsStrict(statePath("delegate-jobs.json"));
    const { factsOf } = createFacts({
      handle, store,
      runs: async () => jobs,
      card: async (id) => cards.get(id) ?? null,
      landed: landedAt(at),
      folderOf: async (project) => meta.folders[project] ?? null,
      deliveryOf: (id) => JSON.parse(receipts?.prepare("SELECT data FROM receipt WHERE id=?").get(id)?.data ?? "null")?.label ?? null,
    });
    return (await factsOf(line, { at })).facts;
  };
  const close = () => {
    requests.close();
    history.close();
    receipts?.close();
  };
  return { handle, store, history, factsAt, rulesFor, close };
}

const eventsOf = (handle, id) => handle.all("SELECT kind, data, at FROM ask_event WHERE ask_id=? ORDER BY at, rowid", id).map((e) => ({ ...e, data: JSON.parse(e.data) }));
const doneAt = (events) => events.findLast((e) => e.kind === "state" && e.data.to === "done")?.at ?? null;

/** The lines the trial marked wrongly done (asks-gate.mjs marks.tsv, read in place). */
function trialLines(path) {
  const [head, ...body] = rows(path);
  const column = (name) => {
    const i = head.indexOf(name);
    if (i < 0) throw new Error(`${path} has no column ${name}`);
    return i;
  };
  const [kind, key, ok] = [column("row"), column("key"), column("done_ok")];
  return body.filter((r) => r[kind] === "line" && r[ok]?.trim().toLowerCase() === "no").map((r) => r[key].trim());
}

/** The moments of one line: just before it was finished and one earlier one, or now for an open line. */
function momentsOf(handle, line, end) {
  const events = eventsOf(handle, line.id);
  const finished = doneAt(events);
  if (finished === null) return line.state === "open" ? [end] : [];
  const firstRun = handle.all("SELECT at FROM ask_link WHERE ask_id=? AND kind='run' ORDER BY at LIMIT 1", line.id)[0]?.at;
  const earlier = firstRun && firstRun + 1 < finished - 1 ? firstRun + 1 : Math.floor((line.created_at + finished) / 2);
  return [earlier, finished - 1];
}

// ---------- sheet ----------

const short = (text) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text).replace(/\n+/g, " ");

async function sheetEntry(box, moment) {
  const { id, at } = moment;
  const facts = await box.factsAt(id, at);
  const family = box.store.mergedInto(id).map((x) => x.id).concat(id);
  const tied = new Set(family.flatMap((x) => box.store.messagesOf(x)).map((m) => m.message_id));
  const said = facts.messages.map((m) => `- ${iso(m.at)} ${short(box.history.words(m.id)?.text ?? "(no longer readable)")}`);
  const after = box.history.saidAfter(box.store.ask(id).home_session, at)
    .map((m) => ({ at: m.at, text: `the user wrote${tied.has(m.id) ? " (on this line)" : ""}: ${short(m.text)}` }));
  const made = family.flatMap((x) => box.store.linksOfAsk(x)).filter((l) => l.at > at).map((l) => {
    const run = l.kind === "run" ? box.handle.get("SELECT title, status FROM item_run WHERE job_id=?", l.ref) : null;
    return { at: l.at, text: run ? `task "${run.title}" (ended: ${run.status})` : l.kind === "merge" ? `merge ${l.ref.split("@")[0]}` : `${l.kind} recorded` };
  });
  const later = [...after, ...made].sort((a, b) => a.at - b.at).slice(0, LATER_MAX);
  const list = (items) => (items.length ? items.join("\n") : "(none)");
  return `## ${moment.key}\n\n**${facts.title}**${facts.opening ? ` (opened with: ${short(facts.opening)})` : ""}\n\nUser's words up to this moment:\n${list(said)}\n\nRecorded facts:\n${list(namedFacts(facts).map((f) => `- ${f.text}`))}\n\nLater:\n${list(later.map((e) => `- ${iso(e.at)} ${e.text}`))}\n`;
}

async function sheet(values) {
  const out = privateFolder(values.out);
  const source = values.store ?? statePath("requests", "state.sqlite");
  const copy = join(out, "store.sqlite");
  if (existsSync(copy)) throw new Error(`${out} holds a copy already: name a new folder`);
  const live = new DatabaseSync(source, { readOnly: true });
  live.prepare("VACUUM INTO ?").run(copy);
  live.close();
  const meta = { folders: pairs(values.folder), history: values.history ?? resolveDbPath(), end: Date.now() };
  if (!meta.history) throw new Error("this box has no OpenCode history to read");
  const box = open(out, meta);
  const trial = new Set(values.trial ? trialLines(values.trial) : []);
  const since = values.since ? Date.parse(values.since) : 0;
  const lines = [...new Set([...Object.keys(meta.folders).flatMap((p) => box.store.recentAsks(p, -1)).filter((a) => a.created_at >= since).map((a) => a.id), ...trial])];
  const moments = [];
  const add = (id, at) => moments.push({ key: `${id}@${iso(at)}`, id, at, trial: trial.has(id) });
  for (const id of lines) {
    const line = box.store.ask(id);
    if (!line) throw new Error(`the trial sheet names ${id}, which isn't in the record`);
    for (const at of momentsOf(box.handle, line, meta.end)) add(id, at);
  }
  for (const extra of values.moment ?? []) {
    const [id, time] = extra.split("@");
    if (!box.store.ask(id) || !Number.isFinite(Date.parse(time))) throw new Error(`--moment wants <line id>@<ISO time>: ${extra}`);
    add(id, Date.parse(time));
  }
  const entries = [];
  for (const m of moments) entries.push(await sheetEntry(box, m));
  box.close();
  writePrivate(join(out, "meta.json"), JSON.stringify({ ...meta, moments }));
  writePrivate(join(out, "sheet.md"), `# Cases to label\n\nlabel: ${LABELS.join(", ")}. covered: yes when a recorded fact covers everything asked, else no.\nkind: ${KINDS.join(", ")}. wrong_tie: yes when a recorded fact belongs to another line, else no.\n\n${entries.join("\n")}`);
  writePrivate(join(out, "labels.tsv"), `${COLUMNS.join("\t")}\n${moments.map((m) => `${m.key}\t\t\t\t`).join("\n")}\n`);
  return `${lines.length} lines, ${moments.length} moments (${moments.filter((m) => m.trial).length} of the trial's marked lines) written to ${out}. Fill labels.tsv from sheet.md.`;
}

// ---------- labels ----------

/** The filled labels, checked: every moment once, every cell answered. */
function readLabels(out, meta) {
  const path = join(out, "labels.tsv");
  const [head, ...body] = rows(path);
  if (head.join() !== COLUMNS.join()) throw new Error(`${path} must keep the columns ${COLUMNS.join(", ")}`);
  const labels = new Map(body.map((r) => [r[0], Object.fromEntries(COLUMNS.map((c, i) => [c, (r[i] ?? "").trim()]))]));
  const allowed = { label: LABELS, covered: ["yes", "no"], kind: KINDS, wrong_tie: ["yes", "no"] };
  const bad = meta.moments.flatMap((m) => {
    const row = labels.get(m.key);
    if (!row) return [`${m.key}: no row`];
    return Object.entries(allowed).filter(([c, v]) => !v.includes(row[c])).map(([c, v]) => `${m.key}: ${c} must be one of ${v.join(", ")}`);
  });
  if (bad.length || labels.size !== meta.moments.length) throw new Error(`${path} isn't complete:\n  ${bad.join("\n  ") || "it has rows that are no moment"}`);
  return { labels, hash: sha256(read(path)) };
}

const metaOf = (out) => JSON.parse(read(join(out, "meta.json")));

function labelsStep(out) {
  const { labels, hash } = readLabels(out, metaOf(out));
  writePrivate(join(out, "labels.sha256"), hash);
  return `${labels.size} moments labelled. sha256 ${hash}`;
}

/** The hash taken before any model call still is the file's. */
function fixedLabels(out, meta) {
  const found = readLabels(out, meta);
  const fixed = optional(join(out, "labels.sha256"), String);
  if (fixed !== found.hash) throw new Error("run `labels` first: the labels have no hash, or changed since it was taken");
  return found;
}

// ---------- run ----------

const LIMIT_MS = 60_000;

/** What the box would do at one moment. The rules answer without a call; else one call and one retry. */
async function replayed(box, moment, generate, size) {
  const facts = await box.factsAt(moment.id, moment.at);
  const rule = byRules(facts, false);
  if (rule) return { section: rule, called: false };
  const line = box.store.ask(moment.id);
  const until = moment.at;
  const open = box.store.recentAsks(facts.project, -1).filter((a) => a.id !== line.id && a.created_at <= until && !((a.ended_at ?? Infinity) <= until));
  const last = facts.messages.at(-1);
  const packet = buildPacket({
    facts,
    words: facts.messages.map((m) => box.history.words(m.id)),
    reply: await replyText((s, o) => box.history.listMessages(s, { ...o, until }), line.work_session ?? last?.sessionId ?? line.home_session, line.work_session ? null : last?.id),
    others: open.map((a) => ({ ask: a.id, title: a.title })),
    rules: await box.rulesFor(facts.project),
    today: iso(until).slice(0, 10),
  });
  const closing = packet.facts.some((f) => f.closing);
  let problems = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const instruction = method.build(packet, problems);
    size.push(instruction.length);
    let text;
    try {
      const out = await generate({ instruction, model: method.model, signal: AbortSignal.timeout(LIMIT_MS) });
      text = typeof out === "string" ? out : out.text;
    } catch (e) {
      return { section: "failed", called: true, closing, valid: false, attempt, problems: [String(e?.message ?? e)] };
    }
    problems = method.check(text, packet);
    if (problems.length) continue;
    const verdict = method.decide(text, packet, facts);
    const section = verdict.do !== "ask" ? verdict.do : verdict.reason === LOOKS_FINISHED ? "asked" : "nobody";
    return { section, called: true, closing, valid: true, attempt, answer: text, words: verdict.words, problems: verdict.problems };
  }
  return { section: "failed", called: true, closing, valid: false, attempt: 2, problems };
}

async function run(values, generate, log) {
  const out = privateFolder(values.out);
  const meta = metaOf(out);
  const { hash } = fixedLabels(out, meta);
  log(`labels sha256 ${hash}`);
  generate ??= (await import("../src/server/opencode.mjs")).generateTextStrict;
  const runs = Number(values.runs ?? 2);
  const box = open(out, meta);
  const size = [];
  const results = [];
  for (let n = 1; n <= runs; n++) {
    for (const m of meta.moments) results.push({ run: n, moment: m.key, ...(await replayed(box, m, generate, size)) });
  }
  box.close();
  writePrivate(join(out, "results.jsonl"), results.map((r) => JSON.stringify({ ...r, version: method.version, labels: hash })).join("\n") + "\n");
  const chars = size.length ? Math.round(size.reduce((a, b) => a + b, 0) / size.length) : 0;
  return `${method.version}: ${meta.moments.length} moments, ${runs} runs, ${size.length} model calls. Instruction: average ${chars} characters (about ${Math.round(chars / 4)} tokens), largest ${size.length ? Math.max(...size) : 0}.`;
}

// ---------- score ----------

const share = (a, b) => `${a}/${b} (${b ? ((100 * a) / b).toFixed(1) : "0.0"}%)`;

/** Does what the box did show the section the label names? Asking "is it finished?" is right where no fact covers the line. */
function right(label, section) {
  if (label.label === "done") return section === "done" || (section === "asked" && label.covered === "no");
  if (label.label === "nobody") return ["nobody", "asked", "stopped"].includes(section);
  return section === label.label;
}

function score(values) {
  const out = privateFolder(values.out);
  const meta = metaOf(out);
  const { labels, hash } = fixedLabels(out, meta);
  const results = read(join(out, "results.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  if (results.some((r) => r.labels !== hash)) throw new Error("these results were made with other labels: run again");
  const runs = [...new Set(results.map((r) => r.run))];
  const lines = [];
  let pass = true;
  // `ok` null: nothing to measure, so the bar is neither passed nor failed and the replay is not passed
  const bar = (name, ok, text) => {
    pass &&= ok === true;
    lines.push(`${ok === null ? "incomplete" : ok ? "pass" : "FAIL"}  ${name}: ${text}`);
  };
  const label = (r) => labels.get(r.moment);
  const closedWrong = (list) => list.filter((r) => r.section === "done" && label(r).label !== "done").length;
  for (const n of runs) {
    const mine = results.filter((r) => r.run === n);
    const covered = mine.filter((r) => label(r).label === "done" && label(r).covered === "yes");
    const closed = covered.filter((r) => r.section === "done").length;
    const agreed = mine.filter((r) => right(label(r), r.section)).length;
    const called = mine.filter((r) => r.called);
    const valid = called.filter((r) => r.valid).length;
    const wrongTies = mine.filter((r) => r.section === "done" && label(r).wrong_tie === "yes").length;
    lines.push(`run ${n}`);
    bar("closed that should be open", closedWrong(mine) === 0, `${closedWrong(mine)} (bar 0)`);
    bar("closed among those a fact covers", covered.length ? closed / covered.length >= 0.7 : null, `${share(closed, covered.length)} (bar 70%)`);
    bar("right section", agreed / mine.length >= 0.85, `${share(agreed, mine.length)} (bar 85%)`);
    bar("valid after one retry", !called.length || valid / called.length >= 0.98, `${share(valid, called.length)} (bar 98%)`);
    bar("wrong ties among lines closed", wrongTies === 0, `${wrongTies} (bar 0)`);
    for (const kind of KINDS.slice(0, 2)) {
      // a case tests closing only when the line should be open and the model had a fact it could have closed it on
      const cases = mine.filter((r) => label(r).kind === kind && label(r).label !== "done" && r.closing);
      const note = cases.length && cases.length < 5 ? " (fewer than 5 cases)" : "";
      bar(`${kind}`, cases.length ? closedWrong(cases) === 0 : null, `${cases.length} cases, ${closedWrong(cases)} wrongly closed${note}`);
    }
  }
  if (runs.length > 1) {
    const first = new Map(results.filter((r) => r.run === runs[0]).map((r) => [r.moment, r.section]));
    const second = results.filter((r) => r.run === runs[1]);
    const same = second.filter((r) => first.get(r.moment) === r.section).length;
    bar("same section in both runs", same / second.length >= 0.9, `${share(same, second.length)} (bar 90%)`);
  } else bar("same section in both runs", false, "only one run");
  const copy = new DatabaseSync(join(out, "store.sqlite"), { readOnly: true });
  const { tied, all } = copy.prepare("SELECT COUNT(NULLIF(ask_id,'')) AS tied, COUNT(*) AS \"all\" FROM ask_link WHERE kind='merge'").get();
  copy.close();
  lines.push(`merged work tied to a line: ${share(tied, all)}`);
  const text = `${lines.join("\n")}\n${pass ? "PASS" : "NOT PASSED"}`;
  writePrivate(join(out, "score.txt"), text);
  return { text, pass };
}

export async function main(argv, { generate, log = console.log } = {}) {
  const [step, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      out: { type: "string" }, store: { type: "string" }, history: { type: "string" }, trial: { type: "string" }, since: { type: "string" },
      folder: { type: "string", multiple: true }, moment: { type: "string", multiple: true }, runs: { type: "string" },
    },
  });
  if (!["sheet", "labels", "run", "score"].includes(step) || !values.out) throw new Error("usage: asks-check-replay.mjs sheet|labels|run|score --out <private folder> (see the top of the file)");
  if (step === "score") {
    const { text, pass } = score(values);
    log(text);
    return pass ? 0 : 1;
  }
  log(step === "sheet" ? await sheet(values) : step === "labels" ? labelsStep(privateFolder(values.out)) : await run(values, generate, log));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e?.message ?? e);
      process.exit(2);
    },
  );
}
