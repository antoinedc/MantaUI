import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertNotUnderState, assertScratchPath, buildBudgetCopy, chainFunctions, copyIntoScratch, FORCE_REFUSALS, fileAnswerCache, onlyProject, sqliteCopyIntoScratch, validateArgs } from "./topic-migration-report.mjs";
import { createTopicBudgetGate } from "../src/server/topics/wiring.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "topic-report-test-"));

test("a path outside the scratch folder, or anywhere under the box's own state folder, is refused for writing", () => {
  const s = scratch();
  try {
    const state = join(homedir(), ".manta");
    assert.equal(assertScratchPath(join(s, "topics", "state.sqlite"), s, state), join(s, "topics", "state.sqlite"));
    for (const bad of [join(homedir(), ".manta", "topics", "state.sqlite"), join(homedir(), ".manta"), "/tmp/elsewhere/state.sqlite", join(s, "..", "other.sqlite"), `${s}-sibling/x`]) {
      assert.throws(() => assertScratchPath(bad, s, state), /refusing to write/, bad);
    }
    // a scratch folder placed INSIDE the state folder is refused too: nothing of the box's own is ever a scratch
    assert.throws(() => assertScratchPath(join(state, "scratch", "x"), join(state, "scratch"), state), /state folder/);
    assert.throws(() => assertNotUnderState(join(state, "cache"), state), /state folder/);
    assert.ok(assertNotUnderState("/mnt/somewhere/cache", state));
  } finally {
    rmSync(s, { recursive: true, force: true });
  }
});

test("copies are made into the scratch folder, the source is left alone, and a missing source is null", () => {
  const s = scratch();
  const src = scratch();
  try {
    writeFileSync(join(src, "a.json"), '{"x":1}');
    const before = readFileSync(join(src, "a.json"));
    const copy = copyIntoScratch(join(src, "a.json"), s, "a.json");
    assert.equal(copy, join(s, "a.json"));
    assert.equal(readFileSync(copy, "utf8"), '{"x":1}');
    assert.ok(before.equals(readFileSync(join(src, "a.json"))));
    assert.equal(copyIntoScratch(join(src, "nope.json"), s, "nope.json"), null);
    assert.throws(() => copyIntoScratch(join(src, "a.json"), s, "../escape.json"), /outside the scratch/);
    const db = new DatabaseSync(join(src, "x.sqlite"));
    db.exec("CREATE TABLE t (n); INSERT INTO t VALUES (7)");
    db.close();
    const dbCopy = sqliteCopyIntoScratch(join(src, "x.sqlite"), s, "sub/x.sqlite");
    const c = new DatabaseSync(dbCopy, { readOnly: true });
    assert.equal(c.prepare("SELECT n FROM t").get().n, 7);
    c.close();
    assert.equal(sqliteCopyIntoScratch(join(src, "none.sqlite"), s, "n.sqlite"), null);
  } finally {
    rmSync(s, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
  }
});

test("handoff links give the chain and the successor; the answer cache keeps one file per key and refuses the state folder", () => {
  const { chainOf, successorOf } = chainFunctions({ a: { replacedBy: "b" }, b: { replaces: "a", replacedBy: "c" }, c: { replaces: "b" } });
  assert.deepEqual(chainOf("b").sort(), ["a", "b", "c"]);
  assert.equal(successorOf("a"), "b");
  assert.equal(successorOf("c"), null);
  const s = scratch();
  try {
    const cache = fileAnswerCache(join(s, "cache"));
    assert.equal(cache.get("k"), null);
    cache.put("k", { ok: true });
    assert.deepEqual(cache.get("k"), { ok: true });
    assert.ok(existsSync(join(s, "cache", "k.json")));
    assert.throws(() => fileAnswerCache(join(homedir(), ".manta", "cache"), join(homedir(), ".manta")), /state folder/);
  } finally {
    rmSync(s, { recursive: true, force: true });
  }
});

test("--project keeps the totals and that project's section only", () => {
  const md = "# Sorting report\n\nintro\n\n## Totals\n\n- t\n\n## envie\n\nE\n\n## ronda\n\nR\n";
  const out = onlyProject(md, "envie");
  assert.match(out, /## Totals/);
  assert.match(out, /## envie/);
  assert.doesNotMatch(out, /## ronda/);
});

// ---- the gate tooling of the one-time re-sort: the budget copy and the flags ----

const NOW = Date.UTC(2026, 11, 11, 10, 0, 0);
const budgetFiles = (s) => {
  // a minimal copy of a box's budget state and configuration (what `~/.manta/background-budget.json` and `config.json` hold)
  const state = { v: 1, windows: { "claude:weekly": { resetsAt: NOW + 5 * 24 * 3600_000, windowStart: NOW - 2 * 24 * 3600_000, bgPct: 0.1, batchPct: 0, bgTokensSinceTick: 0, batchTokensSinceTick: 0, bgNotInLedgerSinceTick: 0, lastTick: { at: NOW, pct: 16 }, tokensPerPct: 5_700_000, hit100At: null, seenAt: NOW }, "claude:session": { resetsAt: NOW + 3600_000, windowStart: NOW - 4 * 3600_000, bgPct: 0, batchPct: 0, bgTokensSinceTick: 0, batchTokensSinceTick: 0, bgNotInLedgerSinceTick: 0, lastTick: { at: NOW, pct: 1 }, tokensPerPct: null, hit100At: null, seenAt: NOW } }, days: {}, fallbackTokens: {} };
  writeFileSync(join(s, "budget.json"), JSON.stringify(state));
  writeFileSync(join(s, "config.json"), JSON.stringify({ backgroundWork: { level: "normal", dailyCapUsd: 5, runWhenBusy: true } }));
  return { stateFile: join(s, "budget.json"), configFile: join(s, "config.json") };
};

test("the budget copy answers what it is forced to answer, through the box's real budget module; unforced, the box's state allows the work", async () => {
  const s = scratch();
  try {
    const files = budgetFiles(s);
    const model = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
    const ask = async (forceRefusal) => {
      const { budget } = await buildBudgetCopy({ ...files, scratch: s, forceRefusal, now: NOW });
      return budget.check({ workType: "topic-sorting", model, quiet: true });
    };
    assert.equal((await ask(null)).ok, true, "the unmodified copy: allowed");
    for (const reason of FORCE_REFUSALS) {
      const d = await ask(reason);
      assert.deepEqual([d.ok, d.reason], [false, reason], reason);
    }
  } finally {
    rmSync(s, { recursive: true, force: true });
  }
});

test("the budget copy writes only into the scratch folder, keeps its evidence in memory, and books a call on its own copy", async () => {
  const s = scratch();
  try {
    const files = budgetFiles(s);
    const { budget, evidence, savedTo } = await buildBudgetCopy({ ...files, scratch: s, forceRefusal: "level-cap", now: NOW });
    assert.equal(savedTo, join(s, "background-budget.json"));
    const gate = createTopicBudgetGate({ budget });
    const model = { providerID: "anthropic", modelID: "claude-haiku-4-5" };
    const d = await gate.check({ workType: "topic-sorting", model, resort: true });
    assert.deepEqual([d.ok, d.overridden], [true, "level-cap"], "the 09:31 state: a re-sort goes ahead over it");
    assert.equal((await gate.check({ workType: "topic-sorting", model, resort: false })).ok, false, "and an ordinary run does not");
    await gate.record({ workType: "topic-sorting", model, usage: { input: 1000, output: 200 }, inLedger: false, over: "level-cap" });
    assert.equal(evidence.some((r) => r.type === "spend" && r.workType === "topic-sorting"), true, "booked, in the copy's own evidence");
    assert.equal(JSON.parse(readFileSync(savedTo, "utf8")).days[Object.keys(JSON.parse(readFileSync(savedTo, "utf8")).days)[0]].byWork["topic-sorting"].calls, 1);
    assert.equal(existsSync(join(homedir(), ".manta", "background-budget.json.tmp")), false);
  } finally {
    rmSync(s, { recursive: true, force: true });
  }
});

test("the flags are checked: a forced refusal needs a budget copy, a failure mode must be known, and both are about the writer", () => {
  const base = { readMs: 1, model: "p/m", noModel: false, apply: false, applyUndo: false, budgetState: "/x", forceRefusal: null, failModel: null, clock: null };
  assert.ok(validateArgs({ ...base, forceRefusal: "level-cap" }));
  assert.throws(() => validateArgs({ ...base, forceRefusal: "nope" }), /--force-refusal wants/);
  assert.throws(() => validateArgs({ ...base, budgetState: null, forceRefusal: "off" }), /needs --budget-state/);
  assert.throws(() => validateArgs({ ...base, failModel: "burn" }), /--fail-model wants/);
  assert.throws(() => validateArgs({ ...base, model: null, failModel: "throw" }), /need --model/);
  assert.throws(() => validateArgs({ ...base, clock: "yesterday-ish" }), /--clock wants an ISO date/);
});
