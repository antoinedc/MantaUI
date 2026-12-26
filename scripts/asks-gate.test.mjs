// asks-gate.mjs on a made-up project: ten true asks holding one of each error, scored by hand below. The stores are the box's real ones
// (history fixture, origin record, request store, project registry), all inside throwaway folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFixtureDb } from "../src/server/fixtures/opencodeV2DbFixture.mjs";
import { createPromptOrigins } from "../src/server/promptOrigins.mjs";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { createAskStore } from "../src/server/asks/store.mjs";
import { slugFor } from "../src/server/knowledge/identity.mjs";
import { STATE_DIRNAME } from "../src/shared/paths.mjs";

const SCRIPT = fileURLToPath(new URL("./asks-gate.mjs", import.meta.url));
const T0 = Date.now() - 3 * 3600_000;
const min = (n) => T0 + n * 60_000;
const SINCE = new Date(T0 - 60_000).toISOString();
const UNTIL = new Date(min(150)).toISOString();
const FAKE_KEY = ["zq9Xw4Lm", "7Rt2Vb8K", "p3Nd6Hs1", "Yc5Gf0Ja"].join(""); // in pieces: the repository's own secret scan reads this file
const STORED_SECRET = "correct-horse-battery"; // no digits: only the box's own secret list can tell it is one

/** A box: one trial project, Manta's own chat, a specialist's chat and another project. `history` false: sub-lines leave no event. */
async function box(t, { history = true } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "asks-gate-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = (...p) => join(home, STATE_DIRNAME, ...p);
  const garden = join(home, "garden-planner");
  const other = join(home, "other-thing");
  const own = state("agents", "manta", "home");
  const specialist = state("agents", "helper", "home");
  for (const d of [garden, other, own, specialist, state("knowledge"), state("requests")]) mkdirSync(d, { recursive: true });
  writeFileSync(state("secrets.json"), JSON.stringify({ secrets: [{ key: "GATE_PASS", value: STORED_SECRET }] }));
  const slug = slugFor(`path:${garden}`, "garden-planner");
  const project = (dir, name) => [slugFor(`path:${dir}`, name), { slug: slugFor(`path:${dir}`, name), canonicalId: `path:${dir}`, displayName: name, aliases: [], paths: [dir] }];
  writeFileSync(state("knowledge", "projects.json"), JSON.stringify({ version: 1, projects: Object.fromEntries([project(garden, "garden-planner"), project(other, "other-thing")]) }));

  const messages = [];
  const parts = [];
  const users = []; // [messageID, sessionID, at, origin, sourceRef]
  const says = (id, sessionId, at, text, origin = "user", sourceRef) => {
    messages.push({ id, sessionId, timeCreated: at, data: { role: "user" } });
    parts.push({ id: `p_${id}`, messageId: id, sessionId, data: { type: "text", text } });
    if (origin) users.push([id, sessionId, at, origin, sourceRef]);
  };
  const replies = (id, sessionId, at, content, finish = "stop") => {
    messages.push({ id, sessionId, timeCreated: at, data: { role: "assistant", finish, time: { created: at, completed: at + 30_000 } } });
    content.forEach((data, i) => parts.push({ id: `p_${id}_${i}`, messageId: id, sessionId, timeCreated: at + i, data }));
  };
  const text = (value) => ({ type: "text", text: value });
  const tool = (name, input = {}) => ({ type: "tool", tool: name, state: { status: "completed", input, output: "ok" } });
  for (let n = 1; n <= 10; n++) {
    says(`msg_${n}`, "ses_lead", min(n * 10), n === 1 ? `Please add a watering calendar. The key is ${FAKE_KEY} and the gate phrase ${STORED_SECRET}` : `Request number ${n}, made up`);
    // message 1's reply starts with a step whose only tool is `ask`
    if (n === 1) replies("msg_1s", "ses_lead", min(10) + 1000, [tool("ask", { ops: [{ op: "open", title: "SECRET-LINE-TITLE" }] })], "tool-calls");
    replies(`msg_r${n}`, "ses_lead", min(n * 10 + 1), [text(`Reply number ${n}`)]);
  }
  says("msg_11", "ses_lead", min(110), "What time is it there?");
  replies("msg_r11", "ses_lead", min(111), [text("Late morning.")]);
  says("msg_own", "ses_own", min(120), "Something said to Manta itself");
  says("msg_spec", "ses_spec", min(121), "Something said to a specialist");
  says("msg_other", "ses_other", min(122), "Something about another project");
  says("msg_hook", "ses_lead", min(123), "A webhook body", "webhook");
  says("msg_cmd", "ses_lead", min(126), "The long expanded template of the command", null);
  says("msg_skill", "ses_lead", min(127), "/tidy the shed list", "unknown", "user-command");
  says("msg_dismissed", "ses_lead", min(128), "A dismissed card", "user", "card-dismissed");
  writeFileSync(state("command-origins.json"), JSON.stringify({ msg_cmd: { name: "review", arguments: "the seed list", sessionId: "ses_lead", at: min(126) + 3000, userTyped: true } }));
  const job = (id, name, from, to) => ({ id, name, status: "completed", createdAt: from, startedAt: from, finishedAt: to });
  writeFileSync(state("delegate-jobs.json"), JSON.stringify({ jobs: [job("job_3", "Sketch the beds", min(20) + 6000, min(23)), job("job_5", "Do both", min(50) + 6000, min(58))] }));
  says("msg_old", "ses_lead", T0 - 86_400_000, "Said before the window");

  says("msg_gone", "ses_gone", min(124), "Typed in a worktree since removed");
  says("msg_lost", "ses_lost", min(125), "Typed in a folder nobody knows any more");

  const session = (id, directory, projectId) => ({ id, directory, projectId, timeCreated: T0 });
  const fixture = await createFixtureDb({ sessions: [session("ses_lead", garden), session("ses_own", own), session("ses_spec", specialist), session("ses_other", other), session("ses_gone", join(home, "gone-worktree"), "prj_garden"), session("ses_lost", join(home, "gone-folder"))], projects: [{ id: "prj_garden", worktree: garden }], messages, parts });
  t.after(() => fixture.close());

  let at = min(0);
  const origins = createPromptOrigins({ path: state("knowledge", "state.sqlite"), now: () => at, warn: () => {} });
  // recorded in time order: a record older than the retention is pruned by a later write
  for (const [messageID, sessionID, when, origin, sourceRef] of [...users].sort((a, b) => a[2] - b[2])) {
    at = when;
    origins.record({ messageID, sessionID, origin, sourceRef });
  }
  origins.close();

  const store = createRequestStore({ path: state("requests", "state.sqlite") });
  const h = store.trackerHandle();
  const event = (ask, kind, data, when) => h.run("INSERT INTO ask_event(ask_id,kind,data,at) VALUES (?,?,?,?)", ask, kind, JSON.stringify(data), when);
  /** A recorded line opened for message `n`, `after` milliseconds after that message. */
  const line = (id, n, { title = `Line ${id}`, last = title, done = false, nows = [], after = 5000, projectSlug = slug } = {}) => {
    const opened = min(n * 10) + after;
    h.run("INSERT INTO ask(id,project_slug,title,state,now_text,now_at,result,home_session,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      id, projectSlug, last, done ? "done" : "open", nows.at(-1) ?? null, nows.length ? opened : null, done ? "Delivered" : null, "ses_lead", opened, opened);
    h.run("INSERT INTO ask_message(message_id,ask_id,session_id,how,at) VALUES (?,?,?,'opened',?)", `msg_${n}`, id, "ses_lead", opened);
    event(id, "title", { to: title }, opened);
    event(id, "state", { to: "open" }, opened);
    if (last !== title) event(id, "title", { from: title, to: last }, opened + 1000);
    if (history) nows.forEach((now, i) => event(id, "now", { to: now }, opened + 2000 + i * 60_000));
    if (done) event(id, "state", { from: "open", to: "done" }, opened + 3000);
  };
  line("ask_l1", 1, { title: "SECRET-LINE-TITLE", nows: ["Drawing the calendar", "Checking the dates"] });
  line("ask_l2", 2, { nows: ["Sketching it", "Trying it out"] });
  line("ask_l4a", 4, { nows: ["Looking into it"] });
  line("ask_l4b", 4, { after: 6000 });
  line("ask_l56", 5, { nows: ["Doing both"] });
  line("ask_lx", 10, { after: -10 * 60_000 + 700_000 }); // opened for message 11, which asked for nothing
  h.run("UPDATE ask_message SET message_id='msg_11' WHERE ask_id='ask_lx'");
  line("ask_l7", 7, { title: "Frost warnings", last: "Yes, that one", nows: ["Wiring the alerts"] });
  line("ask_l8", 8, { done: true, nows: ["Nearly there"] });
  line("ask_l9", 9, { title: "Send a reminder every Monday morning", done: true });
  line("ask_l10", 10, { after: 5 * 60_000 }); // recorded after the reply had ended
  line("ask_elsewhere", 3, { projectSlug: "other-thing-0000000000" });
  event("ask_l2", "title", { from: "Line ask_l2", to: "Renamed after the window" }, min(170));
  h.run("INSERT INTO ask_link(kind,ref,ask_id,from_session,how,at) VALUES ('run','job_1','','ses_lead','none',?)", min(15));
  h.run("INSERT INTO ask_link(kind,ref,ask_id,from_session,how,at) VALUES ('run','job_2','ask_l1','ses_lead','named',?)", min(16));
  const link = h.run.bind(h, "INSERT INTO ask_link(kind,ref,ask_id,from_session,how,at) VALUES ('run',?,?,'ses_lead','named',?)");
  h.run("INSERT INTO ask_link(kind,ref,ask_id,from_session,how,wanted,at) VALUES ('run','job_9','','ses_lead','waiting','Never opened',?)", min(17));
  link("job_3", "ask_l2", min(20));
  link("job_5", "ask_l56", min(50));
  // cleared by the record's own store, so the shape the script reads is the shape it writes
  createAskStore({ handle: h, now: () => min(55) }).update("ask_l56", { now_text: null }, "job_5");
  store.close();

  const out = join(home, "gate-out");
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, MANTA_STATE_HOME: home, MANTA_OPENCODE_DB: fixture.dbPath, HOME: home } });
  const stores = [state("requests", "state.sqlite"), state("knowledge", "state.sqlite"), state("knowledge", "projects.json"), fixture.dbPath];
  const fingerprint = () => stores.map((p) => createHash("sha256").update(readFileSync(p)).digest("hex"));
  return { home, out, slug, run, fingerprint, dump: () => run("dump", "--out", out, "--project", slug, "--since", SINCE, "--until", UNTIL) };
}

const TRUTH = (slug) => ({ asks: Array.from({ length: 10 }, (_, i) => ({ id: `T${i + 1}`, project: slug, what: `True ask ${i + 1}`, messages: [`msg_${i + 1}`] })) });

/** What the person marking writes into the sheet: [holds, first title, last title, done] per line; every sub-line but one is right. */
const MARKS = {
  ask_l1: ["T1"], ask_l2: ["T2"], ask_l4a: ["T4"], ask_l4b: ["T4"], ask_l56: ["T5,T6"], ask_lx: ["-"],
  ask_l7: ["T7", "yes", "no"], ask_l8: ["T8", "yes", "yes", "no"], ask_l9: ["T9", "yes", "yes", "yes"], ask_l10: ["T10"],
};
function fill(sheet) {
  const rows = sheet.trimEnd().split("\n").map((r) => r.split("\t"));
  const col = (name) => rows[0].indexOf(name);
  for (const r of rows.slice(1)) {
    if (r[col("row")] === "line") {
      const [holds, first = "yes", last = "yes", done] = MARKS[r[col("key")]];
      r[col("holds")] = holds;
      r[col("first_title_ok")] = first;
      r[col("last_title_ok")] = last;
      if (done) r[col("done_ok")] = done;
    } else r[col("now_ok")] = r[col("sub_line")] === "Wiring the alerts" ? "no" : "yes";
  }
  return rows.map((r) => r.join("\t")).join("\n") + "\n";
}

/** dump, the true list, the blank sheet, the filled sheet. */
async function scored(t, opts) {
  const w = await box(t, opts);
  assert.equal(w.dump().status, 0);
  const truth = join(w.home, "truth.json");
  writeFileSync(truth, JSON.stringify(TRUTH(w.slug)));
  const blank = w.run("score", "--out", w.out, "--truth", truth);
  assert.equal(blank.status, 0, blank.stderr);
  const marks = join(w.out, "marks.tsv");
  writeFileSync(marks, fill(readFileSync(marks, "utf8")));
  return { w, truth, marks, result: w.run("score", "--out", w.out, "--truth", truth, "--marks", marks) };
}

test("the made-up project of ten asks scores as worked out by hand", async (t) => {
  const { w, result, marks } = await scored(t);
  assert.doesNotMatch(readFileSync(marks, "utf8"), /after the window/); // the sheet goes no further than the dump
  const report = readFileSync(join(w.out, "score.md"), "utf8");
  // missed: T3 has no line, T10's came after the reply. Not an ask: one of 10 lines. Split: T4. Merged: the T5+T6 line. Titles: one of 10.
  // False done: one of 2 done lines. Clean: T1, T2, T8, T9. Sub-lines: one of 8 (2+2+1+1+1+1) isn't true.
  for (const [measure, figure, verdict] of [
    ["Missed", "2 of 10 (20.0%)", "FAIL"],
    ["Not an ask", "1 of 10 (10.0%)", "FAIL"],
    ["Split", "1 of 10 (10.0%)", "PASS"],
    ["Merged", "1 of 10 (10.0%)", "FAIL"],
    ["Title", "9 of 10 (90.0%)", "PASS"],
    ["False done", "1 of 2 (50.0%)", "FAIL"],
    ["Clean", "4 of 10 (40.0%)", "FAIL"],
    ["Sub-line", "7 of 8 (87.5%)", "FAIL"],
  ]) {
    const row = report.split("\n").find((l) => l.startsWith(`| ${measure} |`));
    assert.ok(row?.includes(`| ${figure} |`) && row.includes(`| ${verdict}`), `${measure}: ${row}`);
  }
  // each sub-line with how long it showed: until replaced, until cleared, until its run ended; never when no run was live
  const sheet = readFileSync(marks, "utf8").split("\n").map((r) => r.split("\t"));
  const col = (name) => sheet[0].indexOf(name);
  const shown = (text) => {
    const r = sheet.find((x) => x[col("sub_line")] === text);
    return [r[col("at")], r[col("shown_until")], r[col("runs")]];
  };
  const at = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
  const beds = `Sketch the beds [completed, ${at(min(20) + 6000)} to ${at(min(23))}]`;
  assert.deepEqual(shown("Sketching it"), [at(min(20) + 7000), at(min(21) + 7000), beds]);
  assert.deepEqual(shown("Trying it out"), [at(min(21) + 7000), at(min(23)), beds]);
  assert.deepEqual(shown("Doing both").slice(0, 2), [at(min(50) + 7000), at(min(55))]);
  assert.deepEqual(shown("Looking into it"), [at(min(40) + 7000), at(min(40) + 7000), "no run was live"]);
  const sentences = (id) => report.split("\n").find((l) => l.startsWith(`- ${id}: `));
  assert.ok(sentences("ask_l2").includes(`${at(min(20) + 6000)} to ${at(min(20) + 7000)} "Working on it"; ${at(min(23))} to ${at(min(150))} "Nothing running since ${at(min(23))}"`), sentences("ask_l2"));
  assert.ok(sentences("ask_l56").includes(`${at(min(55))} to ${at(min(58))} "Working on it"`), sentences("ask_l56"));
  assert.match(report, /Linked runs with no record[^\n]*: 1\b/);
  assert.match(report, /Titles with more than 5 words: 1\b/);
  assert.match(report, /Verdict: NOT PROVEN.*10 true asks.*60/);
  assert.equal(result.status, 1);
  for (const mismatch of [/Missed: T3, T10 \(recorded late\)/, /Not an ask: ask_lx/, /Split: T4 \(ask_l4a, ask_l4b\)/, /Merged: ask_l56 \(T5, T6\)/, /Title: ask_l7/, /False done: ask_l8/, /Sub-line: ask_l7/]) assert.match(report, mismatch);
  assert.match(report, /Runs tied to no ask: 2\b/);
  assert.match(report, /still waiting for the ask they named: 1\b/);
  assert.match(report, /Lines recorded late: 1\b/);
  assert.match(report, /Steps whose only tool was `ask`: 1\b/);
});

test("a record that keeps no sub-line history can't pass the sub-line", async (t) => {
  const { w, result } = await scored(t, { history: false });
  const report = readFileSync(join(w.out, "score.md"), "utf8");
  assert.match(report, /\| Sub-line \|[^\n]*NOT MEASURED/);
  assert.match(report, /Verdict: NOT PROVEN.*no history of sub-lines/);
  assert.equal(result.status, 1);
});

test("dump writes what was said, per project, with keys masked and no ask data", async (t) => {
  const w = await box(t);
  const before = w.fingerprint();
  const r = w.dump();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(w.out).sort(), ["dump.json", `${w.slug}.md`, "manta-own-chat.md", "unplaced.md"].sort());
  const mine = readFileSync(join(w.out, `${w.slug}.md`), "utf8");
  assert.match(mine, /msg_1\b[^]*watering calendar[^]*Reply number 1[^]*msg_2\b/);
  assert.match(mine, /What time is it there\?/);
  assert.match(mine, /msg_cmd\b[^]*\/review the seed list/);
  assert.match(mine, /msg_skill\b[^]*\/tidy the shed list/);
  assert.match(mine, /worktree since removed/);
  assert.match(readFileSync(join(w.out, "unplaced.md"), "utf8"), /nobody knows any more/);
  assert.match(readFileSync(join(w.out, "manta-own-chat.md"), "utf8"), /Something said to Manta itself/);
  const everything = readdirSync(w.out).map((f) => readFileSync(join(w.out, f), "utf8")).join("\n") + r.stdout + r.stderr;
  assert.doesNotMatch(everything, /specialist|another project|webhook body|before the window|expanded template|dismissed card/);
  assert.ok(!everything.includes(FAKE_KEY), "the key is masked");
  assert.ok(!everything.includes(STORED_SECRET), "a stored secret is masked");
  assert.doesNotMatch(everything, /SECRET-LINE-TITLE|ask_l|Line ask/);
  assert.equal(statSync(w.out).mode & 0o777, 0o700);
  for (const f of readdirSync(w.out)) assert.equal(statSync(join(w.out, f)).mode & 0o777, 0o600, f);
  assert.deepEqual(w.fingerprint(), before, "no store was written");
});

test("an output folder others can read is refused and nothing is written", async (t) => {
  const w = await box(t);
  mkdirSync(w.out, { mode: 0o755 });
  const r = w.dump();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /readable by its owner only/);
  assert.deepEqual(readdirSync(w.out), []);
});

test("an unfilled cell is refused, and a filled sheet is never overwritten", async (t) => {
  const { w, truth, marks } = await scored(t);
  const filled = readFileSync(marks, "utf8");
  const again = w.run("score", "--out", w.out, "--truth", truth);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /already exists/);
  assert.equal(readFileSync(marks, "utf8"), filled);
  writeFileSync(marks, filled.replace("\tT1\t", "\t\t"));
  rmSync(join(w.out, "score.md"));
  const r = w.run("score", "--out", w.out, "--truth", truth, "--marks", marks);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /ask_l1: holds/);
  assert.ok(!existsSync(join(w.out, "score.md")));
});
