// The registry callers (W5b) register their source readers in, and the engine on the box's composition.
import "../testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGatherRegistry, createContextWork } from "./contextWiring.mjs";
import { openFixture } from "./artifactFixture.mjs";
import { bundle, cleanScanner, T0 } from "./contextFixture.mjs";

test("the longest registered prefix reads a key; a second reader for one prefix is refused", async () => {
  const r = createGatherRegistry({ warn: () => {} });
  r.register("q:", async () => "plain");
  r.register("q:item:", async () => "item");
  assert.equal(await r.gather({ key: "q:item:itm_1:5" }), "item");
  assert.equal(await r.gather({ key: "q:task:9" }), "plain");
  assert.throws(() => r.register("q:", async () => null), /already registered for q:/);
  assert.throws(() => r.register("", async () => null), /a prefix and a function/);
});

test("a key nobody registered for gets a warning naming it, and the engine settles its row (nothing to describe, no model call)", async () => {
  const fx = openFixture({ now: () => T0 });
  const warnings = [];
  let asked = 0;
  try {
    const work = createContextWork({ store: { trackerHandle: () => fx.handle }, runner: async () => { asked++; return { ok: false, code: "budget" }; }, scanner: cleanScanner, publish: () => {}, now: () => T0, warn: (...a) => warnings.push(a.join(" ")) });
    work.gatherers.register("a:", async () => bundle());
    work.text.raise({ key: "q:item:itm_1:5" });
    const out = await work.text.pass();
    assert.deepEqual([out.settled, asked, fx.handle.get("SELECT settled_at FROM context_text WHERE key=?", "q:item:itm_1:5").settled_at], [1, 0, T0]);
    assert.match(warnings.join("\n"), /no reader is registered for q:item:itm_1:5/);
  } finally { fx.close(); }
});
