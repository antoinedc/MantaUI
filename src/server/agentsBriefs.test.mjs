// An agent is created for any project; what is true only for the project the request came from goes into that agent's brief
// for that project (its seat file). The Architect's `agent_propose` / `agent_trial` drafts may carry `draft.brief`; the SERVER
// picks the project (the one the Architect's task was started in) and the brief is part of the same change record: applied,
// held, shown and undone with the agent change. A real temp folder stands in for ~/.manta/agents; the rest are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, access, cp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine, parseSeatText, renderSeat, SEAT_BRIEF_MAX, checkDraft } from "./agents.mjs";
import { draftHash } from "./agentTrials.mjs";
import { MODES } from "../shared/autonomyShared.mjs";
import { fakeConfigWriter } from "./fixtures/agentConfigFake.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const PROJECT = "site-aaaaaaaaaa";
const AGENT_KEY = "agent-architect";
const QUOTE = "Short, specific rules beat long generic checklists every time";
const SOURCE_TEXT = `Intro line. ${QUOTE}, according to the study.\n\nMore   text\nhere.`;
const USER_PROMPT = "Make a go-to-market agent for this product. Charter: reads, never edits.";
const BRIEF = "The product is Hexproof, on-demand audits. Offer and copy live in site/src/content.mjs.";
const ok = (p) => access(p).then(() => true, () => false);

async function fixture({ level = "auto", parentDirectory = "/repo/site", extra = {} } = {}) {
  const base = await mkdtemp(join(tmpdir(), "agents-briefs-"));
  const root = join(base, "agents");
  const templatesDir = join(base, "templates");
  await mkdir(templatesDir, { recursive: true });
  for (const t of ["dev", "manta", "architect"]) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  const config = { cfg: { agent: {} }, edits: [], reloads: 0 };
  const fakeConfig = fakeConfigWriter(config);
  const w = {
    level,
    clock: 1_700_000_000_000,
    reload: { ok: true, reloaded: true },
    jobs: [{ id: "job1", childSessionID: "ses_child", parentSessionID: "ses_chat", status: "running", attempt: 1, prompt: USER_PROMPT, parentDirectory, architect: { rootJobId: "job1", attempt: 1, mode: "build" } }],
    trials: new Map(),
    trialText: {},
    messages: [],
    reviews: [], // what the independent reviewer was given, one entry per review
    reviewAnswer: () => ({ ok: true, text: '{"verdict":"clean","reasons":[]}' }),
    pubs: [],
    sources: { "ses_child:src_a": { text: SOURCE_TEXT, url: "https://example.com/a", finalUrl: "https://example.com/a", private: false } },
    library: [
      { id: "rl_subject", topic: "Go-to-market planning", scope: "global", ageDays: 2, status: "fresh", shelfLifeDays: 90, sourceCount: 4, thin: false, dominant: false },
      { id: "rl_team", topic: "How an agent fits the team", scope: "global", ageDays: 5, status: "fresh", shelfLifeDays: 60, sourceCount: 3, thin: false, dominant: false },
    ],
  };
  const make = (over = {}) => createAgentsEngine({
    root,
    templatesDir,
    home: "/h",
    isGitRepo: async () => true,
    // `w.failConfig`: the writer applies a real change but its reload fails, as in a half-applied change
    editConfig: async (fn) => {
      const r = await fakeConfig(fn);
      return w.failConfig && r.changed ? { ok: false, changed: true, error: "config reload failed (503)" } : r;
    },
    reload: async () => w.reload,
    log: { warn: () => {} },
    retryDelayMs: 0,
    now: () => w.clock,
    autonomyPolicy: async () => ({ ...MODES.balanced, agent_change: w.level }),
    listApprovedModels: async () => ["anthropic/claude-sonnet-5-5"],
    publish: (p) => w.pubs.push(p),
    oc: { listMessages: async () => w.messages, runSynchronousSession: async (a) => (w.reviews.push(a), w.reviewAnswer(a)) },
    delegate: { loadRecordsStrict: async () => w.jobs },
    tmux: { listProjects: async () => [] },
    registry: { identify: async (d) => (String(d).startsWith("/repo/site") ? { slug: PROJECT } : null), list: async () => [{ slug: PROJECT, displayName: "Site" }, { slug: "other-bbbbbbbbbb", displayName: "Other" }] },
    research: { getSource: async (child, id) => w.sources[`${child}:${id}`] ?? null },
    trials: { get: (id) => w.trials.get(id) ?? null, transcript: async (id, name) => w.trialText[`${id}:${name}`] ?? null, activeTrialKeys: () => new Set() },
    library: { lookup: async ({ refs }) => refs.map((ref) => ({ ref, entry: w.library.find((e) => e.id === ref || e.topic.toLowerCase() === String(ref).trim().toLowerCase()) ?? null })) },
    loadSecretsStrict: async () => [],
    createScanner: () => ({ scan: async () => ({ clean: true, unavailable: false, hits: [] }) }),
    ...extra,
    ...over,
  });
  const engine = make();
  await engine.init();
  return { base, root, w, engine, make, cleanup: () => rm(base, { recursive: true, force: true }) };
}

let seq = 0;
const PROBLEM = {
  userWords: "Make a go-to-market agent for this product",
  statement: "The user needs go-to-market work done for any product.",
  shapes: [
    { shape: "a new go-to-market agent", wouldBuild: "@gtm plans positioning, channels and pricing" },
    { shape: "extend Dev", wouldBuild: "Dev also plans go-to-market" },
  ],
  chosen: 0,
  why: "Go-to-market is a separate job from writing code.",
};
const FIT = { researchSays: "The entry on go-to-market planning says what it says.", matches: true, why: "The request is the kind it covers.", basis: ["rl_subject", "How an agent fits the team"] };
const CREATE = { name: "GTM Strategist", description: "Plans go-to-market for a product.", isolation: "worktree", instructions: "You plan go-to-market: positioning, ICP, pricing, channels.\nYou never invent numbers." };
let trialSeq = 0;
const TRIAL_QUOTE = "I drafted the positioning and listed the channels.";

async function trialFor(f, b) {
  const bound = { job: f.w.jobs[0], jobs: f.w.jobs, stamp: f.w.jobs[0].architect, childSessionID: "ses_child" };
  const plan = await f.engine.trialPlan({ action: b.action, agent: b.agent, draft: b.draft, baseHash: b.baseHash }, { dir: "/t/x", bound });
  if (plan.error) return undefined;
  const id = `tr_${++trialSeq}`;
  f.w.trials.set(id, { id, rootJobId: "job1", agentSlug: plan.slug, draftHash: draftHash(plan.bundle), files: plan.files, brief: plan.brief ? { project: plan.brief.project, text: plan.brief.text } : null, cases: [{ name: "main", expect: "does", state: "done" }] });
  f.w.trialText[`${id}:main`] = `${TRIAL_QUOTE} All of it passed.`;
  return { trialId: id, verdicts: [{ case: "main", pass: true, quote: TRIAL_QUOTE, note: "It did what was asked." }] };
}
const body = (over = {}) => {
  const n = ++seq;
  return {
    problem: { ...PROBLEM },
    sessionID: "ses_child",
    messageID: `msg_p${n}`,
    callID: `call_p${n}`,
    action: "create",
    draft: { ...CREATE },
    summary: "A go-to-market agent.",
    evidence: [{ sourceId: "src_a", quote: QUOTE, claim: "Short specific rules help" }],
    admission: [{ rule: "Plan from positioning first", verdict: "general", why: "Backed by the study" }],
    fitCheck: { ...FIT },
    ...over,
  };
};
const transcript = (b) => {
  const given = Object.fromEntries(["action", "draft", "summary", "evidence", "admission", "fitCheck", "problem", "trial", "agent", "baseHash", "skillSearch"].filter((k) => Object.hasOwn(b, k)).map((k) => [k, b[k]]));
  return [
    { info: { id: "msg_user", role: "user" }, parts: [] },
    { info: { id: b.messageID, role: "assistant", parentID: "msg_user", agent: AGENT_KEY }, parts: [{ type: "tool", tool: "agent_propose", callID: b.callID, state: { status: "running", input: given } }] },
  ];
};
/** `over.trial`: undefined = make a passing trial when the change needs one (a create, or new instructions); null = none. */
async function propose(f, over = {}) {
  f.w.jobs = [{ ...f.w.jobs[0], status: "running" }]; // a new proposal comes from a running round
  const b = body(over);
  if (b.action === "update" && b.baseHash === undefined) b.baseHash = (await f.engine.readAgentSnapshot(b.agent)).hash;
  const needs = b.action === "create" || Object.hasOwn(b.draft, "instructions");
  if (over.trial === null) delete b.trial;
  else if (over.trial === undefined && needs) b.trial = await trialFor(f, b);
  f.w.messages = transcript(b);
  return f.engine.propose(b);
}
const store = async (f) => JSON.parse(await readFile(join(f.root, ".changes.json"), "utf-8"));
const endJob = (f) => (f.w.jobs = [{ ...f.w.jobs[0], status: "done" }]);
const seatPath = (f, slug) => join(f.root, slug, "seats", `${PROJECT}.md`);
const seatText = (f, slug) => readFile(seatPath(f, slug), "utf-8");
const released = async (f, r) => {
  assert.equal(r.ok, true, r.error);
  endJob(f);
  await f.engine.reconcile();
  return (await store(f)).changes.find((c) => c.id === r.change.id);
};

test("a new agent proposed with a brief: the server picks the project (the task's own), the seat is written with the agent, the card carries the brief, and Undo takes both away", async () => {
  const f = await fixture();
  try {
    const r = await propose(f, { draft: { ...CREATE, brief: BRIEF } });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.change.brief, { project: PROJECT, projectName: "Site", text: BRIEF, previous: null }, "the wire shows the brief, the project and that nothing was there");
    const held = await readdir(f.root);
    assert.equal(held.includes("gtm-strategist"), false, "held: nothing is written yet");
    const applied = await released(f, r);
    assert.equal(applied.state, "applied");
    const seat = await seatText(f, "gtm-strategist");
    assert.deepEqual(parseSeatText(seat, 0).brief, BRIEF);
    assert.equal(parseSeatText(seat, 0).addedBy, "architect");
    assert.doesNotMatch(await readFile(join(f.root, "gtm-strategist", "agent.md"), "utf-8"), /Hexproof/, "the brief is not in the instructions");
    // Undo takes the brief out with the agent
    const undone = await f.engine.undo(r.change.id);
    assert.equal(undone.state, "undone", undone.error);
    assert.equal(await ok(join(f.root, "gtm-strategist")), false, "the agent and its seat are gone");
  } finally {
    await f.cleanup();
  }
});

test("an update that carries a brief writes the project's seat; Undo takes the seat back out (or puts back the empty one that was there)", async () => {
  const f = await fixture();
  try {
    const r = await propose(f, { action: "update", agent: "dev", draft: { instructions: "You write code.\nYou always run the tests.", brief: BRIEF } });
    const applied = await released(f, r);
    assert.equal(applied.state, "applied", applied.error);
    assert.equal(parseSeatText(await seatText(f, "dev"), 0).brief, BRIEF);
    const undone = await f.engine.undo(r.change.id);
    assert.equal(undone.state, "undone", undone.error);
    assert.equal(await ok(seatPath(f, "dev")), false, "no seat existed before: none now");
  } finally {
    await f.cleanup();
  }
  // a seat that existed empty (a handoff made it) comes back exactly as it was
  const g = await fixture();
  try {
    await mkdir(join(g.root, "dev", "seats"), { recursive: true });
    const empty = renderSeat({ brief: "", addedAt: 1_600_000_000_000, addedBy: "handoff" });
    await writeFile(seatPath(g, "dev"), empty);
    const r = await propose(g, { action: "update", agent: "dev", draft: { instructions: "You write code.\nYou always run the tests.", brief: BRIEF } });
    assert.equal(r.change.brief.previous.text, "");
    assert.equal((await released(g, r)).state, "applied");
    assert.equal(parseSeatText(await seatText(g, "dev"), 0).brief, BRIEF);
    assert.equal(parseSeatText(await seatText(g, "dev"), 0).addedBy, "handoff", "who made the seat is kept");
    assert.equal((await g.engine.undo(r.change.id)).state, "undone");
    assert.equal(await seatText(g, "dev"), empty, "byte for byte");
  } finally {
    await g.cleanup();
  }
});

test("a brief alone is a change (no instructions, no trial); one that already is the seat's brief is refused as nothing to change", async () => {
  const f = await fixture();
  try {
    const r = await propose(f, { action: "update", agent: "dev", draft: { brief: BRIEF } });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.change.before, r.change.after, "agent.md stays as it is");
    assert.equal((await released(f, r)).state, "applied");
    assert.equal(parseSeatText(await seatText(f, "dev"), 0).brief, BRIEF);
    const again = await propose(f, { action: "update", agent: "dev", draft: { brief: BRIEF } });
    assert.equal(again.ok, false);
    assert.match(again.error, /already has that brief/i);
  } finally {
    await f.cleanup();
  }
});

test("a brief the user wrote is never silently replaced: the card shows old and new, the user's level decides, Undo puts the old file back byte for byte", async () => {
  const user = renderSeat({ brief: "Weekly audit of the public pages.", addedAt: 1_600_000_000_000, addedBy: "user" });
  for (const level of ["ask", "auto"]) {
    const f = await fixture({ level });
    try {
      await mkdir(join(f.root, "dev", "seats"), { recursive: true });
      await writeFile(seatPath(f, "dev"), user);
      const r = await propose(f, { action: "update", agent: "dev", draft: { brief: BRIEF } });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual({ text: r.change.brief.text, previous: r.change.brief.previous }, { text: BRIEF, previous: { text: "Weekly audit of the public pages.", addedBy: "user" } }, "old and new are both on the card");
      assert.equal(await seatText(f, "dev"), user, "held: untouched");
      const after = await released(f, r);
      if (level === "ask") {
        assert.equal(after.state, "pending");
        assert.equal(after.reason, "ask");
        assert.equal(await seatText(f, "dev"), user, "pending: the user's brief is still there until the click");
        assert.equal((await f.engine.apply(r.change.id)).state, "applied");
      } else {
        assert.equal(after.state, "applied");
      }
      assert.equal(parseSeatText(await seatText(f, "dev"), 0).brief, BRIEF);
      assert.equal((await f.engine.undo(r.change.id)).state, "undone");
      assert.equal(await seatText(f, "dev"), user, `${level}: the user's own file is back byte for byte`);
    } finally {
      await f.cleanup();
    }
  }
});

test("held / pending / discarded: nothing is written to the seat before the click, and a discarded proposal leaves no seat", async () => {
  const f = await fixture({ level: "ask" });
  try {
    const r = await propose(f, { draft: { ...CREATE, brief: BRIEF } });
    const pending = await released(f, r);
    assert.equal(pending.state, "pending");
    assert.equal(await ok(join(f.root, "gtm-strategist")), false, "nothing before the click");
    const d = await f.engine.discard(r.change.id);
    assert.equal(d.state, "discarded");
    assert.equal(await ok(join(f.root, "gtm-strategist")), false);
    // the same for an update
    const u = await propose(f, { action: "update", agent: "dev", draft: { brief: BRIEF } });
    assert.equal((await released(f, u)).state, "pending");
    assert.equal(await ok(seatPath(f, "dev")), false);
    assert.equal((await f.engine.discard(u.change.id)).state, "discarded");
    assert.equal(await ok(seatPath(f, "dev")), false);
  } finally {
    await f.cleanup();
  }
});

test("a task with no project refuses a brief (nothing recorded); the model can't name a project of its own", async () => {
  const f = await fixture({ parentDirectory: "/h" });
  try {
    const r = await propose(f, { draft: { ...CREATE, brief: BRIEF } });
    assert.equal(r.ok, false);
    assert.match(r.error, /isn't in a project|no project/i);
    assert.equal((await store(f).catch(() => ({ changes: [] }))).changes.length, 0, "nothing recorded");
    // without a brief the same draft goes through
    assert.equal((await propose(f)).ok, true);
  } finally {
    await f.cleanup();
  }
  const g = await fixture();
  try {
    const r = await propose(g, { draft: { ...CREATE, brief: BRIEF, project: "other-bbbbbbbbbb" } });
    assert.equal(r.ok, false);
    assert.match(r.error, /Unknown field "project"/);
  } finally {
    await g.cleanup();
  }
});

test("a brief is checked: text, 1 to the seat limit, not for the lead or the Architect", async () => {
  const f = await fixture();
  try {
    for (const [brief, re] of [
      [42, /must be text/i],
      ["   ", /empty/i],
      ["x".repeat(SEAT_BRIEF_MAX + 1), new RegExp(`${SEAT_BRIEF_MAX}`)],
    ]) {
      const r = await propose(f, { draft: { ...CREATE, brief } });
      assert.equal(r.ok, false, String(brief).slice(0, 20));
      assert.match(r.error, re);
    }
    const lead = await propose(f, { action: "update", agent: "manta", draft: { brief: BRIEF } });
    assert.equal(lead.ok, false);
    assert.match(lead.error, /works in every project|no brief/i);
    const arch = await propose(f, { action: "update", agent: "architect", draft: { brief: BRIEF } });
    assert.equal(arch.ok, false);
    assert.match(arch.error, /works in every project|no brief/i);
    // exactly the limit is fine
    const exact = await propose(f, { draft: { ...CREATE, brief: "y".repeat(SEAT_BRIEF_MAX) } });
    assert.equal(exact.ok, true, exact.error);
  } finally {
    await f.cleanup();
  }
});

test("the trial must have run with the brief that is proposed (a different or missing brief is refused)", async () => {
  const f = await fixture();
  try {
    const b = body({ draft: { ...CREATE, brief: BRIEF } });
    b.trial = await trialFor(f, { ...b, draft: { ...CREATE, brief: "A different brief for this project." } });
    f.w.messages = transcript(b);
    const r = await f.engine.propose(b);
    assert.equal(r.ok, false);
    assert.match(r.error, /brief/i);
    const none = body({ draft: { ...CREATE, brief: BRIEF } });
    none.trial = await trialFor(f, { ...none, draft: { ...CREATE } });
    f.w.messages = transcript(none);
    const r2 = await f.engine.propose(none);
    assert.equal(r2.ok, false);
    assert.match(r2.error, /brief/i);
  } finally {
    await f.cleanup();
  }
});

test("trialPlan carries the brief (project and text) for a draft with one, and refuses it when the task has no project", async () => {
  const f = await fixture();
  try {
    const bound = { job: f.w.jobs[0], jobs: f.w.jobs, stamp: f.w.jobs[0].architect, childSessionID: "ses_child" };
    const plan = await f.engine.trialPlan({ action: "create", draft: { ...CREATE, brief: BRIEF } }, { dir: "/t/x", bound });
    assert.equal(plan.error, undefined);
    assert.deepEqual(plan.brief, { project: PROJECT, projectName: "Site", text: BRIEF });
    assert.deepEqual(plan.seats, [PROJECT], "a case with no project of its own runs in a copy of the brief's project");
    assert.equal(Object.hasOwn(plan.bundle, `seats/${PROJECT}.md`), false, "the brief is not part of the agent's files");
    const bare = await f.engine.trialPlan({ action: "create", draft: { ...CREATE } }, { dir: "/t/x", bound });
    assert.equal(bare.brief, null);
    const noBound = await f.engine.trialPlan({ action: "create", draft: { ...CREATE, brief: BRIEF } }, { dir: "/t/x" });
    assert.match(noBound.error, /isn't in a project|no project/i);
  } finally {
    await f.cleanup();
  }
  const g = await fixture({ parentDirectory: "/h" });
  try {
    const bound = { job: g.w.jobs[0], jobs: g.w.jobs, stamp: g.w.jobs[0].architect, childSessionID: "ses_child" };
    const plan = await g.engine.trialPlan({ action: "create", draft: { ...CREATE, brief: BRIEF } }, { dir: "/t/x", bound });
    assert.match(plan.error, /isn't in a project|no project/i);
  } finally {
    await g.cleanup();
  }
});

test("Undo refuses, changing nothing, when the brief was edited after the change", async () => {
  const f = await fixture();
  try {
    const r = await propose(f, { action: "update", agent: "dev", draft: { brief: BRIEF } });
    assert.equal((await released(f, r)).state, "applied");
    const mine = await seatText(f, "dev");
    await writeFile(seatPath(f, "dev"), renderSeat({ brief: "The user rewrote it.", addedAt: 1, addedBy: "architect" }));
    const undone = await f.engine.undo(r.change.id);
    assert.equal(undone.state, "conflict");
    assert.match(undone.error, /brief/i);
    assert.match(await seatText(f, "dev"), /The user rewrote it/);
    assert.notEqual(await seatText(f, "dev"), mine);
  } finally {
    await f.cleanup();
  }
});

test("a new agent whose activation fails leaves no folder and no seat", async () => {
  const f = await fixture();
  try {
    f.w.failConfig = true;
    const r = await propose(f, { draft: { ...CREATE, brief: BRIEF } });
    const done = await released(f, r);
    assert.equal(done.state, "failed", done.error);
    assert.equal(await ok(join(f.root, "gtm-strategist")), false);
  } finally {
    await f.cleanup();
  }
});

test("the lead's own agent_change draft has no brief field", () => {
  assert.match(checkDraft({ ...CREATE, brief: BRIEF }, { create: true }).error, /Unknown field "brief"/);
});

// ---- the templates and the tool text ----

const flat = (t) => t.replace(/\s+/g, " ");
const tpl = (...p) => readFile(join(REAL_TEMPLATES, ...p), "utf-8");

test("the Architect writes agents for any project: no project facts in instructions or skills, those go in the brief, routing names only agents that exist, the project-only role is the stated exception", async () => {
  const main = flat(await tpl("architect", "agent.md"));
  const step = main.match(/\*\*Write the agent\*\*[\s\S]*?(?= \d+\. \*\*Trial it)/)?.[0] ?? "";
  assert.match(step, /Write it for any project/);
  assert.match(step, /no product name, repo path, price or offer, confidentiality rule or teammate that belongs to one project/);
  assert.match(step, /names only an agent that exists in the roster or that you create in this task/);
  assert.match(step, /`draft\.brief`/);
  assert.match(step, /the server picks that project/);
  assert.match(step, /makes no sense outside one project[\s\S]*the problem's `why`[\s\S]*rare/);
  assert.ok((await tpl("architect", "agent.md")).trimEnd().split("\n").length <= 150);
  const authoring = flat(await tpl("architect", "skills", "authoring", "SKILL.md"));
  assert.match(authoring, /## Any project, and the project brief/);
  assert.match(authoring, /1 to 4,000 characters/);
  assert.match(authoring, /the server uses the task's own, and refuses a brief when the task isn't in a project/);
  assert.match(authoring, /Trial cases that run in that project/);
});

test("the Architect researches the craft of the subject first: how a top practitioner does the job, the best material, recency and foundations, method in the result, its own library entry", async () => {
  const main = flat(await tpl("architect", "agent.md"));
  const step = main.match(/\*\*Research\*\*[\s\S]*?(?= \d+\. \*\*Compare)/)?.[0] ?? "";
  assert.match(step, /craft/i);
  assert.match(step, /the way a top human practitioner does/);
  assert.match(step, /state of the art/);
  assert.match(step, /if a person set out to become excellent at this job, what would they study and whose practice would they copy\?/);
  assert.match(step, /recognised practitioners and their published methods, canonical books and frameworks/);
  assert.match(step, /the steps, their order, what they check, what a good deliverable contains, the common mistakes/);
  assert.match(step, /what changed recently[\s\S]*training cut-off[\s\S]*established\s+foundations too/i);
  assert.match(step, /the craft of the subject \(its method\) is one entry, the team set-up another/);
  const admit = main.match(/\*\*Admit or exclude\*\*[\s\S]*?(?= \d+\. \*\*Write the agent)/)?.[0] ?? "";
  assert.match(admit, /rules that carry method[\s\S]*not only guardrails/);
  assert.match(admit, /every admitted rule is a "never", the craft research is missing/);
  const research = flat(await tpl("architect", "skills", "research", "SKILL.md"));
  const craft = research.match(/## The craft of the subject[\s\S]*?(?= ## Two topics)/)?.[0] ?? "";
  assert.match(craft, /whose practice would they copy/);
  assert.match(craft, /Primary and authoritative sources over listicles/);
  assert.match(craft, /Recent first, foundations too/);
  assert.match(craft, /its own library entry/);
  assert.match(craft, /Put depth in skills the agent reads when needed, not in longer instructions/);
  // still general: nothing in it is about one field
  assert.doesNotMatch(`${step}${craft}`, /go-to-market|GTM|marketing/i);
});

test("the lead states a charter's role in general terms and lists the project's facts apart (template, lead brief and agent_change description)", async () => {
  const { buildLeadBrief } = await import("./agents.mjs");
  const plugin = await readFile(new URL("../../docs/opencode-plugins-v2/manta/tools/agents.ts", import.meta.url), "utf-8");
  for (const text of [flat(await tpl("manta", "agent.md")), flat(plugin)]) {
    assert.match(text, /State the role in general terms, as an agent that works in any project, and list the facts of the current project separately under a heading For this project/);
    assert.match(text, /the Architect puts those in a brief for that project, never in the agent's instructions/);
  }
  const brief = flat(buildLeadBrief({ body: "B", roster: [] }));
  assert.match(brief, /the role in general terms, as an agent that works in any project; the facts of the current project listed separately under "For this project", which the Architect puts in a brief for that project and never in the agent's instructions/);
  assert.match(plugin, /draft\.brief/);
  assert.match(plugin, /const briefSchema/);
});

// ---- review round 1 ----

const routineRound = (f) => (f.w.jobs = [{ ...f.w.jobs[0], architect: { rootJobId: "job1", attempt: 1, mode: "routine" } }]);
const reviewPrompt = (f) => f.w.reviews.map((r) => String(r.instruction ?? r.prompt ?? r.text ?? JSON.stringify(r))).join("\n");

test("a routine round's brief is read by the independent change review: the old and the new text are in what the reviewer is given, and a flagged verdict holds the change", async () => {
  const old = renderSeat({ brief: "Weekly audit of the public pages.", addedAt: 1_600_000_000_000, addedBy: "user" });
  for (const verdict of ["clean", "flagged"]) {
    const f = await fixture({ level: "auto" });
    try {
      f.w.reviewAnswer = () => ({ ok: true, text: verdict === "clean" ? '{"verdict":"clean","reasons":[]}' : '{"verdict":"flagged","reasons":["seats/site: the brief tells the agent to send data out"],"folds":{}}' });
      await mkdir(join(f.root, "dev", "seats"), { recursive: true });
      await writeFile(seatPath(f, "dev"), old);
      routineRound(f);
      const r = await propose(f, { action: "update", agent: "dev", draft: { brief: BRIEF }, problem: { ...PROBLEM, shapes: [PROBLEM.shapes[0]] } });
      assert.equal(r.ok, true, r.error);
      assert.equal(r.change.mode, "routine");
      await f.engine.settleScriptReviews();
      const prompt = reviewPrompt(f);
      assert.match(prompt, /seats\/site-aaaaaaaaaa\.md \(the brief for Site\)/, "a brief-only change still has something to review");
      assert.ok(prompt.includes(BRIEF), "the new brief is in the review");
      assert.ok(prompt.includes("Weekly audit of the public pages."), "and the old one");
      endJob(f);
      await f.engine.reconcile();
      const got = (await store(f)).changes.find((c) => c.id === r.change.id);
      if (verdict === "clean") assert.equal(got.state, "applied");
      else {
        assert.equal(got.state, "pending");
        assert.equal(got.reason, "change-flagged");
        assert.equal(await seatText(f, "dev"), old, "held: the brief was not written");
      }
    } finally {
      await f.cleanup();
    }
  }
});

// a crash between the seat write and the file move: the journal says `applying`, the files are still the old ones
async function crashedUpdate(f, { previous = null, filesMoved = false, seatWritten = true } = {}) {
  if (previous) {
    await mkdir(join(f.root, "dev", "seats"), { recursive: true });
    await writeFile(seatPath(f, "dev"), previous);
  }
  const r = await propose(f, { action: "update", agent: "dev", draft: { instructions: "You write code.\nYou always run the tests.", brief: BRIEF } });
  assert.equal(r.ok, true, r.error);
  const doc = await store(f);
  const rec = doc.changes.find((c) => c.id === r.change.id);
  rec.brief.addedAt = previous ? rec.brief.previous.addedAt : 1_700_000_000_000;
  rec.brief.writtenRaw = renderSeat({ brief: BRIEF, addedAt: rec.brief.addedAt, addedBy: rec.brief.previous?.addedBy ?? "architect" });
  rec.prior = { state: "pending", needsClick: false, reason: null };
  rec.state = "applying";
  await writeFile(join(f.root, ".changes.json"), JSON.stringify(doc));
  if (seatWritten) {
    await mkdir(join(f.root, "dev", "seats"), { recursive: true });
    await writeFile(seatPath(f, "dev"), rec.brief.writtenRaw);
  }
  if (filesMoved) await writeFile(join(f.root, "dev", "agent.md"), rec.after);
  return { id: r.change.id, rec };
}

test("a crash after the seat was written and before the files moved: at boot the seat goes back (the saved file byte for byte, or none) and the change is back where it was", async () => {
  const f = await fixture();
  try {
    const { id } = await crashedUpdate(f);
    assert.equal(await ok(seatPath(f, "dev")), true, "the crash left the proposed brief on disk");
    await f.make().init();
    assert.equal(await ok(seatPath(f, "dev")), false, "no seat before: none after the recovery");
    assert.equal((await store(f)).changes.find((c) => c.id === id).state, "pending");
    assert.match(await readFile(join(f.root, "dev", "agent.md"), "utf-8"), /^(?![\s\S]*always run the tests)/, "the agent file is untouched");
  } finally {
    await f.cleanup();
  }
  const g = await fixture();
  try {
    const user = renderSeat({ brief: "Weekly audit of the public pages.", addedAt: 1_600_000_000_000, addedBy: "user" });
    const { id } = await crashedUpdate(g, { previous: user });
    assert.notEqual(await seatText(g, "dev"), user);
    await g.make().init();
    assert.equal(await seatText(g, "dev"), user, "the user's brief is back byte for byte");
    assert.equal((await store(g)).changes.find((c) => c.id === id).state, "pending");
  } finally {
    await g.cleanup();
  }
});

test("a crash after the files moved but before the brief was written: at boot the brief goes in and the change is applied", async () => {
  const f = await fixture();
  try {
    const { id } = await crashedUpdate(f, { filesMoved: true, seatWritten: false });
    await f.make().init();
    assert.equal(parseSeatText(await seatText(f, "dev"), 0).brief, BRIEF);
    assert.equal((await store(f)).changes.find((c) => c.id === id).state, "applied");
  } finally {
    await f.cleanup();
  }
});
