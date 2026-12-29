// Drawings (spec 2026-12-28-visual-mockups.md §7.5): bounds, the points a mark keeps and the shape of each kind, from worked examples. `about` and painting need a real layout: scripts/visual/page-tools.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANGE_CAPS, checkDraw } from "../../shared/pageChanges.mjs";
import { inkKit } from "./ink.mjs";
import { perfectFreehandKit } from "./perfectFreehand.mjs";

const ink = inkKit({}, {}, {}, {}, perfectFreehandKit());

test("the bounds of a mark are the box round its points", () => {
  assert.deepEqual(ink.boxOf([[30, 80, 0.5], [10, 20, 0.5]]), { x: 10, y: 20, w: 20, h: 60 });
});

test("an arrow and a box keep where they started and where the pointer is", () => {
  const pts = [[0, 0, 0.5]];
  for (const p of [[5, 5, 0.5], [40, 30, 0.5]]) ink.add("box", pts, p);
  assert.deepEqual(pts, [[0, 0, 0.5], [40, 30, 0.5]]);
  assert.equal(ink.path("box", pts).d, "M0,0 h40 v30 h-40 Z");
  assert.match(ink.path("arrow", pts).d, /^M0,0 L40,30 /);
});

test("a very long pen stroke stays inside what a change may hold, with both of its ends", () => {
  const pts = [[0, 0, 0.5]];
  for (let i = 1; i <= 2000; i++) ink.add("pen", pts, [i * 3, i % 7, 0.5]);
  assert.ok(pts.length <= CHANGE_CAPS.penPoints);
  assert.deepEqual([pts[0][0], pts.at(-1)[0]], [0, 6000]);
  assert.equal(checkDraw({ kind: "pen", pts, dx: 0, dy: 0, about: "on the board" }).ok, true);
});

test("a pen mark is a filled outline", () => {
  const p = ink.path("pen", [[0, 0, 0.5], [30, 30, 0.5], [60, 10, 0.5]]);
  assert.equal(p.fill, true);
  assert.match(p.d, /^M[\d.-]+,[\d.-]+ Q.*Z$/);
});
