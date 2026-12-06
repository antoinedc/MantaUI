import { test } from "node:test";
import assert from "node:assert/strict";
import { configUpdate, configGet } from "./local.mjs";

// The settings schema addresses nested config through dotted keys ("section.field"). configUpdate must write those
// to the nested path the server reads — not as a flat top-level key. Runs in the sandboxed state dir
// (testSandbox.mjs), never production config.

test("configUpdate writes dotted keys into the nested block", async () => {
  await configUpdate({ "nestedProbe.enabled": true, "nestedProbe.model": "m1", "nestedProbe.list": ["a", "b"] });
  const cfg = await configGet();
  assert.equal(cfg.nestedProbe.enabled, true);
  assert.equal(cfg.nestedProbe.model, "m1");
  assert.deepEqual(cfg.nestedProbe.list, ["a", "b"]);
  // No flat dotted key leaked to the top level.
  assert.equal(cfg["nestedProbe.enabled"], undefined);
});

test("configUpdate flat keys still merge at the top level", async () => {
  await configUpdate({ voiceNoteTtlHours: 5 });
  const cfg = await configGet();
  assert.equal(cfg.voiceNoteTtlHours, 5);
  assert.equal(cfg.nestedProbe.enabled, true, "a nested block written before survives a flat write");
});
