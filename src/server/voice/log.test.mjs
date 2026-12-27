// The voice log (spec §5.4): a day per file, this user only, 14 days, words in the file and never in the server log.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
