// The display reads of `.changes.json` and `.questions.json` (Needs you, the task list) keep the parsed file until it changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLeadAgentsEngine } from "./fixtures/leadAgentsEngine.mjs";
import { createTaskQuestions } from "./taskQuestions.mjs";

test("50 Needs you and task list reads parse each file once; a change is in the next read; a damaged file is never saved over", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "manta-snapshots-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const changesPath = join(root, ".changes.json");
  const questionsPath = join(root, ".questions.json");
  const change = (id) => ({ id, sessionID: "ses_1", state: "pending", kind: "update", slug: "dev", createdAt: Date.now(), origin: { kind: "chat" } });
  const changesText = (...ids) => JSON.stringify({ version: 2, changes: ids.map(change), proposalSlots: {} });
  writeFileSync(changesPath, changesText("chg_1"));

  const parses = { changes: 0, questions: 0 };
  const parse = JSON.parse;
  t.after(() => (JSON.parse = parse));
  // in place before the engines are built: each keeps the parser it is made with
  JSON.parse = (text, ...r) => {
    if (String(text).includes('"proposalSlots"')) parses.changes++;
    if (String(text).includes('"questions"')) parses.questions++;
    return parse(text, ...r);
  };
  const taskQuestions = createTaskQuestions({ root, delegate: { loadRecords: async () => [] }, oc: {}, defer: () => {}, log: { warn: () => {} } });
  const engine = createLeadAgentsEngine({ root, home: root, templatesDir: join(root, "templates"), oc: { readSession: async () => ({ state: "missing" }) }, taskQuestions });
  const raised = await taskQuestions.raise({ sessionID: "ses_1", question: "Which one?", options: [{ label: "a" }], box: { kind: "x" } });
  assert.equal(raised.ok, true);
  const look = async () => {
    const [needs] = [await engine.needsYou(), await engine.fleetTasks()];
    return { changes: needs.changes.map((c) => c.id), questions: (await taskQuestions.listOpen()).map((q) => q.id) };
  };

  await look();
  Object.assign(parses, { changes: 0, questions: 0 });
  for (let i = 0; i < 50; i++) assert.deepEqual(await look(), { changes: ["chg_1"], questions: [raised.id] });
  assert.ok(parses.changes <= 1 && parses.questions <= 1, JSON.stringify(parses));

  // a decision just taken (this process's own write) and another process's write are in the next read
  await engine.discard("chg_1");
  await taskQuestions.dismiss(raised.id);
  assert.deepEqual(await look(), { changes: [], questions: [] });
  writeFileSync(changesPath, changesText("chg_2"));
  assert.deepEqual((await look()).changes, ["chg_2"]);

  for (const path of [changesPath, questionsPath]) writeFileSync(path, "{ torn");
  assert.deepEqual(await look(), { changes: [], questions: [] });
  await assert.rejects(async () => engine.discard("chg_2"), /Couldn't read the saved agent changes/);
  assert.equal((await taskQuestions.raise({ sessionID: "ses_2", question: "Q", box: { kind: "y" } })).ok, false);
  assert.deepEqual([readFileSync(changesPath, "utf-8"), readFileSync(questionsPath, "utf-8")], ["{ torn", "{ torn"]);
});
