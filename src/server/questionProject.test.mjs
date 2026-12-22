// The project a captured question belongs to (tracker #249): a question picked up while the box is still starting waits for the
// project registry to open instead of being stored with no project. The knowledge layer is a fake with the real engine's shape
// (`ready()`, and a `registry` that only exists once it has resolved); the question store is the real one in a temp dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatQuestionCapture } from "./chatQuestionCapture.mjs";
import { createQuestionProjectOf } from "./questionProject.mjs";
import { createTaskQuestions, QUESTIONS_FILE } from "./taskQuestions.mjs";

// a knowledge layer that is still opening until `open()`
function startingKnowledge() {
  let open;
  let registry;
  const opening = new Promise((resolve) => {
    open = () => {
      registry = { identify: async (dir) => (dir === "/repo" ? { slug: "manta" } : null) };
      resolve();
    };
  });
  return { open, engine: { ready: () => opening, get registry() { return registry; } } };
}

const FORM = { id: "frm_1", sessionID: "ses_child", metadata: { kind: "question" }, fields: [{ key: "a", title: "Page", description: "Which page?", type: "select", options: [{ label: "Home", value: "h" }] }] };

async function rig(t, projectOf) {
  const root = await mkdtemp(join(tmpdir(), "question-project-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tq = createTaskQuestions({ root, delegate: { rootJobOf: (j) => j.id }, oc: { replyQuestion: async () => {} }, projectOf: (job) => projectOf(job.parentDirectory), log: {} });
  return { tq, stored: async () => JSON.parse(await readFile(join(root, QUESTIONS_FILE), "utf-8")).questions };
}

// lets everything that doesn't wait on the registry finish (the store's file I/O included)
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test("a task's question captured while the server is starting is stored with its project", async (t) => {
  const knowledge = startingKnowledge();
  const r = await rig(t, createQuestionProjectOf(() => knowledge.engine));
  const captured = r.tq.capture(FORM, { id: "job1", parentDirectory: "/repo", parentSessionID: "ses_parent", childSessionID: "ses_child" });
  await settle();
  knowledge.open();
  assert.equal((await captured).captured, true);
  assert.equal((await r.stored())[0].project, "manta");
});

test("a chat's question captured while the server is starting is stored with its project", async (t) => {
  const knowledge = startingKnowledge();
  const projectOf = createQuestionProjectOf(() => knowledge.engine);
  const r = await rig(t, projectOf);
  const capture = createChatQuestionCapture({
    questions: r.tq,
    readSession: async () => ({ state: "found", session: { directory: "/repo" } }),
    homeOwnerOf: async () => null,
    projectOf,
  });
  const captured = capture(FORM);
  await settle();
  knowledge.open();
  assert.equal(await captured, true);
  assert.equal((await r.stored())[0].project, "manta");
});

test("index.mjs reads the project of both kinds of question through it", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf-8");
  assert.match(index, /projectOf: \(job\) => questionProjectOf\(job\.parentDirectory\)/);
  assert.match(index, /createChatQuestionCapture\(\{(\n  .*)*?\n  projectOf: questionProjectOf,\n\}\);/);
});
