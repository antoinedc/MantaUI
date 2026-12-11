import { test } from "node:test";
import assert from "node:assert/strict";
import { requestProjects } from "./requestProject.mjs";

const usable = (p) => typeof p === "string" && p !== "" && !p.startsWith("box-");
const jobs = { c1: "mantaui", c2: "mantaui", c3: "ronda", c4: "box-home" };
const d = { projectOfChild: (sid) => jobs[sid] ?? null, usable };

test("a request with jobs counts as the project of each job, whatever its label says", () => {
  assert.deepEqual(requestProjects({ project: "ethernal", childSessions: ["c1"] }, d), ["mantaui"]);
  assert.deepEqual(requestProjects({ project: "ethernal", childSessions: ["c1", "c2", "c3"] }, d), ["mantaui", "mantaui", "ronda"]);
});

test("a request with no job, no job record, or only jobs outside any project keeps its label", () => {
  assert.deepEqual(requestProjects({ project: "ethernal", childSessions: [] }, d), ["ethernal"]);
  assert.deepEqual(requestProjects({ project: "ethernal", childSessions: ["gone"] }, d), ["ethernal"]);
  assert.deepEqual(requestProjects({ project: "ethernal", childSessions: ["c4"] }, d), ["ethernal"]);
});

test("a request with no usable project anywhere is no evidence", () => {
  assert.deepEqual(requestProjects({ project: null, childSessions: ["c4"] }, d), []);
  assert.deepEqual(requestProjects({ project: "box-x" }, d), []);
});
