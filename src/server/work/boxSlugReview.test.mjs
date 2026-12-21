// Reviewer reproduction for #207 (not product code): the registry's slug for the Box pseudo-project is `slugFor("box", "Box")`
// (`box-26f8567f25` on every box), not the bare canonical id `box` the filter in statusReads.mjs compares against.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BOX_ID, slugFor } from "../knowledge/identity.mjs";
import { P, statusWorld } from "./statusWorld.mjs";

test("review #207: the Box project under its real registry slug is not listed on Home or in the counts", async (t) => {
  const BOX = slugFor(BOX_ID, "Box");
  assert.equal(BOX, "box-26f8567f25");
  const w = statusWorld(t, { projects: [{ slug: P, name: "One" }, { slug: BOX, name: "Box" }] });
  w.projectList = [{ slug: P, name: "One", real: true }, { slug: BOX, name: "Box", real: false }];
  w.ready = { byProject: { [BOX]: 1 }, total: 1 };
  w.versions.bump(BOX);
  const home = await w.reads.home();
  assert.deepEqual(home.projects.map((p) => p.slug), [P], "no Box row on Home");
  assert.deepEqual(Object.keys((await w.reads.counts()).projects), [P], "no Box in the rail's counts");
});
