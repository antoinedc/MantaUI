// Home after a restart (#271): `work:home`, `work:counts` and `work:project` wait for the project registry to open, not for the knowledge
// layer's whole warm-up. The knowledge engine, the reads and the rpc handlers are the real ones; the readers of the registry are taken from
// index.mjs's own source (booting the whole server in a test is not practical).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createKnowledgeEngine } from "./knowledge/engine.mjs";
import { execGitRunner, fakeBackgroundBudget, makeRepo, tmpDir } from "./knowledge/testHelpers.mjs";
import { createSessionPlacer } from "./work/wiring.mjs";
import { createWorkFeed } from "./work/feed.mjs";
import { createStatusBlock } from "./work/feedWiring.mjs";
import { buildFeedHandlers } from "./work/feedRpc.mjs";
import { createRealProjects } from "./work/realProjects.mjs";
import { buildWorkStatusHandlers } from "./work/statusRpc.mjs";
import { statusWorld } from "./work/statusWorld.mjs";

const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf-8");
const sourceOf = (pattern) => {
  const found = pattern.exec(index);
  assert.ok(found, `index.mjs no longer has ${pattern}`);
  return found[1];
};

/** index.mjs's registry readers of the work reads, over `knowledgeEngine`. */
const readersOf = new Function("knowledgeEngine", `
  ${sourceOf(/\n(const openedRegistry = .*)\n/)}
  ${sourceOf(/\n(const workStatusProjects = async \(\) => \{\n(?: .*\n)+\};)\n/)}
  const list = ${sourceOf(/createRealProjects\(\{\n  list: (async \(\) => \{\n(?:    .*\n)+  \}),\n/)};
  return { workStatusProjects, list };
`);

const depsIn = (dir, over = {}) => ({
  dir,
  git: execGitRunner(dir),
  backgroundBudget: fakeBackgroundBudget(),
  config: { get: async () => ({}), update: async () => {} },
  getSession: async () => null,
  loadLint: async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) }),
  secretValues: () => [],
  listSessionsPage: async () => [], // never the box's real opencode.db
  log: () => {},
  ...over,
});

/** The three rpc reads, wired as index.mjs wires them, over `engine`. */
function readsOver(t, engine) {
  const w = statusWorld(t);
  const { workStatusProjects, list } = readersOf(engine);
  const projects = createRealProjects({ list, handle: w.store.trackerHandle(), workspaceFolders: async () => [], slugOfFolder: async () => null });
  const reads = w.readsOver(undefined, { projects });
  const feed = createWorkFeed({ handle: w.store.trackerHandle(), versionOf: (p) => w.versions.of(p), now: () => w.now, statusBlock: createStatusBlock(reads) });
  const rpc = {
    ...buildWorkStatusHandlers({ reads, handle: w.store.trackerHandle(), versions: w.versions, projects: workStatusProjects }),
    ...buildFeedHandlers(feed),
  };
  return { rpc, workStatusProjects };
}

async function answered(promise) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(reject, 10_000, new Error("no answer within 10 s")); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

test("work:home, work:counts and work:project answer while the knowledge warm-up is still running", async (t) => {
  const dir = await tmpDir("home-warmup-");
  const repo = await makeRepo({ remote: "https://github.com/acme/widget.git" });
  const deps = depsIn(dir);
  // an earlier run of the box left a project behind, so the next start has a briefing to rebuild
  const earlier = createKnowledgeEngine(deps);
  await earlier.ready();
  const { slug } = await earlier.registry.identify(repo);
  await earlier.stop();

  let finishWarmup;
  const warming = new Promise((resolve) => { finishWarmup = resolve; });
  const engine = createKnowledgeEngine({ ...deps, projectRules: () => warming.then(() => []) });
  let isReady = false;
  const ready = engine.ready().then(() => { isReady = true; });
  t.after(async () => { finishWarmup(); await ready; await engine.stop(); });

  const { rpc, workStatusProjects } = readsOver(t, engine);
  // the project is quiet (no workspace, item or run), so Home leaves it out, but the reads that name it find it
  assert.deepEqual((await answered(rpc["work:home"]())).projects, []);
  assert.deepEqual((await answered(rpc["work:counts"]())).projects, {});
  assert.equal((await answered(rpc["work:project"]({ project: slug }))).project, slug);
  assert.deepEqual((await answered(workStatusProjects())).map((p) => p.slug), [slug]);
  assert.equal(isReady, false, "the warm-up is still running");
});

test("when the registry can't open, the reads answer with no projects and don't hang", async (t) => {
  const dir = await tmpDir("home-warmup-broken-");
  const notADirectory = join(dir, "file");
  await writeFile(notADirectory, "x");
  const engine = createKnowledgeEngine(depsIn(notADirectory));
  t.after(() => engine.stop());

  const { rpc, workStatusProjects } = readsOver(t, engine);
  assert.deepEqual((await answered(rpc["work:home"]())).projects, []);
  assert.deepEqual((await answered(rpc["work:counts"]())).projects, {});
  await answered(rpc["work:project"]({ project: "widget" }));
  assert.deepEqual(await answered(workStatusProjects()), []);
  assert.equal(engine.registry, null, "the registry did not open");
});

test("index.mjs waits for the whole warm-up nowhere it only reads the registry", () => {
  assert.equal(/await knowledgeEngine\.ready/.test(index), false); // (a boolean: a failed match would print the whole file)
});

test("a chat is placed in its project (deliver, send_file, serve_page) while the knowledge warm-up is still running", async (t) => {
  const dir = await tmpDir("deliver-warmup-");
  const repo = await makeRepo({ remote: "https://github.com/acme/widget.git" });
  const deps = depsIn(dir);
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

  const { ready: placerReady, identify } = new Function("knowledgeEngine", `
    ${sourceOf(/\n(const openedRegistry = .*)\n/)}
    return { ${sourceOf(/createArtifactWork\(\{\n(?:  .*\n)*?(  ready: .*\n  identify: async \(directory\) => \{\n(?:    .*\n)+  \},)\n/)} };
  `)(engine);
  const place = createSessionPlacer({ readSession: async () => ({ state: "found", session: { directory: repo } }), ready: placerReady, identify });
  assert.equal(await answered(place("ses_chat")), slug);
  assert.equal(isReady, false, "the warm-up is still running");
});
