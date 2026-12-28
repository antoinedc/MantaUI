// Which projects are real for the rail, Home and the counts (work-modes polish, 2026-12-19). Folders are real temporary folders (a linked worktree's `.git` is
// a file); the store is the work tests' own. Expected values come from the rule as written in realProjects.mjs's header.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, createRealProjects, folderOf, inspectFolder, REAL_WINDOW_DAYS, SQL, temporaryRootsOf, workspaceFoldersOf } from "./realProjects.mjs";
import { planOf } from "./queryPlan.mjs";
import { createStatusReads } from "./statusReads.mjs";
import { BOX_ID, slugFor } from "../knowledge/identity.mjs";
import { P, Q, T0, statusWorld } from "./statusWorld.mjs";

const DAY = 86_400_000;
const tmp = (t) => { const d = mkdtempSync(join(tmpdir(), "manta-real-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test("inspectFolder: a folder that is gone is missing; a repository or plain folder is a folder; a linked worktree names the repository it belongs to; a submodule is a folder", async (t) => {
  const d = tmp(t);
  mkdirSync(join(d, "repo/.git"), { recursive: true });
  mkdirSync(join(d, "plain"));
  mkdirSync(join(d, "wt"));
  writeFileSync(join(d, "wt/.git"), `gitdir: ${d}/repo/.git/worktrees/wt\n`);
  mkdirSync(join(d, "wt-bare"));
  writeFileSync(join(d, "wt-bare/.git"), `gitdir: ${d}/repos/app.git/worktrees/wt-bare\n`);
  mkdirSync(join(d, "sub"));
  writeFileSync(join(d, "sub/.git"), "gitdir: ../repo/.git/modules/sub\n");
  assert.deepEqual(await inspectFolder(join(d, "gone")), { state: "missing" });
  assert.deepEqual(await inspectFolder(join(d, "repo")), { state: "folder" });
  assert.deepEqual(await inspectFolder(join(d, "plain")), { state: "folder" });
  assert.deepEqual(await inspectFolder(join(d, "wt")), { state: "worktree", root: join(d, "repo") });
  assert.deepEqual(await inspectFolder(join(d, "wt-bare")), { state: "worktree", root: join(d, "repos/app.git") });
  assert.deepEqual(await inspectFolder(join(d, "sub")), { state: "folder" });
  assert.deepEqual(await inspectFolder("/x", { stat: async () => { throw Object.assign(new Error("no"), { code: "EACCES" }); } }), { state: "folder" }, "a folder that can't be read is not hidden on a guess");
});

test("folderOf: a project is missing when none of its recorded folders is left, a worktree when every folder left is one, else a folder; no folder recorded is the box's own", () => {
  const wt = { state: "worktree", root: "/r" };
  assert.deepEqual(folderOf([]), { state: "folder" });
  assert.deepEqual(folderOf([{ state: "missing" }, { state: "missing" }]), { state: "missing" });
  assert.deepEqual(folderOf([{ state: "missing" }, { state: "folder" }]), { state: "folder" });
  assert.deepEqual(folderOf([wt, { state: "missing" }]), wt);
  assert.deepEqual(folderOf([wt, { state: "folder" }]), { state: "folder" });
});

test("classify: real = a workspace, or items, or runs; never a missing folder or a worktree (folded into the repository's project); quiet otherwise", () => {
  const projects = [
    { slug: "app", name: "App", paths: ["/r/app"] }, { slug: "wt", name: "Wt", paths: ["/r/app-wt"] }, { slug: "gone", name: "Gone", paths: ["/r/gone"] },
    { slug: "ws", name: "Ws", paths: ["/r/ws"] }, { slug: "it", name: "It", paths: ["/r/it"] }, { slug: "ru", name: "Ru", paths: ["/r/ru"] }, { slug: "q", name: "Q", paths: ["/r/q"] },
    { slug: "orphan", name: "Orphan", paths: ["/r/orphan-wt"] },
  ];
  const folders = new Map([["wt", { state: "worktree", root: "/r/app" }], ["gone", { state: "missing" }], ["orphan", { state: "worktree", root: "/elsewhere" }]]);
  const evidence = new Map([["it", { items: true }], ["ru", { runs: true }], ["gone", { items: true, runs: true }], ["wt", { items: true }]]);
  const out = classify({ projects, folders, evidence, workspaces: new Set(["ws", "gone"]) });
  assert.deepEqual(out.map((p) => [p.slug, p.real, p.why, p.foldedInto ?? null]), [
    ["app", false, "quiet", null], ["wt", false, "worktree", "app"], ["gone", false, "folder-missing", null], ["ws", true, "workspace", null],
    ["it", true, "items", null], ["ru", true, "runs", null], ["q", false, "quiet", null], ["orphan", false, "worktree", null],
  ]);
});

test("workspaceFoldersOf: the person's own windows only (not a task's or a viewer's), the agents' session left out, a deleted folder named without the mark", () => {
  const sessions = [
    { tmuxSession: "envie", startPath: "/p/envie", windows: [{ owner: "user", paneCurrentPath: "/p/envie" }, { owner: "job", paneCurrentPath: "/p/envie-task (deleted)" }, { owner: "user", paneCurrentPath: "/p/envie-x (deleted)" }] },
    { tmuxSession: "only-jobs", startPath: "/p/jobs", windows: [{ owner: "job", paneCurrentPath: "/p/jobs-wt" }, { owner: "view", paneCurrentPath: "/p/v" }] },
    { tmuxSession: "manta-agents", startPath: "/home/agents", windows: [{ owner: "user", paneCurrentPath: "/home/agents" }] },
  ];
  assert.deepEqual(workspaceFoldersOf(sessions), ["/p/envie", "/p/envie", "/p/envie-x"]);
});

function realWorld(t, over = {}) {
  const w = statusWorld(t);
  const h = w.store.trackerHandle();
  const base = { list: async () => [{ slug: P, name: "One", paths: ["/p/one"] }, { slug: Q, name: "Two", paths: ["/p/two"] }], handle: h, workspaceFolders: async () => [], slugOfFolder: async () => null, inspect: async () => ({ state: "folder" }), now: () => w.now, warn: () => {} };
  w.real = createRealProjects({ ...base, ...over });
  w.realOf = async () => Object.fromEntries((await w.real()).map((p) => [p.slug, [p.real, p.why]]));
  return w;
}

test("a project with open or active items, or a run in the last 14 days, is real; one with only an older run, closed items or nothing is not", async (t) => {
  const w = realWorld(t);
  const h = w.store.trackerHandle();
  const later = async () => { w.now += 31_000; return w.realOf(); }; // (the answer is kept for 30 s)
  assert.equal(REAL_WINDOW_DAYS, 14);
  assert.deepEqual(await w.realOf(), { [P]: [false, "quiet"], [Q]: [false, "quiet"] });
  const item = await w.file("An item", P);
  assert.deepEqual((await later())[P], [true, "items"]);
  const old = await w.ended("done", { agoMs: 15 * DAY, project: Q });
  h.run("UPDATE item SET state_category='done'"); // every item closed: only runs can say a project is alive
  assert.deepEqual(await later(), { [P]: [false, "quiet"], [Q]: [false, "quiet"] }, "a run that ended 15 days ago is not alive, a closed item is not either");
  h.run("UPDATE item_run SET ended_at=? WHERE job_id=?", w.now - 13 * DAY, old.id);
  assert.deepEqual((await later())[Q], [true, "runs"], "13 days ago is inside the window");
  h.run("UPDATE item_run SET ended_at=? WHERE job_id=?", w.now - 15 * DAY, old.id);
  await w.run({}, P); // a run in flight
  h.run("UPDATE item SET state_category='done'");
  assert.deepEqual(await later(), { [P]: [true, "runs"], [Q]: [false, "quiet"] });
  assert.ok(item.id);
});

test("a workspace of the person makes a project real; a folder that is gone or a worktree never is, whatever else it has", async (t) => {
  const folders = { "/p/one": "folder", "/p/two": "gone" };
  const w = realWorld(t, {
    inspect: async (path) => (folders[path] === "gone" ? { state: "missing" } : { state: "folder" }),
    workspaceFolders: async () => ["/p/one", "/p/one", "/p/two", "/elsewhere"],
    slugOfFolder: async (f) => ({ "/p/one": P, "/p/two": Q }[f] ?? null),
  });
  await w.file("Q has items", Q);
  assert.deepEqual(await w.realOf(), { [P]: [true, "workspace"], [Q]: [false, "folder-missing"] });
});

test("the list is kept 30 s and one caller at a time; when the workspaces can't be read nothing is hidden for want of one, a warning is logged, and the next read asks again", async (t) => {
  let listings = 0;
  let fail = true;
  const warned = [];
  const w = realWorld(t, { list: async () => { listings += 1; return [{ slug: P, name: "One", paths: [] }]; }, workspaceFolders: async () => { if (fail) throw new Error("tmux is down"); return []; }, warn: (m) => warned.push(m) });
  assert.deepEqual(await w.realOf(), { [P]: [true, "workspaces-unknown"] });
  assert.match(warned[0], /tmux is down/);
  await w.real();
  assert.equal(listings, 2, "a read that could not know is not kept");
  fail = false;
  assert.deepEqual(await w.realOf(), { [P]: [false, "quiet"] });
  const before = listings;
  await Promise.all([w.real(), w.real(), w.real()]);
  assert.equal(listings, before, "kept");
  w.now += 31_000;
  await Promise.all([w.real(), w.real()]);
  assert.equal(listings, before + 1, "one read for concurrent callers");
});

/** A status world whose registry lists P (real) and Q and "junk" (not real), and the slugs Home shows. */
function hiddenWorld(t) {
  const w = statusWorld(t, { projects: [{ slug: P, name: "One" }, { slug: Q, name: "Two" }, { slug: "junk", name: "Junk" }] });
  w.projectList = [{ slug: P, name: "One", real: true }, { slug: Q, name: "Two", real: false }, { slug: "junk", name: "Junk", real: false }];
  return { w, home: async () => (await w.reads.home()).projects.map((p) => p.slug) };
}

test("the status reads leave a not-real project out of Home and the counts, unless a decision waits on the person in it; nothing else changes for the ones that stay", async (t) => {
  const { w, home } = hiddenWorld(t);
  assert.deepEqual(await home(), [P]);
  assert.deepEqual(Object.keys((await w.reads.counts()).projects), [P]);
  w.askYou("junk", 1);
  assert.deepEqual(await home(), [P, "junk"], "a decision that waits keeps the project on screen");
});

test("a not-real project stays on Home and in the counts while an unread Ready artifact or an open failure waits on the person in it; it goes when that is gone", async (t) => {
  const { w, home } = hiddenWorld(t);
  assert.deepEqual(await home(), [P]);
  w.ready = { byProject: { [Q]: 1 }, total: 1 };
  w.versions.bump(Q);
  assert.deepEqual(await home(), [P, Q], "an unread Ready artifact keeps it");
  assert.deepEqual(Object.keys((await w.reads.counts()).projects), [P, Q]);
  const failed = await w.ended("failed", { project: "junk" });
  w.versions.bump("junk");
  assert.deepEqual(await home(), [P, Q, "junk"], "so does a failure nobody picked up");
  assert.equal((await w.home("junk")).facts.failedOpen, 1);
  w.ready = { byProject: {}, total: 0 };
  w.store.trackerHandle().run("UPDATE item SET state_category='done' WHERE id=(SELECT item_id FROM item_run WHERE job_id=?)", failed.id); // closed: not a failure to look at
  w.versions.bump(Q);
  w.versions.bump("junk");
  assert.deepEqual(await home(), [P], "nothing waits any more: both go");
});

const BOX = slugFor(BOX_ID, "Box"); // the registry's slug for the Box pseudo-project (`box-26f8567f25`), never the bare id

test("the Box pseudo-project is never listed on Home or in the counts, whatever waits in it; its unread Ready artifact and decision still count in the box's totals", async (t) => {
  const w = statusWorld(t, { projects: [{ slug: P, name: "One" }, { slug: BOX, name: "Box" }] });
  w.projectList = [{ slug: P, name: "One", real: true }, { slug: BOX, name: "Box", real: true }];
  w.ready = { byProject: { [BOX]: 2 }, total: 2 };
  w.askYou(BOX, 1);
  w.versions.bump(BOX);
  const failed = await w.ended("failed", { project: BOX });
  w.versions.bump(BOX);
  assert.ok(failed.id);
  const home = await w.reads.home();
  assert.deepEqual(home.projects.map((p) => p.slug), [P], "no Box row on Home");
  assert.deepEqual(Object.keys((await w.reads.counts()).projects), [P], "no Box in the rail's counts");
  assert.equal(home.box.ready, 2, "its Ready artifact is still in the box's total (the global Ready list)");
  assert.equal(home.box.needs, 1);
});

test("A9.1 the evidence read is one covering seek per project: item_project, the live runs' partial index, item_run_ended; no table scan but the project list handed in", async (t) => {
  const w = statusWorld(t);
  const plan = planOf(w.store.trackerHandle(), SQL.evidence).join(" | ");
  assert.match(plan, /item_project \(project_slug=\? AND state_category=\?\)|item_project \(project_slug=\?\)/);
  assert.match(plan, /item_run_live/);
  assert.match(plan, /item_run_ended \(project_slug=\? AND ended_at>\?\)/);
  const scans = planOf(w.store.trackerHandle(), SQL.evidence).filter((s) => /^SCAN /.test(s));
  assert.deepEqual(scans.map((s) => s.split(" ")[1]), ["p"]);
  assert.ok(T0 > 0);
});

test("a project whose workspace just opened is listed at once, not when the kept answers run out", async (t) => {
  let folders = [];
  const w = realWorld(t, { workspaceFolders: async () => folders, slugOfFolder: async (f) => (f === "/p/one" ? P : null) });
  const reads = createStatusReads({
    handle: w.store.trackerHandle(), versions: { box: () => 0 }, needs: { get: async () => ({ stamp: 0, counts: { byProject: {}, total: 0 } }) },
    readyCounts: () => ({ byProject: {}, total: 0 }), projects: w.real, now: () => w.now,
  });
  const listed = async () => (await reads.home()).projects.map((p) => p.slug);
  assert.deepEqual(await listed(), []);
  folders = ["/p/one"]; // no write, no hint and no time passes
  assert.deepEqual(await listed(), [P]);
});

/** A status world over real folders on disk: `paths` is slug → the folders recorded for it, `open` the folders the person has a chat in. The temporary folders are the real ones unless `over` says. */
function diskWorld(t, paths, open = [], over = {}) {
  const w = realWorld(t, {
    list: async () => Object.entries(paths).map(([slug, p]) => ({ slug, name: slug, paths: p })),
    inspect: inspectFolder,
    workspaceFolders: async () => open,
    slugOfFolder: async (f) => Object.keys(paths).find((slug) => paths[slug].includes(f)) ?? null,
    ...over,
  });
  w.listed = async () => (await w.readsOver(undefined, { projects: w.real }).home()).projects.map((p) => p.slug);
  return w;
}

test("a project whose folders are all in the temporary folder is never listed, open chats or not, also when the workspaces can't be read", async (t) => {
  const d = tmp(t);
  const w = diskWorld(t, { [P]: [d] }, [d]);
  assert.deepEqual(await w.realOf(), { [P]: [false, "temporary"] });
  assert.deepEqual(await w.listed(), []);
  const blind = diskWorld(t, { [P]: [d], [Q]: ["/p/two"] }, [], { workspaceFolders: async () => { throw new Error("tmux is down"); }, inspect: async () => ({ state: "folder" }) });
  assert.deepEqual(await blind.realOf(), { [P]: [false, "temporary"], [Q]: [true, "workspaces-unknown"] });
  const gone = diskWorld(t, { [P]: [join(d, "gone")] });
  assert.deepEqual(await gone.realOf(), { [P]: [false, "temporary"] }, "also once the folder is deleted");
});

test("`/tmpfoo` is not in `/tmp`; a mixed project is classified on its folders outside the temporary one", async (t) => {
  const d = tmp(t);
  const roots = { temporaryRoots: async () => ["/tmp"], inspect: async (path) => (path === "/p/gone" ? { state: "missing" } : { state: "folder" }) };
  const w = diskWorld(t, { near: ["/tmpfoo/app"], mixed: ["/tmp/x", "/p/app"], mixedGone: ["/tmp/x", "/p/gone"], root: ["/tmp"] }, ["/tmpfoo/app", "/p/app", "/tmp/x"], roots);
  assert.deepEqual(await w.realOf(), { near: [true, "workspace"], mixed: [true, "workspace"], mixedGone: [false, "folder-missing"], root: [false, "temporary"] });
  assert.ok(d);
});

test("a task copy placed under the temporary folder doesn't hide the project it belongs to", async (t) => {
  const d = tmp(t);
  const copy = join(d, "worktrees/app-task");
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, ".git"), "gitdir: /p/app/.git/worktrees/app-task\n");
  const w = diskWorld(t, { [P]: ["/p/app", copy] }, ["/p/app"], { inspect: async (path) => (path === copy ? inspectFolder(path) : { state: "folder" }) });
  assert.deepEqual(await w.realOf(), { [P]: [true, "workspace"] });
});

test("the temporary folders are TMPDIR and /tmp, as written and with links resolved; one that holds the home folder is left out", async (t) => {
  const d = realpathSync(tmp(t));
  mkdirSync(join(d, "real-tmp"));
  symlinkSync(join(d, "real-tmp"), join(d, "link"));
  const before = process.env.TMPDIR;
  t.after(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; });
  process.env.TMPDIR = join(d, "link");
  const roots = await temporaryRootsOf({ home: "/home/someone" });
  for (const root of [join(d, "link"), join(d, "real-tmp"), "/tmp"]) assert.ok(roots.includes(root), root);
  const w = diskWorld(t, { viaLink: [join(d, "link/a")], viaReal: [join(d, "real-tmp/a")] }, [], { temporaryRoots: () => temporaryRootsOf({ home: "/home/someone" }) });
  assert.deepEqual(await w.realOf(), { viaLink: [false, "temporary"], viaReal: [false, "temporary"] });
  const same = async (p) => p;
  assert.deepEqual(await temporaryRootsOf({ tmp: "/home", home: "/home/someone", realpath: same }), ["/tmp"]);
  assert.deepEqual(await temporaryRootsOf({ tmp: "/var/t", home: "/tmp/home", realpath: same }), ["/var/t"]);
});

test("a temporary project stays hidden while something waits or failed in it; the box's totals still count it, and a real project is still listed", async (t) => {
  const { w, home } = hiddenWorld(t);
  w.projectList = [{ slug: P, name: "One", real: true }, { slug: "junk", name: "Junk", real: false, why: "temporary" }, { slug: Q, name: "Two", real: false, why: "temporary" }];
  await w.run({}, Q); // only running, nothing waiting: still in the box's figures
  w.askYou("junk", 1);
  w.ready = { byProject: { junk: 1 }, total: 1 };
  await w.ended("failed", { project: "junk" });
  await w.run({}, "junk");
  w.versions.bump("junk");
  assert.deepEqual(await home(), [P]);
  assert.deepEqual(Object.keys((await w.reads.counts()).projects), [P]);
  const { box } = await w.reads.home();
  assert.deepEqual([box.needs, box.ready, box.facts.failedOpen, box.facts.running], [1, 1, 1, 2]);
  assert.equal(await w.reads.statusOf("junk"), null);
});
