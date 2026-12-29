// The voice log (spec §5.4): a day per file, this user only, 14 days, words in the file and never in the server log.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createVoiceLog } from "./log.mjs";
import { createVoice } from "./wiring.mjs";

const NOW = Date.parse("2026-12-27T10:00:00Z");

test("a line per entry in the day's file, mode 0600, and no words in the server log", async () => {
  const root = mkdtempSync(join(tmpdir(), "voice-log-"));
  const dir = join(root, "voice-log");
  const lines = [];
  const log = createVoiceLog({ dir, now: () => NOW, info: (l) => lines.push(l), warn: (l) => lines.push(l) });
  await log.write({ event: "turn", turn: 1, words: "tell Harbor the secret", result: "tell_project", said: "Sent to Harbor.", billedSeconds: 3 });
  await log.write({ event: "ended", code: "user" });
  const file = join(dir, "2026-12-27.jsonl");
  const [first, second] = readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(first.words, "tell Harbor the secret");
  assert.equal(first.at, "2026-12-27T10:00:00.000Z");
  assert.equal(second.code, "user");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(lines.some((l) => l.includes("tell_project")));
  assert.ok(!lines.join("\n").includes("secret"));
  rmSync(root, { recursive: true, force: true });
});

test("files older than 14 days are deleted, others left alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-log-"));
  for (const name of ["2026-12-13.jsonl", "2026-12-14.jsonl", "2026-11-01.jsonl", "notes.txt"]) writeFileSync(join(dir, name), "x\n");
  await createVoiceLog({ dir, now: () => NOW, info: () => {} }).write({ event: "ended", code: "user" });
  assert.deepEqual(readdirSync(dir).sort(), ["2026-12-14.jsonl", "2026-12-27.jsonl", "notes.txt"]);
  rmSync(dir, { recursive: true, force: true });
});

test("a log that can't be written says so and doesn't throw", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-log-"));
  writeFileSync(join(dir, "file"), "x");
  const warnings = [];
  await createVoiceLog({ dir: join(dir, "file"), now: () => NOW, info: () => {}, warn: (l) => warnings.push(l) }).write({ event: "turn", words: "secret" });
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes("secret"));
  rmSync(dir, { recursive: true, force: true });
});

test("the old days go at server start with no call made and voice off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-log-"));
  for (const name of ["2026-11-01.jsonl", "2026-12-27.jsonl"]) writeFileSync(join(dir, name), "x\n");
  const voice = createVoice({ configGet: async () => ({ voiceMode: "off" }), log: createVoiceLog({ dir, now: () => NOW, info: () => {} }) });
  const { stop } = voice.keepLog();
  for (let i = 0; i < 100 && readdirSync(dir).length > 1; i++) await new Promise((r) => setTimeout(r, 10));
  stop();
  assert.deepEqual(readdirSync(dir), ["2026-12-27.jsonl"]);
  rmSync(dir, { recursive: true, force: true });
});

test("no folder: nothing is created or said; another failure is said without words", async () => {
  const root = mkdtempSync(join(tmpdir(), "voice-log-"));
  const warnings = [];
  await createVoiceLog({ dir: join(root, "voice-log"), now: () => NOW, warn: (l) => warnings.push(l) }).prune();
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(warnings, []);
  writeFileSync(join(root, "file"), "x");
  await createVoiceLog({ dir: join(root, "file"), now: () => NOW, warn: (l) => warnings.push(l) }).prune();
  assert.deepEqual(warnings, ["[voice] couldn't delete old voice log files: ENOTDIR"]);
  rmSync(root, { recursive: true, force: true });
});

test("times.mjs gives each command's times and counts, and no words", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-log-"));
  const file = join(dir, "2026-12-27.jsonl");
  const turn = (n, answerMs, silenceMs, answered) => ({ event: "turn", turn: n, words: "secret words", said: "secret answer", result: "ask_project", answerMs, silenceMs, answered });
  const sound = (n, kind, cut) => ({ event: "sound", turn: n, say: "s1", kind, firstSoundMs: 1, endMs: 2, cut });
  writeFileSync(file, [
    turn(1, 4000, 3000, "full"), sound(1, "answer", "speech"), sound(1, "wait", "speech"),
    turn(2, 8000, 4400, "partial"), sound(2, "partial", null), sound(2, "late", null),
    { event: "ended", code: "user" },
    turn(1, 5000, 1000, "full"), { event: "turn", turn: 2, result: "not_for_manta", answerMs: null, silenceMs: 200, answered: "none" },
  ].map((e) => JSON.stringify(e)).join("\n"));
  const out = execFileSync(process.execPath, [fileURLToPath(new URL("../../../scripts/voice/times.mjs", import.meta.url)), file], { encoding: "utf8" });
  assert.equal(out, [
    "ask_project: count 3 | answerMs median 5000 max 8000 | silenceMs median 3000 max 4400 | partial 1 late 1 cut 1",
    "not_for_manta: count 1 | answerMs median - max - | silenceMs median 200 max 200 | partial 0 late 0 cut 0",
    "",
  ].join("\n"));
  rmSync(dir, { recursive: true, force: true });
});

test("times.mjs gives the two times of the mockup's second choice", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-log-"));
  const file = join(dir, "2026-12-29.jsonl");
  const line = (turn, pickMs, more) => ({ event: "mockup", turn, pickMs, options: 5, verdict: null, ...more });
  writeFileSync(file, [
    line(1, 900, { windowMs: 100, picked: "value", verdict: "done" }), line(2, 1500, { picked: "unclear" }), line(3, 4000, { picked: "failed" }),
  ].map((e) => JSON.stringify(e)).join("\n"));
  const out = execFileSync(process.execPath, [fileURLToPath(new URL("../../../scripts/voice/times.mjs", import.meta.url)), file], { encoding: "utf8" });
  assert.equal(out, "mockup second choice: count 3 | pickMs median 1500 max 4000 | windowMs median 100 max 100\n");
  rmSync(dir, { recursive: true, force: true });
});
