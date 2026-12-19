import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PROJECT_HUE_COUNT, projectHue, projectHueIndex } from "./projectHue.mjs";

// Expected indexes come from the fixture, which was computed with an independent FNV-1a (not by this module), and is what the iOS port is checked against.
const fixture = JSON.parse(readFileSync(new URL("./projectHue.fixture.json", import.meta.url), "utf8"));

test("a slug gets the hue the shared fixture says (the port on iOS must agree)", () => {
  assert.equal(fixture.hues, PROJECT_HUE_COUNT);
  for (const { slug, index } of fixture.cases) assert.equal(projectHueIndex(slug), index, JSON.stringify(slug));
});

test("the hue is stable and always one of the eight tokens", () => {
  for (const slug of ["envie", "ronda", "a-very-long-project-name-with-dots.and_underscores", "ünïcode"]) {
    const first = projectHue(slug);
    assert.equal(projectHue(slug), first);
    assert.match(first, /^var\(--hue-[1-8]\)$/);
  }
});

test("different projects spread over the hues", () => {
  const used = new Set(["envie", "ronda", "mantaui", "leasebot", "cantina", "ethernal", "capo", "azcat"].map(projectHueIndex));
  assert.ok(used.size >= 4, `only ${used.size} distinct hues for eight projects`);
});
