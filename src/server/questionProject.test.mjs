// The project a captured question belongs to (tracker #249): a question picked up while the box is still starting waits for the
// project registry to open instead of being stored with no project. The knowledge layer is a fake with the real engine's shape
// (`registryOpened()`, and a `registry` that only exists once it has resolved) except where the real engine is named; the question
// store is the real one in a temp dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatQuestionCapture } from "./chatQuestionCapture.mjs";
import { createKnowledgeEngine } from "./knowledge/engine.mjs";
import { execGitRunner, fakeBackgroundBudget, makeRepo, tmpDir } from "./knowledge/testHelpers.mjs";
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
  return { open, engine: { registryOpened: () => opening, get registry() { return registry; } } };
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

test("a question is stored at once when the registry is open, while the knowledge layer is still refreshing", async (t) => {
  const dir = await tmpDir("question-project-knowledge-");
  const repo = await makeRepo({ remote: "https://github.com/acme/widget.git" });
  const deps = {
    dir,
    git: execGitRunner(dir),
    backgroundBudget: fakeBackgroundBudget(),
    config: { get: async () => ({}), update: async () => {} },
    getSession: async () => null,
    loadLint: async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) }),
    secretValues: () => [],
    listSessionsPage: async () => [], // never the box's real opencode.db
    log: () => {},
  };
  // an earlier run of the box left a project behind, so the next start has a briefing to rebuild
  const earlier = createKnowledgeEngine(deps);
  await earlier.ready();
  const { slug } = await earlier.registry.identify(repo);
  await earlier.stop();

  let finishRefresh;
  const refreshing = new Promise((resolve) => { finishRefresh = resolve; });
  const engine = createKnowledgeEngine({ ...deps, projectRules: () => refreshing.then(() => []) });
  let isReady = false;
  const ready = engine.ready().then(() => { isReady = true; });
  t.after(async () => { finishRefresh(); await ready; await engine.stop(); });

  const r = await rig(t, createQuestionProjectOf(() => engine));
  const captured = r.tq.capture(FORM, { id: "job1", parentDirectory: repo, parentSessionID: "ses_parent", childSessionID: "ses_child" });
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, 10_000, "not captured while refreshing"); });
  const first = await Promise.race([captured, late]);
  clearTimeout(timer);
  assert.equal(first.captured, true);
  assert.equal(isReady, false, "the refresh is still running");
  assert.equal((await r.stored())[0].project, slug);
});

test("a question picked up before the knowledge layer is built waits for it", async (t) => {
  const knowledge = startingKnowledge();
  let build;
  const built = new Promise((resolve) => { build = resolve; });
  const r = await rig(t, createQuestionProjectOf(() => built));
  const captured = r.tq.capture(FORM, { id: "job1", parentDirectory: "/repo", parentSessionID: "ses_parent", childSessionID: "ses_child" });
  await settle();
  build(knowledge.engine);
  knowledge.open();
  assert.equal((await captured).captured, true);
  assert.equal((await r.stored())[0].project, "manta");
});

test("index.mjs reads the project of both kinds of question through it", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf-8");
  assert.match(index, /projectOf: \(job\) => questionProjectOf\(job\.parentDirectory\)/);
  // the knowledge layer is handed over once built: before that, naming `knowledgeEngine` would throw and the project would be lost
  assert.match(index, /createQuestionProjectOf\(\(\) => knowledgeLayer\)/);
  assert.match(index, /\nknowledgeLayerBuilt\(knowledgeEngine\);/);
  assert.match(index, /createChatQuestionCapture\(\{(\n  .*)*?\n  projectOf: questionProjectOf,\n\}\);/);
});
