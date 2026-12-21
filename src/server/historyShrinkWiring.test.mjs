// index.mjs must actually start the history-file shrink: build the engine with the box's own idea of "busy", finish an interrupted
// rebuild BEFORE the nightly check starts, and share the background pause/resume with the upgrade (not a second copy of it).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");

test("index.mjs wires the history-file shrink: boot recovery first, then the nightly check", () => {
  assert.match(index, /const historyShrink = createHistoryShrink\(\{\s*\.\.\.createHistoryShrinkIo\(\{\}\),\s*background: backgroundWork,/);
  assert.match(index, /historyShrink\s*\.boot\(\)\s*\.then\(\(\) => startPoller\(\(\) => historyShrink\.check\(\), \{ intervalMs: 10 \* 60_000, label: "history-shrink", immediate: false \}\)\)/);
});

test("what counts as busy: a running turn, a task, a queued prompt, an upgrade", () => {
  const busy = index.slice(index.indexOf("const historyShrink = createHistoryShrink"), index.indexOf("historyShrink\n  .boot()"));
  for (const probe of ["upgradeV2.isUpgradeMode()", "oc.listActiveSessionIds()", "liveJobIds(await delegateEngine.loadRecordsStrict())", "promptDelivery.queuedCount()"]) {
    assert.ok(busy.includes(probe), `busy() must look at ${probe}`);
  }
});

test("the upgrade and the shrink pause and resume the same pollers", () => {
  assert.match(index, /services: backgroundWork,/);
});
