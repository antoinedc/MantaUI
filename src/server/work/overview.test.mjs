// The lock screen card's state (iPhone app spec C6): Home's counts, names and order, over a real request store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { orderProjects } from "../../shared/homeOrder.mjs";
import { statusWorld } from "./statusWorld.mjs";
import { createOverview, OVERVIEW_MAX_BYTES } from "./overview.mjs";
import { buildWorkStatusHandlers } from "./statusRpc.mjs";

const projects = (...names) => names.map((n) => ({ slug: n.toLowerCase(), name: n }));
const overviewOf = (w, { needs = {}, ready = [] } = {}) => createOverview({ reads: w.reads, readNeeds: async () => needs, readReady: () => ready, now: () => w.now }).read();
const bytes = (o) => Buffer.byteLength(JSON.stringify(o));

test("the figures, the names and their order are Home's; quiet projects are not on the card", async (t) => {
  // names chosen so that Home's order (needs you, failed, running, ready-only, by name) is not the registry's
  const w = statusWorld(t, { projects: projects("Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot") });
  await w.run({}, "bravo");
  await w.run({}, "charlie");
  await w.run({}, "charlie");
  await w.ended("failed", { project: "delta" });
  await w.ended("done", { project: "echo" });
  w.askYou("foxtrot", 2);
  w.ready = { byProject: { alpha: 1 }, total: 1 };
  const { overview, quiet } = await overviewOf(w);
  const home = await w.reads.home();
  assert.deepEqual([overview.needs, overview.ready, overview.running, overview.finished], [home.box.needs, home.box.ready, home.box.facts.running, home.box.facts.finishedSinceLook]);
  assert.deepEqual([overview.needs, overview.ready, overview.running, overview.finished], [2, 1, 3, 1]);
  assert.deepEqual(overview.projects, [
    { name: "Foxtrot", mark: "needs" }, // needs you
    { name: "Delta", mark: null }, // failed (being recovered): in the row without a mark
    { name: "Charlie", mark: null }, // two running
    { name: "Bravo", mark: null }, // one running
    { name: "Alpha", mark: "ready" }, // nothing but a Ready item
  ]);
  const onHome = orderProjects(home.projects).map((slug) => home.projects.find((p) => p.slug === slug).name);
  assert.deepEqual(overview.projects.map((p) => p.name), onHome.filter((n) => n !== "Echo"), "the same order as Home's cards");
  assert.equal(overview.more, 0);
  assert.equal(overview.v, 1);
  assert.equal(overview.at, w.now);
  assert.equal(quiet, false);
});

test("at most eight names of forty characters; the rest are counted in `more`", async (t) => {
  const long = "x".repeat(60);
  const list = Array.from({ length: 30 }, (_, i) => ({ slug: `p${i}`, name: `${String(i).padStart(2, "0")} ${long}` }));
  const w = statusWorld(t, { projects: list });
  for (const p of list) w.askYou(p.slug, 1);
  const { overview } = await overviewOf(w);
  assert.equal(overview.projects.length, 8);
  assert.equal(overview.more, 22);
  assert.equal(overview.needs, 30);
  assert.ok(overview.projects.every((p) => p.name.length === 40));
  assert.equal(overview.projects[0].name, `00 ${"x".repeat(37)}`);
  assert.ok(bytes(overview) <= OVERVIEW_MAX_BYTES);
});

test("over 3 KB, names are dropped from the end and every count stays", async (t) => {
  const list = Array.from({ length: 12 }, (_, i) => ({ slug: `p${i}`, name: `${String(i).padStart(2, "0")} ${"é".repeat(60)}` }));
  const w = statusWorld(t, { projects: list });
  for (const p of list) w.askYou(p.slug, 1);
  w.ready = { byProject: {}, total: 4 };
  const { overview } = await overviewOf(w, { ready: [{ id: "a".repeat(2600) }] }); // (an id this long leaves no room for all the names)
  assert.ok(bytes(overview) <= OVERVIEW_MAX_BYTES, `${bytes(overview)} bytes`);
  assert.ok(overview.projects.length > 0 && overview.projects.length < 8);
  assert.equal(overview.projects[0].name.slice(0, 2), "00", "names go from the end");
  assert.equal(overview.projects.length + overview.more, 12);
  assert.deepEqual([overview.needs, overview.ready], [12, 4]);
});

test("a tap goes to the question waiting longest, else to the newest Ready item, else to Home", async (t) => {
  const w = statusWorld(t);
  const question = (id, askedAt) => ({ id, state: "open", askedAt, project: null, questions: [{ question: "Which?" }] });
  const needs = { questions: [question("sq_new", 2000), question("sq_old", 1000)] };
  const ready = [{ id: "art_newest" }, { id: "art_older" }];
  assert.deepEqual((await overviewOf(w, { needs, ready })).overview.target, { kind: "question", id: "question:sq_old" });
  assert.deepEqual((await overviewOf(w, { needs: { changes: [{ id: "c1", createdAt: 1 }] }, ready })).overview.target, { kind: "artifact", id: "art_newest" });
  assert.deepEqual((await overviewOf(w)).overview.target, { kind: "home" });
});

test("quiet means nothing running, waiting or asked: a Ready item or a finished run does not keep the card", async (t) => {
  const w = statusWorld(t);
  await w.ended("done");
  w.ready = { byProject: {}, total: 1 };
  assert.equal((await overviewOf(w)).quiet, true);
  const waiting = statusWorld(t);
  await waiting.waitingRow();
  assert.equal((await overviewOf(waiting)).quiet, false);
});

test("work:overview answers the state alone", async (t) => {
  const w = statusWorld(t);
  w.askYou("x", 1);
  const overview = createOverview({ reads: w.reads, readNeeds: async () => ({}), readReady: () => [], now: () => w.now });
  const rpc = buildWorkStatusHandlers({ reads: w.reads, handle: w.store.trackerHandle(), versions: w.versions, projects: async () => [], overview });
  assert.deepEqual(Object.keys(await rpc["work:overview"]()), ["v", "at", "needs", "ready", "running", "finished", "projects", "more", "target"]);
});
