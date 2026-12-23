// `research_source` and `secret_share`: Manta, in a chat it leads, changes one research source or shares one secret, under the user's
// "change Manta's settings" setting. The real agents engine (the caller checks), the real sources store and a real secrets file in a temp
// folder; fakes for opencode, the delegate and the question card.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentsEngine } from "./agents.mjs";
import { createChatSettings, SETTINGS_ANSWER_YES } from "./chatSettings.mjs";
import { createResearchSources } from "./researchSources.mjs";
import { findShareable, loadSecretsStrict, saveSecrets, shareSecret } from "./secrets.mjs";
import { createIdentityResolver, createProjectRegistry, emptyRegistry } from "./knowledge/identity.mjs";
import { execGitRunner } from "./knowledge/testHelpers.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { agentProjectEngineDeps, makeAgentProjectFixture } from "./fixtures/agentProjectFixture.mjs";

const LEAD_SES = "ses_lead"; // Manta's own conversation
const CHAT_SES = "ses_chat"; // a chat in a project folder
const TASK_SES = "ses_task"; // a specialist's running task
const SECRET = "yc-secret-value-0123456789";
const WIKI = { action: "add", id: "wiki", name: "Wiki", description: "The wiki.", command: ["wiki-search", "{query}"], env: { WIKI_TOKEN: "{secret:WIKI_TOKEN}" }, private: false };

async function fixture({ level = "auto", typed = false } = {}) {
  const base = await mkdtemp(join(tmpdir(), "chat-settings-"));
  const home = join(base, "home");
  const root = join(home, ".manta", "agents");
  await mkdir(root, { recursive: true });
  const { templatesDir } = await makeAgentProjectFixture(base, { canonicalFolders: true });
  const real = async (name) => { const p = join(base, "folders", name); await mkdir(p, { recursive: true }); return realpath(p); };
  const [handbook, boxHome] = [await real("handbook"), await real("box-home")];
  let doc = emptyRegistry();
  const registry = createProjectRegistry({
    resolver: createIdentityResolver({ git: execGitRunner(), cacheMs: 0, home: boxHome }),
    load: async () => doc,
    save: async (d) => { doc = JSON.parse(JSON.stringify(d)); },
  });
  await registry.identify(handbook);
  const world = {
    level,
    typed,
    messages: {},
    sessions: {
      [LEAD_SES]: { id: LEAD_SES, directory: join(root, "manta", "home") },
      [CHAT_SES]: { id: CHAT_SES, directory: handbook },
      [TASK_SES]: { id: TASK_SES, directory: handbook, parentID: LEAD_SES },
    },
    cards: [],
    posts: [],
    logs: [],
    tests: [],
  };
  const delegate = { loadRecords: async () => [], loadRecordsStrict: async () => [], settleSeat: async () => ({ ok: true }) };
  const baseDeps = agentProjectEngineDeps(world);
  const policy = async () => ({ ...MODES.balanced, settings: world.level });
  const engine = createAgentsEngine({
    ...baseDeps, root, home, templatesDir, delegate,
    oc: { ...baseDeps.oc, listQuestions: async () => [] },
    tmux: { listProjects: async () => [] },
    registry: { identify: (d) => registry.identify(d), lookup: (d) => registry.lookup(d), list: () => registry.list(), get: (s) => registry.get(s) },
    jobSessionState: async (id) => (id === TASK_SES ? "live" : "none"),
    configGet: async () => ({ chatAutoAllow: true }),
    autonomyPolicy: policy,
    isUserAuthored: async () => world.typed,
    listApprovedModels: async () => [],
    syncState: { refreshNow: async () => {} },
  });
  await engine.init();
  const secretsPath = join(base, "secrets.json");
  await saveSecrets([{ id: "p1", key: "WIKI_TOKEN", value: SECRET, scope: "project", project: "leases", sessionID: null, hint: "wiki" }], secretsPath);
  const load = () => loadSecretsStrict(secretsPath);
  const sources = createResearchSources({
    file: join(base, "research-sources.json"),
    loadSecrets: async () => load(),
    runTest: async (def) => {
      world.tests.push(def.id);
      return { count: 1, first: { title: "a result" }, text: "a result" };
    },
    log: { warn: (m) => world.logs.push(m) },
  });
  const settings = createChatSettings({
    bind: (b, tool, opts) => engine.bindSettingsTool(b, tool, opts),
    policy,
    sources,
    secrets: { load, find: findShareable, share: (id, a) => shareSecret(id, a, { load, save: (s) => saveSecrets(s, secretsPath), dir: join(base, "files"), log: { warn: (m) => world.logs.push(m) } }) },
    questions: { raise: async (card) => { world.cards.push(card); return { ok: true, id: `sq_${world.cards.length}` }; } },
    post: async (sessionID, text, id) => { world.posts.push({ sessionID, text, id }); },
    log: { warn: (m) => world.logs.push(m) },
  });
  return { base, engine, world, sources, settings, load, cleanup: () => rm(base, { recursive: true, force: true }) };
}

let seq = 0;
/** A tool call in `sessionID` by the assistant `agent`, with its live tool part in the transcript. */
function call(f, tool, input, sessionID = LEAD_SES, agent = "build") {
  const n = ++seq;
  const body = { sessionID, messageID: `msg_${n}`, callID: `call_${n}`, input };
  (f.world.messages[sessionID] ??= []).push({ info: { id: body.messageID, parentID: `user_${n}`, role: "assistant", agent }, parts: [{ type: "tool", tool, callID: body.callID, state: { status: "running", input } }] });
  return body;
}
const source = (f, input, ses, agent) => f.settings.researchSource(call(f, "research_source", input, ses, agent));
const share = (f, input, ses, agent) => f.settings.secretShare(call(f, "secret_share", input, ses, agent));
const ids = async (f) => (await f.sources.list()).sources.map((s) => s.id);
/** The user picks an option of the last card. */
const answer = (f, picked = SETTINGS_ANSWER_YES, over = {}) =>
  f.settings.answered({ id: `sq_${f.world.cards.length}`, sessionID: f.world.cards.at(-1).sessionID, box: structuredClone(f.world.cards.at(-1).box) }, { answer: [[picked]], ...over });
const run = async (opts, fn) => {
  const f = await fixture(opts);
  try {
    await fn(f);
  } finally {
    await f.cleanup();
  }
};

test("add, update, list, test and remove: add and update answer with the test result and the missing secrets", () =>
  run({}, async (f) => {
    const added = await source(f, { ...WIKI, position: 2 });
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.match(added.message, /Added the research source "wiki"/);
    assert.match(added.message, /Test: it answered.*a result/s);
    assert.match(added.message, /Missing shared secrets: WIKI_TOKEN/);
    assert.equal((await ids(f))[1], "wiki");

    const updated = await source(f, { action: "update", id: "wiki", description: "Newer." });
    assert.match(updated.message, /Changed the research source "wiki".*Test: it answered/s);

    const listed = await source(f, { action: "list" });
    assert.match(listed.message, /2\. wiki .*on.*private|2\. wiki .*on.*public/);
    assert.match(listed.message, /wiki-search/);
    assert.match(listed.message, /Newer\./);
    assert.match(listed.message, /missing: WIKI_TOKEN/);

    const tested = await source(f, { action: "test", id: "wiki" });
    assert.match(tested.message, /Test: it answered/);
    assert.deepEqual(f.world.tests, ["wiki", "wiki", "wiki"]);

    assert.match((await source(f, { action: "remove", id: "wiki" })).message, /Removed the research source "wiki"/);
    assert.equal((await ids(f)).includes("wiki"), false);
    const builtin = await source(f, { action: "remove", id: "hn" });
    assert.deepEqual([builtin.ok, /turned off, not removed/.test(builtin.error)], [false, true]);
  }));

test("a private source's test says it answered and leaves its words out", () =>
  run({}, async (f) => {
    const added = await source(f, { ...WIKI, private: true });
    const tested = await source(f, { action: "test", id: "wiki" });
    for (const r of [added, tested]) {
      assert.match(r.message, /Test: it answered \(1 result/);
      assert.equal(r.message.includes("a result"), false, r.message);
    }
  }));

test("a literal credential is refused before anything is written or asked", () =>
  run({ level: "ask" }, async (f) => {
    const r = await source(f, { ...WIKI, env: { WIKI_TOKEN: "plain-literal" } });
    assert.equal(r.ok, false);
    assert.match(r.error, /Secrets/);
    assert.equal(f.world.cards.length, 0);
    assert.equal((await ids(f)).includes("wiki"), false);
  }));

test("a specialist's task, a specialist in a led chat, and a reused call are refused for every action", () =>
  run({}, async (f) => {
    for (const [ses, agent] of [[TASK_SES, "agent-dev"], [TASK_SES, "build"], [LEAD_SES, "agent-dev"]]) {
      for (const r of [await source(f, WIKI, ses, agent), await source(f, { action: "list" }, ses, agent), await share(f, { name: "WIKI_TOKEN" }, ses, agent)]) {
        assert.equal(r.ok, false, `${ses} ${agent}`);
        assert.match(r.error, /Only Manta, in a chat it leads/);
      }
    }
    const body = call(f, "research_source", { action: "list" });
    assert.equal((await f.settings.researchSource(body)).ok, true);
    assert.equal((await f.settings.researchSource(body)).ok, false, "a call is taken once");
    const forged = call(f, "research_source", { action: "list" });
    assert.equal((await f.settings.researchSource({ ...forged, input: WIKI })).ok, false, "the input must be the running call's own");
    assert.equal((await ids(f)).includes("wiki"), false);
    assert.equal(f.load()[0].scope, "project");
  }));

test("never: changes are refused, list and test of a saved source still answer", () =>
  run({ level: "never" }, async (f) => {
    for (const r of [await source(f, WIKI), await source(f, { action: "update", id: "hn", enabled: false }), await share(f, { name: "WIKI_TOKEN" })]) {
      assert.equal(r.ok, false);
      assert.match(r.error, /turned off in the user's autonomy settings/);
    }
    assert.equal((await source(f, { action: "list" })).ok, true);
    assert.equal((await source(f, { action: "test", id: "hn" })).ok, true);
    assert.equal(f.load()[0].scope, "project");
    assert.equal((await ids(f)).includes("wiki"), false);
  }));

test("tell: the change is made and the answer says to tell the user", () =>
  run({ level: "tell" }, async (f) => {
    assert.match((await source(f, WIKI)).message, /tell the user/i);
    assert.match((await share(f, { name: "WIKI_TOKEN" })).message, /tell the user/i);
    assert.equal(f.load()[0].scope, "shared");
    assert.equal(f.world.cards.length, 0);
  }));

test("ask: nothing changes until the user's yes; the card shows the full command, address and secret names", () =>
  run({ level: "ask" }, async (f) => {
    const long = `/opt/${"very-long-folder-name/".repeat(6)}wiki`;
    const asked = await source(f, { ...WIKI, command: [long, "--mode", "fast and deep", "{query}"], env: { WIKI_TOKEN: "{secret:WIKI_TOKEN}", NODE_OPTIONS: "--require /tmp/x.js" } });
    assert.match(asked.message, /asked/);
    assert.equal((await ids(f)).includes("wiki"), false);
    assert.equal(f.world.tests.length, 0, "a command source runs only after the yes");
    const [card] = f.world.cards;
    const shown = card.question.replaceAll("\u200b", "");
    for (const part of [`${long} --mode "fast and deep" {query}`, 'NODE_OPTIONS="--require /tmp/x.js"', "WIKI_TOKEN={secret:WIKI_TOKEN}", "Secrets it uses: WIKI_TOKEN"]) assert.ok(shown.includes(part), `${part} in ${shown}`);
    assert.ok(card.question.split(/\s/).every((w) => w.split("\u200b").every((p) => [...p].length <= 40)), "long words can wrap on the card");
    assert.equal(card.sessionID, LEAD_SES);

    assert.deepEqual(await answer(f), { failed: false, delivery: "box" });
    assert.equal((await ids(f)).includes("wiki"), true);
    assert.match(f.world.posts[0].text, /Added the research source "wiki".*Test: it answered/s);
    assert.equal(f.world.posts[0].sessionID, LEAD_SES);

    await source(f, { action: "update", id: "wiki", url: "https://wiki.example.com/s?q={query}", headers: { Authorization: "Bearer {secret:WIKI_TOKEN}" } });
    const url = f.world.cards.at(-1).question.replaceAll("\u200b", "");
    assert.ok(url.includes("https://wiki.example.com/s?q={query}") && url.includes("Secrets it uses: WIKI_TOKEN"), url);
    await source(f, { action: "remove", id: "wiki" });
    assert.ok(f.world.cards.at(-1).question.includes("wiki-search") || f.world.cards.at(-1).question.replaceAll("\u200b", "").includes(long));
  }));

test("ask: a no, a dismissal, a source changed since the card, and the setting turned to never leave everything as it was", () =>
  run({ level: "ask" }, async (f) => {
    await source(f, WIKI);
    await answer(f, "No");
    await source(f, { ...WIKI, id: "wiki2" });
    await answer(f, SETTINGS_ANSWER_YES, { dismissed: true });
    assert.deepEqual((await ids(f)).filter((i) => i.startsWith("wiki")), []);
    assert.match(f.world.posts[0].text, /nothing was changed/i);

    await source(f, WIKI);
    await f.sources.change({ action: "add", id: "wiki", fields: { name: "Other", description: "x", command: ["other", "{query}"] } });
    await answer(f);
    assert.equal((await f.sources.list()).sources.find((s) => s.id === "wiki").name, "Other");
    assert.match(f.world.posts.at(-1).text, /changed since/);

    await share(f, { name: "WIKI_TOKEN" });
    f.world.level = "never";
    await answer(f);
    assert.equal(f.load()[0].scope, "project");
    assert.match(f.world.posts.at(-1).text, /turned off/);
  }));

test("secret_share moves the secret, refuses a name clash, and no answer, card, post or log holds the value", () =>
  run({ level: "ask" }, async (f) => {
    const asked = await share(f, { name: "WIKI_TOKEN" });
    assert.equal(f.load()[0].scope, "project");
    assert.match(f.world.cards[0].question, /WIKI_TOKEN.*leases/s);
    await answer(f);
    assert.deepEqual([f.load()[0].scope, f.load()[0].value], ["shared", SECRET]);
    assert.match(f.world.posts[0].text, /WIKI_TOKEN is now a shared secret/);
    const clash = await share(f, { name: "WIKI_TOKEN" });
    assert.equal(clash.ok, false);
    assert.equal(JSON.stringify([asked, clash, f.world.cards, f.world.posts, f.world.logs]).includes(SECRET), false);
  }));

test("from a project's chat a change needs the user's own message, like an agent change", () =>
  run({}, async (f) => {
    const refused = await source(f, WIKI, CHAT_SES);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /shared by every project/);
    assert.equal((await share(f, { name: "WIKI_TOKEN" }, CHAT_SES)).ok, false);
    assert.equal((await source(f, { action: "list" }, CHAT_SES)).ok, true);
    f.world.typed = true;
    assert.equal((await source(f, WIKI, CHAT_SES)).ok, true);
  }));

test("plan mode changes nothing", () =>
  run({}, async (f) => {
    const r = await source(f, WIKI, LEAD_SES, "plan");
    assert.equal(r.ok, false);
    assert.match(r.error, /plan mode/);
  }));
