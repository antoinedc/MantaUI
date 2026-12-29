// Agent screens, server side (docs/superpowers/specs/2026-11-26-agents-screens.md §5, §6): the change store's retention,
// history + restore, seats, the fleet read model, needs-you, recap, the profile and the refresh routine's provisioning.
// A real temp folder stands in for ~/.manta/agents; opencode, tmux, the delegate, routines and the library are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fsPromises, { mkdtemp, mkdir, writeFile, readFile, readdir, rm, cp, symlink, lstat, utimes } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentsEngine, pruneChangeRecords, fleetRecap, refreshDay, AgentError, CHANGE_KEEP_MS, CHANGE_MAX, AGENT_CHANGE_OFF, AGENTS_TMUX_SESSION } from "./agents.mjs";
import { baseEngineDeps } from "./fixtures/agentEngineDeps.mjs";
import { researchBlock } from "./work/researchLink.mjs";
import { createResearchLibrary } from "./researchLibrary.mjs";
import { latency } from "./latencyStats.mjs";

const REAL_TEMPLATES = fileURLToPath(new URL("./agentTemplates", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-11-25T12:00:00Z"); // a Wednesday

const DEV_V1 = "---\nname: Dev\ndescription: Writes code.\nisolation: worktree\n---\nDev prompt one.\n";
const DEV_V2 = "---\nname: Dev\ndescription: Writes code.\nisolation: worktree\n---\nDev prompt two.\n";

/** A box: the built-in Manta, Architect and Dev (in a temp folder), an engine over it and every fake a test may steer. */
async function fixture({ extra = {}, level = "auto", templates = ["dev", "manta", "architect"] } = {}) {
  const base = await mkdtemp(join(tmpdir(), "agents-screens-"));
  const root = join(base, "agents");
  const templatesDir = join(base, "templates");
  await mkdir(templatesDir, { recursive: true });
  for (const t of templates) await cp(join(REAL_TEMPLATES, t), join(templatesDir, t), { recursive: true });
  const w = {
    clock: T0,
    level,
    jobs: [],
    pubs: [],
    startJobs: [],
    startResult: { ok: true, job: { id: "job_new" } },
    newSessions: [],
    windows: [],
    tmuxProjects: [],
    registry: [
      { slug: "site-aaaaaaaaaa", displayName: "Site" },
      { slug: "api-bbbbbbbbbb", displayName: "API" },
    ],
    dirs: { "/repo/site": "site-aaaaaaaaaa", "/repo/api": "api-bbbbbbbbbb" },
    open: new Map(), // rootJobId → count of open questions
    openQuestions: [],
    pages: { "site-aaaaaaaaaa": 12 },
    sharing: { "site-aaaaaaaaaa": "share-and-read", "api-bbbbbbbbbb": "private" },
    routines: new Map(),
    routineSeq: 0,
    routineCalls: [],
    library: [],
    used: {},
    branches: {}, // branch → "landed" | "unknown" (anything else: unmerged)
    branchCalls: [],
    tips: {}, // branch → the string its tips read as (anything else: git can't say)
    tipCalls: [],
    scan: (text) => !text.includes("hunter2secret"),
  };
  const config = { cfg: { agent: {} }, edits: [], reloads: 0 };
  const make = (over = {}) =>
    createAgentsEngine({
      ...baseEngineDeps({ root, templatesDir, config, w }),
      branchState: async (i) => {
        w.branchCalls.push(i);
        if (w.branchGate) await w.branchGate;
        return w.branchState ? w.branchState(i) : (w.branches[i.branch] ?? "unmerged");
      },
      branchTips: async (i) => (w.tipCalls.push(i), w.tips[i.branch] ?? null),
      oc: { listMessages: async () => [], readSession: async () => ({ state: "found", session: { id: "ses", directory: "/repo/site" } }) },
      delegate: {
        startJob: async (i) => (w.startJobs.push(i), w.startResult),
        loadRecords: async () => w.jobs,
        loadRecordsStrict: async () => w.jobs,
      },
      tmux: {
        listProjects: async () => w.tmuxProjects,
        newSession: async (i) => (w.newSessions.push(i), (w.tmuxProjects = [{ tmuxSession: i.name, windows: [] }]), { windowIndex: 0 }),
        newWindow: async (i) => (w.windows.push(i), { windowIndex: 1 }),
      },
      registry: {
        identify: async (dir) => (w.dirs[dir] ? { slug: w.dirs[dir] } : null),
        list: async () => w.registry,
      },
      sharingOf: async (slug) => w.sharing[slug] ?? "private",
      countProjectPages: async (slug) => w.pages[slug] ?? null,
      taskQuestions: {
        hasOpen: (root) => (w.open.get(root) ?? 0) > 0,
        openCountFor: (root) => w.open.get(root) ?? 0,
        listOpen: async ({ sessionID } = {}) => w.openQuestions.filter((q) => sessionID === undefined || q.parentSessionID === sessionID),
        answer: async (id, answers) => ({ ok: true, question: { id, answers } }),
        dismiss: async (id) => ({ ok: true, question: { id } }),
      },
      library: {
        lookup: async ({ refs }) => refs.map((ref) => ({ ref, entry: w.library.find((e) => e.id === ref || e.topic === ref) ?? null })),
        usedBy: async (rootJobId) => w.used[rootJobId] ?? [],
      },
      routines: {
        createInternal: async (input) => {
          w.routineCalls.push(["create", input]);
          const id = `rt${++w.routineSeq}`;
          w.routines.set(id, { id, enabled: true, ...input });
          return w.routines.get(id);
        },
        update: async (id, patch) => {
          w.routineCalls.push(["update", id, patch]);
          if (!w.routines.has(id)) throw Object.assign(new Error("That routine no longer exists."), { rpcStatus: 404 });
          Object.assign(w.routines.get(id), patch);
          return w.routines.get(id);
        },
        remove: async (id) => (w.routineCalls.push(["remove", id]), { deleted: w.routines.delete(id) }),
        get: async (id) => {
          if (!w.routines.has(id)) throw Object.assign(new Error("That routine no longer exists."), { rpcStatus: 404 });
          return { routine: w.routines.get(id), memory: "", runs: [] };
        },
      },
      loadSecretsStrict: async () => [],
      createScanner: () => ({ scan: async (text) => ({ clean: w.scan(text), unavailable: false, hits: [] }) }),
      ...over,
    });
  return {
    base,
    root,
    w,
    config,
    make,
    engine: make(extra),
    store: async () => JSON.parse(await readFile(join(root, ".changes.json"), "utf-8")),
    putChanges: (changes) => writeFile(join(root, ".changes.json"), JSON.stringify({ version: 2, changes, proposalSlots: {} })),
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

/** Agent files in the fixture's agents folder: `[[slug, name], …]`. */
const addAgents = async (f, agents) => {
  for (const [slug, name] of agents) {
    await mkdir(join(f.root, slug));
    await writeFile(join(f.root, slug, "agent.md"), `---\nname: ${name}\ndescription: d.\nisolation: none\n---\n${name}.\n`);
  }
};

let n = 0;
const change = (over = {}) => ({
  id: `ach_${++n}`,
  kind: "update",
  slug: "dev",
  agentName: "Dev",
  sessionID: "ses_chat",
  messageID: "msg",
  callID: "call",
  state: "applied",
  needsClick: false,
  reason: null,
  before: DEV_V1,
  after: DEV_V2,
  createdAt: T0 - DAY,
  decidedAt: T0 - DAY,
  error: null,
  ...over,
});

// ---------------------------------------------------------------------------
// retention: the exact prune set and eviction rank (§5.2)
// ---------------------------------------------------------------------------

test("prune: only discarded, expired and conflict records leave by age; undone, applied, pending and failed stay", () => {
  const old = T0 - CHANGE_KEEP_MS - DAY;
  const list = ["discarded", "expired", "conflict", "undone", "applied", "failed", "pending", "held"].map((state) => change({ id: state, state, createdAt: old, decidedAt: old, releasedAt: T0 }));
  const kept = pruneChangeRecords(list, T0).map((r) => r.id);
  assert.deepEqual(kept.sort(), ["applied", "failed", "held", "pending", "undone"].sort());
  // a record exactly at the limit stays; one just over it goes
  const edge = change({ id: "edge", state: "discarded", decidedAt: T0 - CHANGE_KEEP_MS });
  const over = change({ id: "over", state: "discarded", decidedAt: T0 - CHANGE_KEEP_MS - 1 });
  assert.deepEqual(pruneChangeRecords([edge, over], T0).map((r) => r.id), ["edge"]);
  // an unclicked proposal past its window becomes expired, and then ages out like any expired one
  const stale = change({ id: "stale", state: "pending", needsClick: true, reason: "ask", createdAt: T0 - 2 * DAY, releasedAt: T0 - 2 * DAY, decidedAt: null });
  assert.equal(pruneChangeRecords([stale], T0)[0].state, "expired");
  assert.deepEqual(pruneChangeRecords([stale], T0 + 9 * DAY), []);
});

test(`prune: at the ${CHANGE_MAX} cap the lowest rank goes first (discarded/expired/conflict/unclaimed failed, then undone, then applied, then pending), oldest first within a rank, never a journal record`, () => {
  let t = T0 - 100 * 1000;
  const make = (state, count, extra = {}) => Array.from({ length: count }, (_, i) => change({ id: `${state}${extra.claimed ? "C" : ""}-${i}`, state, createdAt: (t += 1000), decidedAt: T0 - 1000, releasedAt: T0 - 1000, ...extra }));
  const journal = [change({ id: "held-1", state: "held", createdAt: 1 }), change({ id: "applying-1", state: "applying", createdAt: 2 }), ...make("failed", 1, { kind: "create", claimed: true, slug: null })];
  const list = [...make("pending", 10, { needsClick: true, reason: "ask" }), ...make("applied", 100), ...make("undone", 40), ...make("discarded", 30), ...make("failed", 5), ...journal];
  assert.equal(list.length, 188);
  // 201st record: one over the cap evicts the oldest of rank 0 (the first discarded or unclaimed failed)
  const added = [...list, ...make("conflict", 13)];
  assert.equal(added.length, 201);
  const out = pruneChangeRecords(added, T0).map((r) => r.id);
  assert.equal(out.length, CHANGE_MAX);
  const lost = added.map((r) => r.id).filter((id) => !out.includes(id));
  assert.equal(lost.length, 1);
  assert.match(lost[0], /^(discarded|failed|conflict)-/, "a rank-0 record goes first");
  // far over: rank 0 goes first, oldest first (the discarded, then the unclaimed failed, then the oldest conflicts); the undone stay
  const many = [...list, ...make("conflict", 50)];
  const left = new Set(pruneChangeRecords(many, T0).map((r) => r.id));
  assert.equal(left.size, CHANGE_MAX);
  assert.ok(![...left].some((id) => id.startsWith("discarded-") || /^failed-/.test(id)), "the discarded and the unclaimed failed ones went first");
  assert.ok(!left.has("conflict-2") && left.has("conflict-3"), "then the oldest conflicts");
  assert.equal([...left].filter((id) => id.startsWith("undone-")).length, 40, "undone only after rank 0 is gone");
  for (const j of journal) assert.ok(left.has(j.id), `${j.id} is a journal record`);
  // heavier: evicting into the undone rank takes the OLDEST undone first, then applied
  const heavy = [...make("undone", 120), ...make("applied", 100), ...journal];
  const heavyLeft = new Set(pruneChangeRecords(heavy, T0).map((r) => r.id));
  assert.equal(heavyLeft.size, CHANGE_MAX);
  assert.ok(!heavyLeft.has("undone-0") && heavyLeft.has("undone-119"));
  assert.ok(heavyLeft.has("applied-0"), "applied is kept while undone ones can go");
});

// ---------------------------------------------------------------------------
// history (§5.2)
// ---------------------------------------------------------------------------

test("history: the agent's own records, every state, newest first, at most 50; creates once applied; an unclicked proposal reads as expired", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const recs = [
      change({ id: "a1", createdAt: T0 - 5 * DAY, decidedAt: T0 - 5 * DAY }),
      change({ id: "a2", state: "undone", createdAt: T0 - 3 * DAY, decidedAt: T0 - 2 * DAY }),
      change({ id: "other", slug: "scout", agentName: "Scout" }),
      change({ id: "c1", kind: "create", before: null, state: "applied", createdAt: T0 - 9 * DAY, decidedAt: T0 - 9 * DAY }),
      change({ id: "p1", state: "pending", needsClick: true, reason: "ask", createdAt: T0 - 4 * DAY, releasedAt: T0 - 4 * DAY, decidedAt: null }),
      change({ id: "h1", state: "held", createdAt: T0 - DAY, decidedAt: null }),
    ];
    await f.putChanges(recs);
    const h = await f.engine.history("dev");
    assert.deepEqual(h.map((r) => r.id), ["h1", "a2", "p1", "a1", "c1"], "newest first by when it happened; the other agent's record is not here");
    assert.equal(h.find((r) => r.id === "p1").state, "expired");
    assert.equal(h.find((r) => r.id === "a2").state, "undone");
    assert.ok(!("prior" in h[0]) && !("invocation" in h[0]), "the wire shape, not the journal");
    // the cap of 50
    await f.putChanges(Array.from({ length: 60 }, (_, i) => change({ id: `x${i}`, createdAt: T0 - i * 1000, decidedAt: T0 - i * 1000 })));
    const many = await f.engine.history("dev");
    assert.equal(many.length, 50);
    assert.equal(many[0].id, "x0");
    await assert.rejects(f.engine.history("Bad Slug!"), AgentError);
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// restore (§5.2)
// ---------------------------------------------------------------------------

const readDev = (f) => readFile(join(f.root, "dev", "agent.md"), "utf-8");

test("restore: writes the earlier version through the ordinary apply path, as the user's click; its card can undo it", async () => {
  const f = await fixture({ level: "ask" });
  try {
    await f.engine.init();
    await writeFile(join(f.root, "dev", "agent.md"), DEV_V2);
    const src = change({ id: "src1" });
    await f.putChanges([src]);
    const reloads = f.config.reloads;
    const rec = await f.engine.restore("src1");
    assert.equal(rec.state, "applied");
    assert.equal(rec.decidedBy, "click", "the press is the approval, whatever the level says");
    assert.deepEqual(rec.origin, { kind: "restore", fromChangeId: "src1" });
    assert.equal(rec.before, DEV_V2);
    assert.equal(rec.after, DEV_V1);
    assert.equal(await readDev(f), DEV_V1);
    assert.equal(await readFile(join(f.root, "dev", ".compiled.md"), "utf-8"), "Dev prompt one.\n");
    assert.ok(f.w.pubs.some((p) => p.id === rec.id && p.origin.kind === "restore"), "the change hint is published");
    assert.ok(f.config.reloads >= reloads);
    assert.deepEqual((await f.engine.history("dev")).map((r) => r.id).slice(0, 2), [rec.id, "src1"]);
    // undo of the restore puts V2 back
    const undone = await f.engine.undo(rec.id);
    assert.equal(undone.state, "undone");
    assert.equal(await readDev(f), DEV_V2);
    // an undone change can be restored too (it is listed with its "Undone" chip)
    await f.putChanges([{ ...src, state: "undone" }]);
    assert.equal((await f.engine.restore("src1")).state, "applied");
  } finally {
    await f.cleanup();
  }
});

test("restore: refusals are sentences and create no record — Never, already at that version, a create, an unreadable version, a missing agent", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await writeFile(join(f.root, "dev", "agent.md"), DEV_V2);
    await f.putChanges([
      change({ id: "ok" }),
      change({ id: "same", before: DEV_V2, after: DEV_V1 }),
      change({ id: "made", kind: "create", before: null }),
      change({ id: "broken", before: "no frontmatter here" }),
      change({ id: "gone", slug: "ghost" }),
    ]);
    const count = async () => (await f.store()).changes.length;
    const before = await count();
    await assert.rejects(f.engine.restore("same"), /Already at that version/);
    await assert.rejects(f.engine.restore("made"), /Only a change to an existing agent can be restored/);
    await assert.rejects(f.engine.restore("broken"), /That version can't be read any more/);
    await assert.rejects(f.engine.restore("gone"), /ghost|no longer/i);
    await assert.rejects(f.engine.restore("nope"), /no longer available/);
    f.w.level = "never";
    await assert.rejects(f.engine.restore("ok"), new RegExp(AGENT_CHANGE_OFF));
    assert.equal(await count(), before, "no refusal wrote a record");
    assert.equal(await readDev(f), DEV_V2);
  } finally {
    await f.cleanup();
  }
});

test("restore: an Architect version with YAML anchors or aliases is refused; one that still has a `sources:` block restores as written (the key is no longer read: research sources live in Settings)", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const archPath = join(f.root, "architect", "agent.md");
    const current = await readFile(archPath, "utf-8");
    const withSource = (url) => current.replace("isolation: none\n", `isolation: none\nsources:\n  - id: forum\n    name: Forum\n    description: A forum.\n    url: ${url}\n`);
    const aliased = current.replace("color:", "color: &c ").replace(/^use_when:/m, "use_when: *c\nxx:");
    await f.putChanges([change({ id: "alias", slug: "architect", agentName: "Architect", before: aliased, after: current })]);
    await assert.rejects(f.engine.restore("alias"), /anchors or aliases|can't be read/);
    assert.equal((await f.store()).changes.length, 1);
    assert.equal(await readFile(archPath, "utf-8"), current);
    const clean = withSource("https://example.com/search?q={query}\n    headers:\n      X-Note: fine");
    await f.putChanges([change({ id: "clean", slug: "architect", agentName: "Architect", before: clean, after: current })]);
    const rec = await f.engine.restore("clean");
    assert.equal(rec.state, "applied");
    assert.equal(await readFile(archPath, "utf-8"), clean);
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// seats (§5.1)
// ---------------------------------------------------------------------------

const SITE = "site-aaaaaaaaaa";
const API = "api-bbbbbbbbbb";
const seatFile = (f, slug, project) => join(f.root, slug, "seats", `${project}.md`);

test("seats: a legacy seat file is a brief as it stands; add / edit / remove round-trip through frontmatter; the file moves, never deleted", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await mkdir(join(f.root, "dev", "seats"), { recursive: true });
    await writeFile(seatFile(f, "dev", SITE), "Use pnpm. Never touch billing.\n");
    let profile = await f.engine.profile("dev");
    assert.deepEqual(profile.info.seats, [SITE]);
    assert.equal(profile.seats.length, 1);
    assert.equal(profile.seats[0].project, SITE);
    assert.equal(profile.seats[0].projectName, "Site");
    assert.equal(profile.seats[0].brief, "Use pnpm. Never touch billing.");
    assert.equal(profile.seats[0].addedBy, "user", "no frontmatter: the user's");
    assert.equal(typeof profile.seats[0].addedAt, "number");
    assert.equal(profile.seats[0].notes, 12, "the knowledge page count of that project");

    const added = await f.engine.seatAdd({ slug: "dev", project: API, brief: "Uses npm." });
    assert.deepEqual({ project: added.project, projectName: added.projectName, brief: added.brief, addedBy: added.addedBy, addedAt: added.addedAt, notes: added.notes }, { project: API, projectName: "API", brief: "Uses npm.", addedBy: "user", addedAt: T0, notes: null });
    const text = await readFile(seatFile(f, "dev", API), "utf-8");
    assert.match(text, /^---\nadded_at: .*\nadded_by: user\n---\nUses npm\.\n$/);
    await assert.rejects(f.engine.seatAdd({ slug: "dev", project: API }), /already has a seat/);

    const edited = await f.engine.seatSet({ slug: "dev", project: API, brief: "Uses npm. Run lint first." });
    assert.equal(edited.brief, "Uses npm. Run lint first.");
    assert.equal(edited.addedAt, T0, "editing keeps when and by whom it was added");
    assert.match(await readFile(seatFile(f, "dev", API), "utf-8"), /added_by: user/);
    await assert.rejects(f.engine.seatSet({ slug: "dev", project: API, brief: "x".repeat(4001) }), /4000/);

    f.w.clock = T0 + 5000;
    assert.deepEqual(await f.engine.seatRemove({ slug: "dev", project: API }), { ok: true });
    assert.deepEqual((await f.engine.list()).find((a) => a.slug === "dev").seats, [SITE]);
    assert.equal(await readFile(join(f.root, "dev", "seats", ".removed", `${API}-${T0 + 5000}.md`), "utf-8").then((t) => t.includes("Run lint first.")), true);
    await assert.rejects(f.engine.seatRemove({ slug: "dev", project: API }), /no seat/);
    await assert.rejects(f.engine.seatSet({ slug: "dev", project: API, brief: "x" }), /no seat/);
  } finally {
    await f.cleanup();
  }
});

test("seats: refusals are sentences — unknown project, bad ids, the lead and the Architect work everywhere, a symlinked seats folder or file", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await assert.rejects(f.engine.seatAdd({ slug: "dev", project: "nope-0000000000" }), /No project/);
    await assert.rejects(f.engine.seatAdd({ slug: "dev", project: "../x" }), /No project|valid/);
    await assert.rejects(f.engine.seatAdd({ slug: "ghost", project: SITE }), /No agent named @ghost/);
    for (const slug of ["manta", "architect"]) {
      await assert.rejects(f.engine.seatAdd({ slug, project: SITE }), /every project/);
      assert.deepEqual((await f.engine.profile(slug)).seats, []);
    }
    // a symlinked seats folder is refused (never written through)
    const outside = join(f.base, "outside");
    await mkdir(outside);
    await symlink(outside, join(f.root, "dev", "seats"));
    await assert.rejects(f.engine.seatAdd({ slug: "dev", project: SITE, brief: "b" }), /can't be written safely|seats folder/);
    assert.deepEqual(await readdir(outside), []);
    await rm(join(f.root, "dev", "seats"));
    await mkdir(join(f.root, "dev", "seats"));
    await writeFile(join(outside, "x.md"), "outside");
    await symlink(join(outside, "x.md"), seatFile(f, "dev", API));
    await assert.rejects(f.engine.seatSet({ slug: "dev", project: API, brief: "b" }), /can't be written safely|seat file/);
    assert.equal(await readFile(join(outside, "x.md"), "utf-8"), "outside");
  } finally {
    await f.cleanup();
  }
});

test("seats: the notes count is null when the counter is absent, throws or is slow; the memory scope follows the project's sharing", async () => {
  const none = await fixture({ extra: { countProjectPages: null } });
  try {
    await none.engine.init();
    await none.engine.seatAdd({ slug: "dev", project: SITE });
    assert.equal((await none.engine.profile("dev")).seats[0].notes, null);
  } finally {
    await none.cleanup();
  }
  for (const counter of [async () => { throw new Error("db down"); }, () => new Promise(() => {})]) {
    const f = await fixture({ extra: { countProjectPages: counter, countTimeoutMs: 20 } });
    try {
      await f.engine.init();
      await f.engine.seatAdd({ slug: "dev", project: SITE });
      assert.equal((await f.engine.profile("dev")).seats[0].notes, null);
    } finally {
      await f.cleanup();
    }
  }
  const f = await fixture();
  try {
    await f.engine.init();
    await f.engine.seatAdd({ slug: "dev", project: SITE });
    await f.engine.seatAdd({ slug: "dev", project: API });
    const seats = (await f.engine.profile("dev")).seats;
    const site = seats.find((x) => x.project === SITE);
    const api = seats.find((x) => x.project === API);
    const access = (seat, re) => seat.memory.find((m) => re.test(m.label))?.access;
    assert.equal(access(site, /this project/i), "read-write");
    assert.equal(access(site, /your wiki/i), "read");
    assert.equal(access(site, /commons|shared/i), "read", "a sharing project reads the commons");
    assert.equal(access(api, /commons|shared/i), "none", "a private project does not");
    assert.ok(site.memory.some((m) => /know-how/i.test(m.label) && m.access === "read"));
    assert.ok(site.memory.some((m) => /research library/i.test(m.label)));
  } finally {
    await f.cleanup();
  }
});

const dispatchInput = (over = {}) => ({ sessionId: "ses_chat", slug: "dev", directory: "/repo/site", text: "fix the build", ...over });

test("seats: a dispatch appends the brief without its frontmatter; into a project with no seat it creates one and stamps the job; a seated project stamps nothing", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await f.engine.seatAdd({ slug: "dev", project: SITE, brief: "Use pnpm." });
    await f.engine.dispatch(dispatchInput());
    const first = f.w.startJobs[0];
    assert.match(first.prompt, /Your brief for this project:\nUse pnpm\./);
    assert.doesNotMatch(first.prompt, /added_by|added_at/);
    assert.equal(first.seatAdded, undefined);

    await f.engine.dispatch(dispatchInput({ directory: "/repo/api", text: "add a route" }));
    const second = f.w.startJobs[1];
    assert.deepEqual(second.seatAdded, { project: API, projectName: "API" });
    assert.equal(second.request, "add a route", "the request text is never modified");
    const text = await readFile(seatFile(f, "dev", API), "utf-8");
    assert.match(text, /added_by: mention/);
    assert.equal((await f.engine.profile("dev")).seats.find((s) => s.project === API).addedBy, "mention");
    // a folder no project owns gets no seat, and nothing is stamped
    await f.engine.dispatch(dispatchInput({ directory: "/elsewhere" }));
    assert.equal(f.w.startJobs[2].seatAdded, undefined);
    // the Architect never gets a seat
    await f.engine.dispatch(dispatchInput({ slug: "architect", directory: "/repo/api", text: "create an agent" }));
    assert.equal(f.w.startJobs[3].seatAdded, undefined);
    await assert.rejects(readFile(seatFile(f, "architect", API), "utf-8"));
  } finally {
    await f.cleanup();
  }
});

test("context report: a dispatch names the parts of its prompt (seat brief, chat excerpt) and the agent's instructions, with their sizes", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await f.engine.seatAdd({ slug: "dev", project: SITE, brief: "Use pnpm." });
    await f.engine.dispatch(dispatchInput());
    const parts = Object.fromEntries(f.w.startJobs[0].contextParts.map((p) => [p.kind, p.bytes]));
    assert.equal(parts["seat-brief"], Buffer.byteLength("Use pnpm."));
    const compiled = await readFile(join(f.root, "dev", ".compiled.md"), "utf-8");
    assert.equal(parts["agent-instructions"], Buffer.byteLength(compiled), "the agent's compiled instructions (its own text and the skills index)");
    assert.equal(parts["learned-preferences"], undefined, "nothing learned yet: no part");
    assert.equal(parts["chat-excerpt"], undefined, "no conversation excerpt here");
    // whatever the parts claim to be inside the prompt really fits in it
    const inside = f.w.startJobs[0].contextParts.filter((p) => p.kind !== "agent-instructions").reduce((n, p) => n + p.bytes, 0);
    assert.ok(inside < Buffer.byteLength(f.w.startJobs[0].prompt));
  } finally {
    await f.cleanup();
  }
});

test("trialDispatch: the prompt of a trial case is the one a real task of that agent in that project gets (same seat brief and learned rules), parts included", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await f.engine.seatAdd({ slug: "dev", project: SITE, brief: "Use pnpm." });
    await f.engine.dispatch(dispatchInput({ text: "fix the build" }));
    const real = f.w.startJobs[0].prompt;
    const trial = await f.engine.trialDispatch({ agentSlug: "dev", project: SITE, task: "fix the build" });
    assert.equal(trial.prompt, real);
    const kinds = trial.parts.map((p) => p.kind).sort();
    assert.deepEqual(kinds, ["seat-brief"]);
    // a project the agent has no seat in, an unknown agent, a malformed project: just the task and the rules, never a throw
    const bare = await f.engine.trialDispatch({ agentSlug: "dev", project: API, task: "t" });
    assert.doesNotMatch(bare.prompt, /Your brief for this project/);
    const nobody = await f.engine.trialDispatch({ agentSlug: "nobody", project: SITE, task: "t" });
    assert.equal(nobody.prompt, "t");
    // a draft's own brief replaces the saved seat in the prompt and in the parts
    const drafted = await f.engine.trialDispatch({ agentSlug: "dev", project: SITE, task: "fix the build", seat: "Proposed brief." });
    assert.match(drafted.prompt, /Your brief for this project:\nProposed brief\./);
    assert.doesNotMatch(drafted.prompt, /Use pnpm/);
    assert.equal(drafted.parts.find((p) => p.kind === "seat-brief").bytes, Buffer.byteLength("Proposed brief."));
    const odd = await f.engine.trialDispatch({ agentSlug: "dev", project: "../x", task: "t" });
    assert.doesNotMatch(odd.prompt, /Your brief/);
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// the fleet read model (§5.3), needs you (§2.1), the recap (§6.4)
// ---------------------------------------------------------------------------

const DECISION = { at: T0 - 5000, questions: [{ question: "Ship it on the free tier or the paid one?", options: [{ label: "Free tier (Recommended)", description: "no cost" }, { label: "Paid tier", description: "" }], multiple: false }] };

let jn = 0;
const job = (over = {}) => {
  const id = over.id ?? `job_${++jn}`;
  return {
    id,
    rootJobId: id,
    name: "fix the build",
    agent: "agent-dev",
    agentName: "Dev",
    specialist: true,
    parentSessionID: "ses_chat",
    parentDirectory: "/repo/site",
    status: "done",
    isolation: "worktree",
    branch: null,
    filesChanged: null,
    createdAt: T0 - 3600_000,
    finishedAt: T0 - 1800_000,
    result: "Done.",
    error: null,
    attempt: 1,
    ...over,
  };
};

test("fleet: rows are team agents without the lead and the Architect; columns are projects with a seat or a task this week; cells show the newest task, running first", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await f.engine.seatAdd({ slug: "dev", project: API, brief: "b" });
    f.w.jobs = [
      job({ id: "old", createdAt: T0 - 2 * DAY, finishedAt: T0 - 2 * DAY + 1000, status: "done" }),
      job({ id: "run", status: "running", finishedAt: null, createdAt: T0 - 600_000, jobProgress: { checklist: [{ text: "a", status: "completed" }, { text: "b", status: "completed" }, { text: "c", status: "in_progress" }, { text: "d", status: "pending" }] } }),
      job({ id: "api1", parentDirectory: "/repo/api", status: "failed", error: "Gmail token expired\nsecond line", createdAt: T0 - 5 * 3600_000, finishedAt: T0 - 4 * 3600_000 }),
      job({ id: "arch", agent: "agent-architect", agentName: "Architect", createdAt: T0 - 1000 }),
      job({ id: "nonspec", specialist: false, agent: "agent-dev" }),
    ];
    f.w.open.set("run", 1);
    const fleet = await f.engine.fleet();
    assert.equal(fleet.asOf, T0);
    assert.deepEqual(fleet.projects.map((p) => p.slug).sort(), [API, SITE].sort());
    assert.deepEqual(fleet.projects.find((p) => p.slug === SITE), { slug: SITE, name: "Site" });
    assert.deepEqual(fleet.rows.map((r) => r.slug), ["dev"]);
    const dev = fleet.rows[0];
    assert.deepEqual(dev.seats, [API]);
    assert.equal(dev.name, "Dev");
    const site = dev.cells[SITE];
    assert.equal(site.jobId, "run");
    assert.equal(site.state, "working");
    assert.equal(site.detail, "2/4 · 1 question");
    assert.equal(site.title, "fix the build");
    const api = dev.cells[API];
    assert.equal(api.jobId, "api1");
    assert.equal(api.state, "failed");
    assert.equal(api.detail, "Gmail token expired", "the first line of the error");
    assert.equal(fleet.week.tasks, 0, "counted when launched through the engine, not read from the jobs");
  } finally {
    await f.cleanup();
  }
});

test("fleet: a seat with no task is idle; an old finished task reads 'last task Nd ago'; a task that ended on a decision nobody opened needs you; a finished branch is just done; a quiet finished one is done", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await f.engine.seatAdd({ slug: "dev", project: API, brief: "b" });
    f.w.jobs = [
      job({ id: "needs", endedBlocked: true, decision: DECISION, filesChanged: 3, branch: "agent/dev-1" }),
      job({ id: "quiet", parentDirectory: "/repo/other", status: "done", filesChanged: 0, finishedAt: T0 - 2 * 3600_000 }),
      job({ id: "ancient", parentDirectory: "/repo/api", createdAt: T0 - 9 * DAY, finishedAt: T0 - 9 * DAY }),
    ];
    f.w.dirs["/repo/other"] = "other-cccccccccc";
    f.w.registry.push({ slug: "other-cccccccccc", displayName: "Other" });
    const fleet = await f.engine.fleet();
    const cells = fleet.rows[0].cells;
    assert.equal(cells[SITE].state, "needs-you");
    assert.equal(cells[SITE].detail, "Needs a decision");
    assert.equal(cells["other-cccccccccc"].state, "done");
    assert.match(cells["other-cccccccccc"].detail, /ago/);
    assert.equal(cells[API].state, "idle");
    assert.equal(cells[API].detail, "last task 9d ago");
    await f.engine.reviewDone("needs");
    assert.equal((await f.engine.fleet()).rows[0].cells[SITE].state, "done", "a reviewed task no longer needs you");
    // an unmerged finished branch is not a reason to ask the user
    f.w.jobs = [job({ id: "branch", filesChanged: 3, branch: "agent/dev-9" })];
    assert.equal((await f.engine.fleet()).rows[0].cells[SITE].state, "done");
    // a seat with no task at all
    f.w.jobs = [];
    const idle = (await f.engine.fleet()).rows[0].cells[API];
    assert.equal(idle.state, "idle");
    assert.equal(idle.jobId, "");
  } finally {
    await f.cleanup();
  }
});

test("fleet: launches are counted per ISO week by dispatch; last week is kept, older weeks dropped; reads are cheap (the store, the jobs, the seats)", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await f.engine.dispatch(dispatchInput());
    await f.engine.dispatch(dispatchInput({ directory: "/repo/api" }));
    let fleet = await f.engine.fleet();
    assert.equal(fleet.week.tasks, 2);
    assert.equal(fleet.rows[0].tasksThisWeek, 2);
    const doc = JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8"));
    assert.equal(doc.version, 1);
    assert.deepEqual(doc.counts["2026-W48"].dev, { [SITE]: 1, [API]: 1 });
    f.w.clock = T0 + 7 * DAY; // the next week
    assert.equal((await f.engine.fleet()).week.tasks, 0);
    await f.engine.dispatch(dispatchInput());
    f.w.clock = T0 + 21 * DAY;
    await f.engine.dispatch(dispatchInput());
    const kept = Object.keys(JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8")).counts);
    assert.ok(kept.length <= 2, `only the current and previous week: ${kept}`);
    // a failed launch is not counted
    f.w.startResult = { ok: false, error: "busy" };
    const before = JSON.stringify(JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8")).counts);
    await assert.rejects(f.engine.dispatch(dispatchInput()), /busy/);
    assert.equal(JSON.stringify(JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8")).counts), before);
  } finally {
    await f.cleanup();
  }
});

test("fleet-seen records the time the page was left; the recap counts from it (24 h when never seen) with fixed templates, at most 6 lines", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [
      job({ id: "m1", requestedBy: "manta", createdAt: T0 - 3600_000, finishedAt: T0 - 3000_000 }),
      job({ id: "m2", requestedBy: "manta", parentDirectory: "/repo/api", createdAt: T0 - 7200_000, finishedAt: T0 - 7000_000 }),
      job({ id: "f1", status: "failed", error: "x", createdAt: T0 - 7200_000, finishedAt: T0 - 7100_000 }),
      job({ id: "very-old", createdAt: T0 - 3 * DAY, finishedAt: T0 - 3 * DAY }),
    ];
    const recap = (await f.engine.fleet()).recap;
    assert.equal(recap.since, null);
    // m1 and m2 were handed off by Manta: one line for the agent, no project; f1 was a user's own failure: its own line, with a way to open it
    assert.deepEqual(recap.lines, ["Manta handed 2 requests to agents", "Dev finished 2 tasks Manta handed off", "Dev failed “fix the build”"]);
    assert.deepEqual(recap.links, [{ line: 2, jobId: "f1" }]);
    assert.deepEqual(await f.engine.fleetSeen(), { ok: true });
    f.w.clock = T0 + 3600_000;
    f.w.jobs.push(job({ id: "n1", createdAt: T0 + 1000, finishedAt: T0 + 2000 }));
    const next = (await f.engine.fleet()).recap;
    assert.equal(next.since, T0);
    assert.deepEqual(next.lines, ["Dev finished 1 task in Site"]);
  } finally {
    await f.cleanup();
  }
});

test("fleetRecap: pure templates for changes and answers, plural forms, six lines at most", () => {
  const level = "tell";
  const lines = fleetRecap(
    [job({ requestedBy: "manta", createdAt: T0 + 1, finishedAt: T0 + 2 }), job({ createdAt: T0 + 1, finishedAt: T0 + 2 })],
    [change({ state: "applied", decidedBy: "auto", decidedAt: T0 + 5 }), change({ state: "pending", needsClick: true, agentName: "Scout", createdAt: T0 + 6, decidedAt: null, releasedAt: T0 + 6 }), change({ state: "applied", decidedBy: "click", agentName: "Dev", decidedAt: T0 + 7 })],
    T0,
    { level, answered: 2, projectNameOf: () => "Site", unmergedHanded: 2 },
  );
  assert.deepEqual(lines, ["Manta handed 1 request to agents", "Dev finished 1 task in Site", "Dev finished 1 task Manta handed off", "2 branches from Manta-handed tasks still unmerged", "Dev was changed (your setting: Tell me)", "Scout is waiting for your click"]);
  assert.deepEqual(fleetRecap([], [], T0, { unmergedHanded: 1 }), ["1 branch from a Manta-handed task still unmerged"]);
  const many = fleetRecap(Array.from({ length: 12 }, (_, i) => job({ agentName: `Agent${i}`, createdAt: T0 + 1, finishedAt: T0 + 2 })), [], T0, { projectNameOf: () => "Site" });
  assert.equal(many.length, 6);
  assert.deepEqual(fleetRecap([], [], T0), []);
});

test("needs you: open questions, pending changes box-wide (not expired), and finished tasks that ended on a decision — newest first, one count; an unmerged branch is not an item", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.openQuestions = [{ id: "tq_1", parentSessionID: "ses_chat", state: "open", askedAt: T0 }];
    await f.putChanges([
      change({ id: "p1", state: "pending", needsClick: true, reason: "ask", releasedAt: T0 - 3600_000, createdAt: T0 - 3600_000, decidedAt: null }),
      change({ id: "p2", state: "pending", needsClick: true, reason: "lead", slug: "manta", agentName: "Manta", sessionID: "", releasedAt: T0 - 600_000, createdAt: T0 - 600_000, decidedAt: null, origin: { kind: "job", jobId: "x", rootJobId: "x", attempt: 1 } }),
      change({ id: "stale", state: "pending", needsClick: true, reason: "ask", releasedAt: T0 - 3 * DAY, createdAt: T0 - 3 * DAY, decidedAt: null }),
      change({ id: "done", state: "applied" }),
    ]);
    f.w.jobs = [
      job({ id: "r1", filesChanged: 2, branch: "agent/dev-2", finishedAt: T0 - 1000, result: "Fixed the build." }),
      job({ id: "r2", filesChanged: 4, branch: "agent/dev-3", finishedAt: T0 - 5000 }),
      job({ id: "r3", filesChanged: 0, branch: "agent/dev-4" }),
      job({ id: "r4", status: "running", filesChanged: 5, finishedAt: null }),
      job({ id: "r5", agent: "agent-architect", agentName: "Architect", filesChanged: 1, branch: "b" }),
      job({ id: "d1", endedBlocked: true, decision: DECISION, filesChanged: 2, branch: "agent/dev-5", finishedAt: T0 - 1000, result: "Needs a choice." }),
    ];
    await f.engine.reviewDone("r2");
    const ny = await f.engine.needsYou();
    assert.deepEqual(ny.questions.map((q) => q.id), ["tq_1"]);
    assert.deepEqual(ny.questions.map((q) => q.contextKey), ["q:chat:tq_1"], "a question no job owns is a chat's: the entry names the key its context text is read with");
    assert.deepEqual(ny.changes.map((c) => c.id), ["p2", "p1"]);
    assert.deepEqual(ny.reviews.map((r) => r.jobId), ["d1"], "r1..r5 are finished branches nobody merged: not items");
    assert.deepEqual(ny.reviews[0], { jobId: "d1", agentSlug: "dev", project: SITE, name: "fix the build", finishedAt: T0 - 1000, filesChanged: 2, branch: "agent/dev-5", resultText: "Needs a choice.", reason: "Needs a decision", endedBlocked: true, decision: { questions: DECISION.questions }, contextKey: "q:review:d1" });
    assert.equal(ny.count, 4);
    assert.equal(f.w.branchCalls.length, 0, "Needs you never asks git");
    assert.ok(!("prior" in ny.changes[0]), "the wire shape");
    // the review is remembered (≤200) in the counters file
    assert.deepEqual(JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8")).reviewed, ["r2"]);
    assert.deepEqual(await f.engine.questions({ sessionID: "ses_chat" }), f.w.openQuestions);
    await assert.rejects(f.engine.reviewDone(""), /task/i);
  } finally {
    await f.cleanup();
  }
});

// ---- rule set P1: what needs the user (docs/superpowers/specs/2026-11-26-agents-screens.md §2.1) ----

test("needs you (P1): only a decision the task is blocked on — Manta-handed, no-change, failed, merged and the user's own unmerged work is not an item", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.branches = { "b/landed": "landed", "b/unknown": "unknown" };
    f.w.jobs = [
      job({ id: "mine", filesChanged: 3, branch: "b/mine", finishedAt: T0 - 1000 }),
      job({ id: "unk", filesChanged: 1, branch: "b/unknown", finishedAt: T0 - 2000 }),
      job({ id: "handed", requestedBy: "manta", filesChanged: 5, branch: "b/handed" }),
      job({ id: "landed", filesChanged: 2, branch: "b/landed" }),
      job({ id: "nochange", filesChanged: 0, branch: "b/nochange" }),
      job({ id: "nowt", filesChanged: 4, branch: null, isolation: "none" }),
      job({ id: "failed", status: "failed", error: "boom", filesChanged: 2, branch: "b/failed" }),
      job({ id: "blocked-handed", requestedBy: "manta", endedBlocked: true, decision: DECISION, filesChanged: 0, finishedAt: T0 - 3000 }),
      job({ id: "blocked-mine", endedBlocked: true, decision: DECISION, filesChanged: 2, branch: "b/bm", finishedAt: T0 - 500 }),
    ];
    const ny = await f.engine.needsYou();
    assert.deepEqual(ny.reviews.map((r) => [r.jobId, r.reason, r.endedBlocked]), [
      ["blocked-mine", "Needs a decision", true],
      ["blocked-handed", "Needs a decision", true],
    ]);
    assert.equal(ny.count, 2);
    assert.equal(f.w.branchCalls.length, 0, "a decision needs no git, and nothing else is looked up");
    // a decision is cleared by Done too
    await f.engine.reviewDone("blocked-mine");
    assert.deepEqual((await f.engine.needsYou()).reviews.map((r) => r.jobId), ["blocked-handed"]);
  } finally {
    await f.cleanup();
  }
});

test("needs you: a pending change carries the project of the task that proposed it (changeProjects); a chat-made or unknown one has none", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [job({ id: "arch1", agent: "agent-dev", parentDirectory: "/repo/api" })];
    await f.putChanges([
      change({ id: "from-task", state: "pending", needsClick: true, reason: "ask", releasedAt: T0 - 1000, createdAt: T0 - 1000, decidedAt: null, origin: { kind: "job", jobId: "arch1", rootJobId: "arch1", attempt: 1 } }),
      change({ id: "from-chat", state: "pending", needsClick: true, reason: "ask", releasedAt: T0 - 2000, createdAt: T0 - 2000, decidedAt: null, origin: { kind: "chat" } }),
      change({ id: "gone-task", state: "pending", needsClick: true, reason: "ask", releasedAt: T0 - 3000, createdAt: T0 - 3000, decidedAt: null, origin: { kind: "job", jobId: "old", rootJobId: "old", attempt: 1 } }),
    ]);
    const ny = await f.engine.needsYou();
    assert.deepEqual(ny.changeProjects, { "from-task": API, "from-chat": null, "gone-task": null });
  } finally {
    await f.cleanup();
  }
});

test("needs you (P1): a task's newest round decides; an old round's decision does not stay", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [
      job({ id: "r1", rootJobId: "r1", endedBlocked: true, decision: DECISION, supersededBy: "r2", createdAt: T0 - 7200_000, finishedAt: T0 - 7000_000 }),
      job({ id: "r2", rootJobId: "r1", continues: "r1", filesChanged: 0, createdAt: T0 - 3600_000, finishedAt: T0 - 3000_000 }),
    ];
    assert.deepEqual((await f.engine.needsYou()).reviews, []);
  } finally {
    await f.cleanup();
  }
});

test("needs you: a round that a later round superseded is never listed, even when the later round's record is gone from the store", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    // the live bug: the record says supersededBy "gone", but "gone" was pruned, so the old round looked like the task's newest
    f.w.jobs = [job({ id: "old", endedBlocked: true, decision: DECISION, supersededBy: "gone", finishedAt: T0 - 2000 })];
    const ny = await f.engine.needsYou();
    assert.deepEqual(ny.reviews, []);
    assert.equal(ny.count, 0);
    // and Fleet's cell does not call it needs-you either
    assert.notEqual((await f.engine.fleet()).rows[0].cells[SITE].state, "needs-you");
    assert.equal((await f.engine.fleetTasks()).ended[0].sentence, "It stopped to ask for a decision.");
  } finally {
    await f.cleanup();
  }
});

test("needs you: a task that ended 'blocked' with no question for the user (a refused action, a verdict already delivered) is not a decision; one with a stored question is", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [
      job({ id: "no-question", endedBlocked: true, decision: undefined, blockedActions: [{ kind: "spend", level: "ask", summary: "a paid VM", source: "agent" }], finishedAt: T0 - 3000 }),
      job({ id: "empty-question", endedBlocked: true, decision: { at: T0, questions: [] }, finishedAt: T0 - 2000 }),
      job({ id: "asks", endedBlocked: true, decision: DECISION, createdAt: T0 - 1800_000, finishedAt: T0 - 1000 }),
    ];
    const ny = await f.engine.needsYou();
    assert.deepEqual(ny.reviews.map((r) => r.jobId), ["asks"]);
    assert.equal(ny.count, 1);
    assert.equal((await f.engine.fleet()).rows[0].cells[SITE].detail, "Needs a decision", "the newest of the three is the one that asks");
    assert.equal((await f.engine.fleetTasks()).ended.find((e) => e.jobId === "no-question").sentence, "It stopped to ask for a decision.");
  } finally {
    await f.cleanup();
  }
});

test("the topics' open-decision test answers exactly as Needs you does, before and after the task is marked Done", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [
      job({ id: "no-question", endedBlocked: true, decision: undefined, finishedAt: T0 - 3000 }),
      job({ id: "asks", endedBlocked: true, decision: DECISION, createdAt: T0 - 1800_000, finishedAt: T0 - 1000 }),
    ];
    const open = async () => {
      const test = await f.engine.openDecisionTest();
      return f.w.jobs.filter((j) => test(j)).map((j) => j.id);
    };
    assert.deepEqual(await open(), ["asks"]);
    assert.deepEqual((await f.engine.needsYou()).reviews.map((r) => r.jobId), await open());
    await f.engine.reviewDone("asks");
    assert.deepEqual(await open(), [], "marked Done in Needs you: not a decision any more");
    assert.deepEqual((await f.engine.needsYou()).reviews.map((r) => r.jobId), await open());
  } finally {
    await f.cleanup();
  }
});

test("needs you: a decision item carries the question itself — text, options with their descriptions, multiple — not only the task's report", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [job({ id: "asks", endedBlocked: true, decision: { ...DECISION, formID: "form_x", extra: "dropped" }, result: "I stopped before shipping." })];
    const [r] = (await f.engine.needsYou()).reviews;
    assert.deepEqual(r.decision, { questions: DECISION.questions });
    assert.equal(r.resultText, "I stopped before shipping.");
  } finally {
    await f.cleanup();
  }
});

test("needs you (P1): the list never depends on git, so a failing branch check cannot touch it", async () => {
  const f = await fixture({ extra: { branchState: async () => { throw new Error("git exploded"); } } });
  try {
    await f.engine.init();
    f.w.jobs = [job({ id: "mine", filesChanged: 3, branch: "b/mine" }), job({ id: "blocked", endedBlocked: true, decision: DECISION })];
    assert.deepEqual((await f.engine.needsYou()).reviews.map((r) => r.jobId), ["blocked"]);
  } finally {
    await f.cleanup();
  }
});

// ---- the branch verdict is remembered and asked in the background (the box's main thread spent a fifth of its time in git for it) ----

const endedAt = (i) => ({ finishedAt: T0 - (i + 1) * 3_600_000, createdAt: T0 - (i + 2) * 3_600_000 });
const inProject = async (f) => Object.fromEntries((await f.engine.projectRecentEnded(SITE)).map((e) => [e.id, e.inProject]));
const gated = (w, state = (i) => w.branches[i.branch] ?? "unmerged") => {
  let release;
  w.branchGate = new Promise((r) => (release = r));
  w.branchState = state;
  return () => release();
};

test("branch verdicts: a page never waits for git — it answers with what is known, the check runs in the background, and the page is told to re-read", async () => {
  const hints = [];
  const f = await fixture({ extra: { onFleetChanged: () => hints.push(Date.now()) } });
  try {
    await f.engine.init();
    f.w.branches = { "b/a": "landed" };
    f.w.jobs = [job({ id: "a", filesChanged: 2, branch: "b/a", ...endedAt(0) })];
    const release = gated(f.w);
    hints.length = 0;
    const first = await Promise.race([inProject(f), new Promise((r) => setTimeout(() => r("waited for git"), 1000))]);
    assert.deepEqual(first, { a: "unknown" }, "git has not answered: nothing is claimed, and the read did not wait for it");
    assert.equal(hints.length, 0, "nothing changed yet");
    release();
    await f.engine.branchChecksIdle();
    assert.equal(hints.length, 1, "the verdict changed what the page shows: the Fleet hint tells it to re-read");
    assert.deepEqual(await inProject(f), { a: "yes" });
  } finally {
    await f.cleanup();
  }
});

test("branch verdicts: landed is remembered for good — git is never asked about that branch again", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.branches = { "b/a": "landed" };
    f.w.jobs = [job({ id: "a", filesChanged: 2, branch: "b/a", ...endedAt(0) })];
    await inProject(f);
    await f.engine.branchChecksIdle();
    assert.equal(f.w.branchCalls.length, 1);
    f.w.branches = { "b/a": "unmerged" }; // a branch never un-lands: whatever git would say now is not asked
    for (const days of [0, 1, 3, 6]) { // (the list shows the last 7 days)
      f.w.clock = T0 + days * DAY;
      assert.deepEqual(await inProject(f), { a: "yes" });
      await f.engine.branchChecksIdle();
    }
    assert.equal(f.w.branchCalls.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("branch verdicts: unmerged is asked again only after minutes (and the old answer is served meanwhile); a failed check is retried after a minute", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [job({ id: "m", filesChanged: 2, branch: "b/m", ...endedAt(0) }), job({ id: "u", filesChanged: 2, branch: "b/u", ...endedAt(1) })];
    f.w.branches = { "b/u": "unknown" };
    await inProject(f);
    await f.engine.branchChecksIdle();
    assert.equal(f.w.branchCalls.length, 2);
    const calls = (branch) => f.w.branchCalls.filter((c) => c.branch === branch).length;
    f.w.clock = T0 + 30_000; // the old rule asked again after 30 s
    assert.deepEqual(await inProject(f), { m: "no", u: "unknown" });
    await f.engine.branchChecksIdle();
    assert.equal(calls("b/m"), 1, "unmerged: not asked again after 30 s");
    assert.equal(calls("b/u"), 1, "unknown: not retried after 30 s");
    f.w.clock = T0 + 90_000;
    await inProject(f);
    await f.engine.branchChecksIdle();
    assert.equal(calls("b/m"), 1, "unmerged: not asked again after 90 s");
    assert.equal(calls("b/u"), 2, "unknown: retried after a minute");
    f.w.clock = T0 + 6 * 60_000;
    f.w.branches = { "b/m": "landed", "b/u": "unknown" }; // somebody merged it
    assert.deepEqual(await inProject(f), { m: "no", u: "unknown" }, "the old answer is served while the new one is asked");
    await f.engine.branchChecksIdle();
    assert.equal(calls("b/m"), 2);
    assert.deepEqual(await inProject(f), { m: "yes", u: "unknown" });
  } finally {
    await f.cleanup();
  }
});

test("branch verdicts: an unmerged branch whose tips have not moved costs one git call per recheck; a moved tip runs the full check", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [job({ id: "m", filesChanged: 2, branch: "b/m", ...endedAt(0) })];
    f.w.tips = { "b/m": "tips-1" };
    const settle = async (at) => { f.w.clock = T0 + at; const v = await inProject(f); await f.engine.branchChecksIdle(); return v; };
    await settle(0);
    assert.deepEqual([f.w.branchCalls.length, f.w.tipCalls.length], [1, 1], "the first answer is a full check");
    assert.deepEqual(await settle(6 * 60_000), { m: "no" });
    assert.deepEqual([f.w.branchCalls.length, f.w.tipCalls.length], [1, 2], "five minutes on, same tips: the tips are read, the full check is not run");
    await settle(7 * 60_000);
    assert.deepEqual([f.w.branchCalls.length, f.w.tipCalls.length], [1, 2], "the recheck clock restarted at the tip read");
    f.w.tips = { "b/m": "tips-2" }; // a commit on the branch, or a new tip of the default branch
    f.w.branches = { "b/m": "landed" };
    await settle(12 * 60_000);
    assert.deepEqual([f.w.branchCalls.length, f.w.tipCalls.length], [2, 3], "a moved tip: the full check runs");
    assert.deepEqual(await inProject(f), { m: "yes" });
  } finally {
    await f.cleanup();
  }
});

test("branch verdicts: at most two git checks run at a time, however many branches a page asks about", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = Array.from({ length: 7 }, (_, i) => job({ id: `j${i}`, filesChanged: 2, branch: `b/j${i}`, ...endedAt(i) }));
    let running = 0;
    let peak = 0;
    const release = gated(f.w, async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return "unmerged";
    });
    await inProject(f);
    release();
    await f.engine.branchChecksIdle();
    assert.equal(f.w.branchCalls.length, 7, "every branch was checked");
    assert.equal(peak, 2, "…two at a time");
    assert.ok(Object.values(await inProject(f)).every((v) => v === "no"));
  } finally {
    await f.cleanup();
  }
});

test("fleet (P1): a cell says needs-you for exactly what Needs you lists — a decision; finished work is done, merged or not", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.dirs["/repo/other"] = "other-cccccccccc";
    f.w.registry.push({ slug: "other-cccccccccc", displayName: "Other" });
    f.w.branches = { "b/landed": "landed" };
    f.w.jobs = [
      job({ id: "handed", requestedBy: "manta", filesChanged: 5, branch: "b/handed" }),
      job({ id: "blocked", parentDirectory: "/repo/api", endedBlocked: true, decision: DECISION, requestedBy: "manta", filesChanged: 0 }),
      job({ id: "landed", parentDirectory: "/repo/other", filesChanged: 2, branch: "b/landed" }),
    ];
    const cells = (await f.engine.fleet()).rows[0].cells;
    assert.equal(cells[SITE].state, "done");
    assert.equal(cells[SITE].detail, "5 files changed");
    assert.equal(cells[API].state, "needs-you");
    assert.equal(cells[API].detail, "Needs a decision");
    assert.equal(cells["other-cccccccccc"].state, "done");
  } finally {
    await f.cleanup();
  }
});

test("fleet recap (P1): Manta-handed tasks are one line per agent, a user's failure gets its own line with a way to open it, and handed branches still unmerged are counted", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.branches = { "b/h2": "landed" };
    const at = { createdAt: T0 - 7200_000 };
    f.w.jobs = [
      job({ id: "h1", requestedBy: "manta", filesChanged: 2, branch: "b/h1", ...at, finishedAt: T0 - 7000_000 }),
      job({ id: "h2", requestedBy: "manta", filesChanged: 2, branch: "b/h2", ...at, finishedAt: T0 - 7000_000 }),
      job({ id: "h3", requestedBy: "manta", filesChanged: 0, ...at, finishedAt: T0 - 7000_000 }),
      job({ id: "mine", filesChanged: 0, ...at, finishedAt: T0 - 6900_000 }),
      job({ id: "hf", requestedBy: "manta", status: "failed", error: "x", ...at, finishedAt: T0 - 6800_000 }),
      job({ id: "mf", name: "ship it", status: "failed", error: "x", ...at, finishedAt: T0 - 6700_000 }),
    ];
    await f.engine.fleet(); // git is asked in the background: the first read has no verdicts yet
    await f.engine.branchChecksIdle();
    const recap = (await f.engine.fleet()).recap;
    assert.deepEqual(recap.lines, [
      "Manta handed 4 requests to agents",
      "Dev finished 1 task in Site",
      "Dev finished 3 tasks Manta handed off",
      "Dev failed 1 task",
      "Dev failed “ship it”",
      "1 branch from a Manta-handed task still unmerged",
    ]);
    assert.deepEqual(recap.links, [{ line: 4, jobId: "mf" }]);
  } finally {
    await f.cleanup();
  }
});

test("fleetTasks (agents:tasks): in-progress and paused tasks, today's ended ones with a sentence, the project name, and the box-full flag", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.branches = { "b/landed": "landed" };
    const today = new Date(T0);
    today.setHours(0, 0, 0, 0);
    f.w.jobs = [
      job({ id: "run", status: "running", finishedAt: null, startedAt: T0 - 600_000, branch: "agent/dev/run" }),
      job({ id: "pz", status: "paused", finishedAt: null, pausedAt: T0 - 3600_000, parentDirectory: "/repo/api" }),
      job({ id: "fin", filesChanged: 2, branch: "b/landed", finishedAt: T0 - 1000 }),
      job({ id: "blocked", endedBlocked: true, decision: DECISION, finishedAt: T0 - 2000 }),
      job({ id: "yday", finishedAt: today.getTime() - 1000 }),
      job({ id: "nonspec", specialist: false, status: "running", finishedAt: null }),
      job({ id: "other", specialist: false, status: "running", finishedAt: null, origin: "delegate" }),
    ];
    await f.putChanges([change({ id: "pr1", state: "pending", needsClick: true, reason: "ask", releasedAt: T0 - 1000, createdAt: T0 - 1000, decidedAt: null, origin: { kind: "job", jobId: "fin", rootJobId: "fin", attempt: 1 } })]);
    const t = await f.engine.fleetTasks();
    assert.deepEqual(t.running.map((r) => [r.jobId, r.status, r.projectName]), [["run", "in-progress", "Site"], ["pz", "paused-by-you", "API"]]);
    // a pending proposal of the task wins the sentence over the landed branch
    assert.deepEqual(t.ended.map((e) => [e.jobId, e.outcome]), [["fin", "done"], ["blocked", "didnt-finish"]]);
    assert.equal(t.ended[0].sentence, "It suggests a change that needs your approval.");
    assert.equal(t.ended[1].sentence, "It stopped to ask for your decision. It's in Needs you.");
    assert.equal(t.full, false);
    assert.ok(t.cap >= 1);
    // the landed branch is the sentence once nothing is waiting (git answers in the background: the first read above asked)
    await f.putChanges([]);
    await f.engine.branchChecksIdle();
    assert.equal((await f.engine.fleetTasks()).ended[0].sentence, "Its changes are in the project.");
    // after Done, the decision no longer says it is in Needs you
    await f.engine.reviewDone("blocked");
    assert.equal((await f.engine.fleetTasks()).ended[1].sentence, "It stopped to ask for a decision.");
    // box full: every kind of running job counts
    f.w.jobs.push(...Array.from({ length: 12 }, (_, i) => job({ id: `bg${i}`, specialist: false, status: "running", finishedAt: null })));
    assert.equal((await f.engine.fleetTasks()).full, true);
  } finally {
    await f.cleanup();
  }
});

test("fleetTasks (Projects overview): `projects` lists the projects with something to show, with the stored summary state and the last ended task; a decision-only project is listed; a hung or broken writer changes nothing", async () => {
  const summary = { state: "ready", text: "The site is moving.", writtenAt: T0 - 60_000, phrases: { run: "Doing a thing" } };
  const f = await fixture({ extra: { projectSummaries: { viewAll: async () => ({ "site-aaaaaaaaaa": summary }) } } });
  try {
    await f.engine.init();
    const DAYS = 86_400_000;
    f.w.jobs = [
      job({ id: "run", status: "running", finishedAt: null, startedAt: T0 - 600_000 }),
      job({ id: "recent", title: "Fix page numbers", parentDirectory: "/repo/site", createdAt: T0 - 3 * DAYS - 3600_000, startedAt: T0 - 3 * DAYS - 3600_000, finishedAt: T0 - 3 * DAYS }),
      job({ id: "blocked", parentDirectory: "/repo/api", endedBlocked: true, decision: DECISION, createdAt: T0 - 10 * DAYS - 3600_000, startedAt: T0 - 10 * DAYS - 3600_000, finishedAt: T0 - 10 * DAYS }),
    ];
    const t = await f.engine.fleetTasks();
    const byslug = Object.fromEntries(t.projects.map((p) => [p.slug, p]));
    assert.deepEqual(Object.keys(byslug).sort(), ["api-bbbbbbbbbb", "site-aaaaaaaaaa"]);
    assert.deepEqual(byslug["site-aaaaaaaaaa"].summary, summary);
    assert.equal(byslug["site-aaaaaaaaaa"].activeWithin7d, true);
    assert.equal(byslug["site-aaaaaaaaaa"].lastEnded.endedAt, T0 - 3 * DAYS);
    assert.equal(byslug["api-bbbbbbbbbb"].summary, null);
    assert.equal(byslug["api-bbbbbbbbbb"].activeWithin7d, false, "listed only because its decision is still open");
    assert.equal(byslug["api-bbbbbbbbbb"].lastEnded, null);
    // once the decision is reviewed the project has nothing to show any more
    await f.engine.reviewDone("blocked");
    assert.deepEqual((await f.engine.fleetTasks()).projects.map((p) => p.slug), ["site-aaaaaaaaaa"]);
    // a task that only reported "blocked" (no question put to the user) is not a decision, so it does not list its project either
    f.w.jobs.push(job({ id: "bare", parentDirectory: "/repo/api", endedBlocked: true, createdAt: T0 - 10 * DAYS - 3600_000, startedAt: T0 - 10 * DAYS - 3600_000, finishedAt: T0 - 10 * DAYS }));
    assert.deepEqual((await f.engine.fleetTasks()).projects.map((p) => p.slug), ["site-aaaaaaaaaa"]);
  } finally {
    await f.cleanup();
  }
  const broken = await fixture({ extra: { projectSummaries: { viewAll: async () => { throw new Error("disk"); } } } });
  try {
    await broken.engine.init();
    broken.w.jobs = [job({ id: "run", status: "running", finishedAt: null, startedAt: T0 - 600_000 })];
    const t = await broken.engine.fleetTasks();
    assert.equal(t.projects[0].summary, null);
    assert.equal(t.running.length, 1, "the rows never wait on the writer");
  } finally {
    await broken.cleanup();
  }
});

test("projectRecentEnded: the project's tasks that ended in the last 7 days, newest first, at most 15, each with its outcome and sentence", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const DAYS = 86_400_000;
    f.w.jobs = [
      ...Array.from({ length: 17 }, (_, i) => job({ id: `e${i}`, finishedAt: T0 - (i + 1) * 3_600_000, createdAt: T0 - (i + 2) * 3_600_000 })),
      job({ id: "old", finishedAt: T0 - 8 * DAYS, createdAt: T0 - 8 * DAYS - 3600_000 }),
      job({ id: "other", parentDirectory: "/repo/api", finishedAt: T0 - 3_600_000 }),
    ];
    const list = await f.engine.projectRecentEnded("site-aaaaaaaaaa");
    assert.equal(list.length, 15);
    assert.deepEqual(list.slice(0, 2).map((e) => e.id), ["e0", "e1"]);
    assert.deepEqual(Object.keys(list[0]).sort(), ["endedAt", "id", "inProject", "outcome", "sentence", "title"]);
    assert.equal(list[0].outcome, "done");
  } finally {
    await f.cleanup();
  }
});

test("projectRecentEnded (§13.2): each ended task says whether its changes are in the project — yes for a landed branch of a done task, no for an unmerged one, unknown otherwise (no branch work, anything not done)", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.branches = { "b/landed": "landed", "b/unknown": "unknown" };
    const at = (i) => ({ finishedAt: T0 - (i + 1) * 3_600_000, createdAt: T0 - (i + 2) * 3_600_000 });
    f.w.jobs = [
      job({ id: "landed", filesChanged: 2, branch: "b/landed", ...at(0) }),
      job({ id: "unmerged", filesChanged: 2, branch: "b/unmerged", ...at(1) }),
      job({ id: "unclear", filesChanged: 2, branch: "b/unknown", ...at(2) }),
      job({ id: "report", filesChanged: 0, ...at(3) }),
      job({ id: "failed", status: "failed", error: "x", filesChanged: 2, branch: "b/landed", ...at(4) }),
    ];
    await f.engine.projectRecentEnded("site-aaaaaaaaaa"); // git is asked in the background: the first read has no verdicts yet
    await f.engine.branchChecksIdle();
    const by = Object.fromEntries((await f.engine.projectRecentEnded("site-aaaaaaaaaa")).map((e) => [e.id, e.inProject]));
    assert.deepEqual(by, { landed: "yes", unmerged: "no", unclear: "unknown", report: "unknown", failed: "unknown" });
  } finally {
    await f.cleanup();
  }
});

// ---- scheduled work as the writer's context (§13.2, §13.4) ----
const sched = (over = {}) => ({
  routines: [
    { id: "rt1", name: "Weekly dependency check", cron: "0 9 * * 5", directory: "/repo/site", nextAt: T0 + 3_600_000, lastRun: { id: "run1", status: "done", title: "Two packages are out of date" } },
    { id: "rt2", name: "API audit", cron: "0 2 * * *", directory: "/repo/api", nextAt: T0 + 7_200_000, lastRun: null },
    { id: "rt3", name: "Somewhere else", cron: "0 2 * * *", directory: "/elsewhere", nextAt: null, lastRun: null },
  ],
  followups: [{ id: "fu1", label: "Check the audio test", chat: "Site chat", cron: "0 17 * * *", recurring: false, sessionID: "ses_a", directory: "/repo/site", nextAt: T0 + 1_800_000 }],
  ...over,
});

test("scheduledByProject: the enabled routines and scheduled tasks by the project owning their folder; a folder in no project is left out; a failing read is nothing, never an error", async () => {
  const f = await fixture({ extra: { scheduledWork: async () => sched() } });
  try {
    await f.engine.init();
    const by = await f.engine.scheduledByProject();
    assert.deepEqual(Object.keys(by).sort(), ["api-bbbbbbbbbb", "site-aaaaaaaaaa"]);
    assert.equal(by["site-aaaaaaaaaa"].name, "Site");
    assert.deepEqual(by["site-aaaaaaaaaa"].routines.map((r) => r.id), ["rt1"]);
    assert.deepEqual(by["site-aaaaaaaaaa"].followups.map((x) => [x.id, x.chat, x.recurring]), [["fu1", "Site chat", false]]);
    assert.deepEqual(by["api-bbbbbbbbbb"].routines.map((r) => r.id), ["rt2"]);
    assert.deepEqual(by["api-bbbbbbbbbb"].followups, []);
    assert.equal("directory" in by["site-aaaaaaaaaa"].routines[0], false, "the writer is told no folders");
  } finally {
    await f.cleanup();
  }
  const broken = await fixture({ extra: { scheduledWork: async () => { throw new Error("routines are down"); } } });
  try {
    await broken.engine.init();
    assert.deepEqual(await broken.engine.scheduledByProject(), {});
  } finally {
    await broken.cleanup();
  }
  const none = await fixture();
  try {
    await none.engine.init();
    assert.deepEqual(await none.engine.scheduledByProject(), {}, "an engine built without the reader");
  } finally {
    await none.cleanup();
  }
});

test("fleetTasks (AC-41): a project whose only activity is an enabled routine or scheduled task is listed with `scheduled: true` and activeWithin7d false; one with none is not listed; a running project with scheduled work carries the flag too", async () => {
  const work = { current: sched() };
  const f = await fixture({ extra: { scheduledWork: async () => work.current } });
  try {
    await f.engine.init();
    f.w.jobs = [job({ id: "run", status: "running", finishedAt: null, startedAt: T0 - 600_000, parentDirectory: "/repo/api" })];
    const by = Object.fromEntries((await f.engine.fleetTasks()).projects.map((p) => [p.slug, p]));
    assert.deepEqual(Object.keys(by).sort(), ["api-bbbbbbbbbb", "site-aaaaaaaaaa"]);
    assert.deepEqual({ scheduled: by["site-aaaaaaaaaa"].scheduled, active: by["site-aaaaaaaaaa"].activeWithin7d, name: by["site-aaaaaaaaaa"].name }, { scheduled: true, active: false, name: "Site" });
    assert.equal(by["api-bbbbbbbbbb"].scheduled, true, "running and scheduled");
    // every routine and task disabled or gone: the project with only that is no longer listed, and the other has no flag
    work.current = { routines: [], followups: [] };
    const after = Object.fromEntries((await f.engine.fleetTasks()).projects.map((p) => [p.slug, p]));
    assert.deepEqual(Object.keys(after), ["api-bbbbbbbbbb"]);
    assert.equal(after["api-bbbbbbbbbb"].scheduled, false);
  } finally {
    await f.cleanup();
  }
});

test("fleetTasks with the box's session tree: a running chat is a row, the specialist job started from it is its own row, each line comes from the reader", async () => {
  const tree = [
    {
      key: "ses_chat",
      sessionId: "ses_chat",
      kind: "window",
      windowIndex: 2,
      title: "Fleet: one row per session",
      job: null,
      outside: false,
      children: [{ key: "ses_run", sessionId: "ses_run", kind: "virtual", windowIndex: null, title: "Session", job: { id: "run", status: "running", origin: "delegate" }, outside: false, children: [] }],
    },
  ];
  const asked = [];
  const f = await fixture({
    extra: {
      fleetSessions: () => ({
        projects: [{ tmuxSession: "manta", defaultCwd: "/repo/site", windows: [{ index: 2, name: "Fleet: one row per session", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_chat" }], tree }],
        statusOf: (sid) => (sid === "ses_chat" || sid === "ses_run" ? { running: true, busy: true, startedAt: T0 - 60_000 } : {}),
      }),
      sessionLines: { read: async (targets) => (asked.push(targets.map((t) => t.sessionId).sort()), Object.fromEntries(targets.map((t) => [t.sessionId, `doing ${t.sessionId}`]))) },
    },
  });
  try {
    await f.engine.init();
    f.w.jobs = [job({ id: "run", status: "running", finishedAt: null, childSessionID: "ses_run", parentSessionID: "ses_chat", title: "Build the Fleet fixes" })];
    const t = await f.engine.fleetTasks();
    assert.equal(t.running.length, 2);
    const row = t.running.find((r) => r.kind === "chat");
    assert.deepEqual([row.kind, row.key, row.title, row.oneLiner, row.agentSlug, row.projectName], ["chat", "ses_chat", "Fleet: one row per session", "doing ses_chat", "manta", "Site"]);
    assert.deepEqual(row.subs, [], "the job is a row of its own, not a sub");
    const task = t.running.find((r) => r.kind === "task");
    assert.deepEqual([task.jobId, task.title, task.oneLiner, task.sessionId, task.status], ["run", "Build the Fleet fixes", "doing ses_run", "ses_run", "in-progress"]);
    assert.deepEqual(asked, [["ses_chat", "ses_run"]], "the lines are read once, for the rows that exist");
  } finally {
    await f.cleanup();
  }
});

test("fleetTasks: a row whose session is a routine run starts when that run did; a busy chat the box has no start for has none (null, never 0)", async () => {
  const tree = [
    { key: "ses_run", sessionId: "ses_run", kind: "virtual", windowIndex: null, title: "Routine · Daily ronda pulse", job: null, outside: false, children: [] },
    { key: "ses_chat", sessionId: "ses_chat", kind: "window", windowIndex: 2, title: "Pilot1 step 3", job: null, outside: false, children: [] },
  ];
  const f = await fixture({
    extra: {
      fleetSessions: () => ({
        projects: [{ tmuxSession: "manta", defaultCwd: "/repo/site", windows: [{ index: 2, name: "Pilot1 step 3", paneCurrentPath: "/repo/site", opencodeSessionId: "ses_chat" }], tree }],
        statusOf: () => ({ running: true, busy: true }),
      }),
      routines: { liveRunStarts: async () => ({ ses_run: T0 - 7 * 60_000 }), get: async () => { throw new Error("unused"); }, update: async () => ({}), createInternal: async () => ({ id: "rt" }), remove: async () => ({ deleted: true }) },
    },
  });
  try {
    await f.engine.init();
    const t = await f.engine.fleetTasks();
    const by = Object.fromEntries(t.running.map((r) => [r.sessionId, r.startedAt]));
    assert.deepEqual(by, { ses_run: T0 - 7 * 60_000, ses_chat: null });
  } finally {
    await f.cleanup();
  }
});

test("fleetTasks: an unreadable session tree gives job rows, never an error", async () => {
  const f = await fixture({ extra: { fleetSessions: () => { throw new Error("tree is cold"); }, sessionLines: { read: async () => { throw new Error("nope"); } } } });
  try {
    await f.engine.init();
    f.w.jobs = [job({ id: "run", status: "running", finishedAt: null })];
    const t = await f.engine.fleetTasks();
    assert.deepEqual(t.running.map((r) => [r.kind, r.jobId]), [["task", "run"]]);
  } finally {
    await f.cleanup();
  }
});

test("opening a task's session counts as looking at it: every round of the task leaves Needs you, and only specialist tasks are recorded", async () => {
  const told = [];
  const f = await fixture({ extra: { onReviewed: (ids) => told.push(ids) } });
  try {
    await f.engine.init();
    f.w.jobs = [
      job({ id: "a1", rootJobId: "a1", endedBlocked: true, decision: DECISION, finishedAt: T0 - 9000, supersededBy: "a2" }),
      job({ id: "a2", rootJobId: "a1", continues: "a1", endedBlocked: true, decision: DECISION, finishedAt: T0 - 1000 }),
      job({ id: "z", endedBlocked: true, decision: DECISION }),
      job({ id: "plain", specialist: false }),
    ];
    assert.deepEqual((await f.engine.needsYou()).reviews.map((r) => r.jobId).sort(), ["a2", "z"]);
    assert.deepEqual(await f.engine.openedTask("a1"), { ok: true });
    assert.deepEqual((await f.engine.needsYou()).reviews.map((r) => r.jobId), ["z"]);
    await f.engine.openedTask("plain");
    await f.engine.openedTask("nope");
    await f.engine.openedTask("");
    const reviewed = JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8")).reviewed;
    assert.deepEqual([...reviewed].sort(), ["a1", "a2"]);
    assert.deepEqual(told, [["a1", "a2"]], "the decisions' context text is settled once, when the rounds were first looked at");
    await f.engine.reviewDone("z");
    assert.deepEqual(told.at(-1), ["z"], "marked Done: settled too");
  } finally {
    await f.cleanup();
  }
});

test("branch state: a squash check git didn't answer (too slow) is unknown, never unmerged (#60)", async () => {
  const { execFileSync } = await import("node:child_process");
  const { chmod } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "branch-slow-"));
  const bin = await mkdtemp(join(tmpdir(), "branch-slow-bin-"));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
  const realGit = execFileSync("which", ["git"]).toString().trim();
  const oldPath = process.env.PATH;
  try {
    git("init", "-q", "-b", "main");
    await writeFile(join(dir, "a.txt"), "1");
    git("add", ".");
    git("commit", "-qm", "one");
    git("checkout", "-qb", "feat/work");
    await writeFile(join(dir, "b.txt"), "2");
    git("add", ".");
    git("commit", "-qm", "two");
    git("checkout", "-q", "main");
    const { defaultBranchState } = await import("./agents.mjs");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/work" }), "unmerged", "git answers: not landed");
    // a git that hangs on `cherry` (the last step of the squash check): the call times out and gives no answer
    await writeFile(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = cherry ] && exec sleep 30; done\nexec ${realGit} "$@"\n`);
    await chmod(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${oldPath}`;
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/work" }), "unknown", "no answer from git is not a \"no\"");
  } finally {
    process.env.PATH = oldPath;
    await rm(dir, { recursive: true, force: true });
    await rm(bin, { recursive: true, force: true });
  }
});

test("branch state: every git call of the squash check is hardened (#227)", async () => {
  const { execFileSync } = await import("node:child_process");
  const { chmod } = await import("node:fs/promises");
  const { HARDENED_GIT_CONFIG } = await import("./gitHardening.mjs");
  const dir = await mkdtemp(join(tmpdir(), "branch-hardened-"));
  const bin = await mkdtemp(join(tmpdir(), "branch-hardened-bin-"));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe", encoding: "utf8" }).trim();
  const commit = async (file, msg) => {
    await writeFile(join(dir, file), msg);
    git("add", ".");
    git("commit", "-qm", msg);
  };
  const realGit = execFileSync("which", ["git"]).toString().trim();
  const oldPath = process.env.PATH;
  try {
    git("init", "-q", "-b", "main");
    await commit("a.txt", "one");
    git("checkout", "-qb", "feat/work");
    await commit("b.txt", "two");
    const tip = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    git("merge", "--squash", "feat/work");
    git("commit", "-qm", "squash");
    const { squashLanded } = await import("./agents.mjs");
    // a git that writes down each argv it is started with, then runs the real one
    const log = join(bin, "argv.log");
    await writeFile(join(bin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\nexec ${realGit} "$@"\n`);
    await chmod(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${oldPath}`;
    assert.equal(await squashLanded(dir, tip, "main"), true);
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    assert.equal(calls.length, 4, "merge-base, rev-parse, commit-tree, cherry");
    for (const call of calls) assert.ok(call.startsWith(`${HARDENED_GIT_CONFIG.join(" ")} -C ${dir} `), call);
  } finally {
    process.env.PATH = oldPath;
    await rm(dir, { recursive: true, force: true });
    await rm(bin, { recursive: true, force: true });
  }
});

test("branch state: the real check says landed (merged into HEAD, or gone), unmerged, or unknown", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "branch-state-"));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
  try {
    git("init", "-q", "-b", "main");
    await writeFile(join(dir, "a.txt"), "1");
    git("add", ".");
    git("commit", "-qm", "one");
    git("checkout", "-qb", "feat/unmerged");
    await writeFile(join(dir, "b.txt"), "2");
    git("add", ".");
    git("commit", "-qm", "two");
    git("checkout", "-q", "main");
    git("branch", "feat/merged");
    const { defaultBranchState } = await import("./agents.mjs");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/unmerged" }), "unmerged");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/merged" }), "landed", "its tip is already in HEAD");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/deleted" }), "landed", "a branch that is gone");
    git("merge", "-q", "--no-ff", "-m", "merge", "feat/unmerged");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/unmerged" }), "landed");
    assert.equal(await defaultBranchState({ directory: join(dir, "nowhere"), branch: "x" }), "unknown", "not a repository: no verdict");
    assert.equal(await defaultBranchState({ directory: dir, branch: "--evil" }), "unknown", "never an option to git");
    assert.equal(await defaultBranchState({ directory: "", branch: "x" }), "unknown");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("questions: answer and dismiss pass the task questions' result through; a refusal is thrown as a sentence", async () => {
  const f = await fixture({ extra: undefined });
  try {
    await f.engine.init();
    const ok = await f.engine.questionAnswer({ id: "tq_1", answers: [["Yes"]] });
    assert.deepEqual(ok, { id: "tq_1", answers: [["Yes"]] });
    assert.deepEqual(await f.engine.questionDismiss({ id: "tq_1" }), { id: "tq_1" });
  } finally {
    await f.cleanup();
  }
  const g = await fixture({ extra: { taskQuestions: { hasOpen: () => false, openCountFor: () => 0, listOpen: async () => [], answer: async () => ({ ok: false, error: "Already sending your answer" }), dismiss: async () => ({ ok: false, error: "That question no longer exists." }) } } });
  try {
    await g.engine.init();
    await assert.rejects(g.engine.questionAnswer({ id: "tq_1", answers: [["a"]] }), (e) => e instanceof AgentError && /Already sending/.test(e.message) && e.rpcStatus === 400);
    await assert.rejects(g.engine.questionDismiss({ id: "tq_1" }), /no longer exists/);
  } finally {
    await g.cleanup();
  }
});

test("questions: the read passes the id to the task questions; an unwired box is a refusal, never 'no such question'", async () => {
  const read = async (id) => ({ question: { id }, closed: null });
  const f = await fixture({ extra: { taskQuestions: { hasOpen: () => false, openCountFor: () => 0, listOpen: async () => [], read } } });
  try {
    await f.engine.init();
    assert.deepEqual(await f.engine.questionRead({ id: "tq_1" }), { question: { id: "tq_1" }, closed: null });
  } finally {
    await f.cleanup();
  }
  const g = await fixture({ extra: { taskQuestions: null } });
  try {
    await g.engine.init();
    await assert.rejects(g.engine.questionRead({ id: "tq_1" }), (e) => e instanceof AgentError);
  } finally {
    await g.cleanup();
  }
});

// ---------------------------------------------------------------------------
// the profile (§2.2) and a task's research (§6.5)
// ---------------------------------------------------------------------------

const entry = (over = {}) => ({ id: "rl_1", topic: "Pricing pages", sourceCount: 4, ageDays: 3, status: "fresh", thin: false, ...over });

test("profile: who built it, when it last changed, and the research its applied changes rest on, resolved live (missing entries say so)", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await f.engine.seatAdd({ slug: "dev", project: SITE, brief: "b" });
    f.w.library = [entry(), entry({ id: "rl_2", topic: "Old topic", status: "stale", thin: true, sourceCount: 1, ageDays: 120 })];
    await f.putChanges([
      change({ id: "c1", kind: "create", before: null, state: "applied", origin: { kind: "job", jobId: "j", rootJobId: "j", attempt: 1 }, decidedAt: T0 - 9 * DAY, basis: [{ id: "rl_1", topic: "Pricing pages", sourceCount: 4, ageDays: 3 }] }),
      change({ id: "c2", state: "applied", decidedAt: T0 - 2 * DAY, basis: [{ id: "rl_2", topic: "Old topic", sourceCount: 1, ageDays: 120 }, { id: "rl_gone", topic: "Deleted topic", sourceCount: 3, ageDays: 5 }] }),
      change({ id: "c3", state: "discarded", decidedAt: T0 - DAY, basis: [{ id: "rl_x", topic: "Not applied", sourceCount: 3, ageDays: 1 }] }),
    ]);
    const p = await f.engine.profile("dev");
    assert.equal(p.info.slug, "dev");
    assert.equal(p.builtBy, "built-in");
    assert.equal(p.lastChangedAt, T0 - 2 * DAY);
    assert.deepEqual(p.research.map((r) => [r.id, r.status, r.thin]), [["rl_2", "stale", true], ["rl_gone", "missing", false], ["rl_1", "fresh", false]]);
    assert.deepEqual(p.research.find((r) => r.id === "rl_1"), { id: "rl_1", topic: "Pricing pages", sourceCount: 4, ageDays: 3, status: "fresh", thin: false });
    assert.deepEqual(p.research.find((r) => r.id === "rl_gone"), { id: "rl_gone", topic: "Deleted topic", sourceCount: null, ageDays: null, status: "missing", thin: false });
    await assert.rejects(f.engine.profile("ghost"), /No agent named @ghost/);
    // who built a made agent: a job → the Architect; a chat → Manta; otherwise the user
    await mkdir(join(f.root, "scout"));
    await writeFile(join(f.root, "scout", "agent.md"), "---\nname: Scout\ndescription: Looks things up.\nisolation: none\n---\nScout.\n");
    await mkdir(join(f.root, "chatty"));
    await writeFile(join(f.root, "chatty", "agent.md"), "---\nname: Chatty\ndescription: Talks.\nisolation: none\n---\nChat.\n");
    await mkdir(join(f.root, "handmade"));
    await writeFile(join(f.root, "handmade", "agent.md"), "---\nname: Hand\ndescription: By hand.\nisolation: none\n---\nHand.\n");
    await f.putChanges([
      change({ id: "s1", slug: "scout", agentName: "Scout", kind: "create", before: null, origin: { kind: "job", jobId: "j", rootJobId: "j", attempt: 1 } }),
      change({ id: "s2", slug: "chatty", agentName: "Chatty", kind: "create", before: null, origin: { kind: "chat" } }),
    ]);
    assert.equal((await f.engine.profile("scout")).builtBy, "architect");
    assert.equal((await f.engine.profile("chatty")).builtBy, "manta");
    assert.equal((await f.engine.profile("handmade")).builtBy, "user");
  } finally {
    await f.cleanup();
  }
});

test("profile researchLine: the enabled sources in priority order (private marked) and the library size with what this agent saved; every agent gets the same sources", async () => {
  const rows = [
    { id: "bookface", name: "Bookface (YC) search", private: true, enabled: true },
    { id: "web", name: "Web", private: false, enabled: true },
    { id: "github", name: "GitHub", private: false, enabled: false },
    { id: "hn", name: "Hacker News", private: false, enabled: true },
  ];
  const stats = [];
  const f = await fixture();
  try {
    await f.engine.init();
    const engine = f.make({
      researchSources: { enabledRows: async () => rows.filter((r) => r.enabled) },
      library: { lookup: async () => [], usedBy: async () => [], stats: async (slug) => (stats.push(slug), { entries: 214, savedByAgent: slug === "dev" ? 12 : 0 }) },
    });
    const dev = await engine.profile("dev");
    assert.deepEqual(dev.researchLine, {
      sources: [{ id: "bookface", name: "Bookface (YC) search", private: true }, { id: "web", name: "Web", private: false }, { id: "hn", name: "Hacker News", private: false }],
      library: { entries: 214, savedByAgent: 12 },
    });
    assert.deepEqual((await engine.profile("architect")).researchLine.sources, dev.researchLine.sources, "the Architect gets the line too");
    assert.deepEqual((await engine.profile("architect")).researchLine.library, { entries: 214, savedByAgent: 0 });
    assert.deepEqual(stats, ["dev", "architect", "architect"], "the library is asked about the profile's own agent");
    // web turned off: its row is not enabled, so it isn't listed (AC-5.3)
    rows.find((r) => r.id === "web").enabled = false;
    assert.deepEqual((await engine.profile("dev")).researchLine.sources.map((s) => s.id), ["bookface", "hn"]);
  } finally {
    await f.cleanup();
  }
});

test("profile researchLine: left out when the sources can't be read, and the library half is null when the library can't (the profile still loads)", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const unreadable = f.make({
      researchSources: { enabledRows: async () => { throw new Error("damaged"); } },
      library: { lookup: async () => [], usedBy: async () => [], stats: async () => ({ entries: 1, savedByAgent: 0 }) },
    });
    const p = await unreadable.profile("dev");
    assert.equal(p.researchLine, undefined);
    assert.equal(p.info.slug, "dev");
    const noLibrary = f.make({
      researchSources: { enabledRows: async () => [{ id: "web", name: "Web", private: false, enabled: true }] },
      library: { lookup: async () => [], usedBy: async () => [], stats: async () => { throw new Error("unreadable"); } },
    });
    assert.deepEqual((await noLibrary.profile("dev")).researchLine, { sources: [{ id: "web", name: "Web", private: false }], library: null });
    // an engine with no sources store (an older wiring) has no line
    assert.equal((await f.engine.profile("dev")).researchLine, undefined);
  } finally {
    await f.cleanup();
  }
});

test("profile research (Research tab): each entry lists its public sources — a publisher or the site, with a safe link — counts the private ones, and names the other agents relying on it", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.library = [
      entry({
        findings: [
          { claim: "a", url: "https://developers.google.com/x", private: false },
          { claim: "b", url: "https://developers.google.com/y", private: false },
          { claim: "c", url: "https://openai.com/z", publisher: "OpenAI", private: false },
          { claim: "d", url: null, private: true },
          { claim: "e", url: "javascript:alert(1)", publisher: "Evil", private: false },
          { claim: "f", url: "javascript:alert(2)", private: false },
          { claim: "g", url: null, private: false },
        ],
      }),
      entry({ id: "rl_2", topic: "No findings sent", findings: undefined }),
    ];
    await addAgents(f, [["scout", "Scout"], ["ops", "Ops"]]);
    await f.putChanges([
      change({ id: "d1", slug: "dev", state: "applied", decidedAt: T0 - DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }, { id: "rl_2", topic: "No findings sent" }] }),
      change({ id: "s1", slug: "scout", agentName: "Scout", state: "applied", decidedAt: T0 - DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }] }),
      change({ id: "s2", slug: "ops", agentName: "Ops", state: "applied", decidedAt: T0 - DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }] }),
      change({ id: "s3", slug: "scout", agentName: "Scout", state: "applied", decidedAt: T0 - 2 * DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }] }),
      change({ id: "x1", slug: "scout", agentName: "Scout", state: "discarded", decidedAt: T0 - DAY, basis: [{ id: "rl_2", topic: "No findings sent" }] }),
      change({ id: "g1", slug: "gone", agentName: "Gone", state: "applied", decidedAt: T0 - DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }] }),
    ]);
    const r = (await f.engine.profile("dev")).research;
    const one = r.find((x) => x.id === "rl_1");
    assert.deepEqual(one.sources, [
      { label: "developers.google.com", url: "https://developers.google.com/x" },
      { label: "OpenAI", url: "https://openai.com/z" },
      { label: "Evil", url: null },
    ], "one per publisher or site; a link only when it is http(s); a finding with neither is not a source");
    assert.equal(one.privateSources, 1);
    assert.deepEqual(one.usedBy, ["Ops", "Scout"], "other agents (still on the box) whose applied changes rest on it, once each, sorted; not discarded ones, not itself, not a deleted agent");
    const bare = r.find((x) => x.id === "rl_2");
    assert.equal("sources" in bare, false);
    assert.equal("privateSources" in bare, false);
    assert.equal("usedBy" in bare, false);
  } finally {
    await f.cleanup();
  }
});

test("entryUsers (a report's Research library block): the agents whose applied changes rest on that exact entry id, apart from the agent that saved it; never by topic, discarded changes or deleted agents", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await addAgents(f, [["scout", "Scout"], ["ops", "Ops"], ["seo", "Seo"]]);
    await f.putChanges([
      change({ id: "d1", slug: "dev", state: "applied", decidedAt: T0 - DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }] }), // the saver's own change
      change({ id: "s1", slug: "scout", agentName: "Scout", state: "applied", decidedAt: T0 - DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }] }),
      change({ id: "s2", slug: "scout", agentName: "Scout", state: "applied", decidedAt: T0 - 2 * DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }] }),
      change({ id: "o1", slug: "ops", agentName: "Ops", state: "applied", decidedAt: T0 - DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }] }),
      change({ id: "q1", slug: "seo", agentName: "Seo", state: "applied", decidedAt: T0 - DAY, basis: [{ id: "rl_old", topic: "Pricing pages" }] }), // the same topic, an older entry: not this one
      change({ id: "x1", slug: "ops", agentName: "Ops", state: "discarded", decidedAt: T0 - DAY, basis: [{ id: "rl_9", topic: "Other" }] }),
      change({ id: "g1", slug: "gone", agentName: "Gone", state: "applied", decidedAt: T0 - DAY, basis: [{ id: "rl_1", topic: "Pricing pages" }] }),
    ]);
    assert.deepEqual(await f.engine.entryUsers({ id: "rl_1", exceptSlug: "dev" }), ["Ops", "Scout"], "once each, sorted; not the saver, not another entry of the same topic, not a deleted agent");
    assert.deepEqual(await f.engine.entryUsers({ id: "rl_9", exceptSlug: null }), [], "a discarded change is not a use");
    assert.deepEqual(await f.engine.entryUsers({ id: "", exceptSlug: null }), []);
  } finally {
    await f.cleanup();
  }
});

test("entryUsers on a history that can't be read: it throws (never 'nobody uses it'), and the report's block then says it couldn't tell (usedByError) with the entry still shown", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const entry = { id: "rl_1", topic: "Pricing pages", scope: "global", status: "fresh", thin: false, ageDays: 1, checkedAt: "2026-12-20", checkedBy: "dev", sourceCount: 3, findings: [] };
    const block = () => researchBlock({ id: "rl_1", topic: "Pricing pages", sourceCount: 3 }, { entryById: async () => entry, usersOf: (a) => f.engine.entryUsers(a), warn: () => {} });
    // no history file at all is an empty history: nobody uses it
    assert.deepEqual((await block()).usedBy, []);
    for (const bad of ["{ not json", JSON.stringify({ version: 2, changes: "nope" })]) {
      await writeFile(join(f.root, ".changes.json"), bad);
      await assert.rejects(() => f.engine.entryUsers({ id: "rl_1", exceptSlug: "dev" }));
      const out = await block();
      assert.deepEqual([out.state, out.usedBy, out.usedByError, out.topic], ["ok", [], true, "Pricing pages"]);
    }
  } finally {
    await f.cleanup();
  }
});

test("task research: the entries the task found or saved, then its proposals' basis, resolved in the task's project; an unknown task is a sentence", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.library = [entry(), entry({ id: "rl_2", topic: "Team fit" })];
    f.w.jobs = [job({ id: "t1", rootJobId: "t1", agent: "agent-architect", agentName: "Architect" }), job({ id: "t2", rootJobId: "t1", attempt: 2, agent: "agent-architect" })];
    f.w.used = { t1: [{ id: "rl_1", topic: "Pricing pages" }, { id: "rl_old", topic: "Team fit" }] };
    await f.putChanges([change({ id: "p1", state: "held", origin: { kind: "job", jobId: "t2", rootJobId: "t1", attempt: 2 }, basis: [{ id: "rl_2", topic: "Team fit", sourceCount: 4, ageDays: 3 }, { id: "rl_1", topic: "Pricing pages", sourceCount: 4, ageDays: 3 }] })]);
    const r = await f.engine.taskResearch({ jobId: "t2" });
    assert.deepEqual(r.map((x) => x.id), ["rl_1", "rl_2"], "an id that was replaced resolves by its topic; each entry once");
    assert.equal(r[0].status, "fresh");
    assert.deepEqual(await f.engine.taskResearch({ jobId: "t1" }), r, "any round of the task gives the same list");
    await assert.rejects(f.engine.taskResearch({ jobId: "nope" }), /no longer exists/);
    assert.deepEqual((await f.engine.projects()), [{ slug: SITE, name: "Site" }, { slug: API, name: "API" }]);
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// the monthly refresh (§5.4): provisioning, the toggle, and the task it starts
// ---------------------------------------------------------------------------

test("refreshDay: one fixed day 1–28 per slug, spread", () => {
  const days = ["dev", "seo", "scout", "writer", "reviewer", "ops"].map(refreshDay);
  for (const d of days) assert.ok(Number.isInteger(d) && d >= 1 && d <= 28, String(d));
  assert.equal(refreshDay("dev"), refreshDay("dev"));
  assert.ok(new Set(days).size >= 3, `spread: ${days}`);
});

test("refresh provisioning: every team agent gets one monthly routine on sync; the lead and the Architect don't; idempotent; an Off or deleted routine is not recreated", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    const created = f.w.routineCalls.filter((c) => c[0] === "create" && c[1].kind === "agent-refresh"); // (the team check-up routine is made beside them: agentsCheckup.test.mjs)
    assert.equal(created.length, 1, "Dev only");
    const input = created[0][1];
    assert.deepEqual({ kind: input.kind, agentSlug: input.agentSlug, name: input.name, enabled: input.enabled, rollUp: input.rollUp, access: input.access, directory: input.directory, cron: input.cron }, { kind: "agent-refresh", agentSlug: "dev", name: "Refresh @dev", enabled: true, rollUp: true, access: "read", directory: join(f.root, "dev", "home"), cron: `0 9 ${refreshDay("dev")} * *` });
    assert.deepEqual(JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8")).refresh, { dev: "rt1" });
    await f.engine.sync();
    await f.engine.list();
    assert.equal(f.w.routineCalls.filter((c) => c[0] === "create" && c[1].kind === "agent-refresh").length, 1, "idempotent");
    // a new agent gets one at the next sync
    await mkdir(join(f.root, "scout", "home"), { recursive: true });
    await writeFile(join(f.root, "scout", "agent.md"), "---\nname: Scout\ndescription: Looks things up.\nisolation: none\n---\nScout.\n");
    await f.engine.list();
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8")).refresh).sort(), ["dev", "scout"]);
    // Off (the routine disabled, or deleted on the Routines page) stays Off
    f.w.routines.get("rt1").enabled = false;
    f.w.routines.delete("rt3"); // (rt2 is the team check-up)
    await f.engine.sync();
    assert.equal(f.w.routineCalls.filter((c) => c[0] === "create" && c[1].kind === "agent-refresh").length, 2, "nothing recreated");
    assert.deepEqual((await f.engine.profile("dev")).refresh, { enabled: false, routineId: "rt1", day: refreshDay("dev") });
    assert.deepEqual((await f.engine.profile("scout")).refresh, { enabled: false, routineId: "rt3", day: refreshDay("scout") });
    assert.deepEqual((await f.engine.profile("manta")).refresh, { enabled: false, routineId: null, day: null }, "the lead has no refresh, so no day");
  } finally {
    await f.cleanup();
  }
});

test("refresh toggle: Off disables the routine, On enables it, a missing routine is recreated by On; team agents only", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    assert.deepEqual((await f.engine.profile("dev")).refresh, { enabled: true, routineId: "rt1", day: refreshDay("dev") });
    assert.deepEqual(await f.engine.refreshSet({ slug: "dev", enabled: false }), { enabled: false, routineId: "rt1" });
    assert.deepEqual(f.w.routineCalls.at(-1), ["update", "rt1", { enabled: false }]);
    assert.deepEqual(await f.engine.refreshSet({ slug: "dev", enabled: true }), { enabled: true, routineId: "rt1" });
    f.w.routines.delete("rt1");
    const back = await f.engine.refreshSet({ slug: "dev", enabled: true });
    assert.deepEqual(back, { enabled: true, routineId: "rt3" }); // (rt2 is the team check-up)
    assert.equal(JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8")).refresh.dev, "rt3");
    for (const slug of ["manta", "architect", "ghost"]) await assert.rejects(f.engine.refreshSet({ slug, enabled: true }), /team agents|No agent named/);
    await assert.rejects(f.engine.refreshSet({ slug: "dev", enabled: "yes" }), /on or off/i);
  } finally {
    await f.cleanup();
  }
});

test("refresh provisioning: a deleted or invalid agent's routine is removed with its entry", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    await rm(join(f.root, "dev"), { recursive: true });
    await f.engine.sync();
    assert.deepEqual(f.w.routineCalls.filter((c) => c[0] === "remove"), [["remove", "rt1"]]);
    assert.deepEqual(JSON.parse(await readFile(join(f.root, ".fleet.json"), "utf-8")).refresh, {});
  } finally {
    await f.cleanup();
  }
});

test("agents.refresh: starts the Architect's task for @slug under the run's headless session — hidden workspace, no result posted, a routine round; refusals are sentences", async () => {
  const f = await fixture({ extra: { pendingModel: async (slug) => (slug === "architect" ? "anthropic/claude-opus-5" : null) } });
  try {
    await f.engine.init();
    const res = await f.engine.refresh("dev", { runId: "run1", runSessionId: "ses_run" });
    assert.deepEqual(res, { jobId: "job_new" });
    assert.equal(f.w.newSessions.length, 1, "the hidden workspace is made when missing");
    assert.equal(f.w.newSessions[0].name, AGENTS_TMUX_SESSION);
    const input = f.w.startJobs[0];
    assert.equal(input.parentSessionID, "ses_run");
    assert.equal(input.parentDirectory, "/h", "the user's home: a task inside Manta's own folders is refused, and the read-only Architect needs no project");
    assert.equal(input.agent, "agent-architect");
    assert.equal(input.targetProject, AGENTS_TMUX_SESSION);
    assert.equal(input.title, "Refresh @dev", "the task is titled like its routine");
    assert.equal(input.model, "anthropic/claude-opus-5", "it names the Architect's model");
    assert.equal(input.deliverResult, false);
    assert.deepEqual(input.architect, { mode: "routine" }, "a refresh is a routine round: its change quotes the brief, one shape is enough");
    assert.equal(input.specialist, true);
    assert.match(input.prompt, /Refresh @dev: check the research it rests on and propose only changes your research supports\./);
    assert.doesNotMatch(input.prompt, /Research library/, "the research guidance lives once, in the agent's base block, not in the task");
    assert.match(input.prompt, /Named in the request: @dev[^\n]*agent_read/, "the Architect's context names the agent and points to agent_read");
    assert.doesNotMatch(input.prompt, /Current file of @dev/);
    assert.equal(input.isolation, "none");
    await f.engine.refresh("dev", { runId: "run2", runSessionId: "ses_run2" });
    assert.equal(f.w.newSessions.length, 1, "and not again once it exists");
    await f.engine.checkup({ runId: "run3", runSessionId: "ses_run3" });
    assert.deepEqual([f.w.startJobs[2].title, f.w.startJobs[2].model], ["Team check-up", "anthropic/claude-opus-5"], "the check-up names it too");
    // refusals
    f.w.startResult = { ok: false, error: "All background slots on this box are busy right now." };
    await assert.rejects(f.engine.refresh("dev", { runId: "r", runSessionId: "s" }), /busy right now/);
    f.w.startResult = { ok: true, job: { id: "job_new" } };
    await assert.rejects(f.engine.refresh("ghost", { runId: "r", runSessionId: "s" }), /No agent named @ghost/);
    await assert.rejects(f.engine.refresh("architect", { runId: "r", runSessionId: "s" }), /team agents/);
    f.w.level = "never";
    await assert.rejects(f.engine.refresh("dev", { runId: "r", runSessionId: "s" }), new RegExp(AGENT_CHANGE_OFF));
  } finally {
    await f.cleanup();
  }
  const noArch = await fixture({ templates: ["dev", "manta"] });
  try {
    await noArch.engine.init();
    await assert.rejects(noArch.engine.refresh("dev", { runId: "r", runSessionId: "s" }), /The Architect isn't available/);
  } finally {
    await noArch.cleanup();
  }
});

// ---------------------------------------------------------------------------
// the lead brief (§4.5)
// ---------------------------------------------------------------------------

import { buildLeadBrief } from "./agents.mjs";
import { DECISION_MARKER } from "./taskDecision.mjs";

test("lead brief: a teammate's question is shown by the app and never asked again; the old decision-block instruction stays for the fallback", () => {
  const brief = buildLeadBrief({ body: "You are Manta.", roster: [] });
  assert.match(brief, /A teammate's own question appears to the user as a card in this chat; don't ask it again or answer it, since the server sends the answer to the task\./);
  assert.match(brief, new RegExp(DECISION_MARKER));
});

test("profile: the Tests tab reads this agent's trials from the trials module; none without one", async () => {
  const trial = { id: "tr_ab", rootJobId: "job_1", agentSlug: "dev", draftHash: "h", createdAt: T0, cases: [] };
  const asked = [];
  const f = await fixture({ extra: { trials: { list: (slug) => (asked.push(slug), slug === "dev" ? [trial] : []) } } });
  try {
    await f.engine.init();
    assert.deepEqual((await f.engine.profile("dev")).trials, [trial]);
    assert.deepEqual((await f.engine.profile("manta")).trials, []);
    assert.deepEqual(asked, ["dev", "manta"]);
    assert.deepEqual((await f.make().profile("dev")).trials, [], "no trials module: an empty list");
  } finally {
    await f.cleanup();
  }
});

test("fleetTasks says whether the box can refresh a project's summary (`summaryRefresh`); refreshProjectSummary hands the slug to the writer and returns its outcome", async () => {
  const asked = [];
  const f = await fixture({ extra: { projectSummaries: { viewAll: async () => ({}), refresh: async (slug) => (asked.push(slug), { ok: true }) } } });
  try {
    await f.engine.init();
    assert.equal((await f.engine.fleetTasks()).summaryRefresh, true);
    assert.deepEqual(await f.engine.refreshProjectSummary({ slug: "site-aaaaaaaaaa" }), { ok: true });
    assert.deepEqual(asked, ["site-aaaaaaaaaa"]);
    // a slug that is not a project id is refused before the writer hears of it
    await assert.rejects(() => f.engine.refreshProjectSummary({ slug: "../x" }), /project/i);
    await assert.rejects(() => f.engine.refreshProjectSummary({}), /project/i);
    assert.equal(asked.length, 1);
  } finally {
    await f.cleanup();
  }
  const old = await fixture({ extra: { projectSummaries: { viewAll: async () => ({}) } } });
  try {
    await old.engine.init();
    assert.equal((await old.engine.fleetTasks()).summaryRefresh, undefined, "no writer to ask: the page must not offer the button");
    await assert.rejects(() => old.engine.refreshProjectSummary({ slug: "site-aaaaaaaaaa" }), /summar/i);
  } finally {
    await old.cleanup();
  }
});

// ---- the Architect's tasks are team maintenance, not a project's work (2026-12-01) ----

const architectJob = (over = {}) =>
  job({ agent: "agent-architect", startedFrom: "lead-handoff", project: { slug: "site-aaaaaaaaaa", name: "Site" }, parentDirectory: "/repo/site", title: "Rebuild the SEO agent", ...over });

test("Architect tasks (agents:tasks): a running or ended Architect task started with a project is in NO project — its row has no project, it lists no project and counts toward none; where it runs is unchanged", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [
      architectJob({ id: "arch-run", status: "running", finishedAt: null, startedAt: T0 - 600_000 }),
      architectJob({ id: "arch-done", finishedAt: T0 - 1000 }),
    ];
    const t = await f.engine.fleetTasks();
    assert.deepEqual(t.running.map((r) => [r.jobId, r.project, r.projectName]), [["arch-run", null, null]], "its row is in no project");
    assert.deepEqual(t.ended.map((e) => [e.jobId, e.project]), [["arch-done", null]], "Ended today still lists it");
    assert.deepEqual(t.projects, [], "an Architect task alone makes no project show up");
    assert.equal(f.w.jobs[0].parentDirectory, "/repo/site", "the record still says where it runs");
    // with real project work beside it, the project shows only that work
    f.w.jobs.push(job({ id: "dev-run", status: "running", finishedAt: null, startedAt: T0 - 300_000 }));
    const both = await f.engine.fleetTasks();
    assert.deepEqual(both.running.filter((r) => r.project === "site-aaaaaaaaaa").map((r) => r.jobId), ["dev-run"]);
    assert.deepEqual(both.running.filter((r) => r.project === null).map((r) => r.jobId), ["arch-run"]);
  } finally {
    await f.cleanup();
  }
});

test("Architect tasks (summary writer): projectRecentEnded never lists them, whatever project they were started in", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [architectJob({ id: "arch", finishedAt: T0 - 1000 }), job({ id: "dev-done", finishedAt: T0 - 2000 })];
    assert.deepEqual((await f.engine.projectRecentEnded("site-aaaaaaaaaa")).map((e) => e.id), ["dev-done"]);
  } finally {
    await f.cleanup();
  }
});

test("Architect tasks (agents:needs-you): a decision of an Architect task, or a change it proposed, belongs to no project (so it is not a project's 'waiting on you')", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [architectJob({ id: "arch-blocked", endedBlocked: true, decision: DECISION, finishedAt: T0 - 1000 }), job({ id: "dev-blocked", endedBlocked: true, decision: DECISION, finishedAt: T0 - 2000 })];
    await f.putChanges([change({ id: "pr-arch", state: "pending", needsClick: true, reason: "ask", releasedAt: T0 - 1000, createdAt: T0 - 1000, decidedAt: null, origin: { kind: "job", jobId: "arch-blocked", rootJobId: "arch-blocked", attempt: 1 } })]);
    const ny = await f.engine.needsYou();
    assert.deepEqual(ny.reviews.map((r) => [r.jobId, r.project]), [["arch-blocked", null], ["dev-blocked", "site-aaaaaaaaaa"]]);
    assert.equal(ny.changeProjects["pr-arch"], null);
    // and agents:tasks lists no project for the Architect's decision either
    const t = await f.engine.fleetTasks();
    assert.deepEqual(t.projects.map((p) => p.slug), ["site-aaaaaaaaaa"], "only the Dev task's project");
  } finally {
    await f.cleanup();
  }
});

test("projectRecentEnded (stale claims): a task that stopped on a decision nobody is waiting on any more says so — only a decision still open reads as 'in Needs you'", async () => {
  const f = await fixture();
  try {
    await f.engine.init();
    f.w.jobs = [
      job({ id: "open", endedBlocked: true, decision: DECISION, finishedAt: T0 - 1000, createdAt: T0 - 5000 }),
      job({ id: "closed", endedBlocked: true, decision: DECISION, finishedAt: T0 - 2000, createdAt: T0 - 5000 }),
      job({ id: "bare", endedBlocked: true, finishedAt: T0 - 3000, createdAt: T0 - 5000 }),
    ];
    await f.engine.reviewDone("closed");
    const by = Object.fromEntries((await f.engine.projectRecentEnded("site-aaaaaaaaaa")).map((e) => [e.id, e.sentence]));
    assert.match(by.open, /in Needs you/);
    for (const id of ["closed", "bare"]) {
      assert.match(by[id], /nothing is waiting on you for it/i, id);
      assert.doesNotMatch(by[id], /^It stopped to ask for a decision\.$/, id);
    }
  } finally {
    await f.cleanup();
  }
});

test("branch state (stale claims): a branch that was SQUASH-merged is landed — its tip is not an ancestor of anything, but its change is in the project — including when the pushed branch is ahead of the local one; a branch with extra work still is not", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "branch-squash-"));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe", encoding: "utf8" }).trim();
  const commit = async (file, text, msg) => {
    await writeFile(join(dir, file), text);
    git("add", ".");
    git("commit", "-qm", msg);
  };
  try {
    git("init", "-q", "-b", "main");
    await commit("a.txt", "1\n", "one");
    // feat/squashed: two commits, then squash-merged into main, and main moved on afterwards
    git("checkout", "-qb", "feat/squashed");
    await commit("b.txt", "2\n", "two");
    await commit("c.txt", "3\n", "three");
    git("checkout", "-q", "main");
    git("merge", "--squash", "feat/squashed");
    git("commit", "-qm", "squash feat/squashed (#1)");
    await commit("b.txt", "2 and later changes\n", "later work on the same file");
    // feat/pushed: the local branch is one commit behind what was pushed and squash-merged
    git("checkout", "-qb", "feat/pushed", "HEAD~2");
    await commit("d.txt", "4\n", "four");
    const localTip = git("rev-parse", "HEAD");
    await commit("e.txt", "5\n", "five");
    const pushedTip = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/feat/pushed", pushedTip);
    git("reset", "-q", "--hard", localTip);
    git("checkout", "-q", "main");
    git("merge", "--squash", pushedTip);
    git("commit", "-qm", "squash feat/pushed (#2)");
    // feat/rebased: the local branch is the pushed work re-created with other hashes (a rebase): equal by patch, so the same verdict
    git("checkout", "-q", "-b", "feat/rebased", pushedTip);
    git("commit", "-q", "--amend", "--no-edit", "--date", "2020-01-01T00:00:00");
    git("update-ref", "refs/remotes/origin/feat/rebased", pushedTip);
    git("checkout", "-q", "main");
    // feat/more: its squashed part landed, but it has one more commit that did not
    git("checkout", "-qb", "feat/more", "HEAD~1");
    await commit("f.txt", "6\n", "six");
    const moreSquashed = git("rev-parse", "HEAD");
    await commit("g.txt", "7\n", "seven");
    git("checkout", "-q", "main");
    git("merge", "--squash", moreSquashed);
    git("commit", "-qm", "squash feat/more first part (#3)");
    // feat/never: never merged
    git("checkout", "-qb", "feat/never", "HEAD~1");
    await commit("h.txt", "8\n", "eight");
    git("checkout", "-q", "main");
    const { defaultBranchState } = await import("./agents.mjs");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/squashed" }), "landed", "squash-merged, and main changed the same file since");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/pushed" }), "landed", "the pushed branch was squashed; the local one is an ancestor of it");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/rebased" }), "landed", "the pushed branch was squashed; the local one is the same work with other hashes");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/more" }), "unmerged", "one commit never landed");
    assert.equal(await defaultBranchState({ directory: dir, branch: "feat/never" }), "unmerged");
    assert.equal(git("branch", "--list", "feat/squashed"), "feat/squashed", "nothing was created or moved: the branch is still there");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- the summary writer's relevance inputs (docs/superpowers/specs/2026-11-30-project-summary-relevance.md) ----

test("reportProjectSummarySeen hands the report to the writer and returns its answer; with no writer (or one that cannot take reports) it answers {ok:false}, never throws", async () => {
  const got = [];
  const f = await fixture({ extra: { projectSummaries: { viewAll: async () => ({}), reportSeen: async (input) => (got.push(input), { ok: true, recorded: 1, ignored: 0 }) } } });
  try {
    await f.engine.init();
    const report = { seen: [{ slug: "site-aaaaaaaaaa", writtenAt: 5, via: "view" }] };
    assert.deepEqual(await f.engine.reportProjectSummarySeen(report), { ok: true, recorded: 1, ignored: 0 });
    assert.deepEqual(got, [report]);
  } finally {
    await f.cleanup();
  }
  const old = await fixture({ extra: { projectSummaries: { viewAll: async () => ({}) } } });
  try {
    await old.engine.init();
    const r = await old.engine.reportProjectSummarySeen({ seen: [] });
    assert.equal(r.ok, false);
    assert.equal(typeof r.error, "string");
  } finally {
    await old.cleanup();
  }
});

test("projectJobEvents: tasks are placed by the SAME rule as the Fleet reads (a named project, else the folder's) — the Architect's tasks belong to no project; the recorded request decides `by`, never a role; one folder lookup per folder, all at once", async () => {
  const lookups = [];
  let inFlight = 0;
  let peak = 0;
  const registry = {
    identify: async (dir) => {
      lookups.push(dir);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { "/repo/site": { slug: "site-aaaaaaaaaa" }, "/repo/api": { slug: "api-bbbbbbbbbb" } }[dir] ?? null;
    },
    list: async () => [],
  };
  const f = await fixture({ extra: { registry } });
  try {
    await f.engine.init();
    f.w.jobs = [
      // a handoff Manta requested, from a chat of another project than where it ran: the task's own project wins
      job({ id: "handoff", status: "running", finishedAt: null, startedAt: T0 - 600_000, requestedBy: "manta", startedFrom: "lead-handoff", project: { slug: "api-bbbbbbbbbb", name: "API" }, parentDirectory: "/repo/api" }),
      // the Architect, started with a real project: team maintenance, no event anywhere
      architectJob({ id: "arch-run", status: "running", finishedAt: null, startedAt: T0 - 500_000 }),
      architectJob({ id: "arch-done", finishedAt: T0 - 1000, startedAt: T0 - 900_000 }),
      // an old record that still says `actor: "cto"`: the retired role is not read
      job({ id: "old-cto", status: "running", finishedAt: null, startedAt: T0 - 400_000, actor: "cto" }),
      // a task with no project of its own, in the other folder: placed by its folder (two folders, looked up together)
      job({ id: "plain", status: "done", startedAt: T0 - 3_000_000, finishedAt: T0 - 2_000_000, parentDirectory: "/repo/api" }),
      job({ id: "chat", status: "running", finishedAt: null, startedAt: T0 - 300_000, startedFrom: "agent-chat", project: { slug: "site-aaaaaaaaaa", name: "Site" } }),
      job({ id: "routine-run", status: "done", startedAt: T0 - 7_000_000, finishedAt: T0 - 6_000_000, deliverResult: false }),
    ];
    const out = await f.engine.projectJobEvents(0);
    const ids = (slug) => (out[slug] ?? []).map((e) => `${e.kind}:${e.jobId}`).sort();
    assert.deepEqual(ids("api-bbbbbbbbbb"), ["task-ended:plain", "task-started:handoff", "task-started:plain"], "a task that names its project is in it; one that does not is where its folder is");
    assert.deepEqual(ids("site-aaaaaaaaaa"), ["task-ended:routine-run", "task-started:chat", "task-started:old-cto", "task-started:routine-run"]);
    assert.equal(JSON.stringify(out).includes("arch-"), false, "no Architect task is an event in any project, whatever project it was started with");
    const by = Object.fromEntries(Object.values(out).flat().filter((e) => e.kind === "task-started").map((e) => [e.jobId, e.by]));
    assert.deepEqual(by, { handoff: "manta-handoff", "old-cto": undefined, plain: undefined, chat: "agent-chat", "routine-run": "routine" }, "no recorded request, no `by`: never the owner");
    assert.equal(peak > 1, true, "the folder lookups run together, not one after another");
    assert.equal(new Set(lookups).size, lookups.length, "one lookup per distinct folder");
  } finally {
    await f.cleanup();
  }
});

test("lookupProject is the READ-ONLY 'which project is this folder?' the summary timeline uses: it never registers a folder, and a folder in no project (or a broken registry) is null", async () => {
  const identified = [];
  const dirs = { "/repo/site": "site-aaaaaaaaaa" };
  const registry = { identify: async (d) => (identified.push(d), dirs[d] ? { slug: dirs[d] } : null), lookup: async (d) => (dirs[d] ? { slug: dirs[d] } : null), list: async () => [] };
  const f = await fixture({ extra: { registry } });
  try {
    await f.engine.init();
    identified.length = 0;
    assert.equal(await f.engine.lookupProject("/repo/site"), "site-aaaaaaaaaa");
    assert.equal(await f.engine.lookupProject("/scratch/elsewhere"), null);
    assert.equal(await f.engine.lookupProject(""), null);
    assert.equal(await f.engine.lookupProject(undefined), null);
    assert.deepEqual(identified, [], "identify (which registers) was never called");
    registry.lookup = async () => {
      throw new Error("registry unreadable");
    };
    assert.equal(await f.engine.lookupProject("/repo/site"), null);
  } finally {
    await f.cleanup();
  }
  const bare = await fixture({ extra: { registry: { identify: async () => null, list: async () => [] } } });
  try {
    await bare.engine.init();
    assert.equal(await bare.engine.lookupProject("/repo/site"), null, "a registry with no read-only lookup answers null, never registers");
  } finally {
    await bare.cleanup();
  }
});

// ---- a silent outside source never holds the page (#422) ----

const never = () => new Promise(() => {});
const SITE_SLUG = "site-aaaaaaaaaa";
const registered = [{ slug: SITE_SLUG, displayName: "Site", paths: ["/repo/site"] }, { slug: "api-bbbbbbbbbb", displayName: "API", paths: ["/repo/api"] }];

/** `p`'s answer, or a failure after 3 s: the page's promise (#422). */
async function soon(p) {
  let timer;
  try {
    return await Promise.race([p, new Promise((_, reject) => { timer = setTimeout(reject, 3000, new Error("still waiting after 3 s")); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** A fixture whose "which project is this folder?" answers by `identify`; `hints` counts the Fleet hints. */
async function waitsFixture(identify, extra = {}) {
  const hints = { n: 0 };
  const f = await fixture({ extra: { registry: { list: async () => registered, identify }, onFleetChanged: () => hints.n++, ...extra } });
  await f.engine.init();
  hints.n = 0;
  return { ...f, hints };
}

const runningIn = (id, parentDirectory) => job({ id, status: "running", finishedAt: null, startedAt: T0 - 1000, parentDirectory });

test("fleetTasks: git never answering for one new window's folder holds nothing; the other rows keep their project", async () => {
  const f = await waitsFixture((d) => (d === "/wt/new-task" ? never() : Promise.resolve({ slug: SITE_SLUG })), {
    fleetSessions: () => ({ projects: [{ tmuxSession: "manta", defaultCwd: "/repo/site", windows: [{ index: 1, paneCurrentPath: "/wt/new-task" }], tree: [] }], statusOf: () => ({ running: true }) }),
  });
  try {
    f.w.jobs = [runningIn("a", "/repo/site"), runningIn("b", "/repo/site")];
    const t = await soon(f.engine.fleetTasks());
    assert.deepEqual(t.running.map((r) => [r.jobId, r.project]).sort(), [["a", SITE_SLUG], ["b", SITE_SLUG]]);
  } finally {
    await f.cleanup();
  }
});

test("fleetTasks: git never answering at all (a restart) leaves rows started in a registered project's main folder their project", async () => {
  const f = await waitsFixture(never);
  try {
    f.w.jobs = [runningIn("a", "/repo/site"), runningIn("b", "/repo/api"), runningIn("c", "/wt/unknown")];
    const t = await soon(f.engine.fleetTasks());
    assert.deepEqual(t.running.map((r) => [r.jobId, r.project]).sort(), [["a", SITE_SLUG], ["b", "api-bbbbbbbbbb"], ["c", null]]);
  } finally {
    await f.cleanup();
  }
});

test("fleetTasks: twenty routines in twenty silent folders share one wait; the summary writer's read waits in full", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const routines = Array.from({ length: 20 }, (_, i) => ({ id: `rt${i}`, directory: `/wt/r${i}` }));
  const f = await waitsFixture(() => gate.then(() => ({ slug: SITE_SLUG })), { scheduledWork: async () => ({ routines, followups: [] }) });
  try {
    const started = Date.now();
    const t = await soon(f.engine.fleetTasks());
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(t.projects, []);
    let full = null;
    const writer = f.engine.fleetTasks({ waitInFull: true }).then((r) => (full = r));
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(full, null, "the writer's read is still waiting");
    release();
    await writer;
    assert.deepEqual(full.projects.map((p) => [p.slug, p.scheduled]), [[SITE_SLUG, true]]);
  } finally {
    await f.cleanup();
  }
});

test("needsYou: a finished task waiting on a decision is there while git never answers; only the writer's read waits", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const f = await waitsFixture(() => gate);
  try {
    f.w.jobs = [job({ id: "blocked", endedBlocked: true, decision: DECISION, parentDirectory: "/repo/site" })];
    const needs = await soon(f.engine.needsYou());
    assert.deepEqual(needs.reviews.map((r) => [r.jobId, r.project]), [["blocked", SITE_SLUG]]);
    assert.equal(needs.projectsMissing, true, "told to the writer, which reads again in full");
    assert.equal("projectsMissing" in JSON.parse(JSON.stringify(needs)), false, "not on the wire");
    let full = null;
    const writer = f.engine.needsYou({ waitInFull: true }).then((r) => (full = r));
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(full, null, "the writer's read is still waiting");
    release({ slug: SITE_SLUG });
    await writer;
    assert.equal(full.projectsMissing, undefined);
  } finally {
    await f.cleanup();
  }
});

test("needsYou: a chat waiting for a permission in a silent folder holds nothing", async () => {
  const f = await waitsFixture(never, {
    pendingAsks: { questions: () => [], permissions: () => [{ id: "per1", sessionID: "ses_p", permission: "bash" }] },
    readSessionRecords: async () => ({ ses_p: { directory: "/repo/site", title: "Chat" } }),
  });
  try {
    const needs = await soon(f.engine.needsYou());
    assert.deepEqual(needs.chatPermissions.map((p) => [p.id, p.project]), [["per1", SITE_SLUG]]);
  } finally {
    await f.cleanup();
  }
});

for (const [name, late, hints, project] of [
  ["a late git answer raises one Fleet hint and the project appears on the next read", { slug: SITE_SLUG }, 1, SITE_SLUG],
  ["a late empty git answer raises no Fleet hint", null, 0, null],
]) {
  test(`fleetTasks: ${name}`, async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    let known = null;
    const f = await waitsFixture(() => (known ? Promise.resolve(known) : gate));
    try {
      f.w.jobs = [runningIn("a", "/wt/one"), runningIn("b", "/wt/two")];
      const t = await soon(f.engine.fleetTasks());
      assert.deepEqual(t.running.map((r) => r.project), [null, null]);
      assert.equal(f.hints.n, 0);
      known = late;
      release(late);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(f.hints.n, hints);
      assert.deepEqual((await f.engine.fleetTasks()).running.map((r) => r.project), [project, project]);
    } finally {
      await f.cleanup();
    }
  });
}

const pausedBudget = { status: async () => ({ level: "normal", plans: [{ paused: { reason: "x", resumesAt: 1 } }], payg: { providers: [] } }), check: async () => ({ ok: false, reason: "window-busy" }) };

test("fleetTasks: a model catalogue that never answers leaves the budget notice out, and the page answers", async () => {
  const f = await fixture({ extra: { backgroundGate: pausedBudget, listApprovedModels: never } });
  try {
    await f.engine.init();
    const t = await soon(f.engine.fleetTasks());
    assert.equal("budget" in t, false);
  } finally {
    await f.cleanup();
  }
});

test("fleetTasks: the parts of a page read are timed, and folders past the deadline are counted without their paths", async () => {
  const f = await waitsFixture(never, { scheduledWork: async () => ({ routines: [], followups: [] }), sessionLines: { read: async () => ({}) } });
  try {
    f.w.jobs = [runningIn("a", "/repo/site")];
    latency.flush(() => {});
    await soon(f.engine.fleetTasks());
    const lines = [];
    latency.flush((l) => lines.push(l));
    const parts = lines.find((l) => l.startsWith("[latency] task-list "));
    for (const part of ["records", "folders", "scheduled", "lines", "budget"]) assert.match(parts, new RegExp(`\\| ${part} n=1 `));
    assert.match(lines.find((l) => l.startsWith("[latency] gauge ")), /foldersPastDeadline=1\b/);
    assert.equal(lines.some((l) => l.includes("/repo/site")), false);
  } finally {
    await f.cleanup();
  }
});

test("page reads: a silent folder listed first doesn't cost a quicker one behind it its project (routines, permissions)", async () => {
  const slow = () => new Promise((r) => setTimeout(r, 100, { slug: SITE_SLUG }));
  const identify = (d) => (d === "/wt/silent" ? never() : slow());
  const f = await waitsFixture(identify, {
    scheduledWork: async () => ({ routines: [{ id: "rt1", directory: "/wt/silent" }, { id: "rt2", directory: "/wt/quick" }], followups: [] }),
    pendingAsks: { questions: () => [], permissions: () => [{ id: "p1", sessionID: "ses_1" }, { id: "p2", sessionID: "ses_2" }] },
    readSessionRecords: async () => ({ ses_1: { directory: "/wt/silent" }, ses_2: { directory: "/wt/quick" } }),
  });
  try {
    assert.deepEqual((await soon(f.engine.fleetTasks())).projects.map((p) => p.slug), [SITE_SLUG]);
    assert.deepEqual((await soon(f.engine.needsYou())).chatPermissions.map((p) => [p.id, p.project]), [["p1", null], ["p2", SITE_SLUG]]);
  } finally {
    await f.cleanup();
  }
});

/** `fs/promises` that records every file read. */
const countingFs = (reads) => ({ ...fsPromises, readFile: (file, ...rest) => (reads.push(String(file)), fsPromises.readFile(file, ...rest)) });
/** The engine's read of an agent.md / SKILL.md, recorded. These are parsed again only when they changed. */
const countingReadText = (reads) => (file) => (reads.push(String(file)), readFileSync(file, "utf-8"));
/** Marks every agent.md changed, so the next read of one reaches the disk again. */
let touched = 0;
const touchAgentFiles = async (root, slugs) => {
  const at = new Date(Date.now() + ++touched * 1000);
  for (const slug of slugs) await utimes(join(root, slug, "agent.md"), at, at);
};

test("profile: the research library is read once however many changes, entries and seats there are, and each agent file once", async () => {
  const libDir = await mkdtemp(join(tmpdir(), "agents-lib-"));
  const reads = [];
  const fs = countingFs(reads);
  const saved = (id, topic, scope = "global", checkedAt = T0) => ({ id, topic, scope, summary: "s", findings: [], shelfLifeDays: 30, shelfLifeWhy: "w", checkedAt, checkedBy: "dev" });
  await writeFile(join(libDir, "library.json"), JSON.stringify({ version: 1, entries: [saved("rl_a", "Alpha"), saved("rl_new", "Beta"), saved("rl_api", "Gamma", { project: API }), saved("rl_other", "Delta", { project: "elsewhere-cccccccccc" })] }));
  const library = createResearchLibrary({ root: libDir, fs, now: () => T0 });
  const f = await fixture({ extra: { fs, library, readText: countingReadText(reads) } });
  try {
    await f.engine.init();
    await addAgents(f, [["scout", "Scout"]]);
    for (const project of [SITE, API]) await f.engine.seatAdd({ slug: "dev", project });
    const change = (i, slug, basis) => ({ id: `ac_${slug}${i}`, sessionID: "s", slug, state: "applied", kind: "update", createdAt: T0 - i, decidedAt: T0 - i, basis });
    const basis = [{ id: "rl_a", topic: "Alpha" }, { id: "rl_replaced", topic: "beta" }, { id: "rl_api", topic: "Gamma" }, { id: "rl_other", topic: "Delta" }, { id: "rl_gone", topic: "Epsilon" }];
    await f.putChanges([...Array.from({ length: 30 }, (_, i) => change(i, "dev", basis)), change(0, "scout", [basis[0]])]);
    await touchAgentFiles(f.root, ["dev", "scout", "manta", "architect"]);
    reads.length = 0;
    const profile = await f.engine.profile("dev");
    assert.equal(reads.filter((p) => p.endsWith("library.json")).length, 1);
    for (const slug of ["dev", "scout", "manta", "architect"]) assert.equal(reads.filter((p) => p === join(f.root, slug, "agent.md")).length, 1, slug);
    const row = (id, topic, extra = {}) => ({ id, topic, sourceCount: 0, ageDays: 0, status: "fresh", thin: true, ...extra });
    const gone = (id, topic) => ({ id, topic, sourceCount: null, ageDays: null, status: "missing", thin: false });
    assert.deepEqual(profile.research, [
      row("rl_a", "Alpha", { usedBy: ["Scout"] }),
      row("rl_new", "Beta"), // saved again since: found by its topic
      row("rl_api", "Gamma"), // a project entry, seen through the second seat
      gone("rl_other", "Delta"), // another project's entry is not visible
      gone("rl_gone", "Epsilon"),
    ]);
  } finally {
    await f.cleanup();
    await rm(libDir, { recursive: true, force: true });
  }
});

test("the tracker's seat check reads only the agent it asks about", async () => {
  const reads = [];
  const f = await fixture({ extra: { fs: countingFs(reads), readText: countingReadText(reads) } });
  try {
    await f.engine.init();
    await addAgents(f, [["scout", "Scout"], ["herald", "Herald"]]);
    await f.engine.seatAdd({ slug: "dev", project: SITE });
    await touchAgentFiles(f.root, ["dev", "scout", "herald", "manta", "architect"]);
    reads.length = 0;
    assert.equal(await f.engine.trackerHost.hasSeat(SITE, "dev"), true);
    assert.deepEqual(reads.filter((p) => p.endsWith("agent.md")), [join(f.root, "dev", "agent.md")]);
    assert.equal(await f.engine.trackerHost.hasSeat(SITE, "../dev"), false);
    assert.equal(await f.engine.trackerHost.hasSeat(SITE, "nobody"), false);
  } finally {
    await f.cleanup();
  }
});
