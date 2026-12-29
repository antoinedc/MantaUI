// What moved, from the box's own records (spec 2026-12-29-voice-fluid-calls.md §3.3): fake readers, a temporary repository, made-up names.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLookup } from "./lookup.mjs";
import { createRecords, mergedCommitsOf, sayMoved, sayPartial, withoutRefs } from "./records.mjs";
import { fakeClock } from "./testKit.mjs";
import { voiceRecords } from "./wiring.mjs";

const HOUR = 60 * 60_000;
const NOW = 1_000_000; // fakeClock's start
const never = () => new Promise(() => {});
const same = async (texts) => texts;
const project = (name) => ({ slug: name.toLowerCase().replaceAll(" ", "-"), name });
const shipped = (itemId, title, commits = [], at = NOW - HOUR) => ({ itemId, title, kind: "shipped", at, data: { commits } });
const done = (itemId, title, at = NOW - HOUR, state = "done") => ({ itemId, title, kind: "state-set", at, data: { state } });
const commit = (sha, title, at = NOW - HOUR) => ({ sha, title, at });

function rig({ events = {}, commits = {}, now = {}, needs = {}, over = {}, scrub = same } = {}) {
  const clock = fakeClock();
  const seen = { ranges: [], warnings: [] };
  const readers = {
    trackerEvents: (slug, range) => (seen.ranges.push(range), events[slug] ?? []),
    mergedCommits: async (slug) => commits[slug] ?? [],
    workProject: async (slug) => ({ now: now[slug] ?? [] }),
    needsYou: async () => needs,
    sessionProject: (sid) => (sid === "ses_h" ? "harbor" : "lantern"),
    ...over,
  };
  const records = createRecords(readers, { clock, scrub, warn: (w) => seen.warnings.push(w) });
  return { records, clock, seen };
}

test("six projects, four with merges (one known from git only, one from the tracker only): all four are named", async () => {
  const names = ["Harbor", "Lantern", "Bluebird", "Dune", "Echo", "Fern"];
  const r = rig({
    events: {
      harbor: [shipped("i1", "the calendar fix", ["aaa"]), done("i1", "the calendar fix")],
      bluebird: [shipped("i2", "the search page")],
      dune: [shipped("i3", "the login form", ["ccc"])],
      echo: [done("i4", "the export task")],
    },
    commits: { harbor: [commit("aaa", "Fix the calendar"), commit("bbb", "the colour change")], lantern: [commit("ddd", "the import button")], dune: [commit("ccc", "Login form")] },
  });
  const out = await r.records.moved({ projects: names.map(project) });
  assert.deepEqual(out.rows.map((row) => row.name), ["Harbor", "Lantern", "Bluebird", "Dune", "Echo"]);
  assert.deepEqual(out.rows[0].merged, ["Fix the calendar", "the colour change"]); // git's list, when it has one
  assert.deepEqual(out.rows.at(-1).finished, ["the export task"]);
  assert.deepEqual([out.unread, out.label], [[], "recent"]);
  const { say } = sayMoved(out);
  for (const name of ["Harbor", "Lantern", "Bluebird", "Dune", "Echo"]) assert.ok(say.includes(name), say);
  assert.ok(!say.includes("Fern") && !/live|deploy/i.test(say), say);
  assert.ok(say.startsWith("Harbor merged Fix the calendar, and 1 more."), say);
});

test("merged projects come first, then the newest", async () => {
  const r = rig({
    events: { echo: [done("i1", "the newest task", NOW - 1000)] },
    commits: { harbor: [commit("a", "old", NOW - 5000)], lantern: [commit("b", "new", NOW - 2000)] },
  });
  const out = await r.records.moved({ projects: ["Echo", "Harbor", "Lantern"].map(project) });
  assert.deepEqual(out.rows.map((row) => row.name), ["Lantern", "Harbor", "Echo"]);
});

test("a task reopened or dropped after it was done is not finished", async () => {
  const r = rig({ events: { harbor: [done("i1", "reopened", NOW - 3 * HOUR), done("i1", "reopened", NOW - HOUR, "open"), done("i2", "dropped", NOW - HOUR, "dropped")] } });
  assert.deepEqual((await r.records.moved({ projects: [project("Harbor")] })).rows, []);
});

test("git's commits are the merged work: a shipped task and its squash or merge commit count once, and it is never finished", async () => {
  for (const title of ["The menu (#4)", "Merge branch 'side'"]) {
    const r = rig({
      events: { harbor: [shipped("i1", "the menu", ["tip"]), done("i1", "the menu")] },
      commits: { harbor: [commit("another-id", title)] },
    });
    for (const row of [(await r.records.moved({ projects: [project("Harbor")] })).rows[0], await r.records.one({ project: project("Harbor") })]) {
      assert.deepEqual([row.merged, row.finished], [[title], []]);
    }
  }
});

test("only the tracker's merges and finished tasks are asked of the tracker", async () => {
  const r = rig();
  await r.records.moved({ projects: [project("Harbor")] });
  await r.records.one({ project: project("Harbor") });
  assert.deepEqual(r.seen.ranges.map((range) => range.kinds), [["state-set", "shipped"], ["state-set", "shipped"]]);
});

test("of 500 titles the newest 10 are checked, and the total stays", async () => {
  const sent = [];
  const commits = Array.from({ length: 500 }, (_, i) => commit(`c${i}`, `change ${i}`, NOW - i));
  const events = Array.from({ length: 500 }, (_, i) => done(`i${i}`, `task ${i} done`, NOW - i));
  const r = rig({ commits: { harbor: commits }, events: { harbor: events }, scrub: async (texts) => (sent.push(...texts), texts) });
  const out = await r.records.moved({ projects: [project("Harbor")] });
  const [row] = out.rows;
  assert.equal(sent.length, 20);
  assert.deepEqual([row.merged.length, row.merged[0], row.merged[9], row.merged[10]], [500, "change 0", "change 9", ""]);
  assert.equal(row.finished.length, 500);
  assert.equal(sayMoved(out).say, "Harbor merged change 0, and 499 more.");
  assert.match(sayMoved(out).full, /\+490.*\+490/);
});

test("the periods are the box's days", async () => {
  const at = new Date(2026, 2, 15, 10, 30).getTime();
  const ranges = [];
  const records = createRecords({ trackerEvents: (_s, range) => (ranges.push(range), []), mergedCommits: async () => [] }, { clock: { now: () => at, setTimeout, clearTimeout }, scrub: same });
  for (const period of ["today", "yesterday", "week", "recent", undefined]) await records.moved({ projects: [project("Harbor")], period });
  const midnight = new Date(2026, 2, 15).getTime();
  assert.deepEqual(ranges.map(({ from, to }) => ({ from, to })), [
    { from: midnight, to: at },
    { from: new Date(2026, 2, 14).getTime(), to: midnight - 1 },
    { from: at - 7 * 24 * HOUR, to: at },
    { from: at - 24 * HOUR, to: at },
    { from: at - 24 * HOUR, to: at },
  ]);
});

test("a project whose reader hangs or fails is named as not read, and the others are said", async () => {
  const r = rig({
    commits: { lantern: [commit("a", "the export")] },
    over: {
      mergedCommits: async (slug) => (slug === "harbor" ? never() : slug === "dune" ? Promise.reject(new Error("no")) : slug === "lantern" ? [commit("a", "the export")] : []),
    },
  });
  let out = null;
  void r.records.moved({ projects: ["Harbor", "Lantern", "Dune"].map(project) }).then((o) => (out = o));
  await r.clock.advance(1499);
  assert.equal(out, null);
  await r.clock.advance(1);
  assert.deepEqual([out.unread, out.rows.map((row) => row.name)], [["harbor", "dune"], ["Lantern"]]);
  assert.equal(sayMoved(out).say, "Lantern merged the export. I couldn't read Harbor and Dune.");
  assert.match(sayMoved(out).full, /\nNot read: Harbor, Dune$/);
});

test("an aborted question stops", async () => {
  const r = rig({ over: { mergedCommits: never } });
  const stop = new AbortController();
  const asked = r.records.moved({ projects: [project("Harbor")], signal: stop.signal });
  stop.abort();
  await assert.rejects(asked, { name: "AbortError" });
});

test("nothing moved, and nothing read, are said differently", () => {
  const empty = { rows: [], unread: [], unreadNames: [], label: "recent" };
  assert.equal(sayMoved(empty).say, "Nothing was merged or finished in the last 24 hours.");
  assert.equal(sayMoved(empty, { language: "fr" }).say, "Rien n'a été fusionné ni terminé ces dernières 24 heures.");
  assert.equal(sayMoved({ ...empty, label: "week" }).say, "Nothing was merged or finished in the last 7 days.");
  assert.equal(sayMoved({ ...empty, label: "today" }, { language: "fr" }).say, "Rien n'a été fusionné ni terminé aujourd'hui.");
  assert.equal(sayMoved({ ...empty, unreadNames: ["Harbor"] }).say, "Nothing was merged or finished in the last 24 hours. I couldn't read Harbor.");
});

const NAMES = ["Harbor", "Lantern", "Bluebird", "Cedar Notes", "Dune", "Echo", "Fern", "Grove", "Heron", "Iris", "Juniper", "Kestrel", "Lagoon", "Meadow", "Nimbus", "Orchard", "Pebble", "Quartz", "Raven", "Sable"];
const TITLES = ["the calendar fix (#12)", "PR 12: the export of all the old invoices to a spreadsheet file", "Fix 3f9a2c1d in the settings page"];
const rowsOf = (n, finishedOnly) => NAMES.slice(0, n).map((name, i) => {
  const merged = i < n - finishedOnly;
  return { slug: name, name, at: NOW - i, merged: merged ? TITLES.slice(0, 1 + (i % 3)) : [], finished: merged ? [] : TITLES.slice(0, 2), running: [], waiting: [] };
});

/** Every project is named or counted. */
function accounted(say, rows) {
  const unnamed = (list) => list.filter((r) => !say.includes(r.name));
  const merged = unnamed(rows.filter((r) => r.merged.length));
  const finished = unnamed(rows.filter((r) => !r.merged.length));
  if (merged.length) {
    const n = Number(/(?:and|et) (\d+) (?:more|autres?), (?:all on screen|tout est)|^(\d+) proj/.exec(say)?.slice(1).find(Boolean));
    assert.equal(n, merged.length, say);
  }
  if (finished.length) {
    const tasks = rows.filter((r) => !r.merged.length).reduce((sum, r) => sum + r.finished.length, 0);
    assert.match(say, new RegExp(`\\b${tasks} (more finished|finished|autres tâches|tâches)`), say);
  }
}

test("0, 1, 3, 8 and 20 projects, both languages: short, every project spoken or counted and on the bar, no numbers spoken", () => {
  for (const language of ["en", "fr"]) {
    for (const n of [0, 1, 3, 8, 20]) {
      for (const finishedOnly of new Set([0, Math.floor(n / 3), n])) {
        for (const unreadNames of [[], ["Tundra"]]) {
          const rows = rowsOf(n, finishedOnly);
          const out = sayMoved({ rows, unreadNames, label: "yesterday" }, { language });
          for (const text of [out.say, out.names]) {
            assert.ok(text.length <= 180, `${text.length}: ${text}`);
            assert.doesNotMatch(text, /#\s?\d|\bPR\b|3f9a2c1d/, text);
            accounted(text, rows);
            for (const name of unreadNames) assert.ok(text.includes(name), text);
          }
          assert.ok(out.full.length <= 1200, `${out.full.length}`);
          const lines = out.full.split("\n");
          rows.forEach((row, i) => assert.ok(lines[i].startsWith(row.name), out.full));
        }
      }
    }
  }
});

test("many projects: sentences while every merged name still fits, then names, then finished ones", () => {
  const row = (name, merged, finished = []) => ({ name, merged, finished, running: [], waiting: [] });
  const rows = [row("Harbor", ["the calendar fix", "b", "c"]), row("Lantern", ["the new export page for every account, with the filters and the totals at the top"]), row("Bluebird", ["the search"]), row("Cedar Notes", ["the sync"]), row("Dune", ["the theme"]), row("Echo", [], ["the long cleanup of the old records"]), row("Fern", [], ["the long cleanup of the old pictures"])];
  const { say, names, full } = sayMoved({ rows, label: "recent" });
  assert.equal(say, "Harbor merged the calendar fix, and 2 more. Also merged: Lantern, Bluebird, Cedar Notes and Dune. Also finished tasks: Echo and Fern.");
  assert.equal(names, "Harbor merged 3 things. Lantern merged 1 thing. Bluebird merged 1 thing. Cedar Notes merged 1 thing. Dune merged 1 thing. Echo finished 1 task. Fern finished 1 task.");
  assert.equal(full.split("\n")[0], "Harbor: merged the calendar fix, b, c");
  assert.equal(sayMoved({ rows: [row("Lantern", [], ["the export task"])], label: "recent" }).say, "Lantern finished the export task.");
  assert.equal(sayMoved({ rows: [row("Harbor", ["x ".repeat(200)])], label: "recent" }).say.length <= 180, true);
});

test("pull request, task and commit numbers are taken out of what is said", () => {
  const cases = [
    ["Fix the calendar (#12)", "Fix the calendar"],
    ["Merged PR 12 today", "Merged today"],
    ["PR #12: the export", "the export"],
    ["Closes #12 and #13.", "Closes."],
    ["task 12 is done, see abc1234f", "task is done, see"],
    ["revert commit 1234567 now", "revert now"],
    ["Envoie les 12 factures : 2 fois", "Envoie les 12 factures : 2 fois"],
    ["Raise the limit to 1500000 and add an effaced note", "Raise the limit to 1500000 and add an effaced note"],
  ];
  for (const [text, want] of cases) assert.equal(withoutRefs(text), want, text);
});

test("titles lose secrets through the lookup's check and keep their numbers on the bar", async () => {
  const lookup = createLookup({ redactor: async () => ({ redact: async (text) => ({ text: text.replaceAll("openSesameValue", "[removed]") }) }) });
  const r = rig({ scrub: lookup.scrub, events: { harbor: [shipped("i1", "Rotate openSesameValue for nora@example.com (#12)")] } });
  const [row] = (await r.records.moved({ projects: [project("Harbor")] })).rows;
  assert.ok(!row.merged[0].includes("openSesameValue") && !row.merged[0].includes("nora@"), row.merged[0]);
  assert.ok(row.merged[0].endsWith("(#12)"), row.merged[0]);
});

test("when titles can't be checked, only names and counts are used", async () => {
  for (const scrub of [async () => null, async () => Promise.reject(new Error("down")), null]) {
    const r = rig({ scrub, events: { harbor: [shipped("i1", "a secret title"), shipped("i2", "another")] } });
    const out = await r.records.moved({ projects: [project("Harbor")] });
    assert.deepEqual(out.rows[0].merged, ["", ""]);
    const said = sayMoved(out);
    assert.equal(said.say, "Harbor merged 2 things.");
    assert.equal(said.full, "Harbor: merged 2");
  }
});

test("one project: the last 48 hours plus what runs and waits now", async () => {
  const r = rig({
    events: { harbor: [shipped("i1", "the calendar fix")] },
    now: { harbor: [{ title: "the older run", startedAt: 1 }, { title: "the newer run", startedAt: 2 }] },
    needs: {
      questions: [{ project: "harbor", state: "open", questions: [{ question: "Which colour?" }] }, { project: "lantern", state: "open", questions: [{ question: "no" }] }],
      chatQuestions: [{ sessionId: "ses_h", question: "Keep the old page?" }, { sessionId: "ses_l", question: "no" }],
      itemWaits: [{ project: "harbor", title: "the invoices" }],
      reviews: [{ project: "harbor", name: "the report", endedBlocked: true }],
      changes: [{ id: "c1", summary: "the new menu" }],
      changeProjects: { c1: "harbor" },
    },
  });
  const row = await r.records.one({ project: project("Harbor") });
  assert.deepEqual(row.merged, ["the calendar fix"]);
  assert.deepEqual(row.running, ["the newer run", "the older run"]);
  assert.deepEqual(row.waiting, ["Which colour?", "Keep the old page?", "the invoices", "the report", "the new menu"]);
  assert.deepEqual(r.seen.ranges.map(({ from, to }) => [from, to]), [[NOW - 48 * HOUR, NOW]]);
  assert.equal(await r.records.one({ project: project("Fern") }), null);
});

test("one project that can't be read is not taken for a quiet one; what was read is kept", async () => {
  const r = rig({ over: { mergedCommits: never } });
  let row;
  void r.records.one({ project: project("Harbor") }).then((o) => (row = o));
  await r.clock.advance(1500);
  assert.equal(row.unread, true);
  assert.equal(sayPartial(row, { name: "Harbor" }).say, "I can't read everything yet, and I couldn't read the task records for Harbor. I'll keep looking.");
  const some = rig({ events: { harbor: [done("i1", "the export")] }, over: { workProject: async () => Promise.reject(new Error("no")) } });
  assert.deepEqual((await some.records.one({ project: project("Harbor") })).finished, ["the export"]);
});

test("the partial answer, in both languages", () => {
  const row = { name: "Harbor", merged: ["the calendar fix (#12)"], finished: [], running: ["the export"], waiting: [] };
  const en = sayPartial(row, { name: "Harbor" });
  assert.equal(en.say, "I can't read everything yet. From the task records: Harbor merged the calendar fix. I'll tell you the rest.");
  assert.equal(en.names, "I can't read everything yet. From the task records: Harbor merged 1 thing. I'll tell you the rest.");
  assert.equal(en.full, "I can't read everything yet. From the task records:\nHarbor: merged the calendar fix (#12); running the export\nI'll tell you the rest.");
  assert.equal(sayPartial(null, { name: "Harbor" }).say, "I can't read everything yet, and the task records show nothing new for Harbor. I'll keep looking.");
  assert.equal(sayPartial(null, { name: "Harbor", language: "fr" }).say, "Je ne peux pas encore tout lire, et les tâches ne montrent rien de nouveau pour Harbor. Je continue à chercher.");
  for (const language of ["en", "fr"]) {
    for (const kind of ["merged", "finished", "running", "waiting"]) {
      const long = { name: "Harbor", merged: [], finished: [], running: [], waiting: [], [kind]: ["a very long title ".repeat(20), "b"] };
      const out = sayPartial(long, { name: "Harbor", language });
      assert.ok(out.say.length <= 180 && out.names.length <= 180, out.say);
    }
  }
});

// real git under a loaded test run can pass the 1 s limit; these tests are about what is read, not how fast
const SLOW = { gitMs: 20_000 };

/** A temporary repository; `git(...)` runs in it. */
async function repository(t) {
  const dir = await mkdtemp(join(tmpdir(), "voice-records-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "Nora", GIT_AUTHOR_EMAIL: "nora@example.com", GIT_COMMITTER_NAME: "Nora", GIT_COMMITTER_EMAIL: "nora@example.com", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" }).trim();
  return { dir, git, commit: (...messages) => (git("commit", "--allow-empty", "-q", ...messages.flatMap((m) => ["-m", m])), git("rev-parse", "HEAD")) };
}

test("merged commits are those of the default branch's first parents, in the range", async (t) => {
  const repo = await repository(t);
  repo.git("init", "-q", "-b", "main");
  repo.commit("the first page");
  repo.git("checkout", "-q", "-b", "side");
  repo.commit("work on the side");
  repo.git("checkout", "-q", "main");
  repo.git("merge", "-q", "--no-ff", "side", "-m", "Merge pull request #7 from made-up/side", "-m", "The side panel");
  repo.git("checkout", "-q", "-b", "unmerged");
  repo.commit("not merged");
  const plain = await mkdtemp(join(tmpdir(), "voice-plain-"));
  t.after(() => rm(plain, { recursive: true, force: true }));
  await writeFile(join(plain, "note.txt"), "x");

  const read = mergedCommitsOf(async () => [repo.dir, plain, join(plain, "gone"), repo.dir], SLOW);
  const range = { from: Date.now() - HOUR, to: Date.now() + HOUR };
  const commits = await read("harbor", range);
  assert.deepEqual(commits.map((c) => c.title), ["The side panel", "the first page"]);
  assert.deepEqual(await read("harbor", { from: range.to, to: range.to + HOUR }), []);

  // with a remote, the default branch is the remote's copy: a local commit isn't merged, and an unknown default says nothing
  repo.git("remote", "add", "origin", plain);
  assert.deepEqual(await read("harbor", range), []);
  repo.git("update-ref", "refs/remotes/origin/main", "refs/heads/main~1");
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  assert.deepEqual((await read("harbor", range)).map((c) => c.title), ["the first page"]);

  await assert.rejects(mergedCommitsOf(async () => [repo.dir], { gitMs: 1 })("harbor", range));
});

test("a remote whose default branch isn't recorded: origin's main or master, when exactly one is there", async (t) => {
  const repo = await repository(t);
  repo.git("init", "-q", "-b", "main");
  repo.commit("on the remote");
  repo.git("remote", "add", "origin", join(repo.dir, "elsewhere"));
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.commit("local only");
  const read = () => mergedCommitsOf(async () => [repo.dir], SLOW)("harbor", { from: Date.now() - HOUR, to: Date.now() + HOUR });
  const titles = async () => (await read()).map((c) => c.title);
  assert.deepEqual(await titles(), ["on the remote"]);
  repo.git("update-ref", "refs/remotes/origin/master", "HEAD");
  assert.deepEqual(await titles(), []);
  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  assert.deepEqual(await titles(), ["local only", "on the remote"]); // master alone
  repo.git("update-ref", "-d", "refs/remotes/origin/master");
  assert.deepEqual(await titles(), []);
});

test("the box's records read each project's registered folders, beside the question readers", async (t) => {
  const repo = await repository(t);
  repo.git("init", "-q", "-b", "main");
  repo.commit("the sync button");
  const records = voiceRecords({ readers: { trackerEvents: () => [] }, foldersOf: async (slug) => (slug === "harbor" ? [repo.dir] : []), scrub: same });
  let out; // the box's own 1 s limit applies here: asked again when a loaded run passed it
  for (let i = 0; i < 10 && out?.unread.length !== 0; i++) out = await records.moved({ projects: [project("Harbor"), project("Lantern")] });
  assert.deepEqual(out.rows.map((r) => [r.name, r.merged]), [["Harbor", ["the sync button"]]]);
  assert.deepEqual(out.unread, []);
});

test("records.mjs reaches no model, no OpenCode and no rpc", async () => {
  const source = await readFile(new URL("./records.mjs", import.meta.url), "utf8");
  const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  // only Node's own modules and the git argument guard (which imports nothing), so nothing can bring one in behind them
  assert.deepEqual(imports.filter((i) => !i.startsWith("node:")), ["../gitHardening.mjs"]);
  assert.doesNotMatch(await readFile(new URL("../gitHardening.mjs", import.meta.url), "utf8"), /^import /m);
  assert.ok(!/opencode|\brpc\b|fetch\(/i.test(source.replace(/^\s*\/\/.*$/gm, "")));
});
