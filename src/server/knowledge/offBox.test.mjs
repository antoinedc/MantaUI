// What leaves the box for a task on a sandbox machine (spec 2026-12-28-shared-knowledge-share-sandboxes-test.md, step 2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createBriefings } from "./briefing.mjs";
import { createPageIndex, createSearch, createSingleMessageReader } from "./search.mjs";
import { createOffBox } from "./offBox.mjs";
import { createSecretScanner } from "./secretScan.mjs";
import { createSettings } from "./settings.mjs";
import { memState, tmpDir } from "./testHelpers.mjs";

const A = "alpha-0123456789"; // the task's project
const B = "beta-9876543210"; // set up for sandboxes, shares
const C = "gamma-1111111111"; // shares, not set up for sandboxes

// Made up. It sits across the 300-character cut of a snippet and the 2000-character cut of a message.
const SECRET = "made-up-secret-7Qx9Lm2Pz4Rt8Vw1";
const across = (before) => `${"w ".repeat(before / 2)}${SECRET} end`;

const fm = (title, body) => `---\ntitle: ${title}\nverified: 2026-11-01\nsources: [commit:abcdef1]\n---\n${body}\n`;
const PAGES = {
  [`projects/${A}/runbooks/release.md`]: fm("Release alpha", `release the alpha with ${SECRET}`),
  [`projects/${A}/runbooks/long.md`]: fm("Long alpha", `zebra ${across(280)}`),
  // across the 120-character cut of a briefing's summary
  [`projects/${A}/runbooks/summary.md`]: fm("Summary alpha", across(110)),
  [`projects/${A}/overview.md`]: fm("Overview", `## Briefing\n\nDeploy token is ${SECRET} here.`),
  [`projects/${B}/runbooks/release.md`]: fm("Release beta", "release the beta by hand"),
  "commons/howto/both.md": fm("Release both", "release anything, learned in alpha and beta"),
  "commons/howto/mixed.md": fm("Release mixed", "release anything, learned in alpha and gamma"),
  "commons/howto/nobody.md": fm("Release nobody", "release anything, learned who knows where"),
  "commons/howto/stranger.md": fm("Release stranger", "release anything, learned in a project the box doesn't list"),
  "user/preferences.md": fm("Preferences", "release on fridays is never wanted"),
};
const CONTRIBS = {
  "commons/howto/both.md": [A, B],
  "commons/howto/mixed.md": [A, C],
  "commons/howto/stranger.md": [A, "zeta-3333333333"],
  "user/preferences.md": [A],
};

const lintFree = async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) });

async function rig({ stored, down = false, bullets = {}, values = [SECRET] } = {}) {
  const state = await memState();
  const dir = await tmpDir("knowledge-offbox-");
  const reads = [];
  const store = { dir, read: async (p) => (reads.push(p), PAGES[p] ?? null), listPages: async () => Object.keys(PAGES).sort() };
  const reg = [A, B, C].map((slug) => ({ slug, canonicalId: `github.com/o/${slug.split("-")[0]}` }));
  const registry = { list: async () => reg, get: async (s) => reg.find((p) => p.slug === s) ?? null, identify: async () => ({ slug: A }) };
  const cfg = { knowledge: stored };
  const settings = createSettings({ config: { get: async () => cfg, update: async () => {} }, registry });
  const sessions = { ses_a: A, ses_a2: A, ses_b: B };
  const sessionMap = {
    get: (id) => (sessions[id] ? { slug: sessions[id] } : null),
    directoriesFor: (slugs) => Object.entries(sessions).filter(([, s]) => slugs.includes(s)).map(([id]) => `/${id}`),
  };
  const scanner = createSecretScanner({ loadLint: down ? async () => { throw new Error("no library"); } : lintFree, secretValues: () => values });
  const rules = {
    contribs: (p) => (CONTRIBS[p] ?? []).map((slug) => ({ slug })),
    bulletOrigins: (p) => (bullets[p] ?? []).map((slug) => ({ slug })),
  };
  const offBox = createOffBox({ scanner, rules, registry, isSandboxProject: (slug) => slug === A || slug === B });
  const messages = [{ id: "msg_1", role: "user", text: `yak ${across(1990)}`, at: 5 }];
  const read = []; // which conversations were read whole
  const single = createSingleMessageReader({ getMessage: async (sessionID, id) => ({ info: { id, role: "user", time: { created: 5 } }, parts: [{ type: "text", text: messages[0].text }] }) });
  const search = createSearch({
    state, store, registry, sessionMap, settings, scanner, offBox,
    readMessage: single,
    searchTranscripts: async () => ({
      hits: [
        // the index's own snippet is already cut through the secret
        { sessionID: "ses_a2", messageID: "msg_1", snippet: `yak ${SECRET.slice(0, 20)}…`, title: `about ${SECRET}`, at: 5 },
        { sessionID: "ses_b", messageID: "msg_1", snippet: "yak in beta", title: "beta", at: 9 },
      ],
      truncated: false,
    }),
    readMessages: async ({ sessionID }) => (read.push(sessionID), messages),
  });
  await createPageIndex({ state, store }).rebuild();
  const briefings = createBriefings({
    state, store, registry, sessionMap, settings, scanner,
    estimateTokens: (t) => Math.ceil(t.length / 4),
    getSession: async () => ({ directory: "/repo" }),
    projectRules: async () => [`Always pass ${SECRET} to the deploy`],
    dir: join(dir, ".briefings"),
  });
  return { search, briefings, reads, read, dir: join(dir, ".briefings") };
}

const refs = (r) => r.hits.map((h) => h.ref).sort();
const find = (search, extra = {}) => search.search({ sessionID: "ses_a", query: "release", sources: ["wiki"], limit: 20, offBox: true, ...extra });
const leaks = (value) => JSON.stringify(value).includes("made-up-secret");

test("the server takes both answers from its own side: who is calling, and which projects are set up", async () => {
  const index = await readFile(new URL("../index.mjs", import.meta.url), "utf8");
  assert.match(index, /handleKnowledgeRoute\(\{[^}]*offBox: workers\.authorizes\(req\) \}\)/);
  assert.match(index, /isSandboxProject: \(slug\) => workers\.setUpForSandboxes\(slug\)/);
});

test("off the box a task finds and reads its own project's pages; scope all reaches no other project", async () => {
  const { search } = await rig();
  const r = await find(search, { scope: "all" });
  assert.ok(refs(r).includes(`page:projects/${A}/runbooks/release.md`));
  assert.ok(!refs(r).some((x) => x.includes(B)));
  const read = await search.page({ sessionID: "ses_a", ref: `page:projects/${A}/runbooks/release.md`, offBox: true });
  assert.equal(read.title, "Release alpha");
  const all = await search.search({ sessionID: "ses_a", query: "yak", scope: "all", sources: ["sessions"], offBox: true });
  assert.deepEqual(refs(all), ["msg:ses_a2/msg_1"]);
  // on the box the same search still reaches the other project
  assert.ok(refs(await find(search, { scope: "all", offBox: undefined })).includes(`page:projects/${B}/runbooks/release.md`));
});

test("off the box another project's page and conversation are refused, asked for by name", async () => {
  const { search } = await rig();
  for (const ref of [`page:projects/${B}/runbooks/release.md`, "msg:ses_b/msg_1"]) {
    await assert.rejects(search.page({ sessionID: "ses_a", ref, offBox: true }), { code: "not-shared" }, ref);
    assert.ok(await search.page({ sessionID: "ses_a", ref }), `the box itself still reads ${ref}`);
  }
});

test("off the box a shared page needs every contributor set up for sandboxes, and a known one", async () => {
  const { search } = await rig();
  const got = refs(await find(search)).filter((x) => !x.startsWith("page:projects/"));
  assert.deepEqual(got, ["page:commons/howto/both.md", "page:user/preferences.md"]);
  for (const p of ["mixed", "nobody", "stranger"]) {
    await assert.rejects(search.page({ sessionID: "ses_a", ref: `page:commons/howto/${p}.md`, offBox: true }), { code: "not-shared" }, p);
  }
  assert.equal((await search.page({ sessionID: "ses_a", ref: "page:commons/howto/both.md", offBox: true })).title, "Release both");
});

test("off the box a preference line from a project that isn't set up keeps the whole page here", async () => {
  const { search } = await rig({ bullets: { "user/preferences.md": [C] } });
  assert.ok(!refs(await find(search)).includes("page:user/preferences.md"));
});

test("off the box a private project gets no shared page", async () => {
  const { search } = await rig({ stored: { projects: { [A]: { sharing: "private" } } } });
  assert.deepEqual(refs(await find(search)).filter((x) => !x.startsWith("page:projects/")), []);
  for (const ref of ["page:commons/howto/both.md", "page:user/preferences.md"]) {
    await assert.rejects(search.page({ sessionID: "ses_a", ref, offBox: true }), { code: "not-shared" }, ref);
  }
});

test("off the box a secret is redacted in snippets, titles, pages and messages, before the text is cut", async () => {
  const { search } = await rig();
  const wiki = await search.search({ sessionID: "ses_a", query: "zebra", sources: ["wiki"], offBox: true });
  assert.equal(wiki.hits.length, 1);
  assert.ok(!leaks(wiki) && !JSON.stringify(wiki).includes("made-up"), JSON.stringify(wiki));
  const sess = await search.search({ sessionID: "ses_a", query: "yak", sources: ["sessions"], offBox: true });
  assert.deepEqual(refs(sess), ["msg:ses_a2/msg_1"]);
  assert.ok(!JSON.stringify(sess).includes("made-up"), JSON.stringify(sess));
  assert.equal(sess.hits[0].title, "about [REDACTED]");
  const page = await search.page({ sessionID: "ses_a", ref: `page:projects/${A}/runbooks/release.md`, offBox: true });
  assert.equal(page.body.trim(), "release the alpha with [REDACTED]");
  const msg = await search.page({ sessionID: "ses_a", ref: "msg:ses_a2/msg_1", offBox: true });
  assert.ok(!JSON.stringify(msg).includes("made-u"), msg.messages[0].text.slice(-60));
});

test("off the box a session hit is redacted from its one message, without reading the conversation", async () => {
  const { search, read } = await rig();
  const r = await search.search({ sessionID: "ses_a", query: "yak", sources: ["sessions"], offBox: true });
  assert.ok(r.hits[0].snippet.startsWith("yak"), r.hits[0].snippet);
  assert.deepEqual(read, []);
});

test("off the box nothing is sent when the scanner is unavailable", async () => {
  const { search, briefings } = await rig({ down: true });
  await assert.rejects(find(search), { code: "unavailable" });
  await assert.rejects(search.page({ sessionID: "ses_a", ref: `page:projects/${A}/runbooks/release.md`, offBox: true }), { code: "unavailable" });
  assert.deepEqual(await briefings.request({ sessionID: "ses_a", offBox: true }), { text: "", token: null });
});

test("the off-box briefing is redacted, carries no shared page, and reads only the project's own pages", async () => {
  const { briefings, reads } = await rig();
  reads.length = 0;
  const off = await briefings.request({ sessionID: "ses_a", offBox: true });
  assert.ok(off.text.includes("Always pass [REDACTED] to the deploy"), off.text);
  assert.ok(off.text.includes("Deploy token is [REDACTED] here."));
  assert.ok(off.text.includes("Release alpha"));
  assert.ok(!off.text.includes("made-u") && !off.text.includes("commons/"), off.text);
  assert.ok(reads.every((p) => p.startsWith(`projects/${A}/`)), reads.join());
  assert.deepEqual(briefings.ack({ sessionID: "ses_a", token: off.token }), { ok: true });
  assert.equal((await briefings.request({ sessionID: "ses_a", offBox: true })).text, off.text);
});

test("the off-box briefing is precomputed beside the normal one", async () => {
  const { briefings, dir } = await rig();
  await briefings.precompute(A);
  assert.ok((await readFile(join(dir, `project-${A}.txt`), "utf8")).includes("commons/howto/both.md"));
  const off = await readFile(join(dir, `project-${A}.offbox.txt`), "utf8");
  assert.ok(off.includes("[REDACTED]") && !off.includes("made-up") && !off.includes("commons/"));
});

test("a briefing the box was given is not handed to a machine when the task moves there", async () => {
  const { briefings } = await rig();
  const box = await briefings.request({ sessionID: "ses_a" });
  briefings.ack({ sessionID: "ses_a", token: box.token });
  const off = await briefings.request({ sessionID: "ses_a", assistantMessages: 7, offBox: true });
  assert.ok(off.text.includes("[REDACTED]") && !off.text.includes("made-up") && !off.text.includes("commons/"), off.text);
  assert.equal((await briefings.request({ sessionID: "ses_a" })).text, box.text, "the box's own bytes are unchanged");
});
