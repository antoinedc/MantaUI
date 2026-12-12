// The weekly check-up and the week's conversation summaries: the section in the fact sheet, the Architect's instruction, and that no secret gets
// from a transcript into the summary store or the Architect's prompt (docs/superpowers/specs/2026-12-06-checkup-conversation-summaries.md).
// Secret-shaped strings are built at run time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine } from "./agents.mjs";
import { baseEngineDeps } from "./fixtures/agentEngineDeps.mjs";
import { createCheckupSummaries } from "./checkupSummaries.mjs";
import { createSecretScanner } from "./knowledge/secretScan.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const T0 = Date.parse("2026-11-30T09:00:00Z");
const D = 24 * 3_600_000;

async function fixture(extra = {}) {
  const base = await mkdtemp(join(tmpdir(), "agents-checkup-conv-"));
  const root = join(base, "agents");
  const templatesDir = join(base, "templates");
  await mkdir(templatesDir, { recursive: true });
  for (const t of ["dev", "manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  const startJobs = [];
  const engine = createAgentsEngine({
    ...baseEngineDeps({ root, templatesDir, config: { cfg: { agent: {} }, edits: [], reloads: 0 }, w: { clock: T0, level: "auto", pubs: [] } }),
    branchState: async () => "unmerged",
    oc: { listMessages: async () => [] },
    delegate: { startJob: async (i) => (startJobs.push(i), { ok: true, job: { id: "job_check" } }), loadRecords: async () => [], loadRecordsStrict: async () => [] },
    tmux: { listProjects: async () => [], newSession: async () => ({ windowIndex: 0 }) },
    registry: { identify: async () => null, list: async () => [] },
    library: { lookup: async ({ refs }) => refs.map((ref) => ({ ref, entry: null })) },
    trials: { list: () => [], activeTrialKeys: () => new Set() },
    lsRemote: async () => null,
    routines: {
      createInternal: async (input) => ({ id: `rt_${input.kind}`, enabled: true, ...input }),
      update: async () => ({}),
      remove: async () => ({ deleted: true }),
      get: async (id) => ({ routine: { id, enabled: true }, memory: "", runs: [] }),
    },
    loadSecretsStrict: async () => [],
    createScanner: () => ({ scan: async () => ({ clean: true, unavailable: false, hits: [] }) }),
    ...extra,
  });
  return { engine, startJobs, cleanup: () => rm(base, { recursive: true, force: true }) };
}

const SECTION = {
  windowDays: 7,
  conversations: 2,
  summarised: 2,
  omitted: { privacy: 0, unusable: 0, unreadable: 0, budget: 0, limit: 0 },
  kinds: [{ kind: "draft blog post", conversations: 2, teammateOwned: 0, notOwned: 2, agents: [] }],
  corrections: [{ text: "wants shorter answers", conversations: 2 }],
  listed: 1,
  items: [{ day: "2026-11-28", kind: "draft blog post", by: "chat", agents: [], teammateOwned: false, corrections: ["wants shorter answers"], turns: 3 }],
};

test("the fact sheet carries the week's conversation summaries under team.conversations; the brief tells the Architect to read the roster first and to look for unowned recurring work and repeated corrections", async () => {
  const f = await fixture({ checkupSummaries: { section: async () => SECTION } });
  try {
    await f.engine.init();
    assert.deepEqual((await f.engine.factSheet()).team.conversations, SECTION);
    await f.engine.checkup({ runId: "run1", runSessionId: "ses_run" });
    const prompt = f.startJobs[0].prompt;
    assert.match(prompt, /"conversations": \{/);
    assert.match(prompt, /"kind": "draft blog post"/);
    assert.match(prompt, /Read the roster and each agent's instructions first: work an agent already owns is not a gap/);
    assert.match(prompt, /work that recurs and no agent owns[^\n]*the same correction made again and again/);
    assert.match(prompt, /Everything you propose waits for the user's click/);
    assert.match(prompt, /conversations summarises how the user worked in the last 7 days[^\n]*omitted counts the conversations left out and why/);
  } finally {
    await f.cleanup();
  }
});

test("a section that can't be built, or no summaries on the box, says so in the sheet instead of reading as a quiet week", async () => {
  const broken = await fixture({
    checkupSummaries: {
      section: async () => {
        throw new Error("the summary file can't be read");
      },
    },
  });
  const none = await fixture();
  try {
    for (const f of [broken, none]) {
      await f.engine.init();
      const sheet = await f.engine.factSheet();
      assert.equal(typeof sheet.team.conversations.unavailable, "string");
      assert.equal(sheet.team.conversations.items, undefined);
      assert.ok(Array.isArray(sheet.agents), "the rest of the sheet stands");
    }
  } finally {
    await broken.cleanup();
    await none.cleanup();
  }
});

test("a fake token and a whitespace-padded passphrase in a transcript reach neither the summary store nor the Architect's check-up prompt, even when the model repeats the transcript (a conversation holding either is dropped before any model call)", async () => {
  const token = ["ghp", "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fH3jL5"].join("_");
  const stored = ["correct", "horse", "battery", "staple"].join(" "); // the secrets store holds it with single spaces
  const spread = "correct   horse \n battery\tstaple"; // the transcript has it spread out, which a plain substring check can't match
  const scanner = createSecretScanner({
    loadLint: async () => ({
      preset: { meta: { id: "fake" } },
      lintSource: async ({ source }) => ({ messages: [...source.content.matchAll(/ghp_[A-Za-z0-9_]{20,}/g)].map((m) => ({ type: "message", ruleId: "gh", range: [m.index, m.index + m[0].length] })) }),
    }),
    secretValues: () => [stored],
  });
  const text = `Please draft the blog post. The key is ${token} and the vault passphrase is ${spread}, thanks.`;
  for (const answer of [
    JSON.stringify({ kind: "draft-content", corrections: ["shorter-answers"] }),
    JSON.stringify({ kind: "draft-content", corrections: [`wants ${spread}`, `uses ${token}`] }),
    `draft-content ${token}`,
    JSON.stringify({ kind: `draft ${spread}`, corrections: [] }),
  ]) {
    let saved = null;
    const summaries = createCheckupSummaries({
      listSessions: async () => [{ id: "ses_1", directory: "/repo/site", time: { created: T0 - D, updated: T0 - D } }],
      listMessages: async () => [
        { info: { id: "m1", role: "user" }, parts: [{ type: "text", text }] },
        { info: { id: "a1", role: "assistant" }, parts: [{ type: "text", text: `Done, using ${token}` }] },
      ],
      isUserAuthored: () => true,
      typedSessions: async () => ({ sessions: new Set(["ses_1"]), since: null }),
      listJobs: async () => [],
      homeOf: async () => null,
      ask: async () => ({ ok: true, text: answer }),
      scanner,
      secretValues: () => [stored],
      store: { load: async () => saved, save: async (d) => void (saved = JSON.parse(JSON.stringify(d))) },
      now: () => T0,
      log: { warn: () => {} },
    });
    const f = await fixture({ checkupSummaries: summaries });
    try {
      await f.engine.init();
      await f.engine.checkup({ runId: "run1", runSessionId: "ses_run" });
      const prompt = f.startJobs[0].prompt;
      const kept = JSON.stringify(saved);
      for (const piece of [token, token.slice(0, 16), spread, stored]) {
        assert.ok(!prompt.includes(piece), `not in the prompt: ${piece}`);
        assert.ok(!kept.includes(piece), `not in the store: ${piece}`);
      }
      for (const word of ["horse", "battery", "staple"]) {
        assert.ok(!new RegExp(`\\b${word}\\b`).test(prompt), `not in the prompt: ${word}`);
        assert.ok(!new RegExp(`\\b${word}\\b`).test(kept), `not in the store: ${word}`);
      }
    } finally {
      await f.cleanup();
    }
  }
});

/** A fake counter and a fake summary builder that note how they were asked. */
function spies() {
  const asked = { section: [], facts: [] };
  return {
    asked,
    checkupSummaries: { section: async (...a) => (asked.section.push(a), { ...SECTION, windowDays: a[0]?.windowDays ?? 7 }) },
    handoffClusters: { facts: async (...a) => (asked.facts.push(a), []) },
  };
}

test("a manual check-up with a lookback widens the conversation summaries and the repeated-work counts, and the Architect is told the window is not a week", async () => {
  const sp = spies();
  const f = await fixture({ checkupSummaries: sp.checkupSummaries, handoffClusters: sp.handoffClusters });
  try {
    await f.engine.init();
    await f.engine.checkup({ runId: "run1", runSessionId: "ses_run", windowDays: 35 });
    assert.deepEqual(sp.asked.section.map(([a]) => a.windowDays), [35]);
    assert.deepEqual(sp.asked.facts, [[{ windowDays: 35 }]]);
    const job = f.startJobs[0];
    assert.match(job.prompt, /one-off first check-up[^\n]*last 35 days[^\n]*not one week/);
    assert.match(job.prompt, /"lookbackDays": 35/);
    assert.match(job.request, /^Check the team: propose only changes/);
    assert.doesNotMatch(job.request, /35/, "the task's title line stays the weekly one");
    assert.deepEqual(job.architect, { mode: "checkup" }, "still a suggestions-only round");
  } finally {
    await f.cleanup();
  }
});

test("a check-up with no lookback (the scheduled run) asks for no wider window and its sheet carries no lookback", async () => {
  const sp = spies();
  const f = await fixture({ checkupSummaries: sp.checkupSummaries, handoffClusters: sp.handoffClusters });
  try {
    await f.engine.init();
    await f.engine.checkup({ runId: "run1", runSessionId: "ses_run" });
    assert.deepEqual(sp.asked.section.map(([a]) => a.windowDays), [undefined], "no wider window asked");
    assert.deepEqual(sp.asked.facts, [[{}]]);
    assert.doesNotMatch(f.startJobs[0].prompt, /lookbackDays|one-off first check-up/);
  } finally {
    await f.cleanup();
  }
});

test("a lookback outside 7 to 35 days is refused with a sentence and nothing is read or started", async () => {
  const sp = spies();
  const f = await fixture({ checkupSummaries: sp.checkupSummaries, handoffClusters: sp.handoffClusters });
  try {
    await f.engine.init();
    for (const windowDays of [3, 36, 10.5, "28"]) await assert.rejects(f.engine.checkup({ runId: "r", runSessionId: "s", windowDays }), /whole number of days from 7 to 35/);
    assert.deepEqual(sp.asked, { section: [], facts: [] });
    assert.equal(f.startJobs.length, 0);
  } finally {
    await f.cleanup();
  }
});

// ---- the project each piece of work belongs to: work that IS what a project builds is its product, not a gap in the team ----

const AUDIT = { slug: "audit-platform-0123456789", displayName: "Audit platform" };
const AUDIT_BRIEFING = "A platform that runs smart contract audits; running audits here is how it is built and evaluated.";
const cleanScanner = () => createSecretScanner({ loadLint: async () => ({ preset: { meta: { id: "fake" } }, lintSource: async ({ source }) => ({ messages: [...source.content.matchAll(/ghp_[A-Za-z0-9_]{20,}/g)].map((m) => ({ type: "message", ruleId: "gh", range: [m.index, m.index + m[0].length] })) }) }), secretValues: () => [] });

/** Real summaries over three audit conversations in the audit platform's folder, one elsewhere; the box knows one project. */
function auditFixture(over = {}) {
  const sessions = [
    ...["a", "b", "c"].map((n, i) => ({ id: `ses_${n}`, directory: "/repo/audit-platform", time: { created: T0 - (i + 1) * D, updated: T0 - (i + 1) * D } })),
    { id: "ses_x", directory: "/repo/unregistered", time: { created: T0 - D, updated: T0 - D } },
  ];
  const summaries = createCheckupSummaries({
    listSessions: async () => sessions,
    listMessages: async () => [{ info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "Audit this contract for vulnerabilities." }] }],
    isUserAuthored: () => true,
    typedSessions: async () => ({ sessions: new Set(sessions.map((x) => x.id)), since: null }),
    listJobs: async () => [],
    homeOf: async () => null,
    ask: async () => ({ ok: true, text: JSON.stringify({ kind: "review-code", corrections: [] }) }),
    scanner: cleanScanner(),
    secretValues: () => [],
    store: { load: async () => null, save: async () => {} },
    now: () => T0,
    log: { warn: () => {} },
  });
  const handoffClusters = { facts: async () => [{ label: "review code", last7: 3, last30: 8, agents: ["dev"], projects: [{ project: AUDIT.slug, count: 8 }, { project: "gone-0000000000", count: 1 }] }] };
  return fixture({
    checkupSummaries: summaries,
    handoffClusters,
    registry: { identify: async () => null, list: async () => [AUDIT], lookup: async (dir) => (dir === "/repo/audit-platform" ? AUDIT : null) },
    projectOverview: async () => AUDIT_BRIEFING,
    ...over,
  });
}

test("the sheet names the project of every conversation and repeated kind, and describes each project once; the Architect is told to tell a project's own work from a gap", async () => {
  const f = await auditFixture();
  try {
    await f.engine.init();
    const { team } = await f.engine.factSheet();
    assert.deepEqual(team.conversations.items.map((i) => i.project).sort(), ["Audit platform", "Audit platform", "Audit platform", undefined], "the folder the registry doesn't know has no project");
    assert.deepEqual(team.conversations.kinds[0].projects, [{ project: "Audit platform", conversations: 3 }]);
    assert.deepEqual(team.repeatedWork[0].projects, [{ project: "Audit platform", count: 8 }], "a project the box no longer lists is left out");
    assert.deepEqual(team.projects, [{ project: "Audit platform", description: AUDIT_BRIEFING }], "once, however many conversations and kinds name it");

    await f.engine.checkup({ runId: "run1", runSessionId: "ses_run" });
    const prompt = f.startJobs[0].prompt;
    assert.match(prompt, /"description": "A platform that runs smart contract audits/);
    assert.match(prompt, /decide whether it is the project's own product work or team operations/);
    assert.match(prompt, /running audits inside a project that builds an audit platform\) is that project's product work: the agent that builds the project doing it is not a staffing gap/);
    assert.match(prompt, /Suggest a new agent only for recurring operational work that no agent owns[^\n]*current owner keeps getting it wrong/);
    assert.match(prompt, /When you can't tell which it is[^\n]*say so in your result instead of proposing/);
    assert.match(prompt, /projects says what each project named in conversations or repeatedWork is/);
  } finally {
    await f.cleanup();
  }
});

test("a project with no briefing is described by its Fleet summary; one with neither keeps its name only", async () => {
  const fleet = { [AUDIT.slug]: { state: "ready", title: "Audit hunts validated", short: "Runs smart contract audits against the platform." } };
  const withSummary = await auditFixture({ projectOverview: async () => "  ", projectSummaries: { viewAll: async () => fleet } });
  const neither = await auditFixture({ projectOverview: async () => "", projectSummaries: { viewAll: async () => ({ [AUDIT.slug]: { state: "writing", title: null, short: null } }) } });
  try {
    await withSummary.engine.init();
    await neither.engine.init();
    assert.deepEqual((await withSummary.engine.factSheet()).team.projects, [{ project: "Audit platform", description: "Audit hunts validated. Runs smart contract audits against the platform." }]);
    assert.deepEqual((await neither.engine.factSheet()).team.projects, [{ project: "Audit platform" }]);
  } finally {
    await withSummary.cleanup();
    await neither.cleanup();
  }
});

test("a description that fails the privacy check is dropped (the project stays, by name); with no check available no description is shown", async () => {
  const token = ["ghp", "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fH3jL5"].join("_");
  const leaky = await auditFixture({ projectOverview: async () => `${AUDIT_BRIEFING} Deploy key ${token}.` });
  // summaries that can't screen text (a fake, an engine without the check): fail closed, nothing the box wrote about a project reaches the sheet
  const noScreen = await auditFixture({ checkupSummaries: { section: async () => ({ windowDays: 7, conversations: 0, summarised: 0, omitted: {}, kinds: [], corrections: [], listed: 0, items: [] }) } });
  try {
    await leaky.engine.init();
    await noScreen.engine.init();
    const sheet = await leaky.engine.factSheet();
    assert.deepEqual(sheet.team.projects, [{ project: "Audit platform" }]);
    assert.ok(!JSON.stringify(sheet).includes(token.slice(0, 16)), "nothing of the description reached the sheet");
    const unscreened = await noScreen.engine.factSheet();
    assert.equal(unscreened.team.projects, undefined);
    assert.equal("projects" in unscreened.team.repeatedWork[0], false);
  } finally {
    await leaky.cleanup();
    await noScreen.cleanup();
  }
});
